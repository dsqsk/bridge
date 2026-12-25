import { randomUUID } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import {
  CRITIQUE_SCHEMA, DISCUSSION_LIMITS, ParticipantError, PROPOSAL_SCHEMA, claimIds, conceal, critiquePrompt, label, outcomes,
  parseCritique, parseProposal, proposalPrompt, type Critique, type Kind, type Participant, type Proposal,
} from './core/discussion.ts'

// Client, model and vendor names that give away who answered, on top of the participants'
// own ids and families. Lower case; matching ignores case.
export const IDENTITY_TERMS: readonly string[] = Object.freeze([
  'codex', 'openai', 'chatgpt', 'gpt', 'claude', 'anthropic', 'gemini', 'google', 'deepmind', 'antigravity', 'agy',
])

// Runs one discussion: every participant is asked at most twice, never again after a
// failure. The record is saved after each answer, so quota already spent is not lost when
// a later step fails or the process dies.

export interface Failure {
  readonly name: string
  readonly phase: 'propose' | 'critique'
  readonly reason: string
}

export interface Seat {
  readonly name: string
  readonly participant: string
  proposal?: Proposal
  critique?: Critique
}

export interface Discussion {
  readonly id: string
  readonly kind: Kind
  readonly question: string
  readonly startedAt: string
  // running after a crash means the outcome of the last calls is unknown; nothing resumes it.
  status: 'running' | 'complete' | 'partial' | 'failed' | 'cancelled'
  readonly seats: Seat[]
  readonly failures: Failure[]
}

// Where a discussion of the ledger records each step, as it happens. The process that runs the discussion
// writes it; the files below are then only an export. Each method throws when the discussion may no longer
// go on, for example because a user confirmed it as interrupted: then nothing more is asked.
export interface Journal {
  // Given by the ledger when the discussion was reserved.
  readonly id: string
  // The only way to start. False when it was begun before, has ended, or is not the question reserved.
  begin(start: { readonly kind: Kind, readonly question: string, readonly startedAt: string, readonly seats: readonly Seat[] }): boolean
  // Before each question sent, so that an interruption shows how many calls may have been made.
  asking(seat: string, phase: Failure['phase']): void
  answered(seat: string, phase: Failure['phase'], value: Proposal | Critique): void
  failed(failure: Failure): void
  ended(status: Exclude<Discussion['status'], 'running'>): void
}

export class NotBegun extends Error {
  constructor(id: string) {
    super('Discussion ' + id + ' was not reserved for this question, or has begun before')
    this.name = 'NotBegun'
  }
}

export interface DiscussOptions {
  readonly question: string
  readonly kind?: Kind
  readonly participants: readonly Participant[]
  // Absolute directory; each discussion gets its own subdirectory.
  readonly outputDir: string
  readonly signal?: AbortSignal
  readonly now?: () => Date
  readonly journal?: Journal
}

export async function discuss(options: DiscussOptions): Promise<{ discussion: Discussion, directory: string }> {
  const { participants, journal } = options
  const question = options.question.trim()
  const kind = options.kind ?? 'question'
  if (!question || question.length > DISCUSSION_LIMITS[kind === 'review' ? 'reviewChars' : 'questionChars']) throw new Error('Question empty or too long')
  if (participants.length < 2 || participants.length > DISCUSSION_LIMITS.participants) throw new Error('Need 2 to 5 participants')
  for (const key of ['id', 'family'] as const) {
    if (new Set(participants.map(item => item[key])).size !== participants.length) throw new Error('Participants must differ in ' + key)
  }
  if (!isAbsolute(options.outputDir)) throw new Error('Output directory must be absolute')
  options.signal?.throwIfAborted()

  const startedAt = (options.now?.() ?? new Date()).toISOString()
  const id = journal?.id ?? startedAt.slice(0, 19).replace(/[:T]/g, '-') + '-' + randomUUID().slice(0, 8)
  const seats: Seat[] = participants.map((participant, i) => ({ name: label(i), participant: participant.id }))
  // Taken before anything else, also before the free checks: whoever does not get it does nothing.
  if (journal && !journal.begin({ kind, question, startedAt, seats })) throw new NotBegun(id)
  // When the journal refuses a step, the discussion stops asking: the user said it ended.
  const stop = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal
  let lost: unknown
  const note = (step: (journal: Journal) => void) => {
    if (!journal || lost !== undefined) return
    try {
      step(journal)
    } catch (error) {
      lost = error
      stop.abort(error)
    }
  }
  const directory = join(options.outputDir, id)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const discussion: Discussion = { id, kind, question, startedAt, status: 'running', seats, failures: [] }
  // Saves run one after another: answers arrive in parallel.
  let saving: Promise<void> = Promise.resolve()
  const save = () => (saving = saving.then(() => replace(join(directory, 'discussion.json'), JSON.stringify(discussion, null, 2) + '\n')))
  await save()

  // Runs one step for each index in parallel. Every step settles before this returns, so no
  // client is still running when the next round starts or the discussion ends.
  const round = async (phase: Failure['phase'], indexes: readonly number[], step: (index: number) => Promise<void>) => {
    const results = await Promise.allSettled(indexes.map(async index => {
      try {
        await step(index)
      } catch (error) {
        if (signal.aborted) return
        const reason = error instanceof ParticipantError ? error.message : '执行器异常'
        const failure = { name: seats[index]!.name, phase, reason }
        discussion.failures.push(failure)
        note(journal => journal.failed(failure))
      }
      await save()
    }))
    // Only a failed save can reject here.
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }
  const finish = async (status: Exclude<Discussion['status'], 'running'>) => {
    discussion.status = status
    note(journal => journal.ended(status))
    await save()
    await replace(join(directory, 'report.md'), report(discussion))
    if (lost !== undefined) throw lost
    return { discussion, directory }
  }
  // Recorded before the question goes out. Refused, it does not go out.
  const asking = (index: number, phase: Failure['phase']) => {
    note(journal => journal.asking(seats[index]!.name, phase))
    signal.throwIfAborted()
  }

  // Free checks first: with fewer than two usable participants no quota is spent at all.
  const ready: number[] = []
  await round('propose', participants.map((_, i) => i), async i => {
    await participants[i]!.check(signal)
    ready.push(i)
  })
  if (signal.aborted) return finish('cancelled')
  if (ready.length < 2) return finish('failed')

  await round('propose', ready, async i => {
    signal.throwIfAborted()
    asking(i, 'propose')
    // First answers that arrive after a cancel are kept: they were asked for before it, and
    // without a second round they make no consensus.
    const proposal = parseProposal(await participants[i]!.ask(proposalPrompt(question, kind), PROPOSAL_SCHEMA, signal), kind)
    seats[i]!.proposal = proposal
    note(journal => journal.answered(seats[i]!.name, 'propose', proposal))
  })
  if (signal.aborted) return finish('cancelled')
  // Others see each answer with identity clues hidden; the record keeps it as given.
  const names = [...participants.flatMap(item => [item.id, item.family]), ...IDENTITY_TERMS]
  const speaking = seats.flatMap((seat, i) => seat.proposal ? [{ i, name: seat.name, proposal: seat.proposal }] : [])
  if (speaking.length < 2) return finish('failed')

  await round('critique', speaking.map(item => item.i), async i => {
    const own = speaking.find(item => item.i === i)!
    const others = speaking.filter(item => item !== own).map(item => ({ ...item, proposal: conceal(item.proposal, names, question) }))
    // Again before spending more: quota or login may have changed during the first round.
    await participants[i]!.check(signal)
    // A cancel during the checks sends no second question.
    signal.throwIfAborted()
    asking(i, 'critique')
    const answer = await participants[i]!.ask(critiquePrompt(question, own, others), CRITIQUE_SCHEMA, signal)
    // A critique that returns after a cancel is not counted, so no consensus rests on it.
    signal.throwIfAborted()
    const critique = parseCritique(answer, others.flatMap(other => claimIds(other.name, other.proposal)))
    seats[i]!.critique = critique
    note(journal => journal.answered(seats[i]!.name, 'critique', critique))
  })
  if (signal.aborted) return finish('cancelled')
  return finish(discussion.failures.length ? 'partial' : 'complete')
}

