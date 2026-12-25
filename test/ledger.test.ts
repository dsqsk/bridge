import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { QuestionRef, QuestionSpec } from '../src/core/goal.ts'
import { cancel, escalate, open } from '../src/core/review.ts'
import {
  DISPUTED, FAILED, Ledger, type Ask, type CheckRecord, type Claim, type Command, type CommandResult, type CriterionInput, type Ended, type LedgerOptions, type Outcome,
  type Proposal, type Registry, type RunReport, type RunResult, type Stop, type View,
} from '../src/ledger.ts'
import { openDatabase, Store, type Database } from '../src/store.ts'

// Case numbers are those of section 8 in docs/reviews/B11-claude-r4.md.

const GOAL = 'g'
const EXPORT = { questionId: 'q-acc-export', version: 1 }
const FORMAT = { questionId: 'format', version: 1 }

const registry: Registry = {
  users: ['kun', 'ann'],
  executors: [
    { id: 'author', principal: 'model:a' },
    { id: 'author-2', principal: 'model:b' },
    { id: 'probe', principal: 'tool:probe', checks: ['header', 'rows', 'speed', 'exists'], detached: ['header', 'rows', 'speed', 'exists'] },
    { id: 'probe-2', principal: 'tool:probe-2', checks: ['header', 'rows', 'speed', 'exists'], detached: ['header', 'rows', 'speed', 'exists'] },
    { id: 'author-alias', principal: 'model:a' },
    { id: 'critic', principal: 'model:c' },
    { id: 'helper', principal: 'model:h' },
  ],
}

const criterion = (over: Partial<CriterionInput> = {}): CriterionInput => ({
  criterionId: 'export', version: 1, required: true, requiredChecks: ['header', 'rows'], confirmation: 'objective',
  text: '空表导出含表头', ...over,
})
const spec = (over: Partial<QuestionSpec> & { readonly questionId: string }): QuestionSpec => ({
  kind: 'tradeoff', impact: 'none', scope: 'goal', dependsOn: [], expectedChecks: [], usesStatement: false, usesSnapshot: false,
  ...over,
})
const fact = (questionId: string, expectedChecks: readonly string[]) => spec({ questionId, kind: 'fact', expectedChecks })

type Body<K extends Command['kind']> = Omit<Extract<Command, { readonly kind: K }>, 'kind' | 'goalId'>
const create = (over: Partial<Body<'create'>> = {}): Command => ({
  kind: 'create', goalId: GOAL, statement: '修复导出', criteria: [criterion()], measurement: { start: 'cold' },
  limits: { runs: 10, reserve: { review: 1, acceptance: 1 }, reopen: 2, revisions: 2, branches: 5 },
  authority: { version: 1, holds: [], perms: [] }, baseline: 'base', ...over,
})
const register = (goalRevision: number, body: QuestionSpec, over: Partial<Body<'register'>> = {}): Command => ({
  kind: 'register', goalId: GOAL, goalRevision, spec: body, expectedVersion: null, text: '问题 ' + body.questionId,
  options: Object.fromEntries((body.options ?? []).map(id => [id, '选项 ' + id])), ...over,
})
const format = (goalRevision = 1, over: Partial<Body<'register'>> = {}) =>
  register(goalRevision, spec({ questionId: 'format', options: ['csv', 'xlsx'] }), over)
const answer = (choose: string, target: QuestionRef = FORMAT, goalRevision = 1): Command =>
  ({ kind: 'answer', goalId: GOAL, goalRevision, target, act: { choose } })
const revise = (goalRevision: number, over: Partial<Body<'revise'>> = {}): Command =>
  ({ kind: 'revise', goalId: GOAL, goalRevision, statement: '修复导出', criteria: [criterion()], ...over })
const work = (over: Partial<Proposal> = {}): Proposal => ({
  purpose: 'work', executor: 'author', access: 'write', root: EXPORT, branch: { id: 'main', sourceSnapshotId: 'base' },
  operation: '实现导出', ...over,
})
const check = (root: QuestionRef, checks: readonly string[], over: Partial<Proposal> = {}): Proposal => ({
  purpose: 'check', executor: 'probe', access: 'none', root, branch: { id: 'b-' + root.questionId, sourceSnapshotId: 'base' },
  checks, ...over,
})

interface Bench {
  readonly path: string
  readonly db: Database
  readonly ledger: Ledger
  // Proposals returned by the next calls of `next`; empty when used up.
  readonly plan: (readonly Proposal[])[]
  readonly views: View[]
  send(command: Command, id?: string, user?: string): CommandResult
  ok(command: Command, id?: string): Outcome
  reopen(): Bench
}

let ids = 0
function bench(t: test.TestContext, over: Partial<LedgerOptions> = {}, dir?: string): Bench {
  const base = dir ?? mkdtempSync(join(tmpdir(), 'bridge-b11-'))
  if (dir === undefined) {
    t.after(() => rmSync(base, { recursive: true, force: true }))
    mkdirSync(join(base, 'workspace'))
  }
  const path = join(base, 'bridge.db')
  const db = openDatabase(path)
  t.after(() => { if (db.sql.isOpen) db.close() })
  const plan: (readonly Proposal[])[] = []
  const views: View[] = []
  const options: LedgerOptions = {
    workspace: join(base, 'workspace'), registry, policyVersion: 'p1', now: () => 1000,
    next: view => { views.push(view); return plan.shift() ?? [] }, ...over,
  }
  const ledger = new Ledger(db, options)
  const send = (command: Command, id = 'auto-' + ++ids, user = 'kun') => ledger.command(user, id, command)
  return {
    path, db, ledger, plan, views, send,
    ok(command, id) {
      const result = send(command, id)
      if (result.r !== 'accepted') assert.fail(JSON.stringify(result))
      return result.outcome
    },
    reopen() {
      db.close()
      return bench(t, over, base)
    },
  }
}
// A bench with a goal and an open question about the format.
function started(t: test.TestContext, over: Partial<LedgerOptions> = {}): Bench {
  const b = bench(t, over)
  b.ok(create())
  b.ok(format())
  return b
}

