import { createHash } from 'node:crypto'
import { identityClues, outcomes } from './core/discussion.ts'
import { IDENTITY_TERMS, type Discussion } from './discuss.ts'

// Compares one agent alone with the full discussion on the same run. The first round is
// already the single agent's independent answer, so the comparison costs no extra calls.
// Scoring is blind: the sheet hides who found what and what the others thought of it.
// A review whose findings name their author cannot be scored blind, so it gets no sheet.

// Letters of the seats whose findings, as the sheet would show them, carry an identity clue.
// Computed from the record each time, so older records are screened the same way.
export function exposed(discussion: Discussion): string[] {
  const names = [...discussion.seats.map(seat => seat.participant), ...IDENTITY_TERMS]
  return discussion.seats.filter(seat => seat.proposal?.claims.some(claim =>
    identityClues(claim.text + '\n' + claim.basis, names, discussion.question).length > 0)).map(seat => seat.name)
}

interface Finding {
  readonly key: string
  readonly text: string
  readonly basis: string
  readonly author: string
  readonly status: 'agreed' | 'disputed' | 'open'
}

function findings(discussion: Discussion): Finding[] {
  if (discussion.status !== 'complete' || discussion.kind !== 'review') throw new Error('Need a complete review')
  const voices = discussion.seats.map(({ name, proposal, critique }) => ({ name, proposal: proposal!, critique: critique! }))
  const authors = new Map(discussion.seats.map(seat => [seat.name, seat.participant]))
  return outcomes(voices).map(({ id, claim, status }) => {
    // Sorting by this key mixes the authors, and the same record always gives the same sheet.
    const key = createHash('sha256').update(discussion.id + '/' + id).digest('hex').slice(0, 6)
    return { key, text: claim.text, basis: claim.basis, author: authors.get(id[0]!)!, status }
  }).sort((a, b) => a.key < b.key ? -1 : 1)
}

export function blindSheet(discussion: Discussion): string {
  if (exposed(discussion).length) throw new Error('Not a valid blind sample: findings carry identity clues')
  const line = (value: string) => value.replace(/\s+/g, ' ').trim()
  return [
    '# 盲评打分表', '',
    '每条填一个判定：写同一个编号（如 P1）表示指向同一个真实问题；`x` 表示不成立；`-` 表示成立但不值得改。', '',
    ...findings(discussion).flatMap(item => ['- [' + item.key + '] 判定：', '  - 问题：' + line(item.text), '  - 依据：' + line(item.basis)]),
    '',
  ].join('\n')
}

// Marks by finding key: 'x' wrong, '-' correct but not worth changing, otherwise the ID of
// the real problem. Findings that share an ID count as one problem.
export function readMarks(sheet: string): Map<string, string> {
  const marks = new Map<string, string>()
  for (const match of sheet.matchAll(/^- \[([0-9a-f]{6})\] 判定：[ \t]*(\S*)[ \t]*$/gm)) {
    if (!match[2]) throw new Error('Finding not marked: ' + match[1])
    if (marks.has(match[1]!)) throw new Error('Finding marked twice: ' + match[1])
    marks.set(match[1]!, match[2])
  }
  return marks
}

export interface Score {
  // Distinct real problems found.
  readonly problems: readonly string[]
  readonly wrong: number
  readonly minor: number
  // Findings the user has to read.
  readonly shown: number
}

export interface Comparison {
  readonly single: Readonly<Record<string, Score>>
  readonly bridge: Score
  // Only what every participant agreed on: could it be acted on without reading the rest?
  readonly agreed: Score
  // False when the findings carry identity clues: the marks were not given blind and must
  // not count as a blind sample. Only sheets made before this screen can get here.
  readonly blind: boolean
}

export function compare(discussion: Discussion, marks: ReadonlyMap<string, string>): Comparison {
  const all = findings(discussion)
  if (marks.size !== all.length || all.some(item => !marks.has(item.key))) throw new Error('Marks do not match this discussion')
  const score = (items: readonly Finding[]): Score => {
    const values = items.map(item => marks.get(item.key)!)
    return {
      problems: [...new Set(values.filter(value => value !== 'x' && value !== '-'))].sort(),
      wrong: values.filter(value => value === 'x').length,
      minor: values.filter(value => value === '-').length,
      shown: items.length,
    }
  }
  return {
    single: Object.fromEntries(discussion.seats.map(seat => [seat.participant, score(all.filter(item => item.author === seat.participant))])),
    bridge: score(all),
    agreed: score(all.filter(item => item.status === 'agreed')),
    blind: exposed(discussion).length === 0,
  }
}
