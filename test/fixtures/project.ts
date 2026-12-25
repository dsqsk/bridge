// A small project for tests of the engine: scripted executors, one checker, temporary directories.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Executor, Work } from '../../src/core/executor.ts'
import type { Result } from '../../src/core/review.ts'
import type { CheckRecord, Claim, Command, CriterionInput } from '../../src/ledger.ts'
import { createPolicy } from '../../src/policy.ts'
import type { Checker, NewGoal, ProjectOptions } from '../../src/runtime.ts'

export type Turn = (work: Work, signal: AbortSignal) => unknown
export interface Mock extends Executor { readonly works: Work[], readonly turns: Turn[] }

// Each run takes the next turn. Running past the script fails and is counted.
export function mock(id: string, turns: Turn[] = [], readOnly = id === 'reviewer'): Mock {
  const works: Work[] = []
  return {
    id, works, turns, capabilities: { readOnly, images: false },
    async run(work, signal) {
      works.push(work)
      const turn = turns[works.length - 1]
      if (!turn) throw new Error('unexpected run ' + works.length + ' of ' + id)
      return await turn(work, signal) as Result
    },
  }
}

export const page = (workspace: string) => join(workspace, 'src', 'export.ts')

export interface Probe extends Checker { readonly claims: Claim[] }
// A check passes when the page contains its name.
export function probe(checks: readonly string[] = ['header', 'rows', 'exists'], id = 'probe'): Probe {
  const claims: Claim[] = []
  return {
    id, checks, claims,
    async run(claim, workspace): Promise<CheckRecord> {
      claims.push(claim)
      const text = readFileSync(page(workspace), 'utf8')
      return recordOf(claim, claim.definition.checks!.map(name => [name, text.includes(name)]))
    },
  }
}
export function recordOf(claim: Claim, results: readonly (readonly [string, boolean])[]): CheckRecord {
  return {
    runId: claim.runId, definition: claim.definitionDigest, count: results.length,
    observations: results.map(([check, passed], index) => ({
      seq: index + 1, check, result: passed ? 'pass' : 'fail', measurement: claim.definition.measurement, material: `raw/${claim.runId}/${index + 1}`,
      materialDigest: createHash('sha256').update(String(passed)).digest('hex'),
    })),
  }
}

export const criterion = (id = 'header', over: Partial<CriterionInput> = {}): CriterionInput =>
  ({ criterionId: id, version: 1, required: true, requiredChecks: [id], confirmation: 'objective', text: '导出含 ' + id, ...over })
export const goal = (over: Partial<NewGoal> = {}): NewGoal => ({
  goalId: 'g', statement: '修复导出', criteria: [criterion()], measurement: { on: 'page' },
  limits: { runs: 30, reserve: { review: 0, acceptance: 0 }, reopen: 5, revisions: 5, branches: 5 },
  authority: { version: 1, holds: [], perms: [] }, ...over,
})
export const answer = (questionId: string, choose: string, version = 1, goalId = 'g', goalRevision = 1): Exclude<Command, { kind: 'create' }> =>
  ({ kind: 'answer', goalId, goalRevision, target: { questionId, version }, act: { choose } })

export function project(checkers: readonly Checker[], over: Partial<ProjectOptions> = {}): ProjectOptions {
  return {
    users: ['kun'], principals: { author: 'model:a', reviewer: 'model:b', ...Object.fromEntries(checkers.map(item => [item.id, 'tool:' + item.id])) },
    checkers, policies: { p1: createPolicy({ author: 'author', reviewer: 'reviewer', checkers }) }, policyVersion: 'p1', ...over,
  }
}
export const basis = { process: '已在活动监视器确认结束', ownership: '内容由旧进程写入，不采用', effects: '没有联网或外部操作' }
// The same for one run, with the calls it made.
export const confirmed = { ...basis, calls: 1 }
// What does not say how many calls a run made.
export const badCalls: readonly unknown[] = [undefined, null, '', '1', '不清楚', -1, 1.5, NaN, Infinity, 2 ** 53, true]