const tables = (sql: DatabaseSync) => sql.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
  ORDER BY name`).all().map(row => String(row['name']))
const dump = ({ sql }: Database) =>
  JSON.stringify(tables(sql).map(name => [name, sql.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]))
const count = ({ sql }: Database, table: string) => Number(sql.prepare(`SELECT count(*) AS n FROM ${table}`).get()!['n'])
const rejected = (result: CommandResult, reason: string) => {
  if (result.r !== 'rejected') assert.fail(JSON.stringify(result))
  assert.equal(result.reason, reason)
  return result
}
const refusals = (outcome: Outcome) => outcome.refused.map(item => item.reason)
const statuses = (b: Bench) => b.ledger.intents(GOAL).map(item => item.status)

// The same database, except that its nth write fails before it reaches SQLite.
function failing(db: Database, nth: number, onWrite: () => void = () => undefined): { readonly db: Database, readonly writes: () => number } {
  let writes = 0
  const sql = new Proxy(db.sql, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown
      if (key !== 'prepare') return typeof value === 'function' ? value.bind(target) as unknown : value
      return (text: string) => {
        const statement = target.prepare(text)
        if (/^\s*(SELECT|PRAGMA)/i.test(text)) return statement
        return new Proxy(statement, {
          get(inner, name) {
            const member = Reflect.get(inner, name, inner) as unknown
            if (typeof member !== 'function') return member
            return (...args: unknown[]) => {
              onWrite()
              if (++writes === nth) throw new Error('injected failure')
              return member.apply(inner, args) as unknown
            }
          },
        })
      }
    },
  })
  return { db: { path: db.path, sql, tx: body => db.tx(body), atomic: body => db.atomic(body), close: () => db.close() }, writes: () => writes }
}

// ---------- Answers ----------

for (const [name, prepare, command, plan, writes] of [
  ['an answer that opens a branch and registers work', () => undefined, answer('csv'), [work()], 8],
  ['a revision that makes registered work stale', (b: Bench) => { b.plan.push([work()]); b.ok(answer('csv')) },
    revise(1), [work({ root: { ...EXPORT, version: 2 } })], 7],
] as const) {
  test('L1 ' + name + ' leaves nothing behind when any single write fails', t => {
    const b = started(t)
    prepare(b)
    const before = dump(b.db)
    let nth = 1
    for (; ; nth++) {
      const faulty = failing(b.db, nth)
      const ledger = new Ledger(faulty.db, {
        workspace: join(b.path, '..', 'workspace'), registry, policyVersion: 'p1', next: () => plan, now: () => 1000,
      })
      let result: CommandResult
      try {
        result = ledger.command('kun', 'x', command)
      } catch (error) {
        assert.match(String(error), /injected failure/)
        assert.equal(dump(b.db), before, 'after failed write ' + nth)
        continue
      }
      assert.equal(result.r, 'accepted', 'the same command goes through afterwards')
      break
    }
    assert.ok(nth > writes, `only ${nth - 1} write points were covered`)
    assert.notEqual(dump(b.db), before)
    assert.deepEqual(b.ledger.verify(GOAL), [])
  })
}

test('L1 a failing or asynchronous next rolls the answer back', t => {
  for (const next of [() => { throw new Error('policy bug') }, (async () => []) as unknown as LedgerOptions['next']]) {
    const b = started(t)
    const before = dump(b.db)
    const ledger = new Ledger(b.db, { workspace: join(b.path, '..', 'workspace'), registry, policyVersion: 'p1', next })
    assert.throws(() => ledger.command('kun', 'x', answer('csv')), /policy bug|must return an array/)
    assert.equal(dump(b.db), before)
  }
})

test('L2 an answer repeated after a restart returns the first result and writes nothing', t => {
  const b = started(t)
  b.plan.push([work()])
  const first = b.ok(answer('csv'), 'a1')
  assert.equal(first.intents.length, 1)
  const before = dump(b.db)

  const again = b.reopen()
  again.plan.push([work({ operation: '另一份工作' })])
  assert.deepEqual(again.send(answer('csv'), 'a1'), { r: 'duplicate', outcome: first })
  assert.equal(dump(again.db), before)
  assert.equal(again.views.length, 0, 'the policy is not asked again')
  assert.deepEqual(again.ledger.decisions(GOAL).filter(item => item.kind === 'answer').length, 1)
  assert.deepEqual(statuses(again), ['open'])
})

test('L3 the same id with other content is quarantined once; a second click points to the decision', t => {
  const b = started(t)
  const first = b.ok(answer('csv'), 'a1')
  const goal = b.ledger.goal(GOAL)
  for (let i = 0; i < 2; i++) rejected(b.send(answer('xlsx'), 'a1'), 'conflicting_duplicate')
  rejected(b.send(answer('csv'), 'a1', 'ann'), 'conflicting_duplicate')
  assert.deepEqual(b.ledger.quarantined(GOAL).map(item => [item.eventId, item.reason]),
    [['cmd:a1', 'conflicting_duplicate'], ['cmd:a1', 'conflicting_duplicate']], 'one row for each different content')
  assert.deepEqual(b.ledger.goal(GOAL), goal)

  const before = dump(b.db)
  for (const choice of ['csv', 'xlsx']) {
    assert.equal(rejected(b.send(answer(choice)), 'already_closed').decisionId, first.decisionId)
  }
  assert.equal(dump(b.db), before)
})

test('L5 an answer without possible work records what it waits for', t => {
  const b = started(t)
  const idle = b.ok(answer('csv'))
  assert.deepEqual([idle.intents, idle.refused], [[], []])
  const wait = b.ledger.decisions(GOAL).find(item => item.id === idle.waitId)
  assert.equal(wait?.kind, 'wait')
  assert.deepEqual((wait!.body as { gaps: { missing: string }[] }).gaps.map(gap => gap.missing), ['candidate_snapshot'])

  b.plan.push([work({ executor: 'nobody' }), work({ root: { ...EXPORT, version: 7 } })])
  const refused = b.ok(register(1, spec({ questionId: 'other', options: ['x', 'y'] })))
  assert.deepEqual(refusals(refused), ['executor_unregistered', 'stale_version'])
  const body = b.ledger.decisions(GOAL).find(item => item.id === refused.waitId)!.body as { refused: { reason: string }[] }
  assert.deepEqual(body.refused.map(item => item.reason), ['executor_unregistered', 'stale_version'])

  b.plan.push([work()])
  const registered = b.ok(answer('x', { questionId: 'other', version: 1 }))
  assert.equal(registered.waitId, undefined)
  assert.equal(registered.intents.length, 1)
})

test('an answer after a reopen supersedes the earlier decision, and reopening is limited', t => {
  const b = started(t)
  const first = b.ok(answer('csv'))
  const reopen = (version: number): Command =>
    ({ kind: 'reopen', goalId: GOAL, goalRevision: 1, target: { ...FORMAT, version } })
  b.ok(reopen(1))
  const second = b.ok(answer('xlsx', { ...FORMAT, version: 2 }))
  assert.equal(b.ledger.decisions(GOAL).find(item => item.id === second.decisionId)?.supersedes, first.decisionId)
  b.ok(reopen(2))
  rejected(b.send(reopen(3)), 'limit_reached')
  b.ok({
    kind: 'limits', goalId: GOAL, goalRevision: 1,
    limits: { runs: 10, reserve: { review: 1, acceptance: 1 }, reopen: 3, revisions: 2, branches: 5 },
  })
  b.ok(reopen(3))
})

test('an answer to an acceptance question comes only from the designated user', t => {
  const b = bench(t)
  b.ok(create({ criteria: [criterion({ requiredChecks: [], confirmation: { subjectiveBy: 'user:ann' } })] }))
  const confirm: Command = { kind: 'answer', goalId: GOAL, goalRevision: 1, target: EXPORT, act: { confirm: true } }
  rejected(b.send(confirm), 'not_designated')
  rejected(b.send(confirm, 'c1', 'ann'), 'snapshot_absent')
})

test('an answer that contains no choice is refused, not read as a no', t => {
  const b = started(t)
  const before = dump(b.db)
  for (const act of [undefined, {}, { confirm: undefined }, { confirm: 'yes' }, { choose: 1 }]) {
    for (const target of [FORMAT, EXPORT]) {
      rejected(b.send({ ...answer('csv', target), act } as unknown as Command), 'invalid_command')
    }
  }
  assert.equal(dump(b.db), before)
})

test('cancelling is final: open work is voided, later commands refused, accepted answers still answered', t => {
  const b = started(t)
  b.plan.push([work()])
  const first = b.ok(answer('csv'), 'a1')
  const asked = b.views.length
  b.ok({ kind: 'cancel', goalId: GOAL, reason: '不再需要' }, 'stop')
  assert.equal(b.ledger.goal(GOAL)?.status, 'cancelled')
  assert.deepEqual(statuses(b), ['void'])
  assert.equal(b.views.length, asked, 'nothing is planned for a cancelled goal')
  const before = dump(b.db)
  rejected(b.send(revise(1)), 'goal_cancelled')
  rejected(b.send({ kind: 'cancel', goalId: GOAL, reason: '再次' }), 'goal_cancelled')
  assert.deepEqual(b.send(answer('csv'), 'a1'), { r: 'duplicate', outcome: first })
  assert.equal(dump(b.db), before)
})

test('revoking a permission makes dependent work stale; granting it again allows the same work', t => {
  const b = bench(t)
  const grant = (version: number, state: 'granted' | 'revoked'): Command =>
    ({ kind: 'authority', goalId: GOAL, authority: { version, holds: [], perms: [{ permission: 'replica', state }] } })
  b.ok(create({ authority: { version: 1, holds: [], perms: [{ permission: 'replica', state: 'granted' }] } }))
  b.ok(register(1, spec({ questionId: 'access', kind: 'authorization', permission: 'replica' })))
  const proposal = work({ requires: [{ questionId: 'access', version: 1 }] })
  b.plan.push([proposal, work({ operation: '无关' })])
  b.ok(format())
  b.ok(grant(2, 'revoked'))
  assert.deepEqual(statuses(b), ['stale', 'open'])

  b.plan.push([proposal])
  assert.equal(b.ok(grant(3, 'granted')).intents.length, 1)
  assert.deepEqual(statuses(b), ['stale', 'open', 'open'])
  const perms = b.ledger.goal(GOAL)!.state.authority.perms
  assert.deepEqual(perms, [{ permission: 'replica', state: 'granted', by: 'user:kun', since: 3 }])

  rejected(b.send({ kind: 'authority', goalId: GOAL, authority: { version: 4, holds: [], perms: [] } }), 'permission_omitted')
  rejected(b.send(grant(3, 'revoked')), 'stale_event')
  b.ok({ kind: 'authority', goalId: GOAL, authority: { version: 4, holds: ['replica'], perms: [{ permission: 'replica', state: 'granted' }] } })
  assert.equal(b.ledger.goal(GOAL)!.state.authority.perms[0]?.since, 3, 'a hold is not a new grant')
  assert.deepEqual(statuses(b), ['stale', 'open', 'open'])
})

test('work proposed again by the very command that made it stale is registered anew', t => {
  const b = bench(t)
  const authority = (version: number, state: 'granted' | 'revoked') => ({ version, holds: [], perms: [{ permission: 'replica', state }] })
  b.ok(create({ authority: authority(1, 'granted') }))
  b.ok(register(1, spec({ questionId: 'access', kind: 'authorization', permission: 'replica' })))
  const proposal = work({ requires: [{ questionId: 'access', version: 1 }] })
  b.plan.push([proposal], [proposal])
  const [old] = b.ok(format()).intents
  const outcome = b.ok({ kind: 'authority', goalId: GOAL, authority: authority(2, 'revoked') })
  assert.deepEqual([outcome.stale, outcome.refused, outcome.intents.length], [[old], [], 1])
  assert.deepEqual(statuses(b), ['stale', 'open'])
})

test('work tied to a cancelled ticket is refused, and goes stale when the ticket is cancelled later', t => {
  const b = started(t)
  const store = new Store(b.db)
  const { ticket } = store.create(open({
    id: 't', goal: '修复导出', criteria: ['含表头'], author: 'author', reviewer: 'author-2', maxRevisions: 1,
  }))
  b.plan.push([work({ ticketId: 't' }), work({ ticketId: 'missing', operation: '另一项' })])
  assert.deepEqual(refusals(b.ok(answer('csv'))), ['ticket_unknown'])
  store.update('t', 1, cancel(ticket, 'user'))
  b.plan.push([work({ ticketId: 't' })])
  assert.deepEqual(refusals(b.ok(register(1, fact('f', ['exists'])))), ['ticket_cancelled'])
  assert.deepEqual(statuses(b), ['stale'])
})

// ---------- Branches ----------

test('L17 a branch must be bound again after a revision, also as a parent', t => {
  const b = started(t)
  b.plan.push([work()])
  b.ok(answer('csv'))
  const root = { ...EXPORT, version: 2 }
  const onMain = work({ root, branch: { id: 'main' } })
  const child = work({ root, branch: { id: 'child', parents: ['main'], sourceSnapshotId: 'base' }, operation: '子分支' })
  b.plan.push([onMain, child, work({ root, branch: { id: 'lost', parents: ['nowhere'], sourceSnapshotId: 'base' } })])
  assert.deepEqual(refusals(b.ok(revise(1))), ['branch_unbound', 'parent_unbound', 'parent_unbound'])
  assert.deepEqual(b.ledger.branches(GOAL).map(item => item.id), ['main'], 'a refused proposal opens no branch')

  b.plan.push([onMain, child])
  const bound = b.ok({ kind: 'bind', goalId: GOAL, goalRevision: 2, target: root, branchId: 'main', sourceSnapshotId: 'base' })
  assert.equal(bound.intents.length, 2)
  assert.deepEqual(b.ledger.branches(GOAL).map(item => [item.id, item.parents, item.bindings.length]),
    [['main', [], 2], ['child', ['main'], 1]])
})

test('L17 branches stay inside their goal, their question, known snapshots and the limit', t => {
  const b = started(t)
  b.ok({ ...create({ limits: { runs: 5, reserve: { review: 0, acceptance: 0 }, reopen: 0, revisions: 0, branches: 1 } }), goalId: 'h' } as Command)
  const branch = (goalId: string, branchId: string, over: Partial<Body<'branch'>> = {}): Command =>
    ({ kind: 'branch', goalId, goalRevision: 1, target: EXPORT, branchId, parents: [], sourceSnapshotId: 'base', ...over })
  b.ok(branch(GOAL, 'main'))
  rejected(b.send(branch('h', 'x', { parents: ['main'] })), 'parent_unbound')
  rejected(b.send(branch('h', 'main')), 'branch_exists')
  rejected(b.send(branch('h', 'x', { sourceSnapshotId: 'other' })), 'snapshot_unknown')
  b.ok(branch('h', 'x'))
  rejected(b.send(branch('h', 'y')), 'branch_limit')
  b.plan.push([
    work({ root: FORMAT, branch: { id: 'main' } }), work({ branch: { id: 'main', sourceSnapshotId: 'other' } }),
    work({ branch: { id: 'x' } }),
  ])
  assert.deepEqual(refusals(b.ok(answer('csv'))), ['branch_mismatch', 'branch_mismatch', 'branch_mismatch'])
})

test('L13 only a revision that keeps a criterion lets later versions carry its observations', t => {
  const b = started(t)
  const other = criterion({ criterionId: 'docs', text: '有说明' })
  const carried = () => b.db.sql.prepare('SELECT question_id, version FROM carried_versions ORDER BY question_id, version').all()
    .map(row => [row['question_id'], row['version']])
  b.ok(revise(1, { criteria: [criterion({ version: 2, requiredChecks: ['speed'] }), other] }))
  assert.deepEqual(carried(), [['q-acc-export', 2]], 'a new criterion has nothing to carry')
  b.ok({ kind: 'measurement', goalId: GOAL, goalRevision: 2, measurement: { start: 'warm' } })
  b.ok({ kind: 'reopen', goalId: GOAL, goalRevision: 2, target: { questionId: 'q-acc-docs', version: 2 } })
  b.ok(revise(2, { criteria: [criterion({ version: 2, requiredChecks: ['speed'] })] }))
  b.ok(revise(3, { criteria: [criterion({ version: 2, requiredChecks: ['speed'] }), { ...other, version: 2 }] }))
  assert.deepEqual(carried(), [['q-acc-export', 2], ['q-acc-export', 4], ['q-acc-export', 5]], 'removed and added again is not kept')
})

// ---------- Replay ----------

test('L18 replaying the events rebuilds every column of the goal and notices any change', t => {
  const b = started(t)
  const rebuilt = () => assert.deepEqual(b.ledger.verify(GOAL), [])
  rebuilt()
  b.ok(answer('csv'))
  b.ok({ kind: 'measurement', goalId: GOAL, goalRevision: 1, measurement: { start: 'warm' } })
  b.ok(revise(1, { statement: '修复导出并提速', criteria: [criterion({ version: 2, requiredChecks: ['speed'] })] }))
  b.ok({
    kind: 'rules', goalId: GOAL, goalRevision: 2, version: 1,
    rules: [{ ruleId: 'r', version: 1, questionId: 'format', questionVersion: 1, approvedOptionId: 'csv' }],
  })
  b.ok({ kind: 'limits', goalId: GOAL, goalRevision: 2, limits: { runs: 20, reserve: { review: 2, acceptance: 2 }, reopen: 1, revisions: 1, branches: 1 } })
  b.ok({ kind: 'authority', goalId: GOAL, authority: { version: 2, holds: ['net'], perms: [{ permission: 'net', state: 'granted' }] } })
  b.ok({ kind: 'reopen', goalId: GOAL, goalRevision: 2, target: FORMAT })
  b.ok({ kind: 'withdraw', goalId: GOAL, goalRevision: 2, target: { ...FORMAT, version: 2 } })
  rebuilt()
  b.ok({ kind: 'cancel', goalId: GOAL, reason: '不再需要' })
  rebuilt()
  assert.equal(b.ledger.goal(GOAL)?.version, b.ledger.events(GOAL).length)

  for (const [column, value] of Object.entries({
    version: 99, status: 'active', statement: 'x', measurement: '{}', limits: '{}', policy_version: 'x', body: '{}',
  })) {
    const original = b.db.sql.prepare(`SELECT ${column} AS value FROM goals WHERE id = ?`).get(GOAL)!['value']!
    b.db.sql.prepare(`UPDATE goals SET ${column} = ? WHERE id = ?`).run(value, GOAL)
    assert.deepEqual(b.ledger.verify(GOAL), [column])
    b.db.sql.prepare(`UPDATE goals SET ${column} = ? WHERE id = ?`).run(original, GOAL)
  }
  rebuilt()
})

// ---------- Trusted entry ----------

test('L19 only registered users act, and nobody else can look like one', t => {
  const b = started(t)
  const before = dump(b.db)
  rejected(b.send(answer('csv'), 'a1', 'eve'), 'unknown_user')
  rejected(b.send(answer('csv'), 'a1', 'user:kun'), 'unknown_user')
  rejected(b.send({ kind: 'limits', goalId: GOAL, goalRevision: 1, limits: WIDE }, 's', 'eve'), 'unknown_user')
  assert.equal(dump(b.db), before)

  const forged = { ...answer('csv'), userId: 'ann', approved: true, by: 'user:ann' } as unknown as Command
  const outcome = b.ok(forged)
  assert.equal(b.ledger.decisions(GOAL).find(item => item.id === outcome.decisionId)?.principal, 'user:kun')
  const finding = b.ledger.goal(GOAL)!.state.questions.find(item => item.ref.questionId === 'format')?.finding
  assert.deepEqual(finding?.value, { optionId: 'csv', via: { userId: 'user:kun' } })

  const openWith = (executors: Registry['executors'], users = ['kun']) => () => new Ledger(b.db, {
    workspace: join(b.path, '..', 'workspace'), registry: { users, executors }, policyVersion: 'p1', next: () => [],
  })
  assert.throws(openWith([{ id: 'x', principal: 'user:kun' }]), /must not look like a user/)
  assert.throws(openWith([{ id: 'user:kun', principal: 'model:a' }]), /must not look like a user/)
  assert.throws(openWith([{ id: 'x', principal: 'model:a' }, { id: 'x', principal: 'model:b' }]), /Duplicate/)
  assert.throws(openWith([], ['']), /Empty/)
})

test('L19 forged approvals in rules and permissions are replaced by the user who sent them', t => {
  const b = started(t)
  const rule = { ruleId: 'r', version: 1, questionId: 'format', questionVersion: 1, approvedOptionId: 'csv', approvedBy: 'user:ann' }
  b.ok({ kind: 'rules', goalId: GOAL, goalRevision: 1, version: 1, rules: [rule] } as Command)
  const perm = { permission: 'net', state: 'granted', by: 'user:ann', since: -5 }
  b.ok({ kind: 'authority', goalId: GOAL, authority: { version: 2, holds: [], perms: [perm] } } as unknown as Command)
  const { rules, authority } = b.ledger.goal(GOAL)!.state
  assert.equal(rules.list[0]?.approvedBy, 'user:kun')
  assert.deepEqual(authority.perms, [{ permission: 'net', state: 'granted', by: 'user:kun', since: 2 }])
})

test('L20 a ledger belongs to one workspace, whatever path leads to it', t => {
  const b = started(t)
  const base = join(b.path, '..')
  const options = { registry, policyVersion: 'p1', next: () => [] }
  mkdirSync(join(base, 'elsewhere'))
  symlinkSync(join(base, 'workspace'), join(base, 'link'))
  assert.throws(() => new Ledger(b.db, { ...options, workspace: join(base, 'elsewhere') }), /another workspace/)
  assert.equal(new Ledger(b.db, { ...options, workspace: join(base, 'link') }).goal(GOAL)?.version, 2)
  assert.equal(count(b.db, 'project'), 1)
})

test('L22 the same id belongs to each goal separately and cannot take the id of a run', t => {
  const b = started(t)
  b.ok({ ...create(), goalId: 'h' } as Command, 'same')
  b.ok({ ...format(), goalId: 'h' } as Command, 'q')
  b.ok(answer('csv'), 'same')
  b.ok({ ...answer('xlsx'), goalId: 'h' } as Command, 'run:5')
  assert.deepEqual(b.ledger.events('h').map(item => item.eventId), ['cmd:same', 'cmd:q', 'cmd:run:5'])
  assert.deepEqual(b.ledger.quarantined(GOAL), [])
  rejected(b.send({ ...answer('csv'), goalId: 'none' } as Command), 'unknown_goal')
  rejected(b.send(create()), 'goal_exists')
})

// ---------- Work ----------

test('L28 the same check is registered once, whatever branch, seat or executor it names', t => {
  const b = started(t)
  b.ok(register(1, fact('f', ['exists', 'rows'])))
  b.ok(register(1, fact('h', ['exists', 'rows'])))
  const f = { questionId: 'f', version: 1 }
  const both = ['exists', 'rows']
  b.plan.push([
    check(f, both), check({ questionId: 'h', version: 1 }, both), check(f, both, { branch: { id: 'other', sourceSnapshotId: 'base' } }),
    check(f, both, { seat: '2' }), check(f, both, { executor: 'probe-2' }), check(f, ['rows', 'exists']),
  ])
  const outcome = b.ok(answer('csv'))
  assert.equal(outcome.intents.length, 2, 'the same checks on two questions are two pieces of work')
  assert.deepEqual(outcome.refused.map(item => [item.reason, item.intentId]), Array(4).fill(['covered', outcome.intents[0]]))
  assert.deepEqual(b.ledger.branches(GOAL).map(item => item.id).sort(), ['b-f', 'b-h'])
})

test('L28 a fact is checked as a whole, and a new check list makes the old work stale', t => {
  const b = started(t)
  b.ok(register(1, fact('f', ['exists'])))
  b.plan.push([check({ questionId: 'f', version: 1 }, ['exists'])])
  b.ok(answer('csv'))
  const v2 = { questionId: 'f', version: 2 }
  b.plan.push([check(v2, ['exists']), check(v2, ['rows']), check(v2, ['exists', 'rows', 'speed']), check(v2, ['exists', 'rows'], { branch: { id: 'b-f', sourceSnapshotId: 'base' } })])
  const outcome = b.ok(register(1, fact('f', ['exists', 'rows']), { expectedVersion: 1 }))
  assert.deepEqual(refusals(outcome), ['checks_incomplete', 'checks_incomplete', 'check_not_required'])
  assert.equal(outcome.stale.length, 1)
  assert.deepEqual(statuses(b), ['stale', 'open'])
})

test('L28 other work is the same work until something it depends on changes', t => {
  const b = started(t)
  b.ok(register(1, spec({ questionId: 'unrelated', options: ['x', 'y'] })))
  b.plan.push([work({ requires: [FORMAT] })])
  const first = b.ok(answer('csv')).intents[0]
  b.plan.push([work({ requires: [FORMAT] }), work({ requires: [FORMAT], executor: 'author-2' }), work({ requires: [FORMAT], seat: '2' })])
  const outcome = b.ok(answer('x', { questionId: 'unrelated', version: 1 }))
  assert.deepEqual(outcome.refused.map(item => [item.reason, item.intentId]), [['duplicate_work', first], ['duplicate_work', first]])
  assert.equal(outcome.intents.length, 1, 'another seat is another explorer')
})

test('work that no executor could legitimately do is refused', t => {
  const b = started(t)
  b.ok(register(1, fact('f', ['exists'])))
  const f = { questionId: 'f', version: 1 }
  const cases: readonly (readonly [Proposal, string])[] = [
    [check(f, ['exists'], { executor: 'author' }), 'not_an_adapter'],
    [check(f, ['exists'], { purpose: 'acceptance' }), 'not_an_acceptance_question'],
    [check(EXPORT, ['header', 'rows'], { purpose: 'acceptance' }), 'candidate_required'],
    [check(EXPORT, ['header']), 'candidate_required'],
    [check(FORMAT, ['exists']), 'check_not_required'],
    [check(f, []), 'invalid_proposal'],
    [check(f, ['exists'], { access: 'write' }), 'invalid_proposal'],
    [work({ purpose: 'review' }), 'invalid_proposal'],
    [work({ mode: 'adversarial_review' }), 'invalid_proposal'],
    [work({ operation: ' ' }), 'invalid_proposal'],
    [work({ requires: [{ questionId: 'f', version: 2 }] }), 'stale_version'],
    [work({ candidate: 'snap' }), 'snapshot_mismatch'],
    [work({ materials: ['unknown'] }), 'snapshot_unknown'],
  ]
  b.plan.push(cases.map(([proposal]) => proposal))
  assert.deepEqual(refusals(b.ok(answer('csv'))), cases.map(([, reason]) => reason))
  assert.deepEqual(statuses(b), [])
})

// ---------- Old tickets and goals in one workspace ----------

const oldTask = (id: string, author = 'author') => open({ id, goal: '旧任务', criteria: ['x'], author, reviewer: 'author-2', maxRevisions: 1 })
const insertRun = ({ sql }: Database, intentId: string, access: string) => sql.prepare(`INSERT INTO runs
  (intent_id, goal_id, executor, principal, access, status, owner, authority_version, claimed_at)
  VALUES (?, ?, 'author', 'model:a', ?, 'claimed', 'engine', 1, 1)`).run(intentId, GOAL, access)
const by = { principal: 'user:kun', basis: { process: '已确认结束', ownership: '没有改动', effects: '没有外部操作', calls: 1 } }

test('L30 W3 tickets and goals share one rule for the workspace, in every order', t => {
  // Takes the workspace the given way. Returns whether that was possible.
  const take = (b: Bench, how: string, n: string): boolean => {
    const [who, access] = how.split(' ') as [string, 'read' | 'write' | 'none']
    if (who === 'goal') {
      nudge(b, [work({ access, executor: n === '1' ? 'author' : 'critic', operation: '第 ' + n + ' 份' })])
      return b.ledger.claim('engine') !== undefined
    }
    const store = new Store(b.db)
    store.create(oldTask('t' + n, 'old-author-' + n))
    b.db.sql.prepare('UPDATE assignments SET access = ? WHERE task_id = ?').run(access, 't' + n)
    return store.claim('engine') !== undefined
  }
  for (const first of ['ticket write', 'ticket read', 'goal write', 'goal read']) {
    for (const second of ['ticket write', 'ticket read', 'goal write', 'goal read', 'goal none']) {
      const b = running(t)
      assert.ok(take(b, first, '1'))
      const allowed = second === 'goal none' || (first.endsWith('read') && second.endsWith('read'))
      assert.equal(take(b, second, '2'), allowed, first + ', then ' + second)
      if (second.startsWith('goal')) {
        assert.deepEqual(waits(b), allowed ? [] : ['workspace_busy'])
        if (!allowed && first.startsWith('ticket')) assert.deepEqual(b.ledger.brief(GOAL)!.waiting[0]?.assignments, ['t1/1'])
      }
    }
  }
})

test('L30 an old assignment that is not known to have ended holds the workspace until a user confirms it', t => {
  for (const how of ['unknown', 'cancelled'] as const) {
    const b = running(t)
    const store = new Store(b.db)
    const { ticket } = store.create(oldTask('t'))
    store.claim('engine')
    if (how === 'unknown') store.recoverAndEscalate()
    else store.update('t', 1, cancel(ticket, 'user'))
    // Cancelled before it was claimed, so there is nothing to confirm.
    store.update('v', 1, cancel(store.create(oldTask('v')).ticket, 'user'))
    nudge(b, [work()])
    const [waiting] = b.ledger.brief(GOAL)!.waiting
    assert.deepEqual([waiting?.reason, waiting?.assignments], ['unresolved_run', ['t/1']], how)
    assert.equal(b.ledger.claim('engine'), undefined)
    assert.equal(store.reconcile({ ...by, commandId: 'k', assignmentId: 't/1' }).outcome, 'accepted')
    assert.ok(b.ledger.claim('engine'))
  }
})

test('L30 the database refuses overlapping work even without the ledger', t => {
  const b = running(t)
  const store = new Store(b.db)
  store.create(oldTask('t'))
  const [intent] = nudge(b, [work()]).intents
  store.claim('engine')
  assert.throws(() => insertRun(b.db, intent!, 'write'), /workspace busy/)
  store.fail('t/1', 'stopped')
  insertRun(b.db, intent!, 'write')
  store.create(oldTask('u'))
  b.db.sql.exec(`UPDATE assignments SET status = 'claimed', claimed_at = 1 WHERE id = 'u/1'`)
  assert.equal(store.assignment('u/1')?.status, 'queued')
})

test('L30 switches made by an older program stay on record and no longer decide anything', t => {
  const b = started(t)
  b.db.sql.exec(`INSERT INTO dispatch_log (command_id, digest, mode, principal, body, at) VALUES ('s', 'd', 'legacy', 'user:kun', '{}', 1)`)
  assert.throws(() => b.db.sql.exec('DELETE FROM dispatch_log'), /append only/)
  assert.throws(() => b.db.sql.exec(`UPDATE dispatch_log SET mode = 'ledger'`), /append only/)
  b.plan.push([work()])
  b.ok(answer('csv'))
  const run = claim(b)
  const store = new Store(b.db)
  store.create(oldTask('t'))
  assert.equal(store.claim('engine'), undefined)
  done(b.ledger.fail(run.runId, 'x'))
  assert.equal(store.claim('engine')?.id, 't/1')
})

// ---------- What the user saw ----------

test('L36 an answer from an outdated page is refused and shows the current question', t => {
  const b = started(t)
  b.ok(answer('csv'), 'a1')
  b.ok(register(1, spec({ questionId: 'tone', options: ['a', 'b'] })))
  const tone = { questionId: 'tone', version: 1 }
  b.ok(revise(1))
  const before = dump(b.db)

  const stale = rejected(b.send(answer('a', tone, 1)), 'stale_version')
  assert.deepEqual(stale.current, {
    goalRevision: 2, question: { ref: tone, status: 'open', text: '问题 tone', options: { a: '选项 a', b: '选项 b' } },
  })
  for (const key of ['goalRevision', 'target']) {
    const incomplete = { ...answer('a', tone, 2) } as Record<string, unknown>
    delete incomplete[key]
    rejected(b.send(incomplete as unknown as Command), 'stale_version')
  }
  rejected(b.send(answer('a', { questionId: 'tone' } as QuestionRef, 2)), 'stale_version')
  assert.equal(dump(b.db), before)

  b.ok(register(2, spec({ questionId: 'tone', options: ['a', 'b', 'c'] }), { expectedVersion: 1 }))
  const updated = rejected(b.send(answer('a', tone, 2)), 'stale_version')
  assert.deepEqual([updated.current?.question?.ref.version, Object.keys(updated.current!.question!.options)], [2, ['a', 'b', 'c']])
  b.ok(answer('a', { ...tone, version: 2 }, 2))
  assert.equal(b.send(answer('csv'), 'a1').r, 'duplicate', 'an accepted answer stays accepted after a revision')
})

test('L36 every command about shown content states what was shown', t => {
  const b = started(t)
  b.ok(revise(1))
  const at = { goalId: GOAL, goalRevision: 1 }
  const target = { ...EXPORT, version: 2 }
  const commands: Command[] = [
    revise(1), format(1, { expectedVersion: 1 }), { kind: 'withdraw', ...at, target: FORMAT }, { kind: 'reopen', ...at, target: FORMAT },
    { kind: 'measurement', ...at, measurement: {} }, { kind: 'rules', ...at, version: 1, rules: [] },
    { kind: 'limits', ...at, limits: { runs: 1, reserve: { review: 0, acceptance: 0 }, reopen: 0, revisions: 0, branches: 0 } },
    { kind: 'branch', ...at, target, branchId: 'x', parents: [], sourceSnapshotId: 'base' },
    { kind: 'bind', ...at, target, branchId: 'x', sourceSnapshotId: 'base' },
  ]
  for (const command of commands) assert.equal(rejected(b.send(command), 'stale_version').current?.goalRevision, 2, command.kind)
  rejected(b.send(format(2, { expectedVersion: 5 })), 'stale_version')
  rejected(b.send(format(2)), 'stale_version')
})

test('L36 wording is fixed for as long as the question or criterion is the same', t => {
  const b = started(t)
  rejected(b.send(format(1, { expectedVersion: 1, text: '换个说法' })), 'text_is_fixed')
  rejected(b.send(format(1, { expectedVersion: 1, options: { csv: '逗号分隔', xlsx: '选项 xlsx' } })), 'text_is_fixed')
  rejected(b.send(revise(1, { criteria: [criterion({ text: '换个说法' })] })), 'text_is_fixed')
  rejected(b.send(format(1, { expectedVersion: 1, text: ' ' })), 'text_required')
  rejected(b.send(format(1, { expectedVersion: 1, options: { csv: '逗号分隔' } })), 'text_required')
  rejected(b.send(create({ criteria: [criterion({ text: '' })] })), 'goal_exists')
  rejected(b.send({ ...create({ criteria: [criterion({ text: '' })] }), goalId: 'h' } as Command), 'text_required')

  b.ok({ kind: 'withdraw', goalId: GOAL, goalRevision: 1, target: FORMAT })
  b.ok(format(1, { expectedVersion: 1, text: '换个说法' }))
  assert.equal(b.ledger.question(GOAL, 'format')?.text, '换个说法')
  assert.equal(b.ledger.question(GOAL, 'format')?.ref.version, 2)
  b.ok(revise(1, { criteria: [criterion({ version: 2, text: '换个说法' })] }))
  assert.equal(b.ledger.question(GOAL, 'q-acc-export')?.text, '换个说法')
})

test('malformed limits, goals and criteria are refused', t => {
  const b = bench(t)
  const limits = { runs: 2, reserve: { review: 1, acceptance: 1 }, reopen: 0, revisions: 0, branches: 1 }
  for (const bad of [
    { ...limits, runs: 1 }, { ...limits, runs: -1 }, { ...limits, reopen: 0.5 }, { ...limits, reserve: { review: 1 } }, undefined,
  ]) rejected(b.send(create({ limits: bad as typeof limits })), 'invalid_limits')
  rejected(b.send(create({ statement: ' ' })), 'text_required')
  rejected(b.send(create({ criteria: [criterion({ requiredChecks: [] })] })), 'invalid_criteria')
  rejected(b.send({ kind: 'nonsense', goalId: GOAL } as unknown as Command), 'invalid_command')
  assert.throws(() => b.send(create(), ' '), /Empty/)
  assert.deepEqual([count(b.db, 'goals'), count(b.db, 'events')], [0, 0])
  b.ok(create({ limits }))
})

// ---------- Columns that never change ----------

test('L41 the database keeps what a run, an intent and a snapshot were, and allows every legal update', t => {
  const b = started(t)
  const { sql } = b.db
  b.plan.push(['1', '2', '3', '4'].map(seat => work({ access: 'none', seat })))
  const intents = b.ok(answer('csv')).intents
  const set = (table: string, id: unknown, assignment: string) => () =>
    sql.prepare(`UPDATE ${table} SET ${assignment} WHERE id = ?`).run(id as string)
  const run = (intent: string) => {
    insertRun(b.db, intent, 'none')
    return Number(sql.prepare('SELECT max(id) AS id FROM runs').get()!['id'])
  }
  const refuse = (table: string, id: unknown, assignments: readonly string[], message: RegExp) => {
    for (const item of assignments) assert.throws(set(table, id, item), message, item)
  }
  const identity = ['intent_id = \'x\'', 'goal_id = \'x\'', 'executor = \'x\'', 'principal = \'x\'', 'access = \'read\'', 'owner = \'x\'',
    'authority_version = 9', 'input_snapshot = \'x\'', 'claimed_at = 9']

  // Reported while blocked, then settled: the path of report() and settle().
  const reported = run(intents[0]!)
  refuse('runs', reported, [`report = 'early'`, `usage = 'early'`, `status = 'void', report = 'early'`,
    `status = 'unknown', lost_at = 2, usage = 'early'`], /CHECK constraint failed/)
  refuse('runs', reported, identity, /run is immutable/)
  set('runs', reported, `model = 'm1'`)()
  refuse('runs', reported, [`model = 'm2'`, 'model = NULL'], /run is immutable/)
  set('runs', reported, `status = 'reported', applied = 'pending', ended_at = 2, report = 'r', usage = 'u'`)()
  refuse('runs', reported, [...identity, `report = 'x'`, `usage = 'x'`, 'ended_at = 3', 'lost_at = 3', `status = 'failed', applied = NULL`],
    /run is immutable/)
  set('runs', reported, `applied = 'discarded', reason = 'retracted'`)()
  refuse('runs', reported, [`applied = 'applied'`, `reason = 'x'`], /run is immutable/)

  // Lost, then reconciled: the path of recover() and reconcile().
  const lost = run(intents[1]!)
  set('runs', lost, `status = 'unknown', lost_at = 2`)()
  refuse('runs', lost, ['lost_at = 3', `lost_at = NULL, status = 'claimed'`], /run is immutable/)
  set('runs', lost, `status = 'reported', applied = 'applied', ended_at = 3, report = 'found'`)()

  // Revoked while running, lost, and later confirmed as ended.
  const revoked = run(intents[2]!)
  set('runs', revoked, `status = 'void', reason = 'cancelled'`)()
  refuse('runs', revoked, [`status = 'claimed'`, `status = 'failed', ended_at = 3`], /run is immutable/)
  set('runs', revoked, 'lost_at = 2')()
  set('runs', revoked, `ended_at = 3, report = 'late'`)()
  refuse('runs', revoked, [`reason = 'x'`, 'model = \'x\''], /run is immutable/)

  const failed = run(intents[3]!)
  set('runs', failed, `status = 'failed', ended_at = 2, reason = 'quota'`)()
  refuse('runs', failed, [`reason = 'x'`], /run is immutable/)

  const [open_, done, stale, voided] = intents
  refuse('intents', open_, ['seq = 99', `id = 'x'`, `goal_id = 'x'`, `branch_id = 'x'`, `decision_id = 'x'`, `dedupe_key = 'x'`, `purpose = 'check'`,
    `mode = 'exploration'`, `executor = 'x'`, `access = 'read'`, `body = 'x'`, `definition = 'x'`, `context = 'x'`, `policy_version = 'x'`,
    'retry_of = 1', `ticket_id = 'x'`], /intent is immutable/)
  for (const status of ['claimed', 'done']) set('intents', done, `status = '${status}'`)()
  refuse('intents', done, [`status = 'open'`, `status = 'claimed'`], /intent is immutable/)
  set('intents', done, `status = 'stale', reason = 'discarded'`)()
  set('intents', stale, `status = 'stale'`)()
  set('intents', voided, `status = 'void'`)()
  refuse('intents', stale, [`status = 'open'`, `status = 'done'`], /intent is immutable/)
  refuse('intents', voided, [`status = 'open'`, `status = 'stale'`], /intent is immutable/)

  refuse('snapshots', 'base', [`goal_id = 'x'`, `id = 'x'`, `origin = 'run'`], /snapshot is immutable/)
  set('snapshots', 'base', 'lineage_complete = 0')()
  refuse('snapshots', 'base', ['lineage_complete = 1'], /snapshot is immutable/)
  for (const table of ['runs', 'intents', 'snapshots']) assert.throws(() => sql.exec('DELETE FROM ' + table), /append only/)
})

// ---------- Runs: helpers ----------

const WIDE = { runs: 100, reserve: { review: 0, acceptance: 0 }, reopen: 9, revisions: 50, branches: 50 }
const COLD = { start: 'cold' }
const revision = (b: Bench, goalId = GOAL) => b.ledger.goal(goalId)!.state.goal.goalRevision
const current = (b: Bench, questionId: string, goalId = GOAL): QuestionRef =>
  b.ledger.goal(goalId)!.state.questions.find(item => item.ref.questionId === questionId)!.ref
const statusOf = (b: Bench, questionId: string, goalId = GOAL) => b.ledger.question(goalId, questionId)?.status

// A goal with wide limits and an answered question about the format.
function running(t: test.TestContext, over: Partial<LedgerOptions> = {}, goal: Partial<Body<'create'>> = {}): Bench {
  const b = bench(t, over)
  b.ok(create({ limits: WIDE, ...goal }))
  b.ok(format())
  b.ok(answer('csv'))
  return b
}
// Registers proposals through a command that changes nothing else.
const nudge = (b: Bench, proposals: readonly Proposal[], goalId = GOAL): Outcome => {
  b.plan.push(proposals)
  return b.ok({ kind: 'limits', goalId, goalRevision: revision(b, goalId), limits: b.ledger.goal(goalId)!.limits })
}
const claim = (b: Bench, executor?: string): Claim => {
  const result = b.ledger.claim('engine', executor)
  if (!result) assert.fail('nothing to claim: ' + JSON.stringify(b.ledger.brief(GOAL)?.waiting))
  return result
}
const begin = (b: Bench, proposal: Proposal, goalId = GOAL): Claim => {
  const [id] = nudge(b, [proposal], goalId).intents
  assert.ok(id, 'the proposal was refused')
  const claimed = claim(b)
  assert.equal(claimed.intentId, id)
  return claimed
}
const done = (result: RunResult): Outcome => {
  if (result.r !== 'accepted') assert.fail(JSON.stringify(result))
  return result.outcome
}
const denied = (result: RunResult, reason: string) => {
  if (result.r !== 'rejected') assert.fail(JSON.stringify(result))
  assert.equal(result.reason, reason)
}
const applied = (b: Bench, runId: number) => {
  const run = b.ledger.runs(GOAL).find(item => item.id === runId)!
  return [run.status, run.applied, run.reason]
}
const candidateWork = (b: Bench, over: Partial<Proposal> = {}): Proposal => work({
  root: current(b, 'q-acc-export'), branch: { id: 'main', sourceSnapshotId: 'base' }, produces: 'candidate', operation: '候选 ' + ++ids, ...over,
})
// An author run that makes `id` the final candidate.
const deliver = (b: Bench, id: string, over: Partial<Proposal> = {}): Claim => {
  const run = begin(b, candidateWork(b, over))
  const outcome = done(b.ledger.report(run.runId, { snapshot: { id, base: run.inputSnapshot } }))
  assert.deepEqual([outcome.run?.applied, outcome.settled], ['applied', []])
  return run
}
type Results = readonly (readonly [string, 'pass' | 'fail', unknown?])[]
const record = (run: Claim, results: Results, over: Partial<CheckRecord> = {}): RunReport => ({
  record: {
    runId: run.runId, definition: run.definitionDigest, count: results.length,
    observations: results.map(([name, result, measurement], index) => ({
      seq: index + 1, check: name, result, measurement: measurement ?? COLD, material: `raw/${run.runId}/${index + 1}`, materialDigest: 'm' + index,
    })), ...over,
  },
})
const PASS: Results = [['header', 'pass'], ['rows', 'pass']]
const checkExport = (b: Bench, over: Partial<Proposal> = {}) =>
  check(current(b, 'q-acc-export'), ['header', 'rows'], { branch: { id: 'checks', sourceSnapshotId: 'base' }, ...over })
const checkFact = (b: Bench, id: string, checks: readonly string[] = ['exists'], over: Partial<Proposal> = {}) =>
  check(current(b, id), checks, over)
const addFact = (b: Bench, id: string, over: Partial<QuestionSpec> = {}) => b.ok(register(revision(b), { ...fact(id, ['exists']), ...over }))
const ticket = (b: Bench, id = 't') => new Store(b.db).create(oldTask(id))
const pause = (b: Bench, id = 't') => {
  const store = new Store(b.db)
  const { ticket: body, version } = store.read(id)!
  store.update(id, version, escalate(body, 'paused'))
}
// Tickets cannot be resumed yet (B12), so the test restores the active state directly.
const resume = (b: Bench, id = 't') => {
  const store = new Store(b.db)
  store.update(id, store.read(id)!.version, oldTask(id))
}
const cancelTicket = (b: Bench, id = 't') => {
  const store = new Store(b.db)
  const { ticket: body, version } = store.read(id)!
  store.update(id, version, cancel(body, 'user'))
}
const waits = (b: Bench, goalId = GOAL) => b.ledger.brief(goalId)!.waiting.map(item => item.reason)
const beside = (b: Bench, over: Partial<LedgerOptions> = {}, db = b.db) => new Ledger(db, {
  workspace: join(b.path, '..', 'workspace'), registry, policyVersion: 'p1', next: () => [], now: () => 1000, ...over,
})
const observations = (b: Bench) => count(b.db, 'observations')
const citations = (b: Bench) => count(b.db, 'citations')

// ---------- Claiming and recovery ----------

test('L6 a read run lost in a restart is not repeated and holds back its question and what depends on it', t => {
  const b = running(t)
  b.ok(register(1, spec({ questionId: 'sub', dependsOn: ['format'], options: ['x', 'y'] })))
  const on = (questionId: string, over: Partial<Proposal> = {}) =>
    work({ access: 'read', root: { questionId, version: 1 }, branch: { id: 'b-' + questionId, sourceSnapshotId: 'base' }, ...over })
  const run = begin(b, on('format'))
  const again = b.reopen()
  assert.deepEqual(again.ledger.recover().map(item => [item.id, item.status]), [[run.runId, 'unknown']])
  assert.deepEqual(again.ledger.recover().map(item => item.id), [run.runId], 'an older one is still listed')
  nudge(again, [
    on('format', { branch: { id: 'other', sourceSnapshotId: 'base' } }), on('sub'),
    work({ access: 'read', branch: { id: 'b-export', sourceSnapshotId: 'base' }, requires: [FORMAT] }),
    work({ access: 'read', branch: { id: 'free', sourceSnapshotId: 'base' }, operation: '无关' }),
  ])
  assert.deepEqual(waits(again), ['unresolved_run', 'unresolved_run', 'unresolved_run', 'ready'])
  assert.equal(claim(again).branchId, 'free')
  assert.equal(again.ledger.claim('engine'), undefined)
})

test('L6 a write run lost in a restart stops its goal, and every other access to the workspace', t => {
  const b = running(t)
  b.ok({ ...create({ limits: WIDE }), goalId: 'h' } as Command)
  begin(b, work())
  const again = b.reopen()
  again.ledger.recover()
  nudge(again, [work({ access: 'none', operation: '只读副本' })])
  const branch = { id: 'h-main', sourceSnapshotId: 'base' }
  const on = (access: Proposal['access']) => work({ branch, access, operation: access })
  nudge(again, [on('write'), on('read'), on('none')], 'h')
  assert.deepEqual([waits(again), waits(again, 'h')], [['unresolved_run'], ['unresolved_run', 'unresolved_run', 'ready']])
  assert.equal(claim(again).goalId, 'h')
})

test('L7 work that failed runs again only as a registered retry, under a new number', t => {
  const b = running(t)
  const proposal = work({ access: 'none' })
  const first = begin(b, proposal)
  done(b.ledger.fail(first.runId, 'quota'))
  const before = b.ledger.runs(GOAL)[0]
  assert.deepEqual(refusals(nudge(b, [proposal])), ['retry_required'])
  assert.deepEqual(refusals(nudge(b, [{ ...proposal, operation: '别的', retryOf: first.runId }])), ['retry_mismatch'])
  assert.deepEqual(refusals(nudge(b, [{ ...proposal, retryOf: 99 }])), ['retry_unknown'])
  const outcome = nudge(b, [{ ...proposal, retryOf: first.runId }])
  assert.equal(b.ledger.decisions(GOAL).at(-1)?.kind, 'retry')
  const second = claim(b)
  assert.equal(second.intentId, outcome.intents[0])
  assert.ok(second.runId > first.runId)
  assert.deepEqual(b.ledger.runs(GOAL)[0], before)
  assert.equal(b.ledger.claim('engine'), undefined, 'one intent runs once')
  done(b.ledger.report(second.runId, { text: '完成' }))
  assert.deepEqual(refusals(nudge(b, [{ ...proposal, retryOf: second.runId }])), ['retry_not_allowed'])
})

test('L8 whichever is committed first decides: a revision, a revocation or a cancel against a report', t => {
  const cases: readonly (readonly [string, (b: Bench) => Command])[] = [
    ['revise', b => revise(revision(b))],
    ['revoke', () => ({ kind: 'authority', goalId: GOAL, authority: { version: 2, holds: [], perms: [{ permission: 'p', state: 'revoked' }] } })],
    ['cancel', () => ({ kind: 'cancel', goalId: GOAL, reason: '停' })],
  ]
  for (const [name, command] of cases) {
    for (const reportFirst of [true, false]) {
      const b = running(t, {}, { authority: { version: 1, holds: [], perms: [{ permission: 'p', state: 'granted' }] } })
      b.ok(register(1, spec({ questionId: 'access', kind: 'authorization', permission: 'p' })))
      const run = begin(b, candidateWork(b, { requires: [{ questionId: 'access', version: 1 }] }))
      const report = () => done(b.ledger.report(run.runId, { snapshot: { id: 's1', base: 'base' } }))
      if (reportFirst) report()
      assert.deepEqual(b.ok(command(b)).terminate, reportFirst ? [] : [run.runId], name)
      if (!reportFirst) report()
      assert.equal(b.ledger.goal(GOAL)!.state.candidate.snapshotId, reportFirst ? 's1' : null, name)
      assert.deepEqual(applied(b, run.runId).slice(0, 2), reportFirst ? ['reported', 'applied'] : ['void', undefined], name)
      assert.deepEqual(b.ledger.verify(GOAL), [])
    }
  }
})

test('L8 a changed answer makes a report on the old one void, and an old answer closes nothing', t => {
  const b = running(t)
  const run = begin(b, candidateWork(b, { requires: [FORMAT] }))
  assert.deepEqual(b.ok({ kind: 'reopen', goalId: GOAL, goalRevision: 1, target: FORMAT }).terminate, [run.runId])
  rejected(b.send(answer('csv')), 'stale_version')
  b.ok(answer('xlsx', { ...FORMAT, version: 2 }))
  done(b.ledger.report(run.runId, { snapshot: { id: 's1', base: 'base' } }))
  assert.deepEqual(applied(b, run.runId), ['void', undefined, 'question_version'])
  assert.equal(b.ledger.goal(GOAL)!.state.candidate.snapshotId, null)
})

test('L9 a revoked writer loses its say at once but keeps the workspace until it has ended', t => {
  const permission = { version: 1, holds: [], perms: [{ permission: 'p', state: 'granted' as const }] }
  const ways: readonly Command[] = [
    revise(1), { kind: 'cancel', goalId: GOAL, reason: '停' },
    { kind: 'authority', goalId: GOAL, authority: { version: 2, holds: [], perms: [{ permission: 'p', state: 'revoked' }] } },
  ]
  for (const command of ways) {
    const b = running(t, {}, { authority: permission })
    b.ok(register(1, spec({ questionId: 'access', kind: 'authorization', permission: 'p' })))
    const run = begin(b, candidateWork(b, { requires: [{ questionId: 'access', version: 1 }] }))
    b.ok(command)
    assert.equal(applied(b, run.runId)[0], 'void')
    b.ok({ ...create({ limits: WIDE }), goalId: 'h' } as Command)
    nudge(b, [work({ executor: 'author-2', branch: { id: 'h-main', sourceSnapshotId: 'base' } })], 'h')
    assert.deepEqual(waits(b, 'h'), ['unresolved_run'], command.kind)
    assert.equal(b.ledger.claim('engine'), undefined)
    const outcome = done(b.ledger.report(run.runId, { snapshot: { id: 's1', base: 'base' } }))
    assert.equal(outcome.run?.status, 'void')
    assert.equal(count(b.db, 'snapshots'), 2, 'only the two baselines')
    assert.equal(claim(b).goalId, 'h')
  }
})

test('L10 a blocking question registered after the intent stops the claim', t => {
  const b = running(t)
  nudge(b, [work()])
  addFact(b, 'gate', { impact: 'start' })
  const [waiting] = b.ledger.brief(GOAL)!.waiting
  assert.deepEqual([waiting?.reason, waiting?.questions], ['blocked', [{ questionId: 'gate', version: 1 }]])
  assert.equal(b.ledger.claim('engine'), undefined)
})

test('L11 a new candidate ends its own run normally and makes work on the old candidate stale', t => {
  const b = running(t)
  deliver(b, 's1')
  nudge(b, [checkExport(b), work({ access: 'none', operation: '整理 s1', candidate: 's1', root: FORMAT, branch: { id: 'f', sourceSnapshotId: 'base' } })])
  const stale = b.ledger.intents(GOAL).filter(item => item.status === 'open').map(item => item.id)
  const run = b.ledger.claim('engine', 'author')!
  assert.equal(b.ledger.fail(run.runId, 'skip').r, 'accepted')
  nudge(b, [candidateWork(b)])
  const author = b.ledger.claim('engine', 'author')!
  const outcome = done(b.ledger.report(author.runId, { snapshot: { id: 's2', base: 's1' } }))
  assert.deepEqual(outcome.stale, [stale[0]])
  assert.deepEqual(applied(b, author.runId), ['reported', 'applied', undefined])
  assert.equal(b.ledger.goal(GOAL)!.state.candidate.snapshotId, 's2')
})

// ---------- Contributors ----------

const reviewOf = (b: Bench, executor: string, over: Partial<Proposal> = {}): Proposal => work({
  purpose: 'review', mode: 'adversarial_review', access: 'none', executor, root: current(b, 'q-acc-export'),
  branch: { id: 'main', sourceSnapshotId: 'base' }, operation: '审阅 ' + ++ids, ...over,
})
const advise = (b: Bench, executor: string, mode: 'co_design' | 'synthesis' | 'exploration', over: Partial<Proposal> = {}): number => {
  const run = begin(b, work({ access: 'none', executor, mode, root: current(b, 'q-acc-export'), operation: '建议 ' + ++ids, ...over }))
  done(b.ledger.report(run.runId, { text: '建议正文' }))
  return run.runId
}

test('L12 nobody who shaped a candidate reviews it, under any name', t => {
  const b = running(t)
  const shared = advise(b, 'author-2', 'co_design')
  const summary = advise(b, 'helper', 'synthesis', { reports: [shared] })
  deliver(b, 's1', { reports: [summary] })
  nudge(b, ['author', 'author-alias', 'author-2', 'helper', 'critic'].map(id => reviewOf(b, id)))
  assert.deepEqual(waits(b), ['not_independent', 'not_independent', 'not_independent', 'not_independent', 'ready'])
  const review = claim(b)
  assert.equal(review.executor, 'critic')
  done(b.ledger.report(review.runId, { text: '缺表头', verdict: 'revise' }))
  const decision = b.ledger.decisions(GOAL).find(item => item.kind === 'review')
  assert.deepEqual(decision?.body, { runId: review.runId, candidate: 's1', verdict: 'revise', text: '缺表头' })
  assert.equal(statusOf(b, 'q-acc-export'), 'open', 'a review does not pass a check')

  // A reviewer's opinion does not make the reviewer an author of the next version.
  deliver(b, 's2', { reports: [review.runId] })
  nudge(b, [reviewOf(b, 'critic')])
  assert.equal(b.ledger.brief(GOAL)!.waiting.at(-1)?.reason, 'ready')
  const renamed = beside(b, { registry: { ...registry, executors: registry.executors.map(item => item.id === 'author' ? { ...item, principal: 'model:new' } : item) } })
  nudge(b, [reviewOf(b, 'author')])
  assert.equal(renamed.brief(GOAL)!.waiting.at(-1)?.reason, 'identity_changed')
})

test('L33 contributors come from every source, and an unknown source rules out independent review', t => {
  const b = running(t)
  const side = begin(b, work({ executor: 'author-2', branch: { id: 'side', sourceSnapshotId: 'base' } }))
  done(b.ledger.report(side.runId, { snapshot: { id: 'part', base: 'base' } }))
  assert.equal(b.ledger.goal(GOAL)!.state.candidate.snapshotId, null, 'a branch snapshot is not a candidate')
  const idea = advise(b, 'helper', 'co_design')
  const second = advise(b, 'critic', 'co_design', { reports: [idea] })
  assert.deepEqual(b.ledger.independentReviewers(GOAL, ['author', 'author-2']), ['critic', 'helper', 'probe', 'probe-2'])
  deliver(b, 's1', { materials: ['part'], reports: [second] })
  const names = b.db.sql.prepare(`SELECT principal FROM contributions WHERE snapshot_id = 's1' ORDER BY principal`).all().map(row => row['principal'])
  assert.deepEqual(names, ['model:a', 'model:b', 'model:c', 'model:h'])
  assert.deepEqual(b.ledger.independentReviewers(GOAL, []), ['probe', 'probe-2'])

  const run = begin(b, candidateWork(b))
  done(b.ledger.report(run.runId, { snapshot: { id: 's2', base: 'edited-by-hand' } }))
  nudge(b, [reviewOf(b, 'critic')])
  assert.equal(b.ledger.brief(GOAL)!.waiting.at(-1)?.reason, 'lineage_unknown')
  assert.deepEqual(b.ledger.independentReviewers(GOAL, []), [])
})

// ---------- Evidence ----------

test('L13 an observation is carried through kept criteria only, and stays one observation', t => {
  const b = running(t)
  deliver(b, 's1')
  const run = begin(b, checkExport(b))
  done(b.ledger.report(run.runId, record(run, PASS)))
  assert.equal(statusOf(b, 'q-acc-export'), 'pass')
  const judge = (header: 'pass' | 'fail' = 'pass') => b.ledger.recite(run.runId, {
    questionVersion: current(b, 'q-acc-export').version, results: [{ ordinal: 1, result: header }, { ordinal: 2, result: 'pass' }],
  })
  const before = dump(b.db)
  assert.equal(judge().r, 'duplicate')
  assert.equal(dump(b.db), before)

  b.ok(revise(1, { criteria: [criterion({ version: 2 })] }))
  assert.equal(statusOf(b, 'q-acc-export'), 'open')
  done(judge('fail'))
  assert.equal(statusOf(b, 'q-acc-export'), 'fail')
  assert.equal(judge('pass').r, 'duplicate', 'the first verdict for a version stays')
  b.ok(revise(2, { criteria: [criterion({ version: 2 })] }))
  b.ok(revise(3, { criteria: [criterion({ version: 2 })] }))
  done(judge())
  assert.equal(statusOf(b, 'q-acc-export'), 'pass')
  assert.deepEqual([observations(b), citations(b)], [2, 6])
  assert.deepEqual(b.ledger.verify(GOAL), [])
})

test('L13 every other new version needs new observations, also for the database', t => {
  const at = (b: Bench) => ({ goalId: GOAL, goalRevision: revision(b) })
  const q = (b: Bench) => current(b, 'q-acc-export')
  const reopenIt = (b: Bench) => b.ok({ kind: 'reopen', ...at(b), target: q(b) })
  const ways: readonly (readonly [string, (b: Bench) => void])[] = [
    ['removed and added again', b => {
      b.ok(revise(1, { criteria: [criterion({ criterionId: 'docs' })] }))
      b.ok(revise(2, { criteria: [criterion({ version: 2 })] }))
    }],
    ['reopened', reopenIt],
    ['reopened, then revised', b => { reopenIt(b); b.ok(revise(1)) }],
    ['revised, then reopened', b => { b.ok(revise(1)); reopenIt(b) }],
    ['measured differently and back', b => {
      b.ok({ kind: 'measurement', ...at(b), measurement: { start: 'warm' } })
      b.ok({ kind: 'measurement', ...at(b), measurement: COLD })
    }],
    ['another candidate and back', b => { deliver(b, 's2'); deliver(b, 's1') }],
  ]
  for (const [name, act] of ways) {
    const b = running(t)
    deliver(b, 's1')
    const run = begin(b, checkExport(b))
    done(b.ledger.report(run.runId, record(run, PASS)))
    act(b)
    const { version } = q(b)
    denied(b.ledger.recite(run.runId, { questionVersion: version, results: [{ ordinal: 1, result: 'pass' }, { ordinal: 2, result: 'pass' }] }), 'collect_again')
    const insert = () => b.db.sql.prepare(`INSERT INTO citations SELECT 'raw', id, question_id, ?, 'pass', 'probe', 1 FROM observations WHERE ordinal = 1`).run(version)
    assert.throws(insert, /must be collected again/, name)
    assert.equal(nudge(b, [checkExport(b)]).intents.length, 1, name)
  }
})

test('L13 a registered question collects its evidence again after any new version', t => {
  const permission = (version: number, state: 'granted' | 'revoked'): Command =>
    ({ kind: 'authority', goalId: GOAL, authority: { version, holds: [], perms: [{ permission: 'p', state }] } })
  const base = { ...fact('f', ['exists']), dependsOn: ['format'], usesStatement: true, permission: 'p' }
  const ways: readonly (readonly [string, (b: Bench) => void])[] = [
    ['other spec', b => { b.ok(register(1, { ...base, expectedChecks: ['exists', 'rows'] }, { expectedVersion: 1 })) }],
    ['withdrawn and restored', b => {
      b.ok({ kind: 'withdraw', goalId: GOAL, goalRevision: 1, target: { questionId: 'f', version: 1 } })
      b.ok(register(1, base, { expectedVersion: 1 }))
    }],
    ['permission lost', b => { b.ok(permission(2, 'revoked')); b.ok(permission(3, 'granted')) }],
    ['parent changed', b => { b.ok({ kind: 'reopen', goalId: GOAL, goalRevision: 1, target: FORMAT }); b.ok(answer('csv', { ...FORMAT, version: 2 })) }],
    ['statement changed', b => { b.ok(revise(1, { statement: '另一个目标' })) }],
  ]
  for (const [name, act] of ways) {
    const b = running(t, {}, { authority: { version: 1, holds: [], perms: [{ permission: 'p', state: 'granted' }] } })
    b.ok(register(1, base))
    const run = begin(b, checkFact(b, 'f'))
    done(b.ledger.report(run.runId, record(run, [['exists', 'pass']])))
    assert.equal(statusOf(b, 'f'), 'closed')
    act(b)
    const { version } = current(b, 'f')
    assert.ok(version > 1, name)
    denied(b.ledger.recite(run.runId, { questionVersion: version, results: [{ ordinal: 1, result: 'pass' }] }), 'collect_again')
    assert.throws(() => b.db.sql.prepare(`INSERT INTO citations SELECT 'raw', id, question_id, ?, 'pass', 'probe', 1 FROM observations`).run(version),
      /must be collected again/, name)
  }
})

test('L14 a retracted or refused observation never counts again', t => {
  const b = running(t)
  deliver(b, 's1')
  const run = begin(b, checkExport(b))
  done(b.ledger.report(run.runId, record(run, PASS)))
  const judge = (questionVersion: number, results = [{ ordinal: 1, result: 'pass' as const }, { ordinal: 2, result: 'pass' as const }]) =>
    b.ledger.recite(run.runId, { questionVersion, results })
  b.ok(revise(1))
  denied(judge(run.work.root.version), 'stale_version')
  denied(judge(current(b, 'q-acc-export').version, [{ ordinal: 1, result: 'pass' }]), 'incomplete')
  done(b.ledger.retract(run.runId, '环境有误'))
  denied(judge(current(b, 'q-acc-export').version), 'retracted')
  denied(judge(run.work.root.version), 'retracted')
  const insert = (question: string, version: number, ordinal = 1) => () => b.db.sql.prepare(
    `INSERT INTO citations SELECT 'raw' || ?, id, ?, ?, 'pass', 'probe', 1 FROM observations WHERE ordinal = ?`).run(++ids, question, version, ordinal)
  assert.throws(insert('q-acc-export', current(b, 'q-acc-export').version), /retracted/)
  assert.throws(() => b.db.sql.exec('UPDATE observations SET retracted_seq = NULL'), /immutable/)

  const c = running(t)
  addFact(c, 'f')
  const bad = begin(c, checkFact(c, 'f'))
  done(c.ledger.report(bad.runId, record(bad, [['exists', 'pass'], ['exists', 'fail']])))
  assert.deepEqual(applied(c, bad.runId), ['reported', 'rejected', 'unresolved_conflict'])
  denied(c.ledger.recite(bad.runId, { questionVersion: 1, results: [{ ordinal: 1, result: 'pass' }] }), 'run_not_applied')
  const raw = (question: string) => () => c.db.sql.prepare(`INSERT INTO citations SELECT 'x', id, ?, 1, 'pass', 'probe', 1 FROM observations WHERE ordinal = 1`).run(question)
  assert.throws(raw('f'), /run not applied/)
  const again = begin(c, checkFact(c, 'f', ['exists'], { retryOf: bad.runId }))
  done(c.ledger.report(again.runId, record(again, [['exists', 'pass']])))
  assert.equal(statusOf(c, 'f'), 'closed')

  // Carrying to version 3 is allowed, but not to another question.
  const d = running(t)
  deliver(d, 's1')
  const applied3 = begin(d, checkExport(d))
  done(d.ledger.report(applied3.runId, record(applied3, PASS)))
  d.ok(revise(1))
  assert.throws(() => d.db.sql.exec(`INSERT INTO citations SELECT 'y', id, 'format', 3, 'pass', 'probe', 1 FROM observations WHERE ordinal = 1`),
    /FOREIGN KEY/)
})

test('retracting an applied result returns its question to the open state, once', t => {
  const b = running(t)
  addFact(b, 'f')
  addFact(b, 'child', { dependsOn: ['f'] })
  const run = begin(b, checkFact(b, 'f'))
  denied(b.ledger.retract(run.runId, '还没结束'), 'nothing_to_retract')
  done(b.ledger.report(run.runId, record(run, [['exists', 'pass']])))
  const first = b.ledger.retract(run.runId, '环境有误')
  assert.deepEqual([statusOf(b, 'f'), current(b, 'child').version], ['open', 2])
  const before = dump(b.db)
  assert.deepEqual(b.ledger.retract(run.runId, '环境有误'), { r: 'duplicate', outcome: done(first) })
  assert.equal(dump(b.db), before)
  assert.deepEqual(refusals(nudge(b, [checkFact(b, 'f')])), ['retry_required'])
  assert.equal(nudge(b, [checkFact(b, 'f', ['exists'], { retryOf: run.runId })]).intents.length, 1)
  assert.deepEqual(b.ledger.verify(GOAL), [])
})

test('L21 only a complete record of an assigned check becomes evidence', t => {
  const setup = () => {
    const b = running(t)
    b.ok(register(1, fact('f', ['exists', 'rows'])))
    return { b, run: begin(b, checkFact(b, 'f', ['exists', 'rows'])) }
  }
  const all: Results = [['exists', 'pass'], ['exists', 'fail'], ['rows', 'pass']]
  const cut = (run: Claim, over: Partial<CheckRecord>) => ({ record: { ...record(run, all).record!, ...over } })
  const bad: readonly (readonly [string, (run: Claim) => RunReport, string, number])[] = [
    ['the failure is cut out', run => cut(run, { observations: record(run, all).record!.observations.filter(item => item.result === 'pass') }), 'record_invalid', 0],
    ['cut out and count adjusted', run => cut(run, { count: 2, observations: record(run, all).record!.observations.filter(item => item.result === 'pass') }), 'record_invalid', 0],
    ['another run', run => cut(run, { runId: run.runId + 1 }), 'record_invalid', 0],
    ['another definition', run => cut(run, { definition: 'x' }), 'record_invalid', 0],
    ['no record', () => ({ text: '都通过了' }), 'record_invalid', 0],
    ['an empty record', run => record(run, []), 'record_invalid', 0],
    ['a check is missing', run => record(run, [['exists', 'pass']]), 'incomplete', 1],
    ['an extra check', run => record(run, [['exists', 'pass'], ['rows', 'pass'], ['speed', 'pass']]), 'incomplete', 3],
  ]
  for (const [name, report, reason, kept] of bad) {
    const { b, run } = setup()
    done(b.ledger.report(run.runId, report(run)))
    assert.deepEqual(applied(b, run.runId), ['reported', 'rejected', reason], name)
    assert.deepEqual([citations(b), observations(b), statusOf(b, 'f')], [0, kept, 'open'], name)
  }
  const good = setup()
  done(good.b.ledger.report(good.run.runId, record(good.run, [['exists', 'pass'], ['rows', 'fail']])))
  assert.deepEqual([citations(good.b), statusOf(good.b, 'f')], [2, 'closed'])

  // Ordinary work that claims to have measured something.
  const { b } = setup()
  const run = begin(b, work({ access: 'none' }))
  done(b.ledger.report(run.runId, record(run, [['exists', 'pass'], ['rows', 'pass']])))
  assert.deepEqual([applied(b, run.runId)[1], observations(b), citations(b)], ['none', 0, 0])
})

test('L32 opposite results of one check are treated by the kind of question', t => {
  const both: Results = [['exists', 'pass'], ['exists', 'fail']]
  for (const kind of ['fact', 'hypothesis'] as const) {
    const b = running(t)
    addFact(b, 'f', { kind })
    const run = begin(b, checkFact(b, 'f'))
    done(b.ledger.report(run.runId, record(run, both)))
    assert.deepEqual(applied(b, run.runId), ['reported', 'rejected', 'unresolved_conflict'])
    assert.deepEqual([observations(b), citations(b)], [2, 0])
    const again = begin(b, checkFact(b, 'f', ['exists'], { retryOf: run.runId }))
    done(b.ledger.report(again.runId, record(again, [['exists', 'fail']])))
    assert.equal(statusOf(b, 'f'), 'closed')
  }
  const b = running(t)
  deliver(b, 's1')
  const run = begin(b, checkExport(b))
  done(b.ledger.report(run.runId, record(run, [['header', 'pass'], ['header', 'fail'], ['rows', 'pass']])))
  assert.equal(statusOf(b, 'q-acc-export'), 'conflict')

  // After a revision, a new measurement and the carried one may disagree.
  const c = running(t)
  deliver(c, 's1')
  const old = begin(c, checkExport(c))
  done(c.ledger.report(old.runId, record(old, PASS)))
  c.ok(revise(1))
  const fresh = begin(c, checkExport(c))
  done(c.ledger.report(fresh.runId, record(fresh, [['header', 'fail'], ['rows', 'pass']])))
  assert.equal(statusOf(c, 'q-acc-export'), 'fail')
  done(c.ledger.recite(old.runId, { questionVersion: 3, results: [{ ordinal: 1, result: 'pass' }, { ordinal: 2, result: 'pass' }] }))
  assert.equal(statusOf(c, 'q-acc-export'), 'conflict')

  const d = running(t)
  deliver(d, 's1')
  const mixed = begin(d, checkExport(d))
  done(d.ledger.report(mixed.runId, record(mixed, [['header', 'pass'], ['header', 'pass', { start: 'warm' }], ['rows', 'pass']])))
  assert.deepEqual(applied(d, mixed.runId), ['reported', 'rejected', 'snapshot_mismatch'])
  assert.deepEqual([observations(d), citations(d)], [3, 0])
})

// ---------- Pending results ----------

test('L23 a result that is blocked when it arrives waits and is applied once when the block is gone', t => {
  const blocks: readonly (readonly [string, (b: Bench) => void, (b: Bench) => void])[] = [
    ['a global question', b => { addFact(b, 'gate', { impact: 'start' }) }, b => {
      const run = b.ledger.claim('engine', 'probe') ?? begin(b, checkFact(b, 'gate'))
      done(b.ledger.report(run.runId, record(run, [['exists', 'pass']])))
    }],
    ['a hold', b => { b.ok({ kind: 'authority', goalId: GOAL, authority: { version: 2, holds: ['p'], perms: [{ permission: 'p', state: 'granted' }] } }) },
      b => { b.ok({ kind: 'authority', goalId: GOAL, authority: { version: 3, holds: [], perms: [{ permission: 'p', state: 'granted' }] } }) }],
    ['a paused ticket', b => pause(b), b => { resume(b); assert.equal(b.ledger.settle().length, 1) }],
  ]
  for (const [name, block, unblock] of blocks) {
    const b = running(t, {}, { authority: { version: 1, holds: [], perms: [{ permission: 'p', state: 'granted' }] } })
    b.ok(register(1, spec({ questionId: 'access', kind: 'authorization', permission: 'p' })))
    ticket(b)
    const run = begin(b, candidateWork(b, { ticketId: 't', requires: [{ questionId: 'access', version: 1 }] }))
    block(b)
    done(b.ledger.report(run.runId, { snapshot: { id: 's1', base: 'base' } }))
    assert.deepEqual([applied(b, run.runId)[1], b.ledger.goal(GOAL)!.state.candidate.snapshotId], ['pending', null], name)
    assert.deepEqual(b.ledger.brief(GOAL)!.pending, [run.runId])
    assert.deepEqual(b.ledger.settle(), [], 'nothing changed yet')
    unblock(b)
    assert.deepEqual([applied(b, run.runId)[1], b.ledger.goal(GOAL)!.state.candidate.snapshotId], ['applied', 's1'], name)
    const before = dump(b.db)
    assert.deepEqual(b.ledger.settle(), [])
    assert.equal(dump(b.db), before)
    assert.deepEqual(b.ledger.verify(GOAL), [])
  }
})

test('L24 a waiting result is dropped when its basis goes or the user gives it up', t => {
  const discard = (runId: number): Command => ({ kind: 'discard', goalId: GOAL, goalRevision: 1, runId })
  const setup = () => {
    const b = running(t, {}, { authority: { version: 1, holds: [], perms: [{ permission: 'p', state: 'granted' }] } })
    b.ok(register(1, spec({ questionId: 'access', kind: 'authorization', permission: 'p' })))
    ticket(b)
    const run = begin(b, candidateWork(b, { ticketId: 't', requires: [{ questionId: 'access', version: 1 }] }))
    pause(b)
    done(b.ledger.report(run.runId, { snapshot: { id: 's1', base: 'base' } }))
    return { b, run }
  }
  const ways: readonly (readonly [string, (b: Bench, runId: number) => void])[] = [
    ['authority_version', b => { b.ok({ kind: 'authority', goalId: GOAL, authority: { version: 2, holds: [], perms: [{ permission: 'p', state: 'revoked' }] } }) }],
    ['goal_cancelled', b => { b.ok({ kind: 'cancel', goalId: GOAL, reason: '停' }) }],
    ['ticket_cancelled', b => { cancelTicket(b); b.ledger.settle() }],
    ['given_up', (b, runId) => { b.ok(discard(runId)) }],
  ]
  for (const [reason, act] of ways) {
    const { b, run } = setup()
    act(b, run.runId)
    assert.deepEqual(applied(b, run.runId), ['reported', 'discarded', reason])
    assert.equal(b.ledger.goal(GOAL)!.state.candidate.snapshotId, null)
    const intent = () => b.ledger.intents(GOAL).find(item => item.id === run.intentId)!
    assert.deepEqual([intent().status, intent().reason], [reason === 'goal_cancelled' ? 'void' : 'stale', reason])
    if (reason === 'goal_cancelled') continue
    rejected(b.send(discard(run.runId)), 'not_pending')
    if (reason === 'given_up') {
      const operation = intent().definition.operation!
      assert.equal(nudge(b, [candidateWork(b, { operation, requires: [{ questionId: 'access', version: 1 }] })]).intents.length, 1, 'not a retry')
    }
  }
  const { b, run } = setup()
  nudge(b, [candidateWork(b)])
  assert.deepEqual(waits(b), ['pending_result'])
  assert.equal(b.ledger.claim('engine'), undefined)
  resume(b)
  rejected(b.send(discard(run.runId)), 'no_longer_pending')
  rejected(b.send(discard(99)), 'not_pending')
})

test('L37 one settlement applies a chain of waiting results, each once, or nothing at all', t => {
  const setup = () => {
    const b = running(t)
    ticket(b)
    const early = begin(b, work({ access: 'none', operation: '早', root: FORMAT, branch: { id: 'early', sourceSnapshotId: 'base' } }))
    addFact(b, 'gate', { impact: 'start' })
    const late = begin(b, checkFact(b, 'gate', ['exists'], { ticketId: 't' }))
    pause(b)
    done(b.ledger.report(early.runId, { text: '先到' }))
    done(b.ledger.report(late.runId, record(late, [['exists', 'pass']])))
    assert.deepEqual([applied(b, early.runId)[1], applied(b, late.runId)[1]], ['pending', 'pending'])
    resume(b)
    return { b, early, late }
  }
  const { b, early, late } = setup()
  const before = dump(b.db)
  let nth = 1
  for (; ; nth++) {
    const faulty = beside(b, {}, failing(b.db, nth).db)
    try {
      assert.deepEqual(faulty.settle().flatMap(item => item.settled.map(run => run.runId)), [late.runId, early.runId])
      break
    } catch (error) {
      assert.match(String(error), /injected failure/)
      assert.equal(dump(b.db), before)
    }
  }
  assert.ok(nth > 5)
  assert.deepEqual([applied(b, early.runId)[1], applied(b, late.runId)[1]], ['none', 'applied'])
  assert.equal(b.ledger.events(GOAL).filter(item => item.kind === 'settle').length, 1)
  assert.deepEqual(b.ledger.verify(GOAL), [])
})

test('L37 a check of the old candidate is dropped when a waiting candidate is applied', t => {
  const b = running(t)
  ticket(b)
  deliver(b, 's1')
  const author = begin(b, candidateWork(b, { ticketId: 't' }))
  const probe = begin(b, checkExport(b, { ticketId: 't' }))
  pause(b)
  done(b.ledger.report(author.runId, { snapshot: { id: 's2', base: 's1' } }))
  done(b.ledger.report(probe.runId, record(probe, PASS)))
  resume(b)
  b.ledger.settle()
  assert.deepEqual([applied(b, author.runId)[1], applied(b, probe.runId)[1]], ['applied', 'discarded'])
  assert.deepEqual([statusOf(b, 'q-acc-export'), citations(b)], ['open', 0])
})

test('L40 retracting a waiting result settles it at once and never holds up other work', t => {
  const b = running(t)
  ticket(b)
  addFact(b, 'f')
  const run = begin(b, checkFact(b, 'f', ['exists'], { ticketId: 't' }))
  pause(b)
  done(b.ledger.report(run.runId, record(run, [['exists', 'pass']])))
  const outcome = done(b.ledger.retract(run.runId, '环境有误'))
  assert.deepEqual(applied(b, run.runId), ['reported', 'discarded', 'retracted'])
  assert.deepEqual(outcome.settled, [{ runId: run.runId, applied: 'discarded', reason: 'retracted' }])
  resume(b)
  assert.deepEqual(b.ledger.settle(), [])
  begin(b, work({ operation: '其他工作' }))
  assert.deepEqual(refusals(nudge(b, [checkFact(b, 'f')])), ['retry_required'])
  assert.equal(nudge(b, [checkFact(b, 'f', ['exists'], { retryOf: run.runId })]).intents.length, 1)
  assert.equal(b.ledger.retract(run.runId, '环境有误').r, 'duplicate')
})

test('L40 a result of an older version can still be retracted, and then never carried', t => {
  const b = running(t)
  deliver(b, 's1')
  const run = begin(b, checkExport(b))
  done(b.ledger.report(run.runId, record(run, PASS)))
  b.ok(revise(1))
  done(b.ledger.retract(run.runId, '环境有误'))
  denied(b.ledger.recite(run.runId, { questionVersion: 3, results: [{ ordinal: 1, result: 'pass' }, { ordinal: 2, result: 'pass' }] }), 'retracted')
  b.ok({ kind: 'cancel', goalId: GOAL, reason: '停' })
  assert.equal(b.ledger.retract(run.runId, '环境有误').r, 'duplicate')

  const c = running(t)
  addFact(c, 'f')
  const last = begin(c, checkFact(c, 'f'))
  done(c.ledger.report(last.runId, record(last, [['exists', 'pass']])))
  c.ok({ kind: 'cancel', goalId: GOAL, reason: '停' })
  done(c.ledger.retract(last.runId, '环境有误'))
  assert.equal(c.db.sql.prepare('SELECT count(*) AS n FROM observations WHERE retracted_seq IS NOT NULL').get()!['n'], 1)
  assert.deepEqual(c.ledger.verify(GOAL), [])
})

// ---------- Reports ----------

test('L25 a report is recorded completely or not at all, and the workspace is free only afterwards', t => {
  const cases: readonly (readonly [string, (b: Bench) => readonly [Claim, RunReport]])[] = [
    ['an author', b => {
      nudge(b, [
        candidateWork(b, { executor: 'author-2' }),
        work({ access: 'none', operation: '旧', candidate: 's0', root: FORMAT, branch: { id: 'f', sourceSnapshotId: 'base' } }),
      ])
      return [claim(b), { snapshot: { id: 's1', base: 's0' }, usage: { turns: 3 }, model: 'm' }]
    }],
    ['a check', b => { const run = begin(b, checkExport(b)); return [run, record(run, PASS)] }],
  ]
  for (const [name, start] of cases) {
    const b = running(t)
    deliver(b, 's0')
    const [run, report] = start(b)
    const observer = openDatabase(b.path)
    t.after(() => observer.close())
    const occupied = () => observer.sql.prepare('SELECT ended_at FROM runs WHERE id = ?').get(run.runId)!['ended_at'] === null
    const before = dump(b.db)
    let nth = 1
    for (; ; nth++) {
      const next = () => [work({ operation: '下一步', root: FORMAT, branch: { id: 'after', sourceSnapshotId: 'base' } })]
      const faulty = beside(b, { next }, failing(b.db, nth, () => assert.ok(occupied(), 'visible before the commit')).db)
      try {
        done(faulty.report(run.runId, report))
        break
      } catch (error) {
        assert.match(String(error), /injected failure/)
        assert.equal(dump(b.db), before, name + ' after failed write ' + nth)
      }
    }
    assert.ok(nth > 10, name + ': only ' + nth)
    assert.equal(occupied(), false)

    const after = dump(b.db)
    assert.equal(b.ledger.report(run.runId, report).r, 'duplicate')
    assert.equal(dump(b.db), after)
    denied(b.ledger.report(run.runId, { text: '另一份' }), 'conflicting_duplicate')
    denied(b.ledger.fail(run.runId, '另一种结局'), 'conflicting_duplicate')
    assert.equal(count(b.db, 'quarantine'), 2)
    assert.deepEqual(b.ledger.verify(GOAL), [])
  }
})

test('L19 L22 a report takes its identity from the run and its own number', t => {
  const b = running(t)
  b.ok(register(1, spec({ questionId: 'other', options: ['x', 'y'] })), 'run:1')
  const run = begin(b, candidateWork(b))
  const forged = { snapshot: { id: 's1', base: 'base', contributors: [] }, principal: 'user:kun', executor: 'critic', approved: true, verified: true }
  done(b.ledger.report(run.runId, forged as unknown as RunReport))
  const event = b.ledger.events(GOAL).at(-1)!
  assert.deepEqual([event.eventId, event.principal], ['run:' + run.runId, 'model:a'])
  const body = String(b.db.sql.prepare('SELECT report FROM runs WHERE id = ?').get(run.runId)!['report'])
  assert.doesNotMatch(body, /user:kun|critic|approved|verified|contributors/)
  assert.deepEqual(b.db.sql.prepare(`SELECT principal FROM contributions WHERE snapshot_id = 's1'`).all().map(row => row['principal']), ['model:a'])
  assert.throws(() => b.ledger.report(77, { text: 'x' }), /Unknown run/)
})

// ---------- Lost runs ----------

test('L26 reconciling a lost run is one transition that keeps a recovered report', t => {
  const found: RunReport = { snapshot: { id: 's1', base: 'base' } }
  const ways: readonly (readonly [string, RunReport | undefined, (b: Bench) => void, readonly unknown[]])[] = [
    ['nothing found', undefined, () => undefined, ['failed', undefined, 'process gone']],
    ['found', found, () => undefined, ['reported', 'applied', undefined]],
    ['found while blocked', found, b => pause(b), ['reported', 'pending', undefined]],
    ['found after a revision', found, b => { b.ok(revise(1)) }, ['void', undefined, 'goal_revision,question_version']],
    ['found after a revocation', found, b => {
      b.ok({ kind: 'authority', goalId: GOAL, authority: { version: 2, holds: [], perms: [{ permission: 'p', state: 'revoked' }] } })
    }, ['void', undefined, 'authority_version']],
    ['found after a cancel', found, b => { b.ok({ kind: 'cancel', goalId: GOAL, reason: '停' }) }, ['void', undefined, 'goal_cancelled']],
    ['nothing found after a cancel', undefined, b => { b.ok({ kind: 'cancel', goalId: GOAL, reason: '停' }) }, ['void', undefined, 'goal_cancelled']],
  ]
  for (const [name, report, act, expected] of ways) {
    const b = running(t, {}, { authority: { version: 1, holds: [], perms: [{ permission: 'p', state: 'granted' }] } })
    b.ok(register(1, spec({ questionId: 'access', kind: 'authorization', permission: 'p' })))
    ticket(b)
    const run = begin(b, candidateWork(b, { ticketId: 't', requires: [{ questionId: 'access', version: 1 }] }))
    assert.equal(b.ledger.reconcile('kun', run.runId, 'process gone').r, 'rejected', 'still being watched')
    b.ledger.lost(run.runId)
    act(b)
    denied(b.ledger.report(run.runId, found), 'needs_reconcile')
    const [kept] = b.ledger.quarantined(GOAL)
    assert.deepEqual([kept?.reason, kept?.body], ['needs_reconcile', { kind: 'report', runId: run.runId, report: found }])
    denied(b.ledger.reconcile('eve', run.runId, 'process gone'), 'unknown_user')
    denied(b.ledger.reconcile('kun', run.runId, ' '), 'basis_required')
    const before = dump(b.db)
    for (let nth = 1; ; nth++) {
      try {
        done(beside(b, {}, failing(b.db, nth).db).reconcile('kun', run.runId, 'process gone', report))
        assert.ok(nth > 4)
        break
      } catch (error) {
        assert.match(String(error), /injected failure/)
        assert.equal(dump(b.db), before, name)
      }
    }
    assert.deepEqual(applied(b, run.runId), expected, name)
    const decision = b.ledger.decisions(GOAL).filter(item => item.kind === 'reconcile')
    assert.deepEqual(decision.map(item => [item.principal, (item.body as { basis: string }).basis]), [['user:kun', 'process gone']])
    assert.equal(b.ledger.reconcile('kun', run.runId, 'process gone', report).r, 'duplicate')
    denied(b.ledger.reconcile('kun', run.runId, 'other'), 'conflicting_duplicate')
    denied(b.ledger.report(run.runId, { text: '迟到' }), 'conflicting_duplicate')
    assert.deepEqual(applied(b, run.runId), expected, name)
    assert.deepEqual(b.ledger.verify(GOAL), [])

    b.ok({ ...create({ limits: WIDE }), goalId: 'h' } as Command)
    nudge(b, [work({ branch: { id: 'h-main', sourceSnapshotId: 'base' } })], 'h')
    assert.equal(claim(b).goalId, 'h', 'the workspace is free again')
  }
})

test('L27 a goal can be cancelled when its executor lost one run and started another', t => {
  const b = running(t)
  const lost = begin(b, work({ access: 'none' }))
  b.ledger.lost(lost.runId)
  const second = begin(b, work({ access: 'none', root: current(b, 'format'), branch: { id: 'f', sourceSnapshotId: 'base' } }))
  assert.equal(second.executor, lost.executor)
  assert.deepEqual(b.ok({ kind: 'cancel', goalId: GOAL, reason: '停' }).terminate, [second.runId])
  assert.deepEqual([applied(b, lost.runId)[0], applied(b, second.runId)[0]], ['void', 'void'])
})

test('a revoked run that is lost ends only through reconciliation', t => {
  const b = running(t)
  const run = begin(b, work())
  b.ok(revise(1))
  assert.deepEqual(b.ledger.recover().map(item => [item.id, item.status]), [[run.runId, 'void']])
  denied(b.ledger.fail(run.runId, 'x'), 'needs_reconcile')
  done(b.ledger.reconcile('kun', run.runId, '进程已结束'))
  assert.deepEqual(b.ledger.recover(), [])
  assert.throws(() => b.ledger.lost(run.runId), /has ended/)
})

// ---------- Retries and limits ----------

test('L28 new evidence elsewhere does not make the same work new', t => {
  const b = running(t)
  addFact(b, 'elsewhere')
  addFact(b, 'basis')
  const proposal = () => work({ access: 'none', root: current(b, 'basis'), branch: { id: 'basis', sourceSnapshotId: 'base' } })
  nudge(b, [proposal()])
  const measure = (id: string) => {
    nudge(b, [checkFact(b, id)])
    const run = claim(b, 'probe')
    done(b.ledger.report(run.runId, record(run, [['exists', 'pass']])))
  }
  measure('elsewhere')
  assert.deepEqual(refusals(nudge(b, [proposal()])), ['duplicate_work'])
  measure('basis')
  assert.equal(nudge(b, [proposal()]).intents.length, 1)
})

test('L29 checks are repeated only as the same list, through the latest run', t => {
  const both = ['exists', 'rows']
  const fine: Results = [['exists', 'pass'], ['rows', 'pass']]
  const ends: readonly (readonly [string, (b: Bench, run: Claim) => void])[] = [
    ['failed', (b, run) => { done(b.ledger.fail(run.runId, 'quota')) }],
    ['incomplete', (b, run) => { done(b.ledger.report(run.runId, record(run, [['exists', 'pass']]))) }],
    ['retracted', (b, run) => { done(b.ledger.report(run.runId, record(run, fine))); done(b.ledger.retract(run.runId, '环境有误')) }],
  ]
  for (const [name, end] of ends) {
    const b = running(t)
    b.ok(register(1, fact('f', both)))
    const first = begin(b, checkFact(b, 'f', both))
    end(b, first)
    const retryOf = first.runId
    assert.deepEqual(refusals(nudge(b, [checkFact(b, 'f', both), checkFact(b, 'f', ['exists'], { retryOf })])), ['retry_required', 'checks_incomplete'], name)
    const second = begin(b, checkFact(b, 'f', both, { retryOf }))
    end(b, second)
    assert.deepEqual(refusals(nudge(b, [checkFact(b, 'f', both, { retryOf })])), ['already_retried'], name)
    const third = begin(b, checkFact(b, 'f', both, { retryOf: second.runId }))
    done(b.ledger.report(third.runId, record(third, fine)))
    assert.equal(statusOf(b, 'f'), 'closed', name)
    assert.deepEqual(refusals(nudge(b, [checkFact(b, 'f', both)])), ['covered'])
  }
  // An acceptance check may be split when it is new, but not when it is repeated.
  const b = running(t)
  deliver(b, 's1')
  const first = begin(b, checkExport(b))
  done(b.ledger.fail(first.runId, 'quota'))
  const part = (over: Partial<Proposal> = {}) => check(current(b, 'q-acc-export'), ['header'], { branch: { id: 'checks' }, ...over })
  assert.deepEqual(refusals(nudge(b, [part(), part({ retryOf: first.runId })])), ['retry_required', 'retry_mismatch'])
})

test('L29 a retry that was revoked does not use up the retry', t => {
  const b = running(t)
  addFact(b, 'f')
  ticket(b)
  const first = begin(b, checkFact(b, 'f'))
  done(b.ledger.fail(first.runId, 'quota'))
  const retry = checkFact(b, 'f', ['exists'], { retryOf: first.runId })
  nudge(b, [{ ...retry, ticketId: 't' }])
  assert.deepEqual(refusals(nudge(b, [retry])), ['already_retried'])
  cancelTicket(b)
  assert.equal(b.ledger.settle().length, 1)
  assert.equal(nudge(b, [retry]).intents.length, 1)
})

test('L15 reopening and revising are counted per question, whatever branch, mode or version', t => {
  const b = running(t, {}, { limits: { ...WIDE, reopen: 2, revisions: 1 } })
  deliver(b, 's1')
  deliver(b, 's2', { branch: { id: 'second', sourceSnapshotId: 'base' }, mode: 'co_design' })
  nudge(b, [candidateWork(b, { branch: { id: 'third', sourceSnapshotId: 'base' } })])
  assert.deepEqual(waits(b), ['limit_reached'])

  const old = (over: Partial<Proposal>) => work({ access: 'none', reentry: true, root: current(b, 'format'), branch: { id: 'old', sourceSnapshotId: 'base' }, ...over })
  b.ok({ kind: 'reopen', goalId: GOAL, goalRevision: 1, target: FORMAT }, 'r1')
  assert.equal(b.send({ kind: 'reopen', goalId: GOAL, goalRevision: 1, target: FORMAT }, 'r1').r, 'duplicate')
  const again = begin(b, old({}))
  done(b.ledger.fail(again.runId, 'x'))
  nudge(b, [old({ mode: 'exploration', operation: '换个说法' }), old({ retryOf: again.runId })])
  assert.deepEqual(waits(b), ['limit_reached', 'limit_reached', 'ready'])
  rejected(b.send({ kind: 'reopen', goalId: GOAL, goalRevision: 1, target: current(b, 'format') }), 'limit_reached')
})

test('L16 ordinary work cannot use the runs kept for review and acceptance', t => {
  const b = running(t, {}, { limits: { ...WIDE, runs: 6, reserve: { review: 1, acceptance: 1 } } })
  deliver(b, 's1')
  const failed = begin(b, work({ access: 'none', root: current(b, 'format'), branch: { id: 'f', sourceSnapshotId: 'base' } }))
  done(b.ledger.fail(failed.runId, 'quota'))
  b.ledger.lost(begin(b, work({ access: 'none', executor: 'helper', root: FORMAT, operation: '失联', branch: { id: 'f' } })).runId)
  ticket(b)
  const revoked = begin(b, work({ access: 'none', executor: 'author-2', ticketId: 't', root: current(b, 'q-acc-export'), operation: '撤销' }))
  cancelTicket(b)
  assert.deepEqual(b.ledger.settle()[0]?.terminate, [revoked.runId])
  done(b.ledger.fail(revoked.runId, 'stopped'))
  nudge(b, [
    work({ access: 'none', root: current(b, 'q-acc-export'), operation: '再来' }), reviewOf(b, 'critic'),
    checkExport(b, { purpose: 'acceptance' }),
  ])
  assert.deepEqual(waits(b), ['reserved', 'ready', 'ready'])
  const kinds = [claim(b).purpose, claim(b).purpose]
  assert.deepEqual(kinds, ['review', 'acceptance'])
  assert.deepEqual(waits(b), ['limit_reached'])
})

test('L38 a revision counts when it is claimed, not when it is proposed', t => {
  const b = running(t, {}, { limits: { ...WIDE, revisions: 1 } })
  ticket(b)
  nudge(b, [candidateWork(b, { ticketId: 't' }), candidateWork(b, { ticketId: 't' })])
  cancelTicket(b)
  b.ledger.settle()
  assert.deepEqual(statuses(b), ['stale', 'stale'])

  const c = running(t, {}, { limits: { ...WIDE, revisions: 0 } })
  ticket(c)
  const revoked = begin(c, candidateWork(c, { ticketId: 't' }))
  cancelTicket(c)
  c.ledger.settle()
  done(c.ledger.fail(revoked.runId, 'stopped'))
  nudge(c, [candidateWork(c)])
  assert.deepEqual(waits(c), ['limit_reached'], 'claimed and revoked counts')

  nudge(b, [candidateWork(b), candidateWork(b), candidateWork(b)])
  const first = claim(b)
  done(b.ledger.fail(first.runId, 'quota'))
  const original = b.ledger.intents(GOAL).find(item => item.id === first.intentId)!
  nudge(b, [candidateWork(b, { operation: original.definition.operation!, retryOf: first.runId })])
  const second = claim(b)
  done(b.ledger.report(second.runId, { text: '没有改动' }))
  assert.deepEqual(waits(b), ['limit_reached', 'ready'])
  done(b.ledger.report(claim(b).runId, { snapshot: { id: 's1', base: 'base' } }))
  nudge(b, [candidateWork(b)])
  assert.deepEqual(waits(b), ['limit_reached'], 'a new version of the question does not start over')
  b.ok({ kind: 'limits', goalId: GOAL, goalRevision: 1, limits: { ...WIDE, revisions: 2 } })
  assert.deepEqual(waits(b), ['ready'])
})

test('L39 writing excludes reading and writing; frozen copies and lost readers do not wait', t => {
  const kinds = ['write', 'read', 'none'] as const
  const free: Record<string, readonly string[]> = { write: ['none'], read: ['read', 'none'], none: ['write', 'read', 'none'] }
  for (const holding of kinds) {
    for (const wanted of kinds) {
      const b = running(t)
      begin(b, work({ access: holding }))
      nudge(b, [work({ access: wanted, executor: 'author-2', operation: '第二份' })])
      const allowed = free[holding]!.includes(wanted)
      assert.deepEqual(waits(b), [allowed ? 'ready' : 'workspace_busy'], holding + ' then ' + wanted)
      if (!allowed) {
        const id = b.ledger.intents(GOAL).at(-1)!.id
        assert.throws(() => b.db.sql.prepare(`INSERT INTO runs (intent_id, goal_id, executor, principal, access, status, owner, authority_version, claimed_at)
          VALUES (?, ?, 'author-2', 'model:b', ?, 'claimed', 'engine', 1, 1)`).run(id, GOAL, wanted), /workspace busy/)
      }
    }
  }
  const b = running(t)
  const reader = begin(b, work({ access: 'read', root: current(b, 'format'), branch: { id: 'f', sourceSnapshotId: 'base' } }))
  b.ledger.lost(reader.runId)
  const writer = begin(b, work({ operation: '写入' }))
  done(b.ledger.report(writer.runId, { text: 'x' }))
  done(b.ledger.reconcile('kun', reader.runId, '进程已结束', { text: '读到的内容' }))
  assert.deepEqual(applied(b, reader.runId), ['reported', 'rejected', 'workspace_changed'])
})

// ---------- After a restart ----------

test('L34 every waiting reason is shown with what ends it, and claiming agrees with it', t => {
  const seen = new Set<string>()
  const expect = (b: Bench, reason: string, ledger = b.ledger) => {
    const waiting = ledger.brief(GOAL)!.waiting
    const item = waiting.find(entry => entry.reason === reason)
    assert.ok(item, reason + ' not in ' + JSON.stringify(waiting))
    assert.ok(item.until.length > 0)
    seen.add(reason)
    if (!waiting.some(entry => entry.reason === 'ready')) assert.equal(ledger.claim('engine'), undefined, reason)
    return item
  }
  const free = work({ access: 'none' })
  let b = running(t)
  nudge(b, [free])
  expect(b, 'ready')
  expect(b, 'executor_unregistered', beside(b, { registry: { users: ['kun'], executors: [] } }))
  expect(b, 'identity_changed', beside(b, { registry: { users: ['kun'], executors: [{ id: 'author', principal: 'model:z' }] } }))
  addFact(b, 'gate', { impact: 'start' })
  expect(b, 'blocked')

  b = running(t)
  ticket(b)
  nudge(b, [{ ...free, ticketId: 't' }])
  pause(b)
  expect(b, 'ticket_paused')
  resume(b)
  cancelTicket(b)
  assert.deepEqual(waits(b), ['stale'], 'not settled yet')
  seen.add('stale')
  assert.equal(b.ledger.claim('engine'), undefined)
  assert.deepEqual(waits(b), [])

  b = running(t)
  const holder = begin(b, work())
  nudge(b, [{ ...free, operation: '同一执行器' }, work({ access: 'read', executor: 'author-2', operation: '读取' })])
  assert.deepEqual(expect(b, 'executor_busy').runs, [holder.runId])
  assert.deepEqual(expect(b, 'workspace_busy').runs, [holder.runId])
  b.ledger.lost(holder.runId)
  assert.deepEqual(expect(b, 'unresolved_run').runs, [holder.runId])
  assert.deepEqual(b.ledger.brief(GOAL)!.unresolved, [holder.runId])

  b = running(t, {}, { limits: { ...WIDE, runs: 3, reserve: { review: 1, acceptance: 0 } } })
  ticket(b)
  const author = begin(b, candidateWork(b, { ticketId: 't' }))
  pause(b)
  done(b.ledger.report(author.runId, { snapshot: { id: 's1', base: 'base' } }))
  nudge(b, [candidateWork(b)])
  assert.deepEqual(expect(b, 'pending_result').runs, [author.runId])
  resume(b)
  b.ledger.settle()
  nudge(b, [reviewOf(b, 'author')])
  expect(b, 'not_independent')
  begin(b, work({ access: 'none', operation: '用掉普通额度', root: current(b, 'q-acc-export') }))
  nudge(b, [work({ access: 'none', executor: 'author-2', operation: '再多一份', root: current(b, 'q-acc-export') })])
  expect(b, 'reserved')
  b.ok({ kind: 'limits', goalId: GOAL, goalRevision: 1, limits: { ...WIDE, runs: 2 } })
  expect(b, 'limit_reached')

  b = running(t)
  const mixed = begin(b, candidateWork(b))
  done(b.ledger.report(mixed.runId, { snapshot: { id: 's1', base: 'by-hand' } }))
  nudge(b, [reviewOf(b, 'critic')])
  expect(b, 'lineage_unknown')

  b = running(t, { ask })
  const failed = begin(b, candidateWork(b))
  nudge(b, [work({ executor: 'author-2', operation: '另一份' })])
  done(b.ledger.fail(failed.runId, 'x'))
  assert.deepEqual(expect(b, 'paused').questions, [current(b, 'ask:1.0')])
  say(b, 'ask:1.0', 'stop')
  assert.deepEqual(expect(b, 'stopped').questions, [current(b, 'ask:1.0')])
  assert.deepEqual([...seen].sort(), ['blocked', 'executor_busy', 'executor_unregistered', 'identity_changed', 'limit_reached', 'lineage_unknown',
    'not_independent', 'paused', 'pending_result', 'ready', 'reserved', 'stale', 'stopped', 'ticket_paused', 'unresolved_run', 'workspace_busy'])
})

test('a reopened ledger can say what the goal is, what was decided and what the evidence is', t => {
  const b = running(t)
  deliver(b, 's1')
  const run = begin(b, checkExport(b))
  done(b.ledger.report(run.runId, record(run, [['header', 'pass'], ['rows', 'fail']])))
  addFact(b, 'f')
  const again = b.reopen()
  const brief = again.ledger.brief(GOAL)!
  assert.deepEqual([brief.statement, brief.status, brief.goalRevision], ['修复导出', 'active', 1])
  assert.deepEqual(brief.questions.map(item => [item.ref.questionId, item.status, item.text]),
    [['q-acc-export', 'fail', '空表导出含表头'], ['f', 'open', '问题 f']])
  assert.deepEqual(brief.evidence.map(item => [item.check, item.result, item.runId, item.material]),
    [['header', 'pass', run.runId, `raw/${run.runId}/1`], ['rows', 'fail', run.runId, `raw/${run.runId}/2`]])
  assert.ok(brief.decisions.some(item => item.kind === 'answer'))
  assert.equal(again.ledger.brief('none'), undefined)
})

test('L18 replay covers results applied later, reconciled, carried, retracted and dropped', t => {
  const b = running(t)
  ticket(b)
  const lost = begin(b, candidateWork(b, { ticketId: 't' }))
  b.ledger.lost(lost.runId)
  pause(b)
  done(b.ledger.reconcile('kun', lost.runId, '进程已结束', { snapshot: { id: 's1', base: 'base' } }))
  resume(b)
  // The settlement happens inside a command that feeds nothing itself.
  const outcome = nudge(b, [])
  assert.deepEqual(outcome.settled, [{ runId: lost.runId, applied: 'applied' }])
  const run = begin(b, checkExport(b))
  done(b.ledger.report(run.runId, record(run, PASS)))
  b.ok(revise(1))
  done(b.ledger.recite(run.runId, { questionVersion: 3, results: [{ ordinal: 1, result: 'pass' }, { ordinal: 2, result: 'pass' }] }))
  done(b.ledger.retract(run.runId, '环境有误'))
  assert.equal(statusOf(b, 'q-acc-export'), 'open')
  assert.deepEqual(b.ledger.verify(GOAL), [])
  assert.equal(b.ledger.goal(GOAL)?.version, b.ledger.events(GOAL).length)
})

test('B14 a review no longer carries a candidate that turns out to come from files nobody knows', t => {
  const b = running(t)
  deliver(b, 's1')
  const reviewed = begin(b, reviewOf(b, 'critic', { requires: [FORMAT] }))
  done(b.ledger.report(reviewed.runId, { verdict: 'pass' }))
  assert.deepEqual(b.ledger.examine(GOAL)!.review, { runId: reviewed.runId, verdict: 'pass', faults: [] })
  const again = begin(b, work({ root: current(b, 'q-acc-export'), operation: '同样的内容' }))
  done(b.ledger.report(again.runId, { snapshot: { id: 's1', base: '手工改过' } }))
  assert.deepEqual(b.ledger.examine(GOAL)!.review?.faults, ['lineage_unknown'])
})

test('B14 new measurement conditions reopen facts that rest on each other as one change that can be replayed', t => {
  const b = bench(t)
  b.ok(create())
  const one = { questionId: 'one', version: 1 }
  const two = { questionId: 'two', version: 1 }
  b.ok(register(1, fact('one', ['speed'])))
  b.ok(register(1, { ...fact('two', ['exists']), dependsOn: ['one'] }))
  for (const [root, name] of [[one, 'speed'], [two, 'exists']] as const) {
    const run = begin(b, check(root, [name]))
    done(b.ledger.report(run.runId, record(run, [[name, 'pass']])))
  }
  assert.deepEqual([statusOf(b, 'one'), statusOf(b, 'two')], ['closed', 'closed'])
  const warm: Command = { kind: 'measurement', goalId: GOAL, goalRevision: 1, measurement: { start: 'warm' } }
  const before = dump(b.db)
  let nth = 1
  for (; ; nth++) {
    const ledger = new Ledger(failing(b.db, nth).db, { workspace: join(b.path, '..', 'workspace'), registry, policyVersion: 'p1', next: () => [], now: () => 1000 })
    try {
      assert.equal(ledger.command('kun', 'warm', warm).r, 'accepted')
      break
    } catch (error) {
      assert.match(String(error), /injected failure/)
      assert.equal(dump(b.db), before, 'after failed write ' + nth)
    }
  }
  assert.ok(nth > 3)
  assert.deepEqual([statusOf(b, 'one'), statusOf(b, 'two')], ['open', 'waiting_dependency'])
  assert.deepEqual(b.ledger.verify(GOAL), [])
  // The same conditions again change nothing.
  const versions = () => b.ledger.goal(GOAL)!.state.questions.map(item => item.ref.version)
  const reopened = versions()
  b.ok({ ...warm })
  assert.deepEqual(versions(), reopened)
})

test('L22 a command id cannot collide with an input that another event sent along', t => {
  const b = running(t)
  ticket(b)
  const author = begin(b, candidateWork(b, { ticketId: 't' }))
  pause(b)
  done(b.ledger.report(author.runId, { snapshot: { id: 's1', base: 'base' } }))
  resume(b)
  b.ok(register(1, spec({ questionId: 'more', options: ['x', 'y'] })), 'a')
  assert.equal(b.ledger.goal(GOAL)!.state.seen.at(-1)!.inputId.startsWith('cmd:'), false)
  for (const id of ['a#1', 'a.1']) b.ok({ kind: 'reopen', goalId: GOAL, goalRevision: 1, target: current(b, 'more') }, id)
})

// ---------- Details that one of the cases above depends on ----------

const contributors = (b: Bench, id: string) => b.db.sql.prepare('SELECT principal FROM contributions WHERE snapshot_id = ? ORDER BY principal')
  .all(id).map(row => row['principal'])
const complete = (b: Bench, id: string) => b.db.sql.prepare('SELECT lineage_complete AS n FROM snapshots WHERE id = ?').get(id)!['n']
const PASS_BOTH = [{ ordinal: 1, result: 'pass' as const }, { ordinal: 2, result: 'pass' as const }]

test('L33 materials of advice count, findings and checks do not, and an unchanged snapshot has no new author', t => {
  const b = running(t)
  const side = begin(b, work({ executor: 'author-2', branch: { id: 'side', sourceSnapshotId: 'base' } }))
  done(b.ledger.report(side.runId, { snapshot: { id: 'part', base: 'base' } }))
  addFact(b, 'f')
  const probe = begin(b, checkFact(b, 'f'))
  done(b.ledger.report(probe.runId, record(probe, [['exists', 'pass']])))
  const advice = advise(b, 'helper', 'co_design', { materials: ['part'] })
  const finding = advise(b, 'critic', 'exploration')
  deliver(b, 's1', { reports: [advice, finding, probe.runId] })
  assert.deepEqual(contributors(b, 's1'), ['model:a', 'model:b', 'model:h'])

  // Nothing was changed.
  const idle = begin(b, candidateWork(b, { executor: 'critic' }))
  done(b.ledger.report(idle.runId, { snapshot: { id: 's1', base: 's1' } }))
  assert.deepEqual(contributors(b, 's1'), ['model:a', 'model:b', 'model:h'])

  // Going back to an earlier content does not make the snapshot its own source.
  const back = begin(b, candidateWork(b, { materials: ['s1'] }))
  done(b.ledger.report(back.runId, { snapshot: { id: 's1', base: 'base' } }))
  assert.equal(b.db.sql.prepare('SELECT 1 FROM snapshot_sources WHERE snapshot_id = source_id').get(), undefined)

  // A lineage that was once unknown stays unknown.
  const unknown = begin(b, candidateWork(b))
  done(b.ledger.report(unknown.runId, { snapshot: { id: 's1', base: 'by-hand' } }))
  assert.equal(complete(b, 's1'), 0)
  deliver(b, 's1')
  assert.equal(complete(b, 's1'), 0)
})

test('L33 what is learned later about a source also counts for everything made from it', t => {
  const b = running(t)
  // Work that is not meant to be the candidate, so the candidate stays what it is.
  const aside = (executor: string, id: string, base: string) => {
    nudge(b, [work({ executor, root: current(b, 'q-acc-export'), branch: { id: 'side-' + ++ids, sourceSnapshotId: 'base' }, operation: '旁支 ' + ids })])
    const run = b.ledger.claim('engine', executor)!
    done(b.ledger.report(run.runId, { snapshot: { id, base } }))
  }
  aside('author', 's1', 'base')
  deliver(b, 's2', { executor: 'author-2', materials: ['s1'] })
  deliver(b, 's3', { executor: 'author-2', materials: ['s2'] })
  assert.deepEqual(b.ledger.independentReviewers(GOAL, []), ['critic', 'helper', 'probe', 'probe-2'])

  // The critic arrives at the same s1, and from s3 at that: a circle must not hang.
  aside('critic', 's1', 's3')
  assert.equal(b.ledger.goal(GOAL)!.state.candidate.snapshotId, 's3')
  nudge(b, [reviewOf(b, 'critic'), reviewOf(b, 'helper')])
  assert.deepEqual(waits(b), ['not_independent', 'ready'])
  assert.equal(b.ledger.claim('engine', 'critic'), undefined, 'the critic gets no review of its own work')
  assert.deepEqual(b.ledger.independentReviewers(GOAL, []), ['helper', 'probe', 'probe-2'])

  aside('author', 's1', 'by-hand')
  assert.deepEqual(waits(b), ['not_independent', 'lineage_unknown'])
  assert.deepEqual(b.ledger.independentReviewers(GOAL, []), [])
})

test('L12 an executor id that stood for somebody else before gets no work', t => {
  const b = running(t)
  advise(b, 'author', 'exploration')
  const renamed = beside(b, {
    registry: { ...registry, executors: [{ id: 'author', principal: 'model:new' }] }, next: () => [work({ access: 'none', operation: '换人之后' })],
  })
  renamed.command('kun', 'rename', { kind: 'limits', goalId: GOAL, goalRevision: 1, limits: WIDE })
  assert.equal(b.ledger.intents(GOAL).at(-1)?.work.actor, 'model:new')
  assert.deepEqual(renamed.brief(GOAL)!.waiting.map(item => item.reason), ['identity_changed'])
})

test('L6 an unknown reader of one goal does not hold back the same question id of another', t => {
  const b = running(t)
  b.ok({ ...create({ limits: WIDE }), goalId: 'h' } as Command)
  b.ledger.lost(begin(b, work({ access: 'read' })).runId)
  nudge(b, [work({ access: 'read', branch: { id: 'h-main', sourceSnapshotId: 'base' } })], 'h')
  assert.deepEqual(waits(b, 'h'), ['ready'])
})

test('L24 a waiting check does not hold back writers', t => {
  const b = running(t)
  ticket(b)
  addFact(b, 'f')
  const run = begin(b, checkFact(b, 'f', ['exists'], { ticketId: 't' }))
  pause(b)
  const outcome = done(b.ledger.report(run.runId, record(run, [['exists', 'pass']])))
  assert.deepEqual([outcome.run, outcome.settled], [{ runId: run.runId, status: 'reported', applied: 'pending' }, []])
  nudge(b, [candidateWork(b)])
  assert.deepEqual(waits(b), ['ready'])
  // Neither a result that waits nor an unknown run can be given to somebody as a report.
  assert.deepEqual(refusals(nudge(b, [work({ access: 'none', operation: '引用', reports: [run.runId] }),
    work({ access: 'none', operation: '引用', reports: [99] })])), ['report_unknown', 'report_unknown'])
})

test('L39 a lost reader without any writer in the meantime is reconciled normally', t => {
  const b = running(t)
  const before = begin(b, work())
  done(b.ledger.report(before.runId, { text: 'x' }))
  const reader = begin(b, work({ access: 'read', operation: '读取' }))
  b.ledger.lost(reader.runId)
  done(b.ledger.reconcile('kun', reader.runId, '进程已结束', { text: '读到的内容' }))
  assert.deepEqual(applied(b, reader.runId), ['reported', 'none', undefined])
})

test('L15 a retry of work on an old path is not counted as another reopening', t => {
  const b = running(t, {}, { limits: { ...WIDE, reopen: 2 } })
  const old = (over: Partial<Proposal> = {}) => work({ access: 'none', reentry: true, operation: '旧路径', ...over })
  const first = begin(b, old())
  done(b.ledger.fail(first.runId, 'quota'))
  done(b.ledger.fail(begin(b, old({ retryOf: first.runId })).runId, 'quota'))
  nudge(b, [old({ operation: '第二次' })])
  assert.deepEqual(waits(b), ['ready'])
})

test('L28 a check that was judged again for this version is covered, whoever proposes it', t => {
  const b = running(t)
  deliver(b, 's1')
  const run = begin(b, checkExport(b))
  done(b.ledger.report(run.runId, record(run, PASS)))
  b.ok(revise(1))
  done(b.ledger.recite(run.runId, { questionVersion: 3, results: PASS_BOTH }))
  assert.deepEqual(refusals(nudge(b, [checkExport(b), checkExport(b, { executor: 'probe-2' })])), ['covered', 'covered'])
})

test('L28 the same words on other reports are other work', t => {
  const b = running(t)
  const [one, two] = [advise(b, 'helper', 'co_design'), advise(b, 'critic', 'co_design')]
  const on = (reports: readonly number[]) => work({ access: 'none', operation: '归纳', mode: 'synthesis', reports })
  assert.deepEqual(refusals(nudge(b, [on([one]), on([two]), on([one, two]), on([two, one, one])])), ['duplicate_work'])
})

test('L13 judging again covers exactly the observations that are still required', t => {
  const b = running(t)
  deliver(b, 's1')
  const run = begin(b, checkExport(b))
  done(b.ledger.report(run.runId, record(run, PASS)))
  b.ok(revise(1, { criteria: [criterion({ version: 2, requiredChecks: ['header'] })] }))
  const judge = (results: readonly { readonly ordinal: number, readonly result: 'pass' | 'fail' }[]) =>
    b.ledger.recite(run.runId, { questionVersion: 3, results })
  denied(judge(PASS_BOTH), 'incomplete')
  denied(judge([{ ordinal: 2, result: 'pass' }]), 'incomplete')
  denied(judge([{ ordinal: 1, result: 'maybe' as 'pass' }]), 'incomplete')
  denied(judge([]), 'incomplete')
  done(judge([{ ordinal: 1, result: 'pass' }]))
  assert.equal(statusOf(b, 'q-acc-export'), 'pass')
  b.ok(revise(2, { criteria: [criterion({ version: 3 })] }))
  b.ok({ kind: 'cancel', goalId: GOAL, reason: '停' })
  denied(b.ledger.recite(run.runId, { questionVersion: 4, results: PASS_BOTH }), 'goal_cancelled')
  const author = b.ledger.runs(GOAL)[0]!
  denied(b.ledger.recite(author.id, { questionVersion: 4, results: [] }), 'goal_cancelled')
})

test('L40 retracting withdraws only the evidence of that run, and none from a cancelled goal', t => {
  const b = running(t)
  deliver(b, 's1')
  const one = (name: string) => {
    const run = begin(b, check(current(b, 'q-acc-export'), [name], { branch: { id: 'checks', sourceSnapshotId: 'base' } }))
    done(b.ledger.report(run.runId, record(run, [[name, 'pass']])))
    return run
  }
  const [header, rows] = [one('header'), one('rows')]
  denied(b.ledger.recite(b.ledger.runs(GOAL)[0]!.id, { questionVersion: 2, results: [] }), 'nothing_to_recite')
  done(b.ledger.retract(header.runId, '环境有误'))
  assert.deepEqual(b.ledger.brief(GOAL)!.evidence.map(item => item.check), ['rows'])
  b.ok({ kind: 'cancel', goalId: GOAL, reason: '停' })
  const { state } = b.ledger.goal(GOAL)!
  done(b.ledger.retract(rows.runId, '环境有误'))
  assert.deepEqual(b.ledger.goal(GOAL)!.state, state)
})

test('L21 a wrong count or a check in place of another makes the record unusable', t => {
  for (const [reason, results, count] of [
    ['record_invalid', [['exists', 'pass'], ['rows', 'pass']], 3], ['incomplete', [['exists', 'pass'], ['speed', 'pass']], 2],
  ] as const) {
    const b = running(t)
    b.ok(register(1, fact('f', ['exists', 'rows'])))
    const run = begin(b, checkFact(b, 'f', ['exists', 'rows']))
    // A check hands back evidence only; a snapshot in its report is not kept.
    done(b.ledger.report(run.runId, { ...record(run, results, { count }), snapshot: { id: 'x', base: 'base' } }))
    assert.deepEqual(applied(b, run.runId), ['reported', 'rejected', reason])
    assert.equal(keptAs(b, 'x'), 0)
  }
})
const keptAs = (b: Bench, id: string) => Number(b.db.sql.prepare('SELECT count(*) AS n FROM snapshots WHERE id = ?').get(id)!['n'])

test('evidence for a question without a candidate names no snapshot', t => {
  const b = running(t)
  addFact(b, 'f')
  const run = begin(b, checkFact(b, 'f'))
  done(b.ledger.report(run.runId, record(run, [['exists', 'pass']])))
  const question = b.ledger.goal(GOAL)!.state.questions.find(item => item.ref.questionId === 'f')!
  assert.deepEqual(question.evidence.map(item => item.snapshotId), [null])
  assert.equal(b.ledger.brief(GOAL)!.evidence[0]?.snapshotId, 'base', 'what the check looked at is still known')
})

test('malformed proposals and reports about runs are refused', t => {
  const b = running(t)
  addFact(b, 'f')
  assert.deepEqual(refusals(nudge(b, [
    work({ access: 'read', produces: 'candidate' }), reviewOf(b, 'critic', { produces: 'candidate' }), checkFact(b, 'f', ['exists'], { reentry: true }),
    work({ access: 'none', retryOf: 1.5 }), work({ access: 'none', reports: ['1'] as unknown as number[] }),
  ])), Array(5).fill('invalid_proposal'))
  const run = begin(b, work())
  const before = dump(b.db)
  for (const report of [{ snapshot: { id: '', base: 'base' } }, { verdict: 'fine' }, { text: 1 }]) {
    assert.throws(() => b.ledger.report(run.runId, report as unknown as RunReport), /Invalid report/)
  }
  assert.throws(() => b.ledger.fail(run.runId, ' '), /Empty value/)
  assert.equal(dump(b.db), before)
})

// ---------- Independent processes ----------

const LEDGER_URL = new URL('../src/ledger.ts', import.meta.url).href
const STORE_URL = new URL('../src/store.ts', import.meta.url).href

// Runs each body in a process of its own; all of them are ready before any starts.
async function race(b: Bench, bodies: readonly string[]): Promise<unknown[]> {
  const dir = join(b.path, '..')
  const gate = join(dir, 'gate-' + ++ids)
  const children = bodies.map((body, index) => {
    const source = `
      import { existsSync, writeFileSync } from 'node:fs'
      import { Ledger } from ${JSON.stringify(LEDGER_URL)}
      import { openDatabase, Store } from ${JSON.stringify(STORE_URL)}
      const db = openDatabase(${JSON.stringify(b.path)})
      const ledger = new Ledger(db, { workspace: ${JSON.stringify(join(dir, 'workspace'))}, registry: ${JSON.stringify(registry)},
        policyVersion: 'p1', next: () => [] })
      const store = new Store(db)
      writeFileSync(${JSON.stringify(`${gate}-${index}`)}, '')
      while (!existsSync(${JSON.stringify(gate)})) {}
      const result = (() => { ${body} })()
      db.close()
      console.log(JSON.stringify(result ?? null))`
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', source])
    let out = ''
    let err = ''
    child.stdout.on('data', data => { out += data })
    child.stderr.on('data', data => { err += data })
    return new Promise<unknown>((resolve, reject) => child.once('close', code => {
      if (code === 0) resolve(JSON.parse(out) as unknown)
      else reject(new Error(err))
    }))
  })
  const all = Promise.all(children)
  const ready = () => bodies.every((_, index) => existsSync(`${gate}-${index}`))
  const waiting = (async () => {
    for (let i = 0; i < 2000 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 5))
    writeFileSync(gate, '')
  })()
  const [results] = await Promise.all([all, waiting])
  return results
}
const ROUNDS = 5

test('L4 two processes answer at once: one answer counts', async t => {
  for (let round = 0; round < ROUNDS; round++) {
    const b = started(t)
    const send = (choice: string) => `return ledger.command('kun', ${JSON.stringify('c-' + choice)}, ${JSON.stringify(answer(choice))})`
    const results = await race(b, [send('csv'), send('xlsx')]) as CommandResult[]
    assert.deepEqual(results.map(item => item.r).sort(), ['accepted', 'rejected'])
    rejected(results.find(item => item.r === 'rejected')!, 'already_closed')
    assert.equal(b.ledger.decisions(GOAL).filter(item => item.kind === 'answer').length, 1)
  }
})

test('L4 L35 two processes claim at once: neither one intent nor the last ordinary run is given out twice', async t => {
  for (let round = 0; round < ROUNDS; round++) {
    const b = running(t, {}, { limits: { ...WIDE, runs: 2, reserve: { review: 1, acceptance: 0 } } })
    nudge(b, [work({ access: 'none' }), work({ access: 'none', executor: 'author-2', operation: '第二份' })])
    const results = await race(b, [`return ledger.claim('a')`, `return ledger.claim('b')`]) as (Claim | null)[]
    assert.equal(results.filter(item => item !== null).length, 1)
    assert.deepEqual(waits(b), ['reserved'])

    const c = running(t)
    nudge(c, [work({ access: 'none' })])
    const single = await race(c, [`return ledger.claim('a')`, `return ledger.claim('b')`]) as (Claim | null)[]
    assert.equal(single.filter(item => item !== null).length, 1)
    assert.equal(count(c.db, 'runs'), 1)
  }
})

test('L31 W4 two processes claim at once: one of them gets to write, tickets and goals alike', async t => {
  for (let round = 0; round < ROUNDS; round++) {
    const b = running(t)
    const store = new Store(b.db)
    store.create(oldTask('t'))
    nudge(b, [work({ executor: 'critic' })])
    const mixed = await race(b, [`return store.claim('a')`, `return ledger.claim('b')`])
    assert.equal(mixed.filter(item => item !== null).length, 1, JSON.stringify(mixed))

    const c = running(t)
    const other = new Store(c.db)
    other.create(oldTask('t', 'one'))
    other.create(oldTask('u', 'two'))
    const tickets = await race(c, [`return store.claim('a', 'one')`, `return store.claim('b', 'two')`])
    assert.equal(tickets.filter(item => item !== null).length, 1, JSON.stringify(tickets))
    assert.equal(count(c.db, 'occupancy'), 1)
  }
})

// ---------- B12: questions of the engine, holding, permits ----------
// Case numbers from here on are those of section 9 in docs/reviews/B12-claude-r3.md.

const ask = ({ run, verdict }: Ended): readonly Ask[] => (verdict === 'dispute' ? [DISPUTED] : run.stop?.asks?.map(({ text, options }) =>
  ({ text, options: { ...Object.fromEntries(options.map(item => ['x:' + item.id, item.text])), stop: '停止' } })) ?? [FAILED])
const say = (b: Bench, questionId: string, choose: string, id?: string) => b.ok(answer(choose, current(b, questionId), revision(b)), id)
const about = (b: Bench, kind: 'reopen' | 'withdraw', questionId: string) =>
  b.send({ kind, goalId: GOAL, goalRevision: revision(b), target: current(b, questionId) })
const reopen = (b: Bench, questionId: string): Outcome => {
  const result = about(b, 'reopen', questionId)
  if (result.r !== 'accepted') assert.fail(JSON.stringify(result))
  return result.outcome
}
const hold = (b: Bench) => {
  const found = b.ledger.brief(GOAL)!.hold
  return found && [found.reason, ...found.questions.map(item => item.ref.questionId)]
}
const asked = (b: Bench) => b.ledger.goal(GOAL)!.state.questions.map(item => item.ref.questionId).filter(id => id.startsWith('ask:'))
const optionsOf = (b: Bench, questionId: string) => Object.keys(b.ledger.question(GOAL, questionId)!.options).sort()

test('N5 N6 registering, claiming and settling treat a question of the engine alike, also after a restart', t => {
  let b = running(t, { ask })
  for (const id of ['f1', 'f2', 'f3', 'f4']) addFact(b, id)
  const [writing] = nudge(b, [candidateWork(b)]).intents
  nudge(b, [checkFact(b, 'f1')])
  const failed = claim(b, 'probe')
  assert.deepEqual(hold(b), undefined)
  done(b.ledger.fail(failed.runId, 'executor error'))

  // Not answered: registered writing waits, new writing is refused, checks go on and count.
  assert.deepEqual([waits(b), hold(b)], [['paused'], ['paused', 'ask:1.0']])
  assert.equal(b.ledger.claim('engine'), undefined)
  assert.deepEqual(b.ledger.ready(), [])
  assert.deepEqual(refusals(nudge(b, [candidateWork(b), work({ access: 'none' }), reviewOf(b, 'critic', { requires: [] })])).slice(0, 2), ['paused', 'paused'])
  const other = begin(b, checkFact(b, 'f2'))
  done(b.ledger.report(other.runId, record(other, [['exists', 'pass']])))
  assert.deepEqual(applied(b, other.runId).slice(0, 2), ['reported', 'applied'])

  // Answered with stop: nothing is registered or claimed any more, whatever its purpose.
  nudge(b, [checkFact(b, 'f3')])
  say(b, 'ask:1.0', 'stop')
  assert.deepEqual([waits(b), hold(b)], [['stopped', 'stopped'], ['stopped', 'ask:1.0']])
  assert.deepEqual(refusals(nudge(b, [checkFact(b, 'f4'), candidateWork(b)])), ['stopped', 'stopped'])
  b = b.reopen()
  assert.deepEqual([waits(b), hold(b), b.ledger.claim('engine')], [['stopped', 'stopped'], ['stopped', 'ask:1.0'], undefined])

  // Reopened it is a question without an answer, and another answer lets everything go on.
  reopen(b, 'ask:1.0')
  assert.deepEqual(waits(b), ['paused', 'ready'])
  say(b, 'ask:1.0', 'retry')
  assert.deepEqual([waits(b), hold(b)], [['ready', 'ready'], undefined])
  assert.deepEqual(b.ledger.ready().map(item => item.intentId)[0], writing)
})

test('N5 one stop outweighs every other question', t => {
  const b = running(t, { ask })
  addFact(b, 'f1')
  addFact(b, 'f2')
  nudge(b, [checkFact(b, 'f1')])
  nudge(b, [checkFact(b, 'f2', ['exists'], { executor: 'probe-2' })])
  const [one, two] = [claim(b), claim(b)]
  done(b.ledger.fail(one.runId, 'x'))
  done(b.ledger.fail(two.runId, 'x'))
  assert.deepEqual(hold(b), ['paused', 'ask:1.0', 'ask:2.0'])
  say(b, 'ask:1.0', 'stop')
  assert.deepEqual(hold(b), ['stopped', 'ask:1.0'])
  say(b, 'ask:2.0', 'retry')
  assert.deepEqual(hold(b), ['stopped', 'ask:1.0'])
})

test('N6 results that arrive while the goal is held wait, checks only for a stop, and count once afterwards', t => {
  const b = running(t, { ask })
  addFact(b, 'f1')
  addFact(b, 'f2')
  const failed = begin(b, checkFact(b, 'f1'))
  done(b.ledger.fail(failed.runId, 'x'))
  say(b, 'ask:1.0', 'retry')
  const writer = begin(b, candidateWork(b))
  const checker = begin(b, checkFact(b, 'f2'))
  assert.deepEqual(reopen(b, 'ask:1.0').terminate, [], 'neither is stopped')
  const waiting = done(b.ledger.report(writer.runId, { snapshot: { id: 's1', base: writer.inputSnapshot } }))
  assert.equal(waiting.run?.applied, 'pending')
  say(b, 'ask:1.0', 'stop')
  done(b.ledger.report(checker.runId, record(checker, [['exists', 'pass']])))
  assert.equal(applied(b, checker.runId)[1], 'pending')

  // Reopened: the check counts, the writing goes on waiting.
  assert.deepEqual(reopen(b, 'ask:1.0').settled.map(item => [item.runId, item.applied]), [[checker.runId, 'applied']])
  assert.deepEqual(say(b, 'ask:1.0', 'retry').settled.map(item => [item.runId, item.applied]), [[writer.runId, 'applied']])
  assert.equal(b.ledger.goal(GOAL)!.state.candidate.snapshotId, 's1')
  assert.deepEqual(b.ledger.settle(), [])
  assert.deepEqual(b.ledger.verify(GOAL), [])
})

test('N7 only answering the question itself lifts a stop', t => {
  const b = running(t, { ask })
  nudge(b, [candidateWork(b)])
  const run = claim(b)
  done(b.ledger.fail(run.runId, 'x'))
  say(b, 'ask:1.0', 'stop')
  const question = (id: string, over: Partial<Body<'register'>> = {}) => b.send(register(revision(b), spec({ questionId: id, options: ['go'] }), over))
  rejected(about(b, 'withdraw', 'ask:1.0'), 'engine_question')
  rejected(question('ask:1.0', { expectedVersion: 1 }), 'engine_question')
  rejected(question('ask:9.0'), 'engine_question')
  assert.deepEqual(asked(b), ['ask:1.0'])

  // Nothing that changes the goal around it touches the question.
  b.ok(revise(1, { statement: '换个目标' }))
  b.ok({ kind: 'measurement', goalId: GOAL, goalRevision: 2, measurement: { start: 'warm' } })
  b.ok({ kind: 'authority', goalId: GOAL, authority: { version: 2, holds: [], perms: [] } })
  b.ok({ kind: 'rules', goalId: GOAL, goalRevision: 2, version: 2, rules: [] })
  b.ok({ kind: 'limits', goalId: GOAL, goalRevision: 2, limits: { ...WIDE, reopen: 20 } })
  assert.deepEqual(hold(b), ['stopped', 'ask:1.0'])
  assert.deepEqual(refusals(nudge(b, [candidateWork(b)])), ['stopped'])
  reopen(b, 'ask:1.0')
  say(b, 'ask:1.0', 'retry')
  assert.equal(nudge(b, [candidateWork(b)]).intents.length, 1)
})

test('N7 without reopenings left, raising the limit is possible while stopped', t => {
  const b = running(t, { ask }, { limits: { ...WIDE, reopen: 0 } })
  const run = begin(b, candidateWork(b))
  done(b.ledger.fail(run.runId, 'x'))
  say(b, 'ask:1.0', 'stop')
  rejected(about(b, 'reopen', 'ask:1.0'), 'limit_reached')
  b.ok({ kind: 'limits', goalId: GOAL, goalRevision: 1, limits: { ...WIDE, reopen: 1 } })
  reopen(b, 'ask:1.0')
  assert.deepEqual(hold(b), ['paused', 'ask:1.0'])
})

for (const when of ['before it is claimed', 'while it runs', 'while its result waits', 'after its result counted'] as const) {
  test('N8 changing the answer that allowed a retry, ' + when, t => {
    const b = running(t, { ask })
    addFact(b, 'g', { impact: 'none' })
    const proposal = candidateWork(b)
    const first = begin(b, proposal)
    done(b.ledger.fail(first.runId, 'x'))
    const again = (permit?: QuestionRef): Proposal => ({ ...proposal, retryOf: first.runId, ...(permit === undefined ? {} : { permit }) })
    // Neither without the answer nor with something else in its place.
    say(b, 'ask:1.0', 'retry')
    const old = current(b, 'ask:1.0')
    assert.deepEqual(refusals(nudge(b, [again(), again(current(b, 'format')), again({ ...old, version: 9 })])),
      ['permit_required', 'permit_required', 'permit_required'])
    const [retry] = nudge(b, [again(old)]).intents
    assert.ok(retry)

    const run = when === 'before it is claimed' ? undefined : claim(b)
    if (when === 'while its result waits') {
      // Another failure holds the goal, so the finished retry has to wait.
      done(b.ledger.fail(begin(b, checkFact(b, 'g')).runId, 'x'))
      done(b.ledger.report(run!.runId, { snapshot: { id: 's1', base: 'base' } }))
      assert.equal(applied(b, run!.runId)[1], 'pending')
    }
    if (when === 'after its result counted') done(b.ledger.report(run!.runId, { snapshot: { id: 's1', base: 'base' } }))

    const outcome = reopen(b, 'ask:1.0')
    const intent = () => b.ledger.intents(GOAL).find(item => item.id === retry)!
    if (when === 'after its result counted') {
      assert.deepEqual([intent().status, applied(b, run!.runId)[1], hold(b)], ['done', 'applied', ['paused', 'ask:1.0']])
      return
    }
    assert.deepEqual([intent().status, intent().reason], ['stale', 'permit_revoked'])
    assert.deepEqual(outcome.terminate, when === 'while it runs' ? [run!.runId] : [])
    if (when === 'while it runs') {
      // It keeps the workspace until it has ended, and what it returns only stays on record.
      assert.deepEqual(b.ledger.brief(GOAL)!.unresolved, [run!.runId])
      done(b.ledger.report(run!.runId, { snapshot: { id: 'late', base: 'base' } }))
      assert.equal(applied(b, run!.runId)[0], 'void')
    }
    if (when === 'while its result waits') {
      assert.deepEqual(applied(b, run!.runId), ['reported', 'discarded', 'permit_revoked'])
      say(b, 'ask:3.0', 'retry')
    }
    assert.equal(b.ledger.goal(GOAL)!.state.candidate.snapshotId, null)

    // Allowed again: exactly one more, under the new answer.
    say(b, 'ask:1.0', 'retry')
    assert.deepEqual(refusals(nudge(b, [again(old)])), ['permit_required'])
    const more = nudge(b, [again(current(b, 'ask:1.0')), again(current(b, 'ask:1.0'))])
    assert.deepEqual([more.intents.length, refusals(more)], [1, ['already_retried']])
    assert.equal(b.ledger.intents(GOAL).at(-1)!.context.identity, intent().context.identity)
  })
}

test('N15 why an executor stopped is checked, kept, and grants nothing', t => {
  const b = running(t, { ask })
  const run = begin(b, candidateWork(b))
  const options = [{ id: 'stop', text: '甲' }, { id: 'retry', text: '乙' }]
  const stop = { cause: 'tradeoff', asks: [{ text: '用哪种？', options }], approved: true } as unknown as Stop
  const before = dump(b.db)
  for (const bad of [{ cause: 'root' }, {}, { cause: 'quota', asks: stop.asks }, { cause: 'tradeoff', asks: [] },
    { cause: 'tradeoff', asks: [{ text: 'x'.repeat(501), options }] }]) {
    assert.throws(() => b.ledger.fail(run.runId, 'blocked', undefined, bad as unknown as Stop), /Invalid/)
  }
  assert.equal(dump(b.db), before)

  done(b.ledger.fail(run.runId, 'blocked', undefined, stop))
  assert.deepEqual(b.ledger.runs(GOAL)[0]?.stop, { cause: 'tradeoff', asks: [{ text: '用哪种？', options }] })
  assert.deepEqual(b.views.at(-1)!.runs[0]?.stop, b.ledger.runs(GOAL)[0]?.stop, 'the policy sees it')
  assert.equal(b.ledger.runs(GOAL)[0]?.report, undefined)
  assert.equal(b.ledger.fail(run.runId, 'blocked', undefined, stop).r, 'duplicate')
  denied(b.ledger.fail(run.runId, 'blocked', undefined, { cause: 'quota' }), 'conflicting_duplicate')
  assert.deepEqual([b.ledger.quarantined(GOAL).length, asked(b)], [1, ['ask:1.0']])

  // What the executor calls stop or retry is only one of its options.
  assert.deepEqual(optionsOf(b, 'ask:1.0'), ['stop', 'x:retry', 'x:stop'])
  say(b, 'ask:1.0', 'x:stop')
  assert.equal(hold(b), undefined)
  assert.deepEqual(b.ledger.choices(GOAL).map(item => [item.question, item.choice]), [['问题 format', '选项 csv'], ['用哪种？', '甲']])
  assert.deepEqual(b.ledger.verify(GOAL), [])
})

const asks: Readonly<Record<string, LedgerOptions['ask']>> = {
  'as given': ask,
  'that throws': () => { throw new Error('policy bug') },
  'without stop': () => [{ text: '继续？', options: { retry: '再试' } }],
  'that is empty': () => [],
  'that is no list': () => null as unknown as readonly Ask[],
  'with one bad question among good ones': ended => [...ask(ended), { text: ' ', options: { stop: '停止' } }],
}
for (const [name, broken] of Object.entries(asks)) {
  test('N20 every end that needs the user leads to one question that has a way on; question ' + name, t => {
    const b = running(t, { ask: broken! })
    deliver(b, 's1')
    const failed = begin(b, checkExport(b))
    done(b.ledger.fail(failed.runId, 'x'))
    assert.deepEqual([asked(b), optionsOf(b, 'ask:2.0')], [['ask:2.0'], ['retry', 'stop']])
    say(b, 'ask:2.0', 'retry')

    // A rejected report.
    const refused = begin(b, checkExport(b, { retryOf: failed.runId, permit: current(b, 'ask:2.0') }))
    assert.equal(done(b.ledger.report(refused.runId, {})).run?.applied, 'rejected')
    assert.deepEqual(optionsOf(b, 'ask:3.0'), ['retry', 'stop'])
    say(b, 'ask:3.0', 'retry')

    // A dispute that counts at once.
    const review = begin(b, reviewOf(b, 'critic', { requires: [] }))
    done(b.ledger.report(review.runId, { verdict: 'dispute', text: '异议' }))
    assert.deepEqual([asked(b), optionsOf(b, 'ask:4.0')], [['ask:2.0', 'ask:3.0', 'ask:4.0'], ['review_again', 'revise', 'stop']])
    assert.equal(b.ledger.report(review.runId, { verdict: 'dispute', text: '异议' }).r, 'duplicate')
    say(b, 'ask:4.0', 'review_again')
    const second = reviewOf(b, 'critic', { requires: [current(b, 'ask:4.0')] })
    assert.equal(nudge(b, [second]).intents.length, 1)
    assert.deepEqual(b.ledger.verify(GOAL), [])
  })
}

test('N20 a dispute that waits is asked about when it counts, and each of several results on its own', t => {
  let broken = false
  const b = running(t, { ask: ended => { if (broken && ended.run.id === 3) throw new Error('policy bug'); return ask(ended) } })
  addFact(b, 'f')
  deliver(b, 's1')
  done(b.ledger.fail(begin(b, checkFact(b, 'f')).runId, 'x'))
  say(b, 'ask:2.0', 'retry')
  nudge(b, [reviewOf(b, 'critic', { requires: [] }), reviewOf(b, 'helper', { requires: [], seat: 'second' })])
  const [one, two] = [claim(b), claim(b)]
  reopen(b, 'ask:2.0')
  done(b.ledger.report(one.runId, { verdict: 'dispute', text: '一' }))
  done(b.ledger.report(two.runId, { verdict: 'dispute', text: '二' }))
  assert.deepEqual([applied(b, one.runId)[1], applied(b, two.runId)[1], asked(b)], ['pending', 'pending', ['ask:2.0']])

  broken = true
  const outcome = say(b, 'ask:2.0', 'retry')
  assert.deepEqual(outcome.settled.map(item => [item.runId, item.applied]), [[one.runId, 'none'], [two.runId, 'none']])
  assert.deepEqual(asked(b), ['ask:2.0', 'ask:3.0', 'ask:4.0'])
  for (const id of ['ask:3.0', 'ask:4.0']) assert.deepEqual(optionsOf(b, id), ['review_again', 'revise', 'stop'])
})

test('N20 a lost run is asked about once its end is confirmed, a revoked one never', t => {
  const b = running(t, { ask })
  const lost = begin(b, candidateWork(b))
  b.ledger.recover()
  assert.deepEqual(asked(b), [])
  done(b.ledger.reconcile('kun', lost.runId, '进程已结束'))
  assert.deepEqual([asked(b), optionsOf(b, 'ask:1.0')], [['ask:1.0'], ['retry', 'stop']])
  say(b, 'ask:1.0', 'retry')
  const revoked = begin(b, candidateWork(b, { requires: [current(b, 'format')] }))
  reopen(b, 'format')
  done(b.ledger.fail(revoked.runId, 'terminated'))
  assert.deepEqual(asked(b), ['ask:1.0'])
})

test('N20 a question number that is taken does not keep a run from ending', t => {
  // Older programs let users register any id.
  const b = running(t, { ask })
  const run = begin(b, candidateWork(b))
  const state = JSON.parse(String(b.db.sql.prepare('SELECT body FROM goals').get()!['body'])) as { questions: { ref: { questionId: string } }[] }
  const taken = state.questions.find(item => item.ref.questionId === 'format')!
  taken.ref.questionId = 'ask:1.0'
  Object.assign((taken as unknown as { origin: { spec: { questionId: string } } }).origin.spec, { questionId: 'ask:1.0' })
  b.db.sql.prepare('UPDATE goals SET body = ?').run(JSON.stringify(state))
  done(b.ledger.fail(run.runId, 'x'))
  assert.deepEqual(asked(b), ['ask:1.0', 'ask:1.1'])
  assert.deepEqual(optionsOf(b, 'ask:1.1'), ['retry', 'stop'])
  assert.deepEqual(refusals(nudge(b, [candidateWork(b)])), ['paused'])
})

test('N22 a goal always has a required criterion', t => {
  const b = bench(t)
  const none = [[], [criterion({ required: false })]]
  for (const criteria of none) rejected(b.send(create({ criteria }), 'c1'), 'required_criterion_missing')
  assert.equal(b.ledger.goal(GOAL), undefined)
  const created = b.ok(create(), 'c1')
  const before = dump(b.db)
  for (const criteria of none) rejected(b.send(revise(1, { criteria }), 'r1'), 'required_criterion_missing')
  assert.equal(dump(b.db), before)
  const revised = b.ok(revise(1, { criteria: [criterion(), criterion({ criterionId: 'more', required: false })] }), 'r1')
  assert.equal(revised.goalRevision, 2)
  assert.deepEqual(b.send(create(), 'c1'), { r: 'duplicate', outcome: created })
})

test('T6 a ticket and the work tied to it change together or not at all', t => {
  const b = running(t)
  const store = new Store(b.db)
  store.create(oldTask('t'))
  nudge(b, [candidateWork(b, { ticketId: 't' })])
  const step = () => {
    const { ticket, version } = store.read('t')!
    store.update('t', version, cancel(ticket, 'user'))
    return b.ledger.settle()
  }
  const before = dump(b.db)
  assert.throws(() => b.db.atomic(() => {
    assert.equal(step().length, 1)
    throw new Error('stop')
  }), /stop/)
  assert.equal(dump(b.db), before)
  for (let nth = 1; ; nth++) {
    const faulty = failing(b.db, nth)
    const ledger = beside(b, {}, faulty.db)
    try {
      b.db.atomic(() => {
        const { ticket, version } = store.read('t')!
        store.update('t', version, cancel(ticket, 'user'))
        ledger.settle()
      })
    } catch (error) {
      assert.match(String(error), /injected failure/)
      assert.equal(dump(b.db), before, 'after failed write ' + nth)
      continue
    }
    assert.ok(nth > 2)
    break
  }
  assert.deepEqual([store.read('t')!.ticket.state, b.ledger.intents(GOAL).at(-1)!.status], ['cancelled', 'stale'])
})

test('ready lists what claim would hand out, in order, and changes nothing', t => {
  const b = running(t)
  nudge(b, [work({ access: 'none' }), candidateWork(b, { executor: 'critic' }), work({ executor: 'helper', operation: '第三份' })])
  const before = dump(b.db)
  const ready = b.ledger.ready()
  assert.equal(dump(b.db), before)
  assert.deepEqual(ready.map(item => [item.goalId, item.executor, item.purpose, item.access, item.inputSnapshot]), [
    [GOAL, 'author', 'work', 'none', 'base'], [GOAL, 'critic', 'work', 'write', 'base'], [GOAL, 'helper', 'work', 'write', 'base'],
  ])
  // A particular one, although others are older.
  assert.equal(b.ledger.claim('engine', 'helper', ready[2]!.intentId)?.intentId, ready[2]!.intentId)
  assert.deepEqual(b.ledger.ready().map(item => item.intentId), [ready[0]!.intentId])
  assert.equal(b.ledger.claim('engine', 'critic', ready[1]!.intentId), undefined, 'no longer possible')
  assert.equal(b.ledger.claim('engine', 'helper', ready[0]!.intentId), undefined, 'of somebody else')
})

test('N10 work that rests on every choice is registered anew when one is added before it begins', t => {
  const b = running(t, { ask })
  const other = (id: string) => b.ok(register(revision(b), spec({ questionId: id, options: ['a', 'b'] })))
  const named = [current(b, 'format')]
  const [open, plain] = nudge(b, [candidateWork(b, { requires: named, decided: true }), work({ access: 'none' })]).intents
  other('size')
  assert.deepEqual(statuses(b), ['open', 'open'], 'a question alone changes nothing')
  assert.deepEqual(say(b, 'size', 'a').stale, [open])
  assert.equal(b.ledger.intents(GOAL).find(item => item.id === open)?.reason, 'decision_added')
  assert.ok(plain)

  // Once it has begun, it goes on; only a change of what it names stops it.
  assert.ok(claim(b))
  const run = begin(b, candidateWork(b, { executor: 'critic', requires: [...named, current(b, 'size')], decided: true }))
  other('more')
  assert.deepEqual(say(b, 'more', 'b').terminate, [])
  assert.deepEqual(reopen(b, 'size').terminate, [run.runId])
})

test('N10 only the engine\'s own questions can be answered with retry or stop without deciding something about the work', t => {
  const b = running(t, { ask })
  const [open] = nudge(b, [candidateWork(b, { requires: [current(b, 'format')], decided: true })]).intents
  b.ok(register(revision(b), spec({ questionId: 'policy', options: ['retry', 'stop'] })))
  assert.deepEqual(say(b, 'policy', 'retry').stale, [open], 'a question of the user that happens to offer retry')

  // An answered stop holds registered work back and does not void it (4.3).
  const failed = begin(b, work({ access: 'none' }))
  const named = [current(b, 'format'), current(b, 'policy')]
  const [waiting] = nudge(b, [candidateWork(b, { requires: named, decided: true })]).intents
  b.ledger.fail(failed.runId, 'crash')
  const [question] = asked(b)
  assert.deepEqual(say(b, question!, 'stop').stale, [])
  assert.deepEqual([b.ledger.intents(GOAL).find(item => item.id === waiting)?.status, hold(b)?.[0]], ['open', 'stopped'])
})

test('N8 only the answer retry permits a retry, not another choice about the same run', t => {
  const b = running(t, { ask: () => [{ text: '用哪种？', options: { 'x:a': '甲', retry: '再试', stop: '停止' } }] })
  const { runId } = begin(b, work({ access: 'none' }))
  b.ledger.fail(runId, 'crash')
  const [question] = asked(b)
  say(b, question!, 'x:a')
  const outcome = nudge(b, [work({ access: 'none', retryOf: runId, permit: current(b, question!) })])
  assert.deepEqual([outcome.intents, outcome.refused.map(item => item.reason)], [[], ['permit_required']])
})

// C2 of the code review.
test('N20 a question that leaves no way on is replaced by the fixed one for this kind of end', t => {
  const only = (options: Record<string, string>) => () => [{ text: '怎么办？', options }]
  for (const [options, expected] of [
    [{ stop: '停止' }, ['retry', 'stop']], [{ 'x:a': '甲', stop: '停止' }, ['stop', 'x:a']],
  ] as const) {
    const b = running(t, { ask: only(options) })
    b.ledger.fail(begin(b, work({ access: 'none' })).runId, 'crash')
    assert.deepEqual(Object.keys(b.ledger.question(GOAL, asked(b)[0]!)!.options).sort(), expected)
  }
  // A review that disputes has ended well, so it cannot be retried.
  for (const options of [{ stop: '停止' }, { retry: '再试', stop: '停止' }]) {
    const b = running(t, { ask: only(options as Record<string, string>) })
    deliver(b, 's1')
    b.ledger.report(begin(b, reviewOf(b, 'critic', { requires: [] })).runId, { verdict: 'dispute', text: '异议' })
    assert.deepEqual(Object.keys(b.ledger.question(GOAL, asked(b)[0]!)!.options).sort(), ['review_again', 'revise', 'stop'])
  }
})

// D1 of the second code review.
test('N20 every option of a question has to lead somewhere for this kind of end', t => {
  const given = (options: readonly string[]) => () => [{ text: '怎么办？', options: Object.fromEntries(options.map(id => [id, id])) }]
  const fixed = { dispute: ['review_again', 'revise', 'stop'], work: ['retry', 'stop'], check: ['retry', 'stop'] }
  const cases: readonly (readonly [keyof typeof fixed, readonly string[], boolean])[] = [
    ['dispute', ['other', 'stop'], false], ['dispute', ['retry', 'revise', 'stop'], false], ['dispute', ['stop', 'x:a'], false],
    ['dispute', ['revise', 'stop'], true], ['dispute', ['review_again', 'stop'], true],
    ['work', ['other', 'stop'], false], ['work', ['retry', 'revise', 'stop'], false], ['work', ['stop', 'x:'], false],
    ['work', ['retry', 'stop', 'x:a'], true], ['work', ['stop', 'x:a'], true],
    // Whatever is decided, a check is only repeated by a retry.
    ['check', ['stop', 'x:a'], false], ['check', ['retry', 'stop', 'x:a'], false], ['check', ['retry', 'stop'], true],
  ]
  for (const [end, options, kept] of cases) {
    const b = running(t, { ask: given(options) })
    if (end !== 'work') deliver(b, 's1')
    if (end === 'dispute') b.ledger.report(begin(b, reviewOf(b, 'critic', { requires: [] })).runId, { verdict: 'dispute', text: '异议' })
    else b.ledger.fail(begin(b, end === 'check' ? checkExport(b) : candidateWork(b)).runId, 'x')
    assert.deepEqual(optionsOf(b, asked(b)[0]!), kept ? options : fixed[end], end + ' ' + options.join())
  }
})
