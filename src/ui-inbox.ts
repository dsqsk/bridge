import type { CommandResult } from './ledger.ts'
import type { Runtime } from './runtime.ts'

// Questions of the engine's goals that wait for the user, and the one way to answer them. The page
// and the terminal both go through here, so both show the same version and the same options and pass
// on only a choice that names exactly one of them. The ledger stays the judge: it refuses an answer to
// an old version, records a repeated one once and keeps a conflicting one out. Nothing here changes an
// authorization: an answer is a choice among the options of one question, never a new permission.

export type Desk = Pick<Runtime, 'brief' | 'command'>

export interface Pending {
  readonly goalId: string
  readonly goalRevision: number
  readonly statement: string
  readonly questionId: string
  readonly version: number
  readonly text: string
  readonly options: readonly { readonly id: string, readonly text: string }[]
  // What is being answered, as one string: goal, revision, question and version.
  readonly key: string
  // The goal does not go on until this is answered.
  readonly holds: boolean
}

export type Answered =
  | { readonly r: 'accepted', readonly decisionId?: string, readonly work: number }
  // The same answer was already recorded. Nothing new happens.
  | { readonly r: 'duplicate', readonly decisionId?: string }
  | { readonly r: 'refused', readonly reason: string, readonly message: string, readonly current?: Pending }

// goal@revision/question@version, each id percent-encoded so that an @, / or % in an id cannot shift a part
// into another. Simple ids read as they are. One key names one question, and parseKey gives it back.
export const keyOf = (goalId: string, goalRevision: number, questionId: string, version: number) =>
  encodeURIComponent(goalId) + '@' + goalRevision + '/' + encodeURIComponent(questionId) + '@' + version

export interface Key {
  readonly goalId: string
  readonly goalRevision: number
  readonly questionId: string
  readonly version: number
}

// Undefined for anything keyOf does not write exactly, such as a key of an older form whose ids held @ or /.
export function parseKey(key: string): Key | undefined {
  const parts = /^([^@/]+)@([1-9]\d{0,14})\/([^@/]+)@([1-9]\d{0,14})$/.exec(key)
  if (!parts) return undefined
  let goalId: string
  let questionId: string
  try {
    goalId = decodeURIComponent(parts[1]!)
    questionId = decodeURIComponent(parts[3]!)
  } catch {
    return undefined
  }
  const parsed = { goalId, goalRevision: Number(parts[2]), questionId, version: Number(parts[4]) }
  return keyOf(parsed.goalId, parsed.goalRevision, parsed.questionId, parsed.version) === key ? parsed : undefined
}

// Only questions with options: facts are for checks, and confirming an acceptance is not done here.
export async function pending(desk: Desk, goalId?: string): Promise<Pending[]> {
  const { goals } = await desk.brief(goalId)
  return goals.filter(goal => goal.status === 'active').flatMap(goal => goal.questions
    .filter(question => Object.keys(question.options).length > 0)
    .map(({ ref, text, options }): Pending => ({
      goalId: goal.goalId, goalRevision: goal.goalRevision, statement: goal.statement, questionId: ref.questionId, version: ref.version,
      text, options: Object.entries(options).map(([id, wording]) => ({ id, text: wording })),
      key: keyOf(goal.goalId, goal.goalRevision, ref.questionId, ref.version),
      holds: goal.hold?.questions.some(item => item.ref.questionId === ref.questionId) ?? false,
    })))
}

// The same lines whoever reads them, so a terminal shows what the page shows.
export function pendingText(items: readonly Pending[]): string {
  if (!items.length) return '没有等你回答的问题。\n'
  return items.flatMap(item => [
    '[' + item.key + '] ' + line(item.text) + (item.holds ? '（目标在等这个答复）' : ''),
    ...item.options.map(option => '  - ' + option.id + '：' + line(option.text)),
  ]).join('\n') + '\n'
}

const ANSWER_ID = /^[A-Za-z0-9_-]{8,64}$/
const TEXT = 200

const MESSAGES: Readonly<Record<string, string>> = {
  invalid: '答复不完整：要写明目标、版本、问题、所选的一项和答复编号',
  not_an_option: '只能选列出的一项。其他想法请另提问题，不能代替这个问题的选项',
  stale_version: '问题或目标在你看过之后有了新版本，请按新版本重新选择',
  stale_event: '问题或目标在你看过之后有了新版本，请按新版本重新选择',
  conflicting_duplicate: '同一个答复编号已经登记过不同的内容，这次没有登记',
  already_closed: '这个问题已经有了答复。要改口，先重新打开它',
  withdrawn: '这个问题已经撤回',
  goal_cancelled: '目标已经取消',
  unknown_goal: '没有这个目标',
  unknown_user: '不认识这个用户',
}

// Passes one answer on as the user gave it. Anything that cannot be bound to exactly one option of the
// question at the version shown is refused here and never reaches the ledger.
export async function answer(desk: Desk, userId: string, value: unknown): Promise<Answered> {
  const given = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const { goalId, goalRevision, questionId, version, choice, answerId } = given
  if (!text(goalId) || !text(questionId) || !count(goalRevision) || !count(version) || !text(choice)
    || typeof answerId !== 'string' || !ANSWER_ID.test(answerId)) return refused('invalid')
  const now = (await pending(desk, goalId).catch(() => [])).find(item => item.goalId === goalId && item.questionId === questionId)
  // Shown and current agree: the choice must be one of the options, letter for letter.
  if (now && now.goalRevision === goalRevision && now.version === version && !now.options.some(option => option.id === choice)) {
    return refused('not_an_option', now)
  }
  // Otherwise the ledger decides: a repeat of a recorded answer, an old version or a closed question.
  const result: CommandResult = desk.command(userId, 'answer:' + answerId, {
    kind: 'answer', goalId, goalRevision, target: { questionId, version }, act: { choose: choice },
  })
  if (result.r === 'accepted') {
    return { r: 'accepted', ...(result.outcome.decisionId === undefined ? {} : { decisionId: result.outcome.decisionId }), work: result.outcome.intents.length }
  }
  if (result.r === 'duplicate') return { r: 'duplicate', ...(result.outcome.decisionId === undefined ? {} : { decisionId: result.outcome.decisionId }) }
  if (result.r !== 'rejected') throw new Error('Unexpected result of an answer')
  const after = (await pending(desk, goalId).catch(() => [])).find(item => item.questionId === questionId)
  return refused(result.reason, after)
}

function refused(reason: string, current?: Pending): Answered {
  return { r: 'refused', reason, message: MESSAGES[reason] ?? '没有登记（' + reason + '）', ...(current ? { current } : {}) }
}

const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= TEXT
const count = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1
const line = (value: string) => value.replace(/\s+/g, ' ').trim()