const STATUS = {
  running: '进行中', complete: '完成', partial: '部分完成，有参与者缺席', failed: '未能形成讨论', cancelled: '已取消',
}
const STANCE = { agree: '同意', disagree: '反对', unsure: '不确定' }

// Built by rules from the recorded answers. Similar claims of different participants are
// listed separately: merging them would need a judgement no participant made.
export function report(discussion: Discussion): string {
  const { seats, failures } = discussion
  const voices = seats.flatMap(({ name, proposal, critique }) =>
    proposal ? [{ name, proposal, ...(critique ? { critique } : {}) }] : [])
  const all = outcomes(voices)
  const who = (name: string) => name + '（' + (seats.find(seat => seat.name === name)?.participant ?? '?') + '）'
  const section = (title: string, status: 'agreed' | 'disputed' | 'open', empty: string) => {
    const items = all.filter(item => item.status === status)
    return ['## ' + title + '（' + items.length + '）', '', ...(items.length ? items.flatMap(item => [
      '- **' + item.id + '** ' + line(item.claim.text),
      '  - 提出者 ' + who(item.id[0]!) + '，依据：' + line(item.claim.basis),
      ...item.responses.map(response => '  - ' + who(response.name) + ' ' + STANCE[response.stance] + '：' + line(response.reason)),
    ]) : [empty]), '']
  }
  const unknowns = voices.flatMap(voice => voice.proposal.unknowns.map(item => '- ' + who(voice.name) + '：' + line(item)))
  return [
    '# 讨论记录', '',
    '问题：' + line(discussion.question), '',
    '状态：' + STATUS[discussion.status] + '。开始于 ' + discussion.startedAt + '。', '',
    ...(failures.length ? ['## 缺席', '', ...failures.map(item =>
      '- ' + who(item.name) + ' 在' + (item.phase === 'propose' ? '独立回答' : '互相质疑') + '阶段停止：' + line(item.reason)), ''] : []),
    ...(voices.length > 1 ? [
      ...section('需要你判断的分歧', 'disputed', '没有明确反对的主张。'),
      ...section('共识', 'agreed', '没有得到全体同意的主张。'),
      ...section('尚无定论', 'open', '没有。'),
    ] : []),
    '## 各方结论', '',
    ...(voices.length ? voices.flatMap(voice => [
      '- ' + who(voice.name) + '：' + line(voice.critique?.position ?? voice.proposal.position),
      ...(voice.critique?.changed ? ['  - 讨论后改变了结论，原先是：' + line(voice.proposal.position)] : []),
    ]) : ['没有收到回答。']), '',
    ...(unknowns.length ? ['## 会改变结论的未知信息', '', ...unknowns, ''] : []),
    '共识只表示参与者意见一致，不代表已被验证。', '',
  ].join('\n')
}

// Participant text stays on its own line, so it cannot forge headings or list items.
function line(value: string) {
  return value.replace(/\s+/g, ' ').trim()
}

async function replace(path: string, body: string) {
  await writeFile(path + '.tmp', body, { mode: 0o600 })
  await rename(path + '.tmp', path)
}
