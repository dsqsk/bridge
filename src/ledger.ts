import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import type { SQLOutputValue } from 'node:sqlite'
import {
  applyEvent, applyInput, createGoal, deliveryGaps, questionStatus, startCheck,
  type Authority, type CollaborationMode, type Criterion, type EngineEvent, type Gap, type GoalState, type Question, type QuestionRef,
  type QuestionSpec, type Rejection, type Rule, type Status, type TrustedInput, type Verified, type WorkIntent,
} from './core/goal.ts'
import { parseCause, type Asked, type Cause } from './core/review.ts'
import { canonical, type Database } from './store.ts'

// The project ledger: the only writer of the goal tables and the only place that produces
// Verified values. One command or one end of a run is one IMMEDIATE transaction: everything is
// read and computed first, then the goal, its event, the decisions, the settled results and the
// next work are written together. Design: docs/reviews/B11-claude-r4.md.

// ---------- Registry and commands ----------

export interface RegisteredExecutor {
  readonly id: string
  // Who actually does the work; aliases of one model share a principal.
  readonly principal: string
  // Present for check adapters only: the checks it may perform.
  readonly checks?: readonly string[]
  // Those among them that never read the workspace.
  readonly detached?: readonly string[]
}
export interface Registry {
  readonly users: readonly string[]
  readonly executors: readonly RegisteredExecutor[]
}

export interface Limits {
  readonly runs: number
  readonly reserve: { readonly review: number, readonly acceptance: number }
  readonly reopen: number
  readonly revisions: number
  readonly branches: number
}
export type CriterionInput = Criterion & { readonly text: string }
// A complete picture of the permissions. The ledger fills in who granted them and since when.
export interface AuthorityInput {
  readonly version: number
  readonly holds: readonly string[]
  readonly perms: readonly { readonly permission: string, readonly state: Authority['perms'][number]['state'] }[]
  // Paths, recipients, deadlines and the like: kept with the decision, enforced by later tasks.
  readonly terms?: string
}
export type RuleInput = Omit<Rule, 'approvedBy'>

// Commands about something shown to the user carry the revision and version that were shown.
// They are claims to compare, never defaults to fill in.
interface Shown { readonly goalId: string, readonly goalRevision: number }
interface ShownQuestion extends Shown { readonly target: QuestionRef }
export type Command =
  | { readonly kind: 'create', readonly goalId: string, readonly statement: string, readonly criteria: readonly CriterionInput[],
      readonly measurement: unknown, readonly limits: Limits, readonly authority: AuthorityInput,
      // Snapshot of the workspace the goal starts from.
      readonly baseline: string }
  | { readonly kind: 'authority', readonly goalId: string, readonly authority: AuthorityInput }
  | { readonly kind: 'cancel', readonly goalId: string, readonly reason: string }
  | ShownQuestion & { readonly kind: 'answer', readonly act: { readonly choose: string } | { readonly confirm: boolean } }
  | ShownQuestion & { readonly kind: 'withdraw' | 'reopen' }
  | ShownQuestion & { readonly kind: 'branch', readonly branchId: string, readonly parents: readonly string[], readonly sourceSnapshotId: string }
  | ShownQuestion & { readonly kind: 'bind', readonly branchId: string, readonly sourceSnapshotId: string }
  | Shown & { readonly kind: 'register', readonly spec: QuestionSpec, readonly expectedVersion: number | null, readonly text: string,
      readonly options: Readonly<Record<string, string>> }
  | Shown & { readonly kind: 'revise', readonly statement: string, readonly criteria: readonly CriterionInput[] }
  | Shown & { readonly kind: 'rules', readonly version: number, readonly rules: readonly RuleInput[] }
  | Shown & { readonly kind: 'measurement', readonly measurement: unknown }
  | Shown & { readonly kind: 'limits', readonly limits: Limits }
  // Gives up a result that waits to be applied.
  | Shown & { readonly kind: 'discard', readonly runId: number }
type CommandOf<K extends Command['kind']> = Extract<Command, { readonly kind: K }>

// ---------- Proposals for the next work ----------

export type Purpose = 'work' | 'check' | 'review' | 'acceptance'
export type Access = 'none' | 'read' | 'write'
export interface Proposal {
  readonly purpose: Purpose
  readonly mode?: CollaborationMode
  readonly executor: string
  readonly access: Access
  readonly root: QuestionRef
  readonly requires?: readonly QuestionRef[]
  // An unknown branch is opened on this snapshot. A known one that is not bound to the current
  // revision and question version is bound again only when the snapshot is given.
  readonly branch: { readonly id: string, readonly parents?: readonly string[], readonly sourceSnapshotId?: string }
  // Checks for check and acceptance, a description of the operation for everything else.
  readonly checks?: readonly string[]
  readonly operation?: string
  // Tells independent explorers of the same work apart.
  readonly seat?: string
  // The candidate this work depends on.
  readonly candidate?: string
  // Snapshots handed to the executor.
  readonly materials?: readonly string[]
  // Runs whose reports are handed to the executor.
  readonly reports?: readonly number[]
  // The snapshot this work returns becomes the final candidate. Without it, it stays on the branch.
  readonly produces?: 'candidate'
  // Puts more effort into a path that was given up; counted like reopening the question.
  readonly reentry?: boolean
  // The failed, rejected or retracted run that this same work repeats.
  readonly retryOf?: number
  // The answer that allows the retry.
  readonly permit?: QuestionRef
  // Rests on every choice the user has made. If one is made before the work begins that `requires` does
  // not name, the work becomes stale, so that it can be proposed again with it.
  readonly decided?: boolean
  readonly ticketId?: string
}
export interface View {
  readonly trigger: { readonly eventId: string, readonly kind: Trigger['kind'] }
  readonly statement: string
  readonly measurement: unknown
  readonly limits: Limits
  readonly policyVersion: string
  readonly state: GoalState
  readonly gaps: readonly Gap[]
  readonly intents: readonly Intent[]
  readonly runs: readonly Run[]
  readonly branches: readonly Branch[]
  // The snapshot the goal started from.
  readonly baseline: string
}

// ---------- Runs ----------

// What an executor gets when it claims work.
export interface Claim {
  readonly runId: number
  readonly goalId: string
  readonly intentId: string
  readonly branchId: string
  readonly executor: string
  readonly purpose: Purpose
  readonly access: Access
  readonly work: WorkIntent
  readonly definition: Definition
  // Goes into the record of a check.
  readonly definitionDigest: string
  // The candidate this work depends on, otherwise the baseline of its branch.
  readonly inputSnapshot: string
  readonly materials: readonly string[]
  readonly reports: readonly number[]
}
// Everything one execution of a check adapter produced.
export interface CheckRecord {
  readonly runId: number
  readonly definition: string
  readonly count: number
  readonly observations: readonly {
    // From 1, without gaps.
    readonly seq: number
    readonly check: string
    readonly result: 'pass' | 'fail'
    readonly measurement: unknown
    readonly material: string
    readonly materialDigest: string
  }[]
}
// Identities and approvals in a report are dropped; they come from the run.
export interface RunReport {
  // Observed by the adapter: the new snapshot and the one it was made from.
  readonly snapshot?: { readonly id: string, readonly base: string }
  readonly record?: CheckRecord
  readonly text?: string
  readonly verdict?: 'pass' | 'revise' | 'dispute'
  readonly model?: string
  readonly usage?: unknown
}
export interface Recital {
  readonly questionVersion: number
  // A new verdict for each observation whose check is still required.
  readonly results: readonly { readonly ordinal: number, readonly result: 'pass' | 'fail' }[]
}
// Why a run ended without a result. Its text comes from the executor: it asks, and never grants anything.
export interface Stop {
  readonly cause: Cause
  // Only with the cause `tradeoff`.
  readonly asks?: readonly Asked[]
}
// A run whose result is final and needs the user.
export interface Ended {
  readonly run: Run
  readonly intent: Intent
  readonly verdict?: 'dispute'
  // The policy version of the goal.
  readonly policyVersion: string
}
export interface Ask {
  readonly text: string
  // Option id and wording. One of them has to be `stop`, and work has to be able to follow every other:
  // `revise` or `review_again` after a dispute, otherwise `retry` or a choice of the executor, `x:<id>`.
  readonly options: Readonly<Record<string, string>>
}
// Asked when the policy has no usable question. Each leaves a way on that the ledger accepts for that kind of end.
export const DISPUTED: Ask = { text: '审阅者有异议，怎样处理？', options: { revise: '按意见修改', review_again: '再审一次', stop: '停止' } }
export const FAILED: Ask = { text: '这次运行没有得到可用的结果，要再试一次吗？', options: { retry: '再试一次', stop: '停止' } }
export type AppliedState = 'none' | 'applied' | 'pending' | 'discarded' | 'rejected'
export interface Run {
  readonly id: number
  readonly goalId: string
  readonly intentId: string
  readonly executor: string
  readonly principal: string
  readonly access: Access
  readonly status: 'claimed' | 'reported' | 'failed' | 'unknown' | 'void'
  readonly applied?: AppliedState
  readonly owner: string
  readonly authorityVersion: number
  readonly inputSnapshot: string
  readonly claimedAt: number
  // The engine can no longer watch the process.
  readonly lostAt?: number
  readonly endedAt?: number
  readonly model?: string
  readonly report?: Omit<RunReport, 'model' | 'usage'>
  readonly usage?: unknown
  readonly reason?: string
  readonly stop?: Stop
  // Its observations were withdrawn by the adapter.
  readonly retracted: boolean
}
export type WaitReason = 'ready' | 'paused' | 'stopped' | 'stale' | 'ticket_paused' | 'blocked' | 'executor_unregistered'
  | 'identity_changed' | 'executor_busy' | 'unresolved_run' | 'workspace_busy' | 'pending_result' | 'not_independent'
  | 'lineage_unknown' | 'limit_reached' | 'reserved'
export interface Waiting {
  readonly intentId: string
  readonly reason: WaitReason
  // What ends the wait.
  readonly until: string
  readonly questions?: readonly QuestionRef[]
  readonly runs?: readonly number[]
  // Assignments of tickets that hold the workspace.
  readonly assignments?: readonly string[]
}
// Questions of the engine that hold a goal: not answered, or answered with stop.
export interface Hold {
  readonly reason: 'paused' | 'stopped'
  readonly questions: readonly ShownText[]
}
// Open work that can start now.
export interface Ready {
  readonly goalId: string
  readonly intentId: string
  readonly executor: string
  readonly purpose: Purpose
  readonly access: Access
  readonly inputSnapshot: string
}
// What the user has chosen, in words, for whoever works on the goal.
export interface Choice {
  readonly id: string
  readonly question: string
  readonly choice: string
}
export interface Brief {
  readonly goalId: string
  readonly status: Goal['status']
  readonly statement: string
  readonly goalRevision: number
  // The latest decisions that still stand, without those about single pieces of work.
  readonly decisions: readonly Decision[]
  // Questions without a positive or negative answer, with their wording.
  readonly questions: readonly ShownText[]
  readonly evidence: readonly {
    readonly ref: string, readonly question: QuestionRef, readonly check: string, readonly result: 'pass' | 'fail'
    readonly runId: number, readonly snapshotId: string, readonly material: string, readonly materialDigest: string
  }[]
  // Runs whose result waits to be applied, and runs whose end nobody has confirmed.
  readonly pending: readonly number[]
  readonly unresolved: readonly number[]
  readonly waiting: readonly Waiting[]
  // Why the whole goal stands still, also when no work is waiting.
  readonly hold?: Hold
}

// What decides whether a goal can be handed over, as far as the ledger knows. All of one moment.
export interface Examination {
  readonly goal: Goal
  readonly gaps: readonly Gap[]
  readonly hold?: Hold
  // Work that has not begun or not ended, results that wait, and runs whose end nobody has confirmed.
  readonly unfinished: readonly string[]
  readonly pending: readonly number[]
  readonly unresolved: readonly number[]
  // The last review of the present candidate that counts, and why it does not carry a delivery.
  readonly review?: { readonly runId: number, readonly verdict?: 'pass' | 'revise' | 'dispute', readonly faults: readonly ReviewFault[] }
  readonly evidence: readonly Proof[]
  // Criteria that are not required and not met.
  readonly optional: readonly ShownText[]
}
export type ReviewFault = 'outdated' | 'decision_added' | 'blocked' | 'not_independent' | 'lineage_unknown'
// What one run contributes to one question.
export interface Proof {
  readonly question: QuestionRef
  // Whether the delivery rests on this question.
  readonly needed: boolean
  readonly currentMeasurement: boolean
  readonly run: Run
  readonly purpose: Purpose
  readonly definition: Definition
  readonly definitionDigest: string
  readonly cited: readonly { readonly seq: number, readonly check: string, readonly result: 'pass' | 'fail' }[]
}

// ---------- Results and records ----------

export type ProposalReason = 'invalid_proposal' | 'executor_unregistered' | 'not_an_adapter' | 'check_not_registered'
  | 'check_not_required' | 'check_needs_workspace' | 'checks_incomplete' | 'not_an_acceptance_question' | 'candidate_required' | 'snapshot_mismatch'
  | 'stale_version' | 'ticket_unknown' | 'ticket_cancelled' | 'covered' | 'duplicate_work' | 'report_unknown'
  | 'permit_required' | 'paused' | 'stopped' | 'retry_required' | 'retry_unknown' | 'retry_not_allowed' | 'retry_mismatch'
  | 'already_retried' | BranchReason
export type BranchReason = 'branch_exists' | 'branch_unknown' | 'branch_mismatch' | 'branch_unbound' | 'branch_limit' | 'already_bound'
  | 'parent_unbound' | 'snapshot_unknown'
export type CommandReason = Rejection | BranchReason | 'unknown_user' | 'invalid_command' | 'unknown_goal' | 'goal_exists'
  | 'goal_cancelled' | 'text_required' | 'text_is_fixed' | 'invalid_limits' | 'invalid_authority' | 'permission_omitted' | 'limit_reached'
  | 'not_pending' | 'no_longer_pending' | 'engine_question' | 'required_criterion_missing'
export type RunReason = Rejection | 'unknown_user' | 'basis_required' | 'goal_cancelled' | 'needs_reconcile' | 'still_running'
  | 'nothing_to_retract' | 'nothing_to_recite' | 'run_not_applied' | 'retracted' | 'collect_again' | 'incomplete'

export interface Refusal { readonly index: number, readonly reason: ProposalReason, readonly intentId?: string }
export interface Outcome {
  readonly eventId: string
  // The decision this event records, if it is one.
  readonly decisionId?: string
  readonly goalRevision: number
  readonly bumped: readonly QuestionRef[]
  // Intents that no longer count, and the runs among them whose process has to be stopped.
  readonly stale: readonly string[]
  readonly terminate: readonly number[]
  // Earlier results that stopped waiting.
  readonly settled: readonly Settled[]
  // The run that this event ended.
  readonly run?: { readonly runId: number, readonly status: Run['status'], readonly applied?: AppliedState, readonly reason?: string }
  readonly intents: readonly string[]
  readonly refused: readonly Refusal[]
  // Set when no work was registered: the decision that says what the goal waits for.
  readonly waitId?: string
}
export interface Settled { readonly runId: number, readonly applied: AppliedState, readonly reason?: string }
export type RunResult =
  | { readonly r: 'accepted' | 'duplicate', readonly outcome: Outcome }
  | { readonly r: 'rejected', readonly reason: RunReason }
export interface ShownText {
  readonly ref: QuestionRef
  readonly status: Status
  readonly text: string
  readonly options: Readonly<Record<string, string>>
}
export interface Current { readonly goalRevision: number, readonly question?: ShownText }
export type CommandResult =
  | { readonly r: 'accepted' | 'duplicate', readonly outcome: Outcome }
  | { readonly r: 'rejected', readonly reason: CommandReason,
      // With stale_version: what a page should show now.
      readonly current?: Current,
      // With already_closed: the decision that closed the question.
      readonly decisionId?: string }

export interface Goal {
  readonly id: string
  readonly version: number
  readonly status: 'active' | 'cancelled'
  readonly statement: string
  readonly measurement: unknown
  readonly limits: Limits
  readonly policyVersion: string
  readonly state: GoalState
}
type DecisionKind = 'create' | 'answer' | 'goal' | 'authority' | 'rules' | 'question' | 'measurement' | 'limits' | 'branch' | 'bind'
  | 'intent' | 'wait' | 'retry' | 'reopen' | 'review' | 'reconcile' | 'retract' | 'discard' | 'cancel'
export interface Decision {
  readonly id: string
  readonly kind: DecisionKind
  readonly goalRevision: number
  readonly question?: QuestionRef
  readonly principal: string
  readonly body: unknown
  readonly supersedes?: string
}
export interface Binding { readonly goalRevision: number, readonly questionVersion: number, readonly sourceSnapshotId: string }
export interface Branch {
  readonly id: string
  readonly questionId: string
  readonly parents: readonly string[]
  readonly bindings: readonly Binding[]
}
export interface Intent {
  readonly id: string
  readonly branchId: string
  readonly status: 'open' | 'claimed' | 'done' | 'stale' | 'void'
  readonly purpose: Purpose
  readonly executor: string
  readonly access: Access
  readonly work: WorkIntent
  readonly definition: Definition
  readonly context: Context
  readonly retryOf?: number
  readonly ticketId?: string
  readonly reason?: string
}
export interface Context {
  // What this work is, whichever attempt it is.
  readonly identity: string
  readonly evidence: readonly string[]
  readonly materials: readonly string[]
  readonly reports: readonly number[]
  readonly reentry: boolean
  // Not part of the identity: the same retry under a new answer is still the same work.
  readonly permit?: QuestionRef
  readonly decided?: boolean
}
export interface Definition {
  readonly checks?: readonly string[]
  readonly operation?: string
  readonly seat?: string
  readonly produces?: 'candidate'
  readonly candidate: string | null
  readonly measurement: unknown
}
export interface EventRecord { readonly seq: number, readonly eventId: string, readonly kind: string, readonly principal: string, readonly at: number }
export interface Quarantined {
  readonly eventId: string
  readonly digest: string
  readonly reason: string
  // What came in, for example a report that can be handed in with reconcile.
  readonly body: unknown
  readonly at: number
}

export interface LedgerOptions {
  readonly workspace: string
  readonly registry: Registry
  // Fixed in each goal when it is created.
  readonly policyVersion: string
  // Synchronous and pure. It only proposes; the ledger decides what is registered.
  readonly next: (view: View) => readonly Proposal[]
  // Questions about a run that needs the user. Synchronous and pure. Without it nothing is asked; if it
  // throws or returns nothing usable, the ledger asks a question of its own.
  readonly ask?: (ended: Ended) => readonly Ask[]
  readonly now?: () => number
}

// ---------- Internal records ----------

// What was fed to the goal rules, exactly as accepted. Replaying it rebuilds the goal row.
type Fed = { readonly as: 'input', readonly value: TrustedInput } | { readonly as: 'event', readonly value: EngineEvent }
// What an event can be about, besides a user command.
type RunTrigger =
  | { readonly kind: 'report', readonly runId: number, readonly report: RunReport }
  | { readonly kind: 'fail', readonly runId: number, readonly reason: string, readonly usage?: unknown, readonly stop?: Stop }
  | { readonly kind: 'reconcile', readonly runId: number, readonly basis: string, readonly found?: RunReport }
  | { readonly kind: 'retract', readonly runId: number, readonly reason: string }
  | { readonly kind: 'recite', readonly runId: number, readonly recital: Recital }
export type Trigger = Command | RunTrigger | { readonly kind: 'settle' }
interface EventBody {
  readonly command: Trigger
  readonly fed: readonly Fed[]
  // Only for the creating event.
  readonly created?: { readonly authority: Authority, readonly policyVersion: string }
}
// Distributes over the union, which a plain Omit would collapse.
type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
type Unwrap<T> = T extends Verified<infer U> ? U : never
type InputDraft = Without<Unwrap<TrustedInput>, 'goalId' | 'goalRevision' | 'inputId' | 'digest'>
type EventDraft = Without<Unwrap<EngineEvent>, 'goalId' | 'goalRevision' | 'eventId' | 'digest'>

interface NewIntent { readonly intent: Intent, readonly decisionId: string, readonly key: string }
interface NewBinding extends Binding { readonly branchId: string, readonly decisionId: string }
interface NewBranch { readonly id: string, readonly questionId: string, readonly parents: readonly string[], readonly decisionId: string }

interface NewSnapshot { readonly id: string, readonly origin: 'baseline' | 'run' | 'external', readonly complete: boolean }
interface NewCitation {
  readonly ref: string, readonly observationId: string, readonly question: QuestionRef, readonly result: 'pass' | 'fail', readonly adapter: string
}
type Observed = CheckRecord['observations'][number]

// Whether an intent and its result can be used now.
type Verdict =
  | { readonly v: 'ok' }
  | { readonly v: 'wait', readonly reason: 'ticket_paused' | 'blocked' | 'paused' | 'stopped', readonly questions: readonly QuestionRef[] }
  | { readonly v: 'void', readonly reason: string }

// A run whose process may still be alive, anywhere in the project.
interface Active {
  readonly id: number, readonly goalId: string, readonly questionId: string, readonly executor: string, readonly access: Access
  readonly watched: boolean
  readonly unresolved: boolean
}
// What decides whether work of one goal can be claimed.
interface Queue {
  readonly goal: Goal
  readonly intents: readonly Intent[]
  readonly runs: readonly Run[]
  readonly active: readonly Active[]
  readonly assignments: readonly { readonly id: string, readonly write: boolean, readonly watched: boolean }[]
}

// Everything one event changes, computed before the first write.
interface Draft {
  readonly seq: number
  eventId: string
  readonly principal: string
  readonly command: Trigger
  goal: Goal
  created?: NonNullable<EventBody['created']>
  readonly fed: Fed[]
  readonly bumped: QuestionRef[]
  readonly carried: QuestionRef[]
  readonly decisions: Decision[]
  readonly newBranches: NewBranch[]
  readonly newBindings: NewBinding[]
  readonly newIntents: NewIntent[]
  readonly newSnapshots: NewSnapshot[]
  readonly newSources: { readonly snapshotId: string, readonly sourceId: string, readonly runId: number }[]
  readonly newContributions: { readonly snapshotId: string, readonly principal: string, readonly runId: number }[]
  readonly newObservations: { readonly run: Run, readonly intent: Intent, readonly seen: Observed }[]
  readonly newCitations: NewCitation[]
  readonly changedIntents: Set<string>
  readonly changedRuns: Set<number>
  readonly settled: Settled[]
  readonly terminate: number[]
  // The run this event ends, and why its report cannot be used whatever happens.
  ending?: { readonly runId: number, readonly fault?: string }
  retracting?: number
  discarding?: number
  // The rows of this goal as they will be after the event.
  intents: Intent[]
  runs: Run[]
  branches: Branch[]
}

class Refused extends Error {
  readonly reason: CommandReason | RunReason
  constructor(reason: CommandReason | RunReason) {
    super(reason)
    this.reason = reason
  }
}

const ENGINE = 'engine'
const PURPOSES: readonly string[] = ['work', 'check', 'review', 'acceptance']
const ACCESSES: readonly string[] = ['none', 'read', 'write']
const MODES: readonly unknown[] = [undefined, 'exploration', 'co_design', 'adversarial_review', 'synthesis']
const VERDICTS: readonly unknown[] = [undefined, 'pass', 'revise', 'dispute']
const VISIBILITY = 'project'
const RECENT = 20

// What ends each wait, as shown to the user.
const UNTIL: Readonly<Record<WaitReason, string>> = {
  ready: '没有等待，可以领取', paused: '回答列出的问题', stopped: '重新打开列出的问题并另选答案', stale: '不会恢复，下次结算时作废',
  ticket_paused: '关联的旧任务恢复',
  blocked: '列出的问题得到解决', executor_unregistered: '在登记表里登记执行器', identity_changed: '修正登记表里执行器对应的主体',
  executor_busy: '列出的运行结束', unresolved_run: '核对列出的运行', workspace_busy: '列出的运行结束',
  pending_result: '阻塞解除后自动补送，或由用户放弃', not_independent: '换一位没有参与过的审阅者', lineage_unknown: '换一份来源清楚的候选',
  limit_reached: '用户提高上限', reserved: '用户提高上限',
}

export class Ledger {
  readonly #database: Database
  readonly #options: LedgerOptions
  readonly #now: () => number
  readonly #users: ReadonlySet<string>
  readonly #executors: ReadonlyMap<string, RegisteredExecutor>

  constructor(database: Database, options: LedgerOptions) {
    const { users, executors } = options.registry
    for (const value of [...users, options.policyVersion, ...executors.flatMap(item => [item.id, item.principal])]) requireText(value)
    // The goal rules recognise users by this prefix, so nothing else may carry it.
    if (executors.some(item => isUser(item.id) || isUser(item.principal))) throw new Error('An executor must not look like a user')
    if (new Set(executors.map(item => item.id)).size !== executors.length) throw new Error('Duplicate executor')
    if (executors.some(({ checks, detached }) => !(detached ?? []).every(name => checks?.includes(name)))) throw new Error('Detached check is not registered')
    this.#database = database
    this.#options = options
    this.#now = options.now ?? Date.now
    this.#users = new Set(users)
    this.#executors = new Map(executors.map(item => [item.id, item]))
    this.#bindWorkspace(realpathSync(options.workspace))
  }

  // ---------- Reading ----------

  goal(goalId: string): Goal | undefined {
    const row = this.#one('SELECT * FROM goals WHERE id = ?', goalId)
    return row && {
      id: str(row['id']), version: num(row['version']), status: str(row['status']) as Goal['status'], statement: str(row['statement']),
      measurement: parse(row['measurement']), limits: parse<Limits>(row['limits']), policyVersion: str(row['policy_version']),
      state: parse<GoalState>(row['body']),
    }
  }

  // A question as a page should show it: current version, wording and options.
  question(goalId: string, questionId: string): ShownText | undefined {
    const goal = this.goal(goalId)
    return goal && this.#shown(goal, questionId)
  }

  goals(): string[] {
    return this.#all('SELECT id FROM goals ORDER BY rowid').map(row => str(row['id']))
  }

  // The snapshot the goal started from.
  baseline(goalId: string): string | undefined {
    const row = this.#one(`SELECT id FROM snapshots WHERE goal_id = ? AND origin = 'baseline'`, goalId)
    return row && str(row['id'])
  }

  decisions(goalId: string): Decision[] {
    return this.#all('SELECT * FROM decisions WHERE goal_id = ? ORDER BY rowid', goalId).map(row => ({
      id: str(row['id']), kind: str(row['kind']) as DecisionKind, goalRevision: num(row['goal_revision']),
      ...(row['question_id'] === null ? {}
        : { question: { questionId: str(row['question_id']), version: num(row['question_version']) } }),
      principal: str(row['principal']), body: parse(row['body']),
      ...(row['supersedes'] === null ? {} : { supersedes: str(row['supersedes']) }),
    }))
  }

  intents(goalId: string): Intent[] {
    return this.#all('SELECT * FROM intents WHERE goal_id = ? ORDER BY seq', goalId).map(row => ({
      id: str(row['id']), branchId: str(row['branch_id']), status: str(row['status']) as Intent['status'],
      purpose: str(row['purpose']) as Purpose, executor: str(row['executor']), access: str(row['access']) as Access,
      work: parse<WorkIntent>(row['body']), definition: parse<Definition>(row['definition']),
      context: parse<Context>(row['context']), ...(row['retry_of'] === null ? {} : { retryOf: num(row['retry_of']) }),
      ...(row['ticket_id'] === null ? {} : { ticketId: str(row['ticket_id']) }),
      ...(row['reason'] === null ? {} : { reason: str(row['reason']) }),
    }))
  }

  runs(goalId: string): Run[] {
    return this.#all(RUNS + ' WHERE r.goal_id = ? ORDER BY r.id', goalId).map(runFrom)
  }

  branches(goalId: string): Branch[] {
    const bindings = this.#all(`SELECT b.* FROM branch_bindings b JOIN branches a ON a.id = b.branch_id
      WHERE a.goal_id = ? ORDER BY b.rowid`, goalId)
    return this.#all('SELECT * FROM branches WHERE goal_id = ? ORDER BY rowid', goalId).map(row => ({
      id: str(row['id']), questionId: str(row['question_id']), parents: parse<string[]>(row['parents']),
      bindings: bindings.filter(item => item['branch_id'] === row['id']).map(item => ({
        goalRevision: num(item['goal_revision']), questionVersion: num(item['question_version']), sourceSnapshotId: str(item['source_snapshot']),
      })),
    }))
  }

  events(goalId: string): EventRecord[] {
    return this.#all('SELECT * FROM events WHERE goal_id = ? ORDER BY seq', goalId).map(row => ({
      seq: num(row['seq']), eventId: str(row['event_id']), kind: str(row['kind']), principal: str(row['principal']), at: num(row['at']),
    }))
  }

  quarantined(goalId: string): Quarantined[] {
    return this.#all('SELECT * FROM quarantine WHERE goal_id = ? ORDER BY id', goalId).map(row => ({
      eventId: str(row['event_id']), digest: str(row['digest']), reason: str(row['reason']), body: parse(row['body']), at: num(row['at']),
    }))
  }

  // Replays the events and returns the columns of the goal that differ from the result. Other
  // tables are records of their own and are not rebuilt.
  verify(goalId: string): string[] {
    const row = this.#one('SELECT * FROM goals WHERE id = ?', goalId)
    if (!row) throw new Error('Unknown goal ' + goalId)
    let goal: Goal | undefined
    for (const event of this.#all('SELECT body FROM events WHERE goal_id = ? ORDER BY seq', goalId)) {
      goal = replay(goal, parse<EventBody>(event['body']))
    }
    const expected = goal && goalRow(goal)
    return Object.keys(row).filter(column => row[column] !== expected?.[column as keyof typeof expected])
  }

  // ---------- Commands ----------

  // One user command. The caller has authenticated the user; everything else in the command is a
  // claim to be checked, and identities inside it are ignored.
  command(userId: string, commandId: string, command: Command): CommandResult {
    requireText(commandId)
    if (!this.#users.has(userId)) return { r: 'rejected', reason: 'unknown_user' }
    const principal = 'user:' + userId
    const eventId = 'cmd:' + commandId
    return this.#database.tx((): CommandResult => {
      const known = this.goal(command.goalId)
      return this.#submit(command.goalId, eventId, principal, command, () => this.#draft(known, command, eventId, principal),
        (reason): CommandResult => this.#rejection(reason as CommandReason, known, command))
    })
  }

  // The one way an event gets in: repeated, refused, or computed as a whole and then written.
  // Runs inside the transaction of the caller.
  #submit<T>(goalId: string, eventId: string, principal: string, trigger: Trigger, build: () => Draft,
    refuse: (reason: CommandReason | RunReason, digest: string) => T): { readonly r: 'accepted' | 'duplicate', readonly outcome: Outcome } | T {
    const digest = triggerDigest(goalId, principal, trigger)
    const prior = this.#one('SELECT digest, outcome FROM events WHERE goal_id = ? AND event_id = ?', goalId, eventId)
    if (prior) {
      if (prior['digest'] === digest) return { r: 'duplicate', outcome: parse<Outcome>(prior['outcome']) }
      this.#quarantine(goalId, eventId, digest, trigger, 'conflicting_duplicate')
      return refuse('conflicting_duplicate', digest)
    }
    try {
      const draft = build()
      const decisionId = draft.decisions[0]?.id
      this.#settle(draft)
      return { r: 'accepted', outcome: this.#finish(draft, digest, decisionId) }
    } catch (error) {
      // Thrown only while computing, before anything was written.
      if (!(error instanceof Refused)) throw error
      return refuse(error.reason, digest)
    }
  }

  #finish(draft: Draft, digest: string, decisionId?: string): Outcome {
    if (draft.goal.status === 'active') this.#askAbout(draft)
    const { refused, waitId } = draft.goal.status === 'active' ? this.#plan(draft) : { refused: [] }
    const ended = draft.runs.find(item => item.id === draft.ending?.runId)
    const outcome: Outcome = {
      eventId: draft.eventId, ...(decisionId === undefined ? {} : { decisionId }), goalRevision: draft.goal.state.goal.goalRevision,
      bumped: draft.bumped,
      stale: draft.intents.filter(item => draft.changedIntents.has(item.id) && item.status !== 'done').map(item => item.id),
      terminate: draft.terminate, settled: draft.settled,
      ...(ended === undefined ? {} : { run: { ...settledOf(ended), status: ended.status } }),
      intents: draft.newIntents.map(item => item.intent.id), refused, ...(waitId === undefined ? {} : { waitId }),
    }
    this.#write(draft, digest, outcome)
    return outcome
  }

  // A run gets its questions in the event that makes its result final, so exactly once.
  #askAbout(draft: Draft): void {
    if (!this.#options.ask) return
    const ids = new Set([...draft.settled.map(item => item.runId), ...(draft.ending ? [draft.ending.runId] : [])])
    for (const run of draft.runs.filter(item => ids.has(item.id))) {
      const dispute = run.report?.verdict === 'dispute' && run.applied === 'none'
      if (run.status !== 'failed' && run.applied !== 'rejected' && !dispute) continue
      const asks = this.#questionsFor({ run, intent: intentOf(draft, run), policyVersion: draft.goal.policyVersion, ...(dispute ? { verdict: 'dispute' as const } : {}) })
      let number = 0
      for (const { text, options } of asks) {
        // Programs before B12 let users register any id.
        while (find(draft.goal.state, askId(run.id, number))) number++
        const spec: QuestionSpec = {
          questionId: askId(run.id, number), kind: 'tradeoff', impact: 'none', scope: 'goal', dependsOn: [], expectedChecks: [],
          usesStatement: false, usesSnapshot: false, options: Object.keys(options),
        }
        this.#feedEvent(draft, { e: 'question_registered', spec, expectedVersion: null, by: ENGINE })
        this.#decide(draft, 'question', { action: 'register', text, options }, find(draft.goal.state, spec.questionId)!.ref, undefined, ENGINE)
      }
    }
  }

  // The end of a run must never depend on the policy, and every answer must lead somewhere.
  #questionsFor(ended: Ended): readonly Ask[] {
    const fallback = [ended.verdict === 'dispute' ? DISPUTED : FAILED]
    try {
      const usable = this.#options.ask!(structuredClone(ended)).filter(({ text, options }) => hasText(text) && Object.hasOwn(options, 'stop')
        && Object.keys(options).length > 1 && Object.keys(options).every(id => id === 'stop' || leadsOn(ended, id))
        && Object.entries(options).every(([id, wording]) => hasText(id) && hasText(wording)))
      return usable.length > 0 ? usable : fallback
    } catch {
      return fallback
    }
  }

  // Applies the command to a copy of the goal. Throws Refused without having written anything.
  #draft(known: Goal | undefined, command: Command, eventId: string, principal: string): Draft {
    if (command.kind === 'create') {
      if (known) throw new Refused('goal_exists')
      return this.#create(command, eventId, principal)
    }
    if (!Object.hasOwn(KINDS, command.kind)) throw new Refused('invalid_command')
    if (!known) throw new Refused('unknown_goal')
    if (known.status === 'cancelled') throw new Refused('goal_cancelled')
    checkShown(known.state, command)
    const draft = this.#emptyDraft({ ...known, version: known.version + 1 }, command, eventId, principal)
    this.#apply(draft, command)
    return draft
  }

  #create(command: CommandOf<'create'>, eventId: string, principal: string): Draft {
    if (!hasText(command.goalId) || !hasText(command.baseline)) throw new Refused('invalid_command')
    if (!hasText(command.statement) || !command.criteria.every(item => hasText(item.text))) throw new Refused('text_required')
    if (!command.criteria.some(item => item.required)) throw new Refused('required_criterion_missing')
    if (!validLimits(command.limits)) throw new Refused('invalid_limits')
    const authority = authorityFrom(command.authority, principal)
    const created = { authority, policyVersion: this.#options.policyVersion }
    const draft = this.#emptyDraft(newGoal(command, created), command, eventId, principal)
    draft.created = created
    draft.newSnapshots.push({ id: command.baseline, origin: 'baseline', complete: true })
    this.#decide(draft, 'create', { statement: command.statement, criteria: command.criteria, authority: command.authority })
    return draft
  }

  #emptyDraft(goal: Goal, command: Trigger, eventId: string, principal: string): Draft {
    // Inside the write lock nobody else can take this number, and the outcome has to name it.
    const seq = num(this.#one(`SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0) + 1 AS seq`)!['seq'])
    return {
      seq, eventId, principal, command, goal, fed: [], bumped: [], carried: [], decisions: [], newBranches: [], newBindings: [],
      newIntents: [], newSnapshots: [], newSources: [], newContributions: [], newObservations: [], newCitations: [],
      changedIntents: new Set(), changedRuns: new Set(), settled: [], terminate: [],
      intents: this.intents(goal.id), runs: this.runs(goal.id), branches: this.branches(goal.id),
    }
  }

  #apply(draft: Draft, command: Exclude<Command, CommandOf<'create'>>): void {
    const { goal, principal } = draft
    const before = goal.state
    switch (command.kind) {
      case 'answer': {
        const act = actOf(command.act)
        this.#feedInput(draft, { target: ref(command.target), source: 'user', userId: principal, act })
        const earlier = this.#lastDecision(goal.id, 'answer', command.target.questionId)
        this.#decide(draft, 'answer', { act }, command.target, earlier)
        break
      }
      case 'register': {
        const { spec, text, options } = command
        if (isAskId(spec.questionId)) throw new Refused('engine_question')
        const names = spec.options ?? []
        if (!hasText(text) || Object.keys(options).length !== names.length || !names.every(name => hasText(options[name]))) {
          throw new Refused('text_required')
        }
        this.#feedEvent(draft, { e: 'question_registered', spec: specOnly(spec), expectedVersion: command.expectedVersion, by: principal })
        const old = find(before, spec.questionId)
        const now = find(draft.goal.state, spec.questionId)!
        // The rules keep the version of an unchanged question, so its wording has to stay as well.
        if (old?.ref.version === now.ref.version) {
          const shown = this.#shown(goal, spec.questionId)!
          if (canonical([shown.text, shown.options]) !== canonical([text, options])) throw new Refused('text_is_fixed')
        }
        this.#decide(draft, 'question', { action: 'register', text, options }, now.ref)
        break
      }
      case 'withdraw':
        if (isAskId(command.target.questionId)) throw new Refused('engine_question')
        this.#feedEvent(draft, { e: 'question_withdrawn', target: ref(command.target), by: principal })
        this.#decide(draft, 'question', { action: 'withdraw' }, command.target)
        break
      case 'reopen': {
        if (this.#reopened(goal.id, draft.intents, draft.runs, command.target.questionId) >= goal.limits.reopen) throw new Refused('limit_reached')
        this.#feedEvent(draft, { e: 'reopen', target: ref(command.target), byUser: principal })
        this.#decide(draft, 'reopen', {}, command.target)
        break
      }
      case 'revise': {
        if (!hasText(command.statement) || !command.criteria.every(item => hasText(item.text))) throw new Refused('text_required')
        if (!command.criteria.some(item => item.required)) throw new Refused('required_criterion_missing')
        this.#feedEvent(draft, {
          e: 'goal_revised', revision: before.goal.goalRevision + 1, statementDigest: digestOf(command.statement),
          criteria: command.criteria.map(criterionOnly),
        })
        for (const { criterionId, version, text } of command.criteria) {
          const old = before.criteria.find(item => item.criterionId === criterionId)
          if (old?.version === version && this.#criterionText(goal.id, criterionId) !== text) throw new Refused('text_is_fixed')
        }
        // Only this kind of new version may reuse what was observed for the previous one.
        for (const question of before.questions) {
          const now = find(draft.goal.state, question.ref.questionId)
          if (question.origin.from === 'criterion' && question.lifecycle === 'active' && now?.lifecycle === 'active') draft.carried.push(now.ref)
        }
        this.#decide(draft, 'goal', { statement: command.statement, criteria: command.criteria })
        break
      }
      case 'authority':
        this.#feedEvent(draft, { e: 'authority_changed', authority: authorityFrom(command.authority, principal, before.authority) })
        this.#decide(draft, 'authority', command.authority)
        break
      case 'rules':
        this.#feedEvent(draft, { e: 'rules_changed', version: command.version, rules: rulesFrom(command.rules, principal, before.rules.list) })
        this.#decide(draft, 'rules', { version: command.version, rules: command.rules })
        break
      case 'measurement': {
        // The candidate stays the same under new conditions, so its evidence has to be collected again.
        const { observation, snapshotId } = before.candidate
        this.#feedEvent(draft, {
          e: 'snapshot_observed', kind: 'combined_final',
          candidate: { observation: observation + 1, snapshotId, measurementDigest: digestOf(command.measurement) },
        })
        // Looked up again each time: reopening one also gives those that rest on it a new version.
        const stale = () => draft.goal.state.questions.find(({ lifecycle, evidence }) =>
          lifecycle === 'active' && evidence.some(item => item.measurementDigest !== digestOf(command.measurement)))
        for (let question = stale(); question; question = stale()) this.#feedEvent(draft, { e: 'reopen', target: ref(question.ref), byUser: principal })
        this.#decide(draft, 'measurement', command.measurement)
        break
      }
      case 'limits':
        if (!validLimits(command.limits)) throw new Refused('invalid_limits')
        this.#decide(draft, 'limits', command.limits)
        break
      case 'branch':
      case 'bind': {
        const { branchId, target, sourceSnapshotId } = command
        const refused = command.kind === 'branch'
          ? this.#openBranch(draft, principal, branchId, target, command.parents, sourceSnapshotId)
          : this.#bindBranch(draft, principal, branchId, target, sourceSnapshotId)
        if (typeof refused === 'string') throw new Refused(refused)
        refused()
        break
      }
      case 'cancel':
        if (!hasText(command.reason)) throw new Refused('text_required')
        this.#decide(draft, 'cancel', { reason: command.reason })
        break
      case 'discard': {
        const run = draft.runs.find(item => item.id === command.runId && item.applied === 'pending')
        if (!run) throw new Refused('not_pending')
        // The page showed a result that waits. If it could be applied by now, that is no longer true.
        if (this.#qualify(draft.goal, intentOf(draft, run)).v === 'ok') throw new Refused('no_longer_pending')
        this.#decide(draft, 'discard', { runId: run.id })
        draft.discarding = run.id
        break
      }
    }
    draft.goal = withColumns(draft.goal, command)
  }

  #feedInput(draft: Draft, input: InputDraft): void {
    const { goal } = draft.goal.state
    const envelope = { ...input, goalId: goal.goalId, goalRevision: goal.goalRevision, inputId: feedId(draft) }
    this.#accept(draft, { as: 'input', value: verified({ ...envelope, digest: digestOf(envelope) }) as TrustedInput })
  }

  #feedEvent(draft: Draft, event: EventDraft): void {
    const { goal } = draft.goal.state
    const envelope = { ...event, goalId: goal.goalId, goalRevision: goal.goalRevision, eventId: feedId(draft) }
    this.#accept(draft, { as: 'event', value: verified({ ...envelope, digest: digestOf(envelope) }) as EngineEvent })
  }

  #accept(draft: Draft, fed: Fed): void {
    const result = feed(draft.goal.state, fed)
    if (result.r === 'rejected') throw new Refused(result.reason)
    if (result.r === 'duplicate') throw new Error('The goal has seen an input that has no event')
    draft.fed.push(fed)
    draft.bumped.push(...result.bumped)
    draft.goal = { ...draft.goal, state: result.state }
  }

  // ---------- Whether work and results still count ----------

  // The one place that decides whether an intent, or the result of its run, can be used now.
  #qualify({ status, state, measurement }: Goal, intent: Intent): Verdict {
    if (status === 'cancelled') return { v: 'void', reason: 'goal_cancelled' }
    const ticket = intent.ticketId === undefined ? undefined : this.#ticketState(intent.ticketId)
    if (ticket === 'cancelled') return { v: 'void', reason: 'ticket_cancelled' }
    const check = startCheck(state, intent.work)
    if (check.r === 'stale_intent') return { v: 'void', reason: check.reasons.join(',') }
    if (isCheck(intent) && digestOf(intent.definition.measurement) !== digestOf(measurement)) return { v: 'void', reason: 'measurement_changed' }
    const { permit } = intent.context
    if (permit !== undefined && chosen(state, permit) !== 'retry') return { v: 'void', reason: 'permit_revoked' }
    if (intent.context.decided && intent.status === 'open' && !namesEveryChoice(state, intent.work.requires)) return { v: 'void', reason: 'decision_added' }
    const held = holdOn(state, intent.purpose)
    if (held) return { v: 'wait', ...held }
    if (ticket === 'needs_human') return { v: 'wait', reason: 'ticket_paused', questions: [] }
    const blockers = check.r === 'blocked' ? check.blockers.filter(item => item.targeted || intent.purpose !== 'check' || forbids(state, item.question, intent.work.root)) : []
    if (blockers.length > 0) return { v: 'wait', reason: 'blocked', questions: blockers.map(item => ref(item.question)) }
    return { v: 'ok' }
  }

  // Closes work whose basis is gone and settles results that can be used or never will be, until
  // nothing changes. One result may unblock or invalidate another, so each round starts over.
  // Every result is settled once, so this ends.
  #settle(draft: Draft): void {
    do {
      for (const intent of draft.intents) {
        if (intent.status !== 'open' && intent.status !== 'claimed') continue
        const verdict = this.#qualify(draft.goal, intent)
        if (verdict.v === 'void') revoke(draft, intent, verdict.reason)
      }
    } while (draft.runs.some(run => run.applied === 'pending' && this.#resolve(draft, run)))
  }

  // Returns whether the result was settled.
  #resolve(draft: Draft, run: Run): boolean {
    const intent = intentOf(draft, run)
    const verdict = this.#qualify(draft.goal, intent)
    const settle = (applied: AppliedState, reason?: string): true => {
      const now = setRun(draft, run, { applied, ...(reason === undefined ? {} : { reason }) })
      if (draft.ending?.runId !== run.id) draft.settled.push(settledOf(now))
      return true
    }
    if (verdict.v === 'void') {
      setIntent(draft, intent, closedStatus(verdict.reason), verdict.reason)
      return settle('discarded', verdict.reason)
    }
    // The measurement is bad, not the work: the intent stays done, so repeating it takes a retry.
    if (run.retracted) return settle('discarded', 'retracted')
    if (draft.discarding === run.id) {
      setIntent(draft, intent, 'stale', 'given_up')
      return settle('discarded', 'given_up')
    }
    if (draft.ending?.runId === run.id && draft.ending.fault !== undefined) return settle('rejected', draft.ending.fault)
    if (verdict.v === 'wait') return false
    try {
      return settle(this.#use(draft, run, intent))
    } catch (error) {
      if (!(error instanceof Refused)) throw error
      return settle('rejected', error.reason)
    }
  }

  // Hands a usable result to the goal.
  #use(draft: Draft, run: Run, intent: Intent): 'none' | 'applied' {
    const { root } = intent.work
    const { snapshot, record, text, verdict } = run.report ?? {}
    if (isCheck(intent)) {
      this.#feedEvidence(draft, run, root, record!.observations.map(item => ({ seen: item, result: item.result })))
      return 'applied'
    }
    if (intent.definition.produces === 'candidate' && snapshot !== undefined) {
      this.#feedEvent(draft, {
        e: 'snapshot_observed', kind: 'combined_final',
        candidate: {
          observation: draft.goal.state.candidate.observation + 1, snapshotId: snapshot.id, measurementDigest: digestOf(draft.goal.measurement),
        },
      })
      return 'applied'
    }
    if (intent.purpose === 'review') {
      this.#decide(draft, 'review', {
        runId: run.id, candidate: intent.definition.candidate, ...(verdict === undefined ? {} : { verdict }), ...(text === undefined ? {} : { text }),
      }, root, undefined, run.principal)
    }
    return 'none'
  }

  #feedEvidence(draft: Draft, run: Run, target: QuestionRef, results: readonly { readonly seen: Observed, readonly result: 'pass' | 'fail' }[]): void {
    const question = find(draft.goal.state, target.questionId)!
    const citations = results.map(({ seen, result }): NewCitation => ({
      ref: `run:${run.id}#${seen.seq}@${target.version}`, observationId: observationId(run.id, seen.seq), question: ref(target), result,
      adapter: run.executor,
    }))
    const evidence = results.map(({ seen, result }, index) => ({
      ref: citations[index]!.ref, check: seen.check, result, snapshotId: usesSnapshot(question) ? run.inputSnapshot : null,
      measurementDigest: digestOf(seen.measurement), adapter: run.executor,
    }))
    const kind = question.origin.from === 'registered' ? question.origin.spec.kind : 'acceptance'
    const holds = results.every(item => item.result === 'pass')
    const finding = kind === 'fact' ? { finding: { holds } } as const
      : kind === 'hypothesis' ? { finding: { result: holds ? 'supported' : 'refuted' } } as const : {}
    this.#feedInput(draft, { target: ref(target), source: 'probe', adapter: run.executor, evidence, ...finding })
    draft.newCitations.push(...citations)
  }

  // Tickets change without the ledger being told. Called after such changes and before every claim.
  // Writes only for goals where something changed.
  settle(): Outcome[] {
    const goals = this.#all(`SELECT id FROM goals WHERE status = 'active' ORDER BY rowid`).map(row => str(row['id']))
    return goals.flatMap(goalId => this.#database.tx(() => {
      const goal = this.goal(goalId)!
      if (goal.status !== 'active') return []
      const draft = this.#emptyDraft({ ...goal, version: goal.version + 1 }, { kind: 'settle' }, '', ENGINE)
      draft.eventId = 'settle:' + draft.seq
      this.#settle(draft)
      if (draft.changedIntents.size === 0 && draft.changedRuns.size === 0) return []
      return [this.#finish(draft, triggerDigest(goalId, ENGINE, draft.command))]
    }))
  }

  // ---------- Claiming ----------

  // Hands out the oldest work that can start now, or the given work, if any.
  claim(owner: string, executor?: string, intentId?: string): Claim | undefined {
    requireText(owner)
    this.settle()
    return this.#database.tx((): Claim | undefined => {
      const [first] = this.#startable(item => (executor === undefined || item.executor === executor) && (intentId === undefined || item.id === intentId))
      return first && this.#start(first.goal, first.intent, owner)
    })
  }

  // The work that claim would hand out, oldest first. Only reads: call settle before it.
  ready(): Ready[] {
    return this.#database.tx(() => [...this.#startable(() => true)].map(({ goal, intent }) => ({
      goalId: goal.id, intentId: intent.id, executor: intent.executor, purpose: intent.purpose, access: intent.access,
      inputSnapshot: this.#inputOf(goal, intent),
    })))
  }

  *#startable(wanted: (item: { readonly id: string, readonly executor: string }) => boolean): Generator<{ readonly goal: Goal, readonly intent: Intent }> {
    const queues = new Map<string, Queue>()
    for (const row of this.#all(`SELECT id, goal_id, executor FROM intents WHERE status = 'open' ORDER BY seq`)) {
      if (!wanted({ id: str(row['id']), executor: str(row['executor']) })) continue
      const goalId = str(row['goal_id'])
      const queue = queues.get(goalId) ?? this.#queue(this.goal(goalId)!)
      queues.set(goalId, queue)
      const intent = queue.intents.find(item => item.id === row['id'])!
      if (this.#waiting(queue, intent).reason === 'ready') yield { goal: queue.goal, intent }
    }
  }

  // Work that is not stale has the binding it was registered with.
  #inputOf({ id, state }: Goal, { branchId, definition }: Intent): string {
    return definition.candidate ?? bindingAt(this.branches(id).find(item => item.id === branchId)!, state)!.sourceSnapshotId
  }

  #start(goal: Goal, intent: Intent, owner: string): Claim {
    const { id: goalId, state } = goal
    const inputSnapshot = this.#inputOf(goal, intent)
    this.#run(`INSERT INTO runs (intent_id, goal_id, executor, principal, access, status, owner, authority_version, input_snapshot, claimed_at)
      VALUES (?, ?, ?, ?, ?, 'claimed', ?, ?, ?, ?)`, intent.id, goalId, intent.executor, intent.work.actor, intent.access, owner,
      state.authority.version, inputSnapshot, this.#now())
    const runId = num(this.#one('SELECT last_insert_rowid() AS id')!['id'])
    this.#run(`UPDATE intents SET status = 'claimed' WHERE id = ?`, intent.id)
    const { branchId, executor, purpose, access, work, definition, context } = intent
    return {
      runId, goalId, intentId: intent.id, branchId, executor, purpose, access, work, definition, definitionDigest: digestOf(definition),
      inputSnapshot, materials: context.materials, reports: context.reports,
    }
  }

  #queue(goal: Goal): Queue {
    return {
      goal, intents: this.intents(goal.id), runs: this.runs(goal.id),
      active: this.#all(`SELECT r.id, r.goal_id, r.executor, r.access, r.status, r.lost_at, i.body ->> '$.root.questionId' AS question
        FROM runs r JOIN intents i ON i.id = r.intent_id WHERE r.ended_at IS NULL ORDER BY r.id`).map(row => ({
        id: num(row['id']), goalId: str(row['goal_id']), questionId: str(row['question']), executor: str(row['executor']),
        access: str(row['access']) as Access, watched: row['lost_at'] === null, unresolved: row['status'] !== 'claimed',
      })),
      assignments: this.#all(`SELECT id, access, watched FROM occupancy WHERE source = 'assignment' ORDER BY id`).map(row => ({
        id: str(row['id']), write: row['access'] === 'write', watched: row['watched'] === 1,
      })),
    }
  }

  // Why an open intent cannot be claimed, computed afresh each time. Claiming and the brief share it.
  #waiting({ goal, intents, runs, active, assignments }: Queue, intent: Intent): Waiting {
    const { limits, state } = goal
    const { executor, access, purpose, context, work, retryOf } = intent
    const wait = (reason: WaitReason, more: Pick<Waiting, 'questions' | 'runs' | 'assignments'> = {}): Waiting =>
      ({ intentId: intent.id, reason, until: UNTIL[reason], ...more })
    const held = (reason: WaitReason, by: readonly { readonly id: number }[]) => wait(reason, { runs: by.map(item => item.id) })

    const verdict = this.#qualify(goal, intent)
    if (verdict.v === 'void') return wait('stale')
    if (verdict.v === 'wait') return wait(verdict.reason, verdict.questions.length === 0 ? {} : { questions: verdict.questions })

    const registered = this.#executors.get(executor)
    if (!registered) return wait('executor_unregistered')
    // If one id has stood for different people, past contributions cannot be told apart.
    if (registered.principal !== work.actor || this.#one('SELECT 1 FROM runs WHERE executor = ? AND principal <> ?', executor, work.actor)) {
      return wait('identity_changed')
    }
    const busy = active.filter(item => item.executor === executor && item.watched)
    if (busy.length > 0) return held('executor_busy', busy)

    // An unknown writer may still change files: nobody reads or writes the workspace, and its goal
    // stops. Any other unknown run holds back its question and what rests on it, on every branch.
    const basis = closureOf(state, [work.root, ...work.requires])
    const unresolved = active.filter(item => item.unresolved && (item.access === 'write'
      ? access !== 'none' || item.goalId === goal.id : item.goalId === goal.id && basis.has(item.questionId)))
    if (unresolved.length > 0) return held('unresolved_run', unresolved)
    const blocking = active.filter(item => (access !== 'none' && item.access === 'write') || (access === 'write' && item.access === 'read' && item.watched))
    if (blocking.length > 0) return held('workspace_busy', blocking)
    const old = access === 'none' ? [] : assignments.filter(item => item.write || (access === 'write' && item.watched))
    if (old.length > 0) return wait(old.some(item => !item.watched) ? 'unresolved_run' : 'workspace_busy', { assignments: old.map(item => item.id) })
    // An older candidate that is applied later must not cover a newer one.
    const pending = access === 'write' ? runs.filter(item => item.applied === 'pending' && item.access === 'write') : []
    if (pending.length > 0) return held('pending_result', pending)

    if (work.mode === 'adversarial_review' && intent.definition.candidate !== null) {
      const { principals, complete } = this.#lineage(goal.id, intent.definition.candidate)
      if (principals.has(work.actor)) return wait('not_independent')
      if (!complete) return wait('lineage_unknown')
    }

    const used = (test: (item: Intent) => boolean) => runs.filter(run => test(intents.find(item => item.id === run.intentId)!)).length
    const left = limits.runs - runs.length - 1
    if (left < 0) return wait('limit_reached')
    const { questionId } = work.root
    const writes = () => used(item => item.access === 'write' && item.retryOf === undefined && item.work.root.questionId === questionId)
    if (access === 'write' && retryOf === undefined && writes() > limits.revisions) return wait('limit_reached')
    if (context.reentry && retryOf === undefined && this.#reopened(goal.id, intents, runs, questionId) >= limits.reopen) return wait('limit_reached')
    const reserved = (['review', 'acceptance'] as const).filter(item => item !== purpose)
      .reduce((sum, item) => sum + Math.max(0, limits.reserve[item] - used(other => other.purpose === item)), 0)
    return wait(left < reserved ? 'reserved' : 'ready')
  }

  // How often a question was reopened: by the user, or by claimed work that went back to an old path.
  #reopened(goalId: string, intents: readonly Intent[], runs: readonly Run[], questionId: string): number {
    const row = this.#one(`SELECT count(*) AS n FROM decisions WHERE goal_id = ? AND kind = 'reopen' AND question_id = ?`, goalId, questionId)
    const claimed = new Set(runs.map(item => item.intentId))
    return num(row!['n']) + intents.filter(item => claimed.has(item.id) && item.context.reentry && item.retryOf === undefined
      && item.work.root.questionId === questionId).length
  }

  // ---------- The end of a run ----------

  // Both require that the adapter has seen the process end. Otherwise use lost.
  report(runId: number, report: RunReport): RunResult {
    return this.#end(runId, { kind: 'report', runId, report: reportFrom(report) })
  }

  fail(runId: number, reason: string, usage?: unknown, stop?: Stop): RunResult {
    requireText(reason)
    return this.#end(runId, {
      kind: 'fail', runId, reason, ...(usage === undefined ? {} : { usage: plain(usage) }), ...(stop === undefined ? {} : { stop: stopFrom(stop) }),
    })
  }

  // The user confirms that the process of a lost run has ended, and hands in its report if there is one.
  reconcile(userId: string, runId: number, basis: string, found?: RunReport): RunResult {
    if (!this.#users.has(userId)) return { r: 'rejected', reason: 'unknown_user' }
    if (!hasText(basis)) return { r: 'rejected', reason: 'basis_required' }
    return this.#end(runId, { kind: 'reconcile', runId, basis, ...(found === undefined ? {} : { found: reportFrom(found) }) }, 'user:' + userId)
  }

  #end(runId: number, trigger: Extract<RunTrigger, { readonly kind: 'report' | 'fail' | 'reconcile' }>, user?: string): RunResult {
    return this.#database.tx((): RunResult => {
      const run = this.#readRun(runId)
      // One end per run, whichever way it comes.
      const eventId = 'run:' + runId
      return this.#submit(run.goalId, eventId, user ?? run.principal, trigger, () => {
        const reconciling = trigger.kind === 'reconcile'
        if (reconciling !== (run.lostAt !== undefined)) throw new Refused(reconciling ? 'still_running' : 'needs_reconcile')
        const draft = this.#runDraft(run, trigger, eventId, user ?? run.principal)
        if (reconciling) this.#decide(draft, 'reconcile', { runId, basis: trigger.basis, found: trigger.found !== undefined }, intentOf(draft, run).work.root)
        this.#endRun(draft, run, trigger)
        return draft
      }, (reason, digest): RunResult => {
        // Kept, so that it can be handed in when the run is reconciled.
        if (reason === 'needs_reconcile') this.#quarantine(run.goalId, eventId, digest, trigger, reason)
        return { r: 'rejected', reason: reason as RunReason }
      })
    })
  }

  #endRun(draft: Draft, run: Run, trigger: Extract<RunTrigger, { readonly kind: 'report' | 'fail' | 'reconcile' }>): void {
    const endedAt = this.#now()
    draft.ending = { runId: run.id }
    // It lost its say. Only the event keeps what it returned.
    if (run.status === 'void') {
      setRun(draft, run, { endedAt })
      return
    }
    const intent = intentOf(draft, run)
    setIntent(draft, intent, 'done')
    const returned = trigger.kind === 'report' ? trigger.report : trigger.kind === 'reconcile' ? trigger.found : undefined
    if (returned === undefined) {
      const usage = trigger.kind === 'fail' ? trigger.usage : undefined
      setRun(draft, run, { status: 'failed', endedAt, reason: trigger.kind === 'fail' ? trigger.reason : (trigger as { basis: string }).basis,
        ...(usage === undefined ? {} : { usage }), ...(trigger.kind === 'fail' && trigger.stop !== undefined ? { stop: trigger.stop } : {}) })
      return
    }
    const { model, usage, ...report } = returned
    // Ended first and settled afterwards: a new candidate makes other work on the old one stale, not this run.
    const ended = setRun(draft, run, {
      status: 'reported', applied: 'pending', endedAt, report, ...(model === undefined ? {} : { model }), ...(usage === undefined ? {} : { usage }),
    })
    let fault: string | undefined
    if (isCheck(intent)) {
      if (validRecord(report.record, run.id, intent.definition)) {
        const { observations } = report.record
        draft.newObservations.push(...observations.map(seen => ({ run: ended, intent, seen })))
        const names = new Set(observations.map(item => item.check))
        if (names.size !== intent.definition.checks!.length || !intent.definition.checks!.every(name => names.has(name))) fault = 'incomplete'
      } else {
        fault = 'record_invalid'
      }
    }
    if (intent.purpose === 'work' && report.snapshot !== undefined) this.#keepSnapshot(draft, ended, intent, report.snapshot)
    // A lost reader does not hold up writers, so what it read may have been changed under it.
    if (run.lostAt !== undefined && run.access === 'read' && this.#one(`SELECT 1 FROM runs WHERE access = 'write' AND id > ?`, run.id)) {
      fault = 'workspace_changed'
    }
    if (fault !== undefined) draft.ending = { runId: run.id, fault }
  }

  // ---------- Who made a snapshot ----------

  #keepSnapshot(draft: Draft, run: Run, intent: Intent, { id, base }: NonNullable<RunReport['snapshot']>): void {
    // Made from something the ledger has never seen, for example files changed by hand.
    if (!this.#knowsSnapshot(draft, base)) draft.newSnapshots.push({ id: base, origin: 'external', complete: false })
    if (id === base) return
    const sources = new Set([run.inputSnapshot, base, ...intent.context.materials])
    const authors = new Map([[run.principal, run.id]])
    const seen = new Set<number>()
    const visit = (runId: number): void => {
      if (seen.has(runId)) return
      seen.add(runId)
      const from = draft.runs.find(item => item.id === runId)!
      const { purpose, work, context } = intentOf(draft, from)
      // Advice that went into the snapshot counts. Findings of an explorer and of a reviewer do
      // not, or nobody could review the version that answers their own review.
      if (purpose === 'work' && work.mode !== 'exploration' && work.mode !== 'adversarial_review') {
        if (!authors.has(from.principal)) authors.set(from.principal, runId)
        context.materials.forEach(item => sources.add(item))
      }
      context.reports.forEach(visit)
    }
    intent.context.reports.forEach(visit)
    sources.delete(id)
    let complete = true
    for (const source of sources) {
      const lineage = this.#lineage(draft.goal.id, source)
      complete &&= lineage.complete
      for (const principal of lineage.principals) if (!authors.has(principal)) authors.set(principal, run.id)
    }
    draft.newSnapshots.push({ id, origin: 'run', complete })
    draft.newSources.push(...[...sources].map(sourceId => ({ snapshotId: id, sourceId, runId: run.id })))
    draft.newContributions.push(...[...authors].map(([principal, runId]) => ({ snapshotId: id, principal, runId })))
  }

  // Follows the sources each time instead of trusting what was copied when the snapshot was made:
  // an older source may gain an author, or turn out to be of unknown origin, afterwards.
  #lineage(goalId: string, snapshotId: string): { readonly principals: ReadonlySet<string>, readonly complete: boolean } {
    // UNION drops repeated snapshots, so sources that form a circle end.
    const made = `WITH RECURSIVE made(id) AS (VALUES (?) UNION
      SELECT s.source_id FROM snapshot_sources s JOIN made ON s.snapshot_id = made.id WHERE s.goal_id = ?)`
    const principals = this.#all(made + ' SELECT DISTINCT principal FROM contributions WHERE goal_id = ? AND snapshot_id IN (SELECT id FROM made)',
      snapshotId, goalId, goalId).map(item => str(item['principal']))
    const row = this.#one(made + ' SELECT min(lineage_complete) AS complete FROM snapshots WHERE goal_id = ? AND id IN (SELECT id FROM made)',
      snapshotId, goalId, goalId)
    return { principals: new Set(principals), complete: row?.['complete'] === 1 }
  }

  // Who could still review independently if these executors contributed to the next version.
  independentReviewers(goalId: string, executorIds: readonly string[]): string[] {
    const goal = this.goal(goalId)
    if (!goal) throw new Error('Unknown goal ' + goalId)
    const { snapshotId } = goal.state.candidate
    const lineage = snapshotId === null ? { principals: new Set<string>(), complete: true } : this.#lineage(goalId, snapshotId)
    if (!lineage.complete) return []
    const taken = new Set([...lineage.principals, ...executorIds.map(id => {
      const executor = this.#executors.get(id)
      if (!executor) throw new Error('Unknown executor ' + id)
      return executor.principal
    })])
    return [...this.#executors.values()].filter(item => !taken.has(item.principal)).map(item => item.id).sort()
  }

  // ---------- Observations ----------

  // The adapter withdraws everything it measured in a run. This is permanent.
  retract(runId: number, reason: string): RunResult {
    requireText(reason)
    return this.#database.tx((): RunResult => {
      const run = this.#readRun(runId)
      const eventId = 'retract:' + runId
      return this.#submit(run.goalId, eventId, run.principal, { kind: 'retract', runId, reason }, () => {
        if (!this.#one('SELECT 1 FROM observations WHERE run_id = ?', runId)) throw new Refused('nothing_to_retract')
        const draft = this.#runDraft(run, { kind: 'retract', runId, reason }, eventId, run.principal)
        const { root } = intentOf(draft, run).work
        this.#decide(draft, 'retract', { runId, reason }, root)
        draft.retracting = runId
        draft.runs = draft.runs.map(item => (item.id === runId ? { ...item, retracted: true } : item))
        // Only the current version still rests on it; a new version has dropped its evidence already.
        const cited = draft.goal.status === 'active' ? find(draft.goal.state, root.questionId) : undefined
        for (const item of cited?.evidence ?? []) {
          if (!item.ref.startsWith(`run:${runId}#`)) continue
          this.#feedEvent(draft, { e: 'evidence_retracted', target: ref(cited!.ref), ref: item.ref, adapter: run.executor })
        }
        return draft
      }, (reason): RunResult => ({ r: 'rejected', reason: reason as RunReason }))
    })
  }

  // The adapter judges what it measured before by the standard of the current version. Still one measurement.
  recite(runId: number, recital: Recital): RunResult {
    const { questionVersion } = recital
    const trigger = {
      kind: 'recite', runId, recital: { questionVersion, results: recital.results.map(({ ordinal, result }) => ({ ordinal, result })) },
    } as const
    return this.#database.tx((): RunResult => {
      const refuse = (reason: CommandReason | RunReason): RunResult => ({ r: 'rejected', reason: reason as RunReason })
      const run = this.#readRun(runId)
      const eventId = `recite:${runId}@${questionVersion}`
      const prior = this.#one('SELECT digest, outcome FROM events WHERE goal_id = ? AND event_id = ?', run.goalId, eventId)
      if (prior?.['digest'] === triggerDigest(run.goalId, run.principal, trigger)) {
        return { r: 'duplicate', outcome: parse<Outcome>(prior['outcome']) }
      }
      if (run.retracted) return refuse('retracted')
      if (run.applied !== 'applied') return refuse('run_not_applied')
      const goal = this.goal(run.goalId)!
      if (goal.status === 'cancelled') return refuse('goal_cancelled')
      const draft = this.#runDraft(run, trigger, eventId, run.principal)
      const intent = intentOf(draft, run)
      const { root } = intent.work
      if (!isCheck(intent)) return refuse('nothing_to_recite')
      const question = find(goal.state, root.questionId)!
      if (question.lifecycle !== 'active' || question.ref.version !== questionVersion) return refuse('stale_version')
      // The first verdict for a version stays, whatever is handed in later.
      const cited = this.#one(`SELECT e.outcome FROM citations c JOIN observations o ON o.id = c.observation_id JOIN events e ON e.seq = c.event_seq
        WHERE o.run_id = ? AND c.question_version = ? LIMIT 1`, runId, questionVersion)
      if (cited) return { r: 'duplicate', outcome: parse<Outcome>(cited['outcome']) }
      const kept = this.#one('SELECT count(*) AS n FROM carried_versions WHERE goal_id = ? AND question_id = ? AND version > ? AND version <= ?',
        run.goalId, root.questionId, root.version, questionVersion)
      if (num(kept!['n']) !== questionVersion - root.version) return refuse('collect_again')
      // All or nothing: a failure must not be left out.
      const required = requiredChecks(goal.state, question)
      const expected = run.report!.record!.observations.filter(item => required.includes(item.check))
      const { results } = trigger.recital
      const verdicts = expected.map(seen => ({ seen, given: results.filter(item => item.ordinal === seen.seq) }))
      if (expected.length === 0 || results.length !== expected.length
        || !verdicts.every(({ given }) => given.length === 1 && isResult(given[0]!.result))) return refuse('incomplete')
      return this.#submit(run.goalId, eventId, run.principal, trigger, () => {
        this.#feedEvidence(draft, run, question.ref, verdicts.map(({ seen, given }) => ({ seen, result: given[0]!.result })))
        return draft
      }, refuse)
    })
  }

  // ---------- Lost runs ----------

  // The engine can no longer watch this run and does not know whether its process has ended.
  lost(runId: number): Run {
    return this.#database.tx(() => {
      const run = this.#readRun(runId)
      if (run.endedAt !== undefined) throw new Error(`Run ${runId} has ended`)
      this.#lose('id = ?', runId)
      return this.#readRun(runId)
    })
  }

  // At startup, before the first claim. Returns every run whose end nobody has confirmed.
  recover(): Run[] {
    return this.#database.tx(() => {
      this.#lose('ended_at IS NULL')
      return this.#all(RUNS + ' WHERE r.ended_at IS NULL ORDER BY r.id').map(runFrom)
    })
  }

  #lose(which: string, ...values: number[]): void {
    this.#run(`UPDATE runs SET lost_at = ?, status = iif(status = 'claimed', 'unknown', status) WHERE lost_at IS NULL AND ${which}`,
      this.#now(), ...values)
  }

  #readRun(runId: number): Run {
    const row = this.#one(RUNS + ' WHERE r.id = ?', runId)
    if (!row) throw new Error('Unknown run ' + runId)
    return runFrom(row)
  }

  #runDraft(run: Run, trigger: RunTrigger, eventId: string, principal: string): Draft {
    const goal = this.goal(run.goalId)!
    return this.#emptyDraft({ ...goal, version: goal.version + 1 }, trigger, eventId, principal)
  }

  // ---------- After a restart ----------

  // Every choice of the user that still stands, in the order of the questions.
  choices(goalId: string): Choice[] {
    return this.#database.tx(() => {
      const goal = this.goal(goalId)
      return (goal?.state.questions ?? []).flatMap(({ ref: target }) => {
        const option = chosen(goal!.state, target)
        const shown = option === undefined ? undefined : this.#shown(goal!, target.questionId)
        const id = this.#lastDecision(goalId, 'answer', target.questionId)
        return shown && id !== undefined ? [{ id, question: shown.text, choice: shown.options[option!] ?? option! }] : []
      })
    })
  }

  // What the goal is, what was decided, what is open, what the evidence is and what the work waits for.
  brief(goalId: string): Brief | undefined {
    // One transaction, so that all parts describe the same moment.
    return this.#database.tx((): Brief | undefined => {
      const goal = this.goal(goalId)
      if (!goal) return undefined
      const { state } = goal
      const queue = this.#queue(goal)
      const decisions = this.decisions(goalId)
      const superseded = new Set(decisions.map(item => item.supersedes))
      const active = state.questions.filter(item => item.lifecycle === 'active')
      const held = goal.status === 'active' ? holdOn(state) : undefined
      return {
        goalId, status: goal.status, statement: goal.statement, goalRevision: state.goal.goalRevision,
        decisions: decisions.filter(item => !['intent', 'retry', 'wait'].includes(item.kind) && !superseded.has(item.id)).slice(-RECENT),
        questions: active.map(item => this.#shown(goal, item.ref.questionId)!).filter(item => !['closed', 'granted', 'pass'].includes(item.status)),
        evidence: active.flatMap(item => item.evidence.map(({ ref: cited, check, result }) => {
          const row = this.#one(`SELECT o.run_id, o.snapshot_id, o.material, o.material_digest FROM citations c
            JOIN observations o ON o.id = c.observation_id WHERE c.ref = ?`, cited)!
          return {
            ref: cited, question: item.ref, check, result, runId: num(row['run_id']), snapshotId: str(row['snapshot_id']),
            material: str(row['material']), materialDigest: str(row['material_digest']),
          }
        })),
        pending: queue.runs.filter(item => item.applied === 'pending').map(item => item.id),
        unresolved: queue.active.filter(item => item.goalId === goalId && item.unresolved).map(item => item.id),
        waiting: queue.intents.filter(item => item.status === 'open').map(item => this.#waiting(queue, item)),
        ...(held === undefined ? {} : { hold: { reason: held.reason, questions: held.questions.map(item => this.#shown(goal, item.questionId)!) } }),
      }
    })
  }

  // The limits that the user set for the present authorization, in the words of the decision.
  terms(goalId: string): string | undefined {
    const row = this.#one(`SELECT kind, body FROM decisions WHERE goal_id = ? AND kind IN ('create', 'authority') ORDER BY rowid DESC LIMIT 1`, goalId)
    if (!row) throw new Error('Unknown goal ' + goalId)
    const body = parse<AuthorityInput | { readonly authority: AuthorityInput }>(row['body'])
    return 'authority' in body ? body.authority.terms : body.terms
  }

  // Only reads. Whether files and materials are what the records say is for the engine to find out.
  examine(goalId: string): Examination | undefined {
    return this.#database.tx((): Examination | undefined => {
      const goal = this.goal(goalId)
      if (!goal) return undefined
      const { state } = goal
      const { intents, runs, active } = this.#queue(goal)
      const questions = state.questions.filter(item => item.lifecycle === 'active')
      const held = holdOn(state)
      const { run: last, intent: review } = lastReview(intents, runs, state.candidate.snapshotId) ?? {}
      // Whatever has to be settled before work begins has to be settled before its result is handed over.
      const basis = closureOf(state, [...questions.filter(({ origin }) => (origin.from === 'criterion'
        ? state.criteria.some(item => item.criterionId === origin.criterionId && item.required)
        : origin.spec.impact === 'delivery' || (origin.spec.impact === 'start' && origin.spec.scope === 'goal'))).map(item => item.ref),
      ...(review ? [review.work.root, ...review.work.requires] : [])])
      return {
        goal, gaps: deliveryGaps(state),
        ...(held === undefined ? {} : { hold: { reason: held.reason, questions: held.questions.map(item => this.#shown(goal, item.questionId)!) } }),
        unfinished: intents.filter(item => item.status === 'open' || item.status === 'claimed').map(item => item.id),
        pending: runs.filter(item => item.applied === 'pending').map(item => item.id),
        unresolved: active.filter(item => item.goalId === goalId).map(item => item.id),
        ...(last === undefined ? {} : { review: {
          runId: last.id, ...(last.report?.verdict === undefined ? {} : { verdict: last.report.verdict }), faults: this.#reviewFaults(goal, review!, last),
        } }),
        evidence: questions.flatMap(question => [...new Set(question.evidence.map(item => runOf(item.ref)))].map((runId): Proof => {
          const run = runs.find(item => item.id === runId)!
          const { purpose, definition } = intents.find(item => item.id === run.intentId)!
          const cited = question.evidence.filter(item => runOf(item.ref) === runId)
          return {
            question: ref(question.ref), needed: basis.has(question.ref.questionId), run, purpose, definition, definitionDigest: digestOf(definition),
            currentMeasurement: cited.every(item => item.measurementDigest === digestOf(goal.measurement)),
            cited: cited.map(({ ref: name, check, result }) => ({ seq: Number(/#(\d+)@/.exec(name)![1]), check, result })),
          }
        })),
        optional: questions.filter(({ origin }) => origin.from === 'criterion' && !state.criteria.some(item => item.criterionId === origin.criterionId && item.required))
          .map(item => this.#shown(goal, item.ref.questionId)!).filter(item => item.status !== 'pass'),
      }
    })
  }

  // The review was right when it was made. Its basis, and who made the candidate, are judged again.
  #reviewFaults({ id, state }: Goal, { work, definition }: Intent, run: Run): ReviewFault[] {
    const check = startCheck(state, work)
    const { principals, complete } = this.#lineage(id, definition.candidate!)
    const now = this.#executors.get(run.executor)?.principal
    return [
      ...(check.r === 'stale_intent' ? ['outdated' as const] : check.r === 'blocked' ? ['blocked' as const] : []),
      ...(namesEveryChoice(state, work.requires) ? [] : ['decision_added' as const]),
      ...(principals.has(run.principal) || (now !== undefined && principals.has(now)) ? ['not_independent' as const] : []),
      ...(complete ? [] : ['lineage_unknown' as const]),
    ]
  }

  // ---------- Next work ----------

  // Asks for proposals and registers those that hold. Without any, records what the goal waits for.
  #plan(draft: Draft): { readonly refused: readonly Refusal[], readonly waitId?: string } {
    const { goal } = draft
    const gaps = deliveryGaps(goal.state)
    const view: View = {
      trigger: { eventId: draft.eventId, kind: draft.command.kind }, statement: goal.statement, measurement: goal.measurement,
      limits: goal.limits, policyVersion: goal.policyVersion, state: goal.state, gaps, intents: draft.intents,
      runs: draft.runs, branches: draft.branches,
      baseline: this.baseline(goal.id) ?? draft.newSnapshots.find(item => item.origin === 'baseline')!.id,
    }
    const proposals: unknown = this.#options.next(structuredClone(view))
    if (!Array.isArray(proposals)) throw new Error('next must return an array')
    const refused = (proposals as readonly Proposal[]).flatMap((proposal, index) => {
      const refusal = this.#register(draft, proposal)
      return refusal === undefined ? [] : [{ index, ...refusal }]
    })
    if (draft.newIntents.length > 0) return { refused }
    const open = draft.intents.filter(item => item.status === 'open').map(item => item.id)
    return { refused, waitId: this.#decide(draft, 'wait', { gaps, open, refused }, undefined, undefined, ENGINE) }
  }

  #register(draft: Draft, proposal: Proposal): Omit<Refusal, 'index'> | undefined {
    const { goal } = draft
    const { state } = goal
    const { purpose, access, mode, root } = proposal
    const requires = proposal.requires ?? []
    const materials = [...new Set(proposal.materials ?? [])].sort()
    const reports = [...new Set(proposal.reports ?? [])].sort((a, b) => a - b)
    const { retryOf } = proposal
    const checking = purpose === 'check' || purpose === 'acceptance'
    if (!validProposal(proposal)) return { reason: 'invalid_proposal' }
    const executor = this.#executors.get(proposal.executor)
    if (!executor) return { reason: 'executor_unregistered' }
    const held = holdOn(state, purpose)
    if (held) return { reason: held.reason }
    if (![root, ...requires].every(item => isCurrent(state, item))) return { reason: 'stale_version' }
    const asked = retryOf === undefined ? [] : engineQuestions(state).filter(item => item.ref.questionId.startsWith(askId(retryOf, '')))
    const { permit } = proposal
    if (permit === undefined ? asked.length > 0 : !asked.some(item => sameRef(item.ref, permit)) || chosen(state, permit) !== 'retry') {
      return { reason: 'permit_required' }
    }
    const question = find(state, root.questionId)!
    const current = state.candidate.snapshotId
    if (checking) {
      const reason = checkFault(state, question, proposal, executor)
      if (reason !== undefined) return { reason }
    }
    if (purpose === 'review' && current === null) return { reason: 'candidate_required' }
    if (proposal.candidate !== undefined && proposal.candidate !== current) return { reason: 'snapshot_mismatch' }
    if (!materials.every(id => this.#knowsSnapshot(draft, id))) return { reason: 'snapshot_unknown' }
    const usable = (id: number) => draft.runs.some(item => item.id === id && (item.applied === 'none' || item.applied === 'applied') && !item.retracted)
    if (!reports.every(usable)) return { reason: 'report_unknown' }
    if (proposal.ticketId !== undefined) {
      const ticket = this.#ticketState(proposal.ticketId)
      if (ticket === undefined) return { reason: 'ticket_unknown' }
      if (ticket === 'cancelled') return { reason: 'ticket_cancelled' }
    }
    const bind = this.#branchFor(draft, proposal)
    if (typeof bind === 'string') return { reason: bind }

    // A check depends on the candidate exactly when its question does.
    const candidate = checking ? (usesSnapshot(question) ? current : null) : purpose === 'review' ? current : proposal.candidate ?? null
    const checks = checking ? [...proposal.checks!].sort() : undefined
    const common = { root: ref(root), candidate, policyVersion: goal.policyVersion }
    const evidence = relevantEvidence(state, [root, ...requires])
    // What this work is: no wording, time or executor. Checks do not depend on branch or seat either.
    const plain = digestOf(checks !== undefined ? { ...common, checks, measurement: goal.measurement } : {
      ...common, goalRevision: state.goal.goalRevision, requires: sortRefs(requires), branch: proposal.branch.id, purpose, mode: mode ?? null,
      seat: proposal.seat ?? null, operation: proposal.operation, produces: proposal.produces ?? null, materials, reports, evidence,
    })
    const identity = purpose === 'review' ? renewed(draft, plain) : plain
    const again = repeated(draft, question, identity, checks, retryOf)
    if (again !== undefined) return again

    bind()
    const id = `i${draft.seq}.${draft.newIntents.length}`
    const intent: Intent = {
      id, branchId: proposal.branch.id, status: 'open', purpose, executor: executor.id, access,
      work: {
        intentId: id, goalId: goal.id, goalRevision: state.goal.goalRevision, actor: executor.principal, root: ref(root),
        requires: requires.map(ref), authorityVersion: state.authority.version, statementRevision: state.statementRevision,
        ...(candidate === null ? {} : { sourceSnapshotId: candidate }), ...(mode === undefined ? {} : { mode }),
      },
      definition: {
        ...(checks !== undefined ? { checks } : { operation: proposal.operation! }),
        ...(proposal.seat === undefined ? {} : { seat: proposal.seat }),
        ...(proposal.produces === undefined ? {} : { produces: proposal.produces }), candidate, measurement: goal.measurement,
      },
      context: { identity, evidence, materials, reports, reentry: proposal.reentry === true, ...(permit === undefined ? {} : { permit: ref(permit) }),
        ...(proposal.decided === true ? { decided: true } : {}) },
      ...(retryOf === undefined ? {} : { retryOf }),
      ...(proposal.ticketId === undefined ? {} : { ticketId: proposal.ticketId }),
    }
    const decisionId = this.#decide(draft, retryOf === undefined ? 'intent' : 'retry',
      { intentId: id, purpose, executor: executor.id, ...(retryOf === undefined ? {} : { retryOf }) }, root, undefined, ENGINE)
    draft.newIntents.push({ intent, decisionId, key: retryOf === undefined ? identity : digestOf({ identity, retryOf }) })
    draft.intents.push(intent)
    return undefined
  }

  // ---------- Branches ----------

  // Each of these returns the reason to refuse, or the change to make once everything else holds.
  #branchFor(draft: Draft, { branch, root }: Proposal): BranchReason | (() => void) {
    const { id, sourceSnapshotId } = branch
    const known = draft.branches.find(item => item.id === id)
    if (!known) {
      if (this.#one('SELECT 1 FROM branches WHERE id = ?', id)) return 'branch_mismatch'
      if (sourceSnapshotId === undefined) return 'branch_unknown'
      return this.#openBranch(draft, ENGINE, id, root, branch.parents ?? [], sourceSnapshotId)
    }
    if (known.questionId !== root.questionId) return 'branch_mismatch'
    const binding = bindingAt(known, draft.goal.state)
    if (binding) return sourceSnapshotId === undefined || sourceSnapshotId === binding.sourceSnapshotId ? () => undefined : 'branch_mismatch'
    return sourceSnapshotId === undefined ? 'branch_unbound' : this.#bindBranch(draft, ENGINE, id, root, sourceSnapshotId)
  }

  #openBranch(draft: Draft, principal: string, id: string, target: QuestionRef, parents: readonly string[], snapshot: string): BranchReason | (() => void) {
    const { state, limits } = draft.goal
    if (this.#one('SELECT 1 FROM branches WHERE id = ?', id) || draft.branches.some(item => item.id === id)) return 'branch_exists'
    const bound = (parent: string) => draft.branches.some(item => item.id === parent && bindingAt(item, state) !== undefined)
    if (!parents.every(bound)) return 'parent_unbound'
    if (!this.#knowsSnapshot(draft, snapshot)) return 'snapshot_unknown'
    if (draft.branches.length >= limits.branches) return 'branch_limit'
    return () => {
      const decisionId = this.#decide(draft, 'branch', { branchId: id, parents, sourceSnapshotId: snapshot }, target, undefined, principal)
      const binding = { goalRevision: state.goal.goalRevision, questionVersion: target.version, sourceSnapshotId: snapshot }
      draft.newBranches.push({ id, questionId: target.questionId, parents, decisionId })
      draft.newBindings.push({ ...binding, branchId: id, decisionId })
      draft.branches.push({ id, questionId: target.questionId, parents, bindings: [binding] })
    }
  }

  #bindBranch(draft: Draft, principal: string, id: string, target: QuestionRef, snapshot: string): BranchReason | (() => void) {
    const { state } = draft.goal
    const branch = draft.branches.find(item => item.id === id)
    if (!branch) return 'branch_unknown'
    if (branch.questionId !== target.questionId) return 'branch_mismatch'
    if (bindingAt(branch, state)) return 'already_bound'
    if (!this.#knowsSnapshot(draft, snapshot)) return 'snapshot_unknown'
    return () => {
      const decisionId = this.#decide(draft, 'bind', { branchId: id, sourceSnapshotId: snapshot }, target, undefined, principal)
      const binding = { goalRevision: state.goal.goalRevision, questionVersion: target.version, sourceSnapshotId: snapshot }
      draft.newBindings.push({ ...binding, branchId: id, decisionId })
      draft.branches = draft.branches.map(item => (item === branch ? { ...item, bindings: [...item.bindings, binding] } : item))
    }
  }

  #knowsSnapshot(draft: Draft, id: string): boolean {
    return draft.newSnapshots.some(item => item.id === id) || this.#one('SELECT 1 FROM snapshots WHERE goal_id = ? AND id = ?', draft.goal.id, id) !== undefined
  }

  // ---------- Writing ----------

  // Goals first, then the event, then decisions: this order satisfies every foreign key. Citations
  // come last, because the database compares them with the run, its observations and the versions.
  #write(draft: Draft, digest: string, outcome: Outcome): void {
    const { goal, seq, principal, command } = draft
    const row = goalRow(goal)
    if (command.kind === 'create') {
      this.#run(`INSERT INTO goals (id, version, status, statement, measurement, limits, policy_version, body)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, row.id, row.version, row.status, row.statement, row.measurement, row.limits, row.policy_version, row.body)
    } else {
      this.#run(`UPDATE goals SET version = ?, status = ?, statement = ?, measurement = ?, limits = ?, body = ? WHERE id = ?`,
        row.version, row.status, row.statement, row.measurement, row.limits, row.body, row.id)
    }
    const body: EventBody = { command, fed: draft.fed, ...(draft.created === undefined ? {} : { created: draft.created }) }
    this.#run(`INSERT INTO events (seq, goal_id, event_id, digest, kind, principal, body, outcome, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      seq, goal.id, draft.eventId, digest, command.kind, principal, canonical(body), canonical(outcome), this.#now())
    for (const item of draft.decisions) {
      this.#run(`INSERT INTO decisions (id, goal_id, event_seq, kind, goal_revision, question_id, question_version, principal, body, supersedes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, item.id, goal.id, seq, item.kind, item.goalRevision, item.question?.questionId ?? null,
        item.question?.version ?? null, item.principal, canonical(item.body), item.supersedes ?? null)
    }
    for (const item of draft.newSnapshots) {
      this.#run(`INSERT INTO snapshots (goal_id, id, origin, lineage_complete) VALUES (?, ?, ?, ?)
        ON CONFLICT DO UPDATE SET lineage_complete = min(lineage_complete, excluded.lineage_complete)`,
        goal.id, item.id, item.origin, item.complete ? 1 : 0)
    }
    for (const item of draft.newSources) {
      this.#run('INSERT OR IGNORE INTO snapshot_sources (goal_id, snapshot_id, source_id, run_id) VALUES (?, ?, ?, ?)',
        goal.id, item.snapshotId, item.sourceId, item.runId)
    }
    for (const item of draft.newContributions) {
      this.#run('INSERT OR IGNORE INTO contributions (goal_id, snapshot_id, principal, run_id) VALUES (?, ?, ?, ?)',
        goal.id, item.snapshotId, item.principal, item.runId)
    }
    for (const { run, intent, seen } of draft.newObservations) {
      this.#run(`INSERT INTO observations (id, goal_id, question_id, question_version, run_id, ordinal, check_name, spec, snapshot_id,
        measurement, measurement_digest, material, material_digest, visibility) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        observationId(run.id, seen.seq), goal.id, intent.work.root.questionId, intent.work.root.version, run.id, seen.seq, seen.check,
        canonical(intent.definition), run.inputSnapshot, canonical(seen.measurement), digestOf(seen.measurement), seen.material,
        seen.materialDigest, VISIBILITY)
    }
    if (draft.retracting !== undefined) this.#run('UPDATE observations SET retracted_seq = ? WHERE run_id = ?', seq, draft.retracting)
    for (const run of draft.runs) {
      if (!draft.changedRuns.has(run.id)) continue
      // A run that ended without a report keeps the reason in its place.
      const returned = run.stop === undefined ? run.report : { stop: run.stop }
      this.#run('UPDATE runs SET status = ?, applied = ?, model = ?, ended_at = ?, report = ?, usage = ?, reason = ? WHERE id = ?',
        run.status, run.applied ?? null, run.model ?? null, run.endedAt ?? null, returned === undefined ? null : canonical(returned),
        run.usage === undefined ? null : canonical(run.usage), run.reason ?? null, run.id)
    }
    for (const item of draft.carried) {
      this.#run('INSERT INTO carried_versions (goal_id, question_id, version, event_seq) VALUES (?, ?, ?, ?)',
        goal.id, item.questionId, item.version, seq)
    }
    for (const item of draft.newBranches) {
      this.#run(`INSERT INTO branches (id, goal_id, question_id, parents, decision_id, status) VALUES (?, ?, ?, ?, ?, 'open')`,
        item.id, goal.id, item.questionId, canonical(item.parents), item.decisionId)
    }
    for (const item of draft.newBindings) {
      this.#run(`INSERT INTO branch_bindings (branch_id, goal_revision, question_version, source_snapshot, decision_id) VALUES (?, ?, ?, ?, ?)`,
        item.branchId, item.goalRevision, item.questionVersion, item.sourceSnapshotId, item.decisionId)
    }
    // Before the new intents: a stale one gives up its key.
    for (const item of draft.intents) {
      if (draft.changedIntents.has(item.id)) this.#run('UPDATE intents SET status = ?, reason = ? WHERE id = ?', item.status, item.reason ?? null, item.id)
    }
    for (const { intent, decisionId, key } of draft.newIntents) {
      this.#run(`INSERT INTO intents (id, goal_id, branch_id, decision_id, dedupe_key, status, purpose, mode, executor, access, body, definition,
        context, policy_version, retry_of, ticket_id) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, intent.id, goal.id,
        intent.branchId, decisionId, key, intent.purpose, intent.work.mode ?? null, intent.executor, intent.access, canonical(intent.work),
        canonical(intent.definition), canonical(intent.context), goal.policyVersion, intent.retryOf ?? null, intent.ticketId ?? null)
    }
    for (const item of draft.newCitations) {
      this.#run(`INSERT INTO citations (ref, observation_id, question_id, question_version, result, adapter, event_seq)
        VALUES (?, ?, ?, ?, ?, ?, ?)`, item.ref, item.observationId, item.question.questionId, item.question.version, item.result, item.adapter, seq)
    }
  }

  #quarantine(goalId: string, eventId: string, digest: string, body: unknown, reason: 'conflicting_duplicate' | 'needs_reconcile'): void {
    this.#run('INSERT OR IGNORE INTO quarantine (goal_id, event_id, digest, body, reason, at) VALUES (?, ?, ?, ?, ?, ?)',
      goalId, eventId, digest, canonical(body), reason, this.#now())
  }

  #decide(draft: Draft, kind: DecisionKind, body: unknown, question?: QuestionRef, supersedes?: string, principal = draft.principal): string {
    const id = `d${draft.seq}.${draft.decisions.length}`
    draft.decisions.push({
      id, kind, goalRevision: draft.goal.state.goal.goalRevision, principal, body,
      ...(question === undefined ? {} : { question: ref(question) }), ...(supersedes === undefined ? {} : { supersedes }),
    })
    return id
  }

  #bindWorkspace(workspace: string): void {
    this.#database.tx(() => {
      const row = this.#one('SELECT workspace FROM project')
      if (!row) {
        this.#run('INSERT INTO project (one, id, workspace, created_at) VALUES (1, ?, ?, ?)', randomUUID(), workspace, this.#now())
      } else if (row['workspace'] !== workspace) {
        throw new Error('This ledger belongs to another workspace: ' + str(row['workspace']))
      }
    })
  }

  // ---------- Lookups ----------

  #rejection(reason: CommandReason, goal: Goal | undefined, command: Command): CommandResult {
    if (goal && reason === 'stale_version') {
      const questionId = command.kind === 'register' ? command.spec.questionId : 'target' in command ? command.target?.questionId : undefined
      const question = questionId === undefined ? undefined : this.#shown(goal, questionId)
      return { r: 'rejected', reason, current: { goalRevision: goal.state.goal.goalRevision, ...(question === undefined ? {} : { question }) } }
    }
    if (goal && reason === 'already_closed' && command.kind === 'answer') {
      const decisionId = this.#lastDecision(goal.id, 'answer', command.target.questionId)
      if (decisionId !== undefined) return { r: 'rejected', reason, decisionId }
    }
    return { r: 'rejected', reason }
  }

  #lastDecision(goalId: string, kind: DecisionKind, questionId: string): string | undefined {
    const row = this.#one('SELECT id FROM decisions WHERE goal_id = ? AND kind = ? AND question_id = ? ORDER BY rowid DESC LIMIT 1',
      goalId, kind, questionId)
    return row && str(row['id'])
  }

  #shown(goal: Goal, questionId: string): ShownText | undefined {
    const question = find(goal.state, questionId)
    if (!question) return undefined
    const { origin } = question
    const status = questionStatus(goal.state, question.ref)
    if (origin.from === 'criterion') {
      return { ref: question.ref, status, text: this.#criterionText(goal.id, origin.criterionId) ?? '', options: {} }
    }
    const row = this.#one(`SELECT body FROM decisions WHERE goal_id = ? AND kind = 'question' AND question_id = ?
      AND body ->> 'action' = 'register' ORDER BY rowid DESC LIMIT 1`, goal.id, questionId)
    const { text, options } = parse<{ text: string, options: Record<string, string> }>(row?.['body'])
    return { ref: question.ref, status, text, options }
  }

  #criterionText(goalId: string, criterionId: string): string | undefined {
    for (const row of this.#all(`SELECT body FROM decisions WHERE goal_id = ? AND kind IN ('create', 'goal') ORDER BY rowid DESC`, goalId)) {
      const hit = parse<{ criteria: CriterionInput[] }>(row['body']).criteria.find(item => item.criterionId === criterionId)
      if (hit) return hit.text
    }
    return undefined
  }

  #ticketState(ticketId: string): string | undefined {
    const row = this.#one('SELECT state FROM tickets WHERE id = ?', ticketId)
    return row && str(row['state'])
  }

  #one(sql: string, ...values: (string | number)[]): Row | undefined {
    return this.#database.sql.prepare(sql).get(...values)
  }

  #all(sql: string, ...values: (string | number)[]): Row[] {
    return this.#database.sql.prepare(sql).all(...values)
  }

  #run(sql: string, ...values: (string | number | null)[]): void {
    this.#database.sql.prepare(sql).run(...values)
  }
}

type Row = Record<string, SQLOutputValue>

// Every command except create; a lookup, because commands can come from untyped callers.
const KINDS: Readonly<Record<Exclude<Command['kind'], 'create'>, true>> = {
  answer: true, withdraw: true, reopen: true, branch: true, bind: true, register: true, revise: true, rules: true, measurement: true,
  limits: true, discard: true, authority: true, cancel: true,
}

// ---------- Rules of the goal ----------

// The only producer of Verified values. Not exported.
function verified<T>(value: T): Verified<T> {
  return value as Verified<T>
}

function feed(state: GoalState, fed: Fed) {
  return fed.as === 'input' ? applyInput(state, fed.value) : applyEvent(state, fed.value)
}

// The first input carries the id of its event. Later ones get names that no command can have.
function feedId(draft: Draft): string {
  return draft.fed.length === 0 ? draft.eventId : `feed:${draft.seq}.${draft.fed.length}`
}

function triggerDigest(goalId: string, principal: string, command: Trigger): string {
  return digestOf({ goalId, kind: command.kind, principal, command })
}

function newGoal(command: CommandOf<'create'>, created: NonNullable<EventBody['created']>): Goal {
  const state = createGoal({ goalId: command.goalId, goalRevision: 1 }, digestOf(command.statement), command.criteria.map(criterionOnly),
    created.authority)
  if ('r' in state) throw new Refused(state.reason)
  return {
    id: command.goalId, version: 1, status: 'active', statement: command.statement, measurement: command.measurement, limits: command.limits,
    policyVersion: created.policyVersion, state,
  }
}

// The columns the goal rules know nothing about.
function withColumns(goal: Goal, command: Trigger): Goal {
  switch (command.kind) {
    case 'revise': return { ...goal, statement: command.statement }
    case 'measurement': return { ...goal, measurement: command.measurement }
    case 'limits': return { ...goal, limits: command.limits }
    case 'cancel': return { ...goal, status: 'cancelled' }
    default: return goal
  }
}

function replay(goal: Goal | undefined, body: EventBody): Goal {
  const { command, fed, created } = body
  if (command.kind === 'create') return newGoal(command, created!)
  if (!goal) throw new Error('The first event does not create the goal')
  const state = fed.reduce((current, item) => {
    const result = feed(current, item)
    if (result.r !== 'applied') throw new Error('A recorded input no longer applies: ' + result.r)
    return result.state
  }, goal.state)
  return withColumns({ ...goal, version: goal.version + 1, state }, command)
}

function goalRow(goal: Goal) {
  return {
    id: goal.id, version: goal.version, status: goal.status, statement: goal.statement, measurement: canonical(goal.measurement),
    limits: canonical(goal.limits), policy_version: goal.policyVersion, body: canonical(goal.state),
  }
}

// The user acts on what a page showed. If that is missing or no longer current, nothing is guessed.
function checkShown(state: GoalState, command: Command): void {
  if (command.kind === 'create' || command.kind === 'authority' || command.kind === 'cancel') return
  if (command.goalRevision !== state.goal.goalRevision) throw new Refused('stale_version')
  switch (command.kind) {
    case 'revise': case 'rules': case 'measurement': case 'limits': case 'discard':
      return
    case 'register':
      if (command.expectedVersion !== (find(state, command.spec.questionId)?.ref.version ?? null)) throw new Refused('stale_version')
      return
    default: {
      const target: QuestionRef | undefined = command.target
      const question = find(state, target?.questionId)
      if (!question || target?.version !== question.ref.version) throw new Refused('stale_version')
      if (question.lifecycle === 'withdrawn') throw new Refused('withdrawn')
    }
  }
}

// A missing confirmation must never pass for a negative one.
function actOf(act: { readonly choose?: unknown, readonly confirm?: unknown } | undefined): CommandOf<'answer'>['act'] {
  if (typeof act?.choose === 'string') return { choose: act.choose }
  if (typeof act?.confirm === 'boolean') return { confirm: act.confirm }
  throw new Refused('invalid_command')
}

function authorityFrom(input: AuthorityInput, principal: string, previous?: Authority): Authority {
  const names = input.perms.map(item => item.permission)
  if (!Number.isSafeInteger(input.version) || new Set(names).size !== names.length || ![...names, ...input.holds].every(hasText)) {
    throw new Refused('invalid_authority')
  }
  // Leaving a permission out would withdraw it without a new `since`, and work that depends on it
  // would only be blocked, not made stale. Withdrawing has to be said.
  if (previous?.perms.some(item => !names.includes(item.permission))) throw new Refused('permission_omitted')
  return {
    version: input.version, holds: [...input.holds],
    perms: input.perms.map(({ permission, state }) => {
      const old = previous?.perms.find(item => item.permission === permission)
      return old?.state === state ? old : { permission, state, by: principal, since: input.version }
    }),
  }
}

function rulesFrom(rules: readonly RuleInput[], principal: string, previous: readonly Rule[]): Rule[] {
  return rules.map(({ ruleId, version, questionId, questionVersion, approvedOptionId }) => {
    const rule = { ruleId, version, questionId, questionVersion, approvedOptionId }
    const old = previous.find(({ approvedBy: _, ...item }) => canonical(item) === canonical(rule))
    return old ?? { ...rule, approvedBy: principal }
  })
}

function criterionOnly({ criterionId, version, required, requiredChecks, confirmation }: CriterionInput): Criterion {
  return {
    criterionId, version, required, requiredChecks: [...requiredChecks],
    confirmation: confirmation === 'objective' ? confirmation : { subjectiveBy: confirmation.subjectiveBy },
  }
}

function specOnly(spec: QuestionSpec): QuestionSpec {
  const { questionId, kind, impact, scope, dependsOn, expectedChecks, usesStatement, usesSnapshot, permission, options } = spec
  return {
    questionId, kind, impact, scope, dependsOn, expectedChecks, usesStatement, usesSnapshot,
    ...(permission === undefined ? {} : { permission }), ...(options === undefined ? {} : { options }),
  }
}

function validLimits(limits: Limits | undefined): boolean {
  if (!limits?.reserve) return false
  const { runs, reserve, reopen, revisions, branches } = limits
  return [runs, reserve.review, reserve.acceptance, reopen, revisions, branches].every(value => Number.isSafeInteger(value) && value >= 0)
    && reserve.review + reserve.acceptance <= runs
}

// ---------- Rules of the work ----------

function validProposal({ purpose, access, mode, checks, operation, branch, produces, reports, reentry, retryOf }: Proposal): boolean {
  if (!PURPOSES.includes(purpose) || !ACCESSES.includes(access) || !MODES.includes(mode) || !hasText(branch.id)) return false
  if (produces !== undefined && (produces !== 'candidate' || purpose !== 'work' || access !== 'write')) return false
  if (reentry !== undefined && (typeof reentry !== 'boolean' || (reentry && purpose !== 'work'))) return false
  if (![...(reports ?? []), ...(retryOf === undefined ? [] : [retryOf])].every(Number.isSafeInteger)) return false
  if (purpose === 'review' && mode !== 'adversarial_review') return false
  if (access === 'write' && (purpose !== 'work' || mode === 'adversarial_review')) return false
  if (purpose === 'work' || purpose === 'review') return hasText(operation) && checks === undefined
  return operation === undefined && checks !== undefined && checks.length > 0 && new Set(checks).size === checks.length
}

function checkFault(state: GoalState, question: Question, proposal: Proposal, executor: RegisteredExecutor): ProposalReason | undefined {
  const checks = proposal.checks!
  if (!executor.checks) return 'not_an_adapter'
  const { origin } = question
  if (proposal.purpose === 'acceptance' && origin.from !== 'criterion') return 'not_an_acceptance_question'
  const expected = requiredChecks(state, question)
  const provable = origin.from === 'criterion' || origin.spec.kind === 'fact' || origin.spec.kind === 'hypothesis'
  if (!provable || !checks.every(name => expected.includes(name))) return 'check_not_required'
  // Facts and hypotheses are proven by one complete set of results.
  if (origin.from === 'registered' && checks.length !== expected.length) return 'checks_incomplete'
  if (!checks.every(name => executor.checks!.includes(name))) return 'check_not_registered'
  // Work without access waits for nobody, so a check that reads files may not claim to be that.
  if (proposal.access === 'none' && !checks.every(name => executor.detached?.includes(name))) return 'check_needs_workspace'
  return usesSnapshot(question) && state.candidate.snapshotId === null ? 'candidate_required' : undefined
}

// The last review of this candidate whose result counts. Older ones never stand in for it.
function lastReview(intents: readonly Intent[], runs: readonly Run[], candidate: string | null): { readonly run: Run, readonly intent: Intent } | undefined {
  const done = runs.flatMap(run => {
    const intent = intents.find(item => item.id === run.intentId)!
    return intent.purpose === 'review' && intent.definition.candidate === candidate && run.applied === 'none' && !run.retracted ? [{ run, intent }] : []
  })
  return done.at(-1)
}

// Checks do not wait for facts and choices that must be settled before work begins: facts would wait for each
// other, and a choice for the fact it rests on. A permission for the whole goal holds them back as well,
// unless that question itself rests on what is being checked.
function forbids(state: GoalState, question: QuestionRef, root: QuestionRef): boolean {
  const { origin } = find(state, question.questionId)!
  return origin.from === 'registered' && origin.spec.kind === 'authorization' && !closureOf(state, [question]).has(root.questionId)
}

// Once the basis of the last review is gone, such as the permissions of that time or a choice that was withdrawn,
// the candidate may be reviewed again. That is other work than the reviews before it, which still count as made.
function renewed(draft: Draft, identity: string): string {
  const { state } = draft.goal
  const last = lastReview(draft.intents, draft.runs, state.candidate.snapshotId)
  if (!last || startCheck(state, last.intent.work).r !== 'stale_intent') return identity
  const old = draft.intents.find(item => item.context.identity === identity && item.status === 'done' && standing(draft, item) === 'counts')
  return old ? renewed(draft, digestOf({ identity, renews: old.id })) : identity
}

// Whether this work was done before, and if so, whether it may be done again.
function repeated(draft: Draft, question: Question, identity: string, checks: readonly string[] | undefined, retryOf: number | undefined):
  Omit<Refusal, 'index'> | undefined {
  const sameList = (item: Intent) => canonical(item.definition.checks) === canonical(checks)
  if (retryOf !== undefined) {
    const run = draft.runs.find(item => item.id === retryOf)
    if (!run) return { reason: 'retry_unknown' }
    const original = intentOf(draft, run)
    if (standing(draft, original) !== 'failed') return { reason: 'retry_not_allowed' }
    const same = checks === undefined ? original.context.identity === identity
      : isCheck(original) && sameRef(original.work.root, question.ref) && sameList(original)
    if (!same) return { reason: 'retry_mismatch' }
    const other = draft.intents.find(item => item.retryOf === retryOf && standing(draft, item) !== 'gone')
    if (other) return { reason: 'already_retried', intentId: other.id }
  }
  const alike = draft.intents.filter(item => (checks === undefined ? item.context.identity === identity
    : sameRef(item.work.root, question.ref) && item.definition.checks?.some(name => checks.includes(name)) === true))
  const live = alike.find(item => standing(draft, item) === 'counts')
  if (live) return { reason: checks === undefined ? 'duplicate_work' : 'covered', intentId: live.id }
  // Measured for an earlier version and judged again for this one.
  if (checks !== undefined && question.evidence.some(item => checks.includes(item.check))) return { reason: 'covered' }
  const failed = alike.findLast(item => standing(draft, item) === 'failed')
  return failed && retryOf === undefined ? { reason: 'retry_required', intentId: failed.id } : undefined
}

// Work that failed, whose report was rejected or whose observations were retracted is not done,
// but repeating it takes an explicit retry. Work that lost its basis does not count at all.
function standing(draft: Draft, intent: Intent): 'counts' | 'failed' | 'gone' {
  if (intent.status === 'stale' || intent.status === 'void') return 'gone'
  if (intent.status !== 'done') return 'counts'
  const run = draft.runs.find(item => item.intentId === intent.id)!
  return run.status === 'failed' || run.applied === 'rejected' || run.retracted ? 'failed' : 'counts'
}

// The run that a citation names.
function runOf(citation: string): number {
  return Number(/^run:(\d+)#/.exec(citation)![1])
}

function askId(runId: number, number: number | ''): string {
  return `ask:${runId}.${number}`
}

// Whether work can follow this answer. A dispute is a complete review, which cannot be retried. A check
// stays the same check whatever is decided, so nothing but a retry repeats it.
function leadsOn({ verdict, intent }: Ended, option: string): boolean {
  if (verdict === 'dispute') return Object.hasOwn(DISPUTED.options, option)
  return option === 'retry' || (!isCheck(intent) && option.startsWith('x:') && hasText(option.slice(2)))
}

// Only the engine asks under these names, so that no command can take back what the user stopped.
function isAskId(questionId: unknown): boolean {
  return typeof questionId === 'string' && questionId.startsWith('ask:')
}

function engineQuestions(state: GoalState): Question[] {
  return state.questions.filter(item => item.lifecycle === 'active' && item.origin.from === 'registered' && item.origin.by === ENGINE)
}

// The option chosen for exactly this version, if it still stands.
function chosen(state: GoalState, target: QuestionRef): string | undefined {
  const question = isCurrent(state, target) ? find(state, target.questionId)! : undefined
  const value = question?.finding?.value
  return question && questionStatus(state, question.ref) === 'closed' && value && 'optionId' in value ? value.optionId : undefined
}

// Allowing a retry or stopping, both answers to the engine, decide nothing about the work itself.
function namesEveryChoice(state: GoalState, requires: readonly QuestionRef[]): boolean {
  return state.questions.every(({ ref: target, origin }) => origin.from !== 'registered' || origin.spec.kind !== 'tradeoff'
    || (isAskId(target.questionId) ? [undefined, 'retry', 'stop'] : [undefined]).includes(chosen(state, target)) || requires.some(item => sameRef(item, target)))
}

// What holds this kind of work back: a stop holds everything, a question without an answer all but checks.
// Registering, claiming and settling all ask here.
function holdOn(state: GoalState, purpose?: Purpose): Pick<Hold, 'reason'> & { readonly questions: readonly QuestionRef[] } | undefined {
  const asked = engineQuestions(state).map(item => ({ ref: ref(item.ref), choice: chosen(state, item.ref) }))
  const stopped = asked.filter(item => item.choice === 'stop').map(item => item.ref)
  if (stopped.length > 0) return { reason: 'stopped', questions: stopped }
  const open = asked.filter(item => item.choice === undefined).map(item => item.ref)
  return open.length > 0 && purpose !== 'check' && purpose !== 'acceptance' ? { reason: 'paused', questions: open } : undefined
}

function intentOf(draft: Draft, run: Run): Intent {
  return draft.intents.find(item => item.id === run.intentId)!
}

function setIntent(draft: Draft, intent: Intent, status: Intent['status'], reason?: string): void {
  draft.changedIntents.add(intent.id)
  draft.intents = draft.intents.map(item => (item.id === intent.id ? { ...item, status, ...(reason === undefined ? {} : { reason }) } : item))
}

function setRun(draft: Draft, run: Run, change: Partial<Run>): Run {
  const now = { ...draft.runs.find(item => item.id === run.id)!, ...change }
  draft.changedRuns.add(run.id)
  draft.runs = draft.runs.map(item => (item.id === run.id ? now : item))
  return now
}

// The work and its run lose their say at once. The run keeps the workspace until its end is confirmed.
function revoke(draft: Draft, intent: Intent, reason: string): void {
  setIntent(draft, intent, closedStatus(reason), reason)
  const run = draft.runs.find(item => item.intentId === intent.id)
  if (!run) return
  setRun(draft, run, { status: 'void', reason })
  if (run.lostAt === undefined) draft.terminate.push(run.id)
}

function closedStatus(reason: string): 'stale' | 'void' {
  return reason === 'goal_cancelled' ? 'void' : 'stale'
}

function settledOf({ id, applied, reason }: Run): Omit<Settled, 'applied'> & { readonly applied: AppliedState } {
  return { runId: id, ...(applied === undefined ? {} : { applied }), ...(reason === undefined ? {} : { reason }) } as Settled
}

function isCheck({ purpose }: Intent): boolean {
  return purpose === 'check' || purpose === 'acceptance'
}

function isResult(value: unknown): value is 'pass' | 'fail' {
  return value === 'pass' || value === 'fail'
}

function observationId(runId: number, ordinal: number): string {
  return `o${runId}.${ordinal}`
}

function requiredChecks(state: GoalState, { origin }: Question): readonly string[] {
  return origin.from === 'registered' ? origin.spec.expectedChecks
    : state.criteria.find(item => item.criterionId === origin.criterionId)?.requiredChecks ?? []
}

// Finds what was cut off or altered after the adapter sealed the record. What the adapter itself
// left out cannot be seen here.
function validRecord(record: CheckRecord | undefined, runId: number, definition: Definition): record is CheckRecord {
  if (!record || record.runId !== runId || record.definition !== digestOf(definition) || !Array.isArray(record.observations)) return false
  const observations = record.observations as readonly (Observed | null)[]
  return observations.length > 0 && record.count === observations.length && observations.every((item, index) => item?.seq === index + 1
    && hasText(item.check) && isResult(item.result) && item.measurement !== undefined && hasText(item.material) && hasText(item.materialDigest))
}

// Keeps the known fields only. A record is kept as it came and judged later.
function reportFrom({ snapshot, record, text, verdict, model, usage }: RunReport): RunReport {
  const optionalText = (value: unknown) => value === undefined || typeof value === 'string'
  if ((snapshot !== undefined && !(hasText(snapshot.id) && hasText(snapshot.base))) || !VERDICTS.includes(verdict) || !optionalText(text)
    || !optionalText(model)) throw new Error('Invalid report')
  return {
    ...(snapshot === undefined ? {} : { snapshot: { id: snapshot.id, base: snapshot.base } }), ...(record === undefined ? {} : { record: plain(record) }),
    ...(text === undefined ? {} : { text }), ...(verdict === undefined ? {} : { verdict }), ...(model === undefined ? {} : { model }),
    ...(usage === undefined ? {} : { usage: plain(usage) }),
  }
}

function stopFrom(stop: Stop): Stop {
  const { cause, asks } = parseCause(stop)
  if (cause === undefined) throw new Error('Invalid result')
  return { cause, ...(asks === undefined ? {} : { asks }) }
}

const RUNS = `SELECT r.*, EXISTS (SELECT 1 FROM observations o WHERE o.run_id = r.id AND o.retracted_seq IS NOT NULL) AS retracted FROM runs r`

function returnedFrom(value: { readonly stop: Stop } | NonNullable<Run['report']>): Pick<Run, 'report' | 'stop'> {
  return 'stop' in value ? { stop: value.stop } : { report: value }
}

function runFrom(row: Row): Run {
  const optional = <K extends string, T>(column: string, key: K, read: (value: SQLOutputValue | undefined) => T) =>
    (row[column] === null ? {} : { [key]: read(row[column]) }) as { readonly [P in K]?: T }
  return {
    id: num(row['id']), goalId: str(row['goal_id']), intentId: str(row['intent_id']), executor: str(row['executor']),
    principal: str(row['principal']), access: str(row['access']) as Access, status: str(row['status']) as Run['status'],
    owner: str(row['owner']), authorityVersion: num(row['authority_version']), inputSnapshot: str(row['input_snapshot']),
    claimedAt: num(row['claimed_at']), retracted: row['retracted'] === 1,
    ...optional('applied', 'applied', value => str(value) as AppliedState), ...optional('lost_at', 'lostAt', num),
    ...optional('ended_at', 'endedAt', num), ...optional('model', 'model', str), ...optional('usage', 'usage', value => parse(value)),
    ...(row['report'] === null ? {} : returnedFrom(parse(row['report']))), ...optional('reason', 'reason', str),
  }
}

function bindingAt(branch: Branch, state: GoalState): Binding | undefined {
  const version = find(state, branch.questionId)?.ref.version
  return branch.bindings.find(item => item.goalRevision === state.goal.goalRevision && item.questionVersion === version)
}

// The questions this work rests on, with everything they depend on.
function closureOf(state: GoalState, refs: readonly QuestionRef[]): ReadonlySet<string> {
  const seen = new Set<string>()
  const visit = (id: string): void => {
    if (seen.has(id)) return
    seen.add(id)
    find(state, id)?.deps.forEach(item => visit(item.questionId))
  }
  refs.forEach(item => visit(item.questionId))
  return seen
}

// Evidence on the questions this work rests on. Evidence elsewhere does not make it new work.
function relevantEvidence(state: GoalState, refs: readonly QuestionRef[]): string[] {
  const basis = closureOf(state, refs)
  return state.questions.filter(item => basis.has(item.ref.questionId)).flatMap(item => item.evidence.map(entry => entry.ref)).sort()
}

function usesSnapshot(question: Question): boolean {
  return question.origin.from === 'criterion' || question.origin.spec.usesSnapshot
}

function find(state: GoalState, questionId: string | undefined): Question | undefined {
  return state.questions.find(item => item.ref.questionId === questionId)
}

function isCurrent(state: GoalState, target: QuestionRef): boolean {
  const question = find(state, target.questionId)
  return question?.lifecycle === 'active' && question.ref.version === target.version
}

function sameRef(a: QuestionRef, b: QuestionRef): boolean {
  return a.questionId === b.questionId && a.version === b.version
}

function ref({ questionId, version }: QuestionRef): QuestionRef {
  return { questionId, version }
}

function sortRefs(refs: readonly QuestionRef[]): string[] {
  return refs.map(item => canonical(ref(item))).sort()
}

// ---------- Values ----------

function isUser(value: string): boolean {
  return value.startsWith('user:')
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function requireText(value: string): void {
  if (!hasText(value)) throw new Error('Empty value')
}

function digestOf(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

// The value as JSON would carry it.
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function parse<T = unknown>(value: SQLOutputValue | undefined): T {
  return JSON.parse(str(value)) as T
}

function str(value: SQLOutputValue | undefined): string {
  if (typeof value !== 'string') throw new Error('Corrupt ledger row')
  return value
}

function num(value: SQLOutputValue | undefined): number {
  if (typeof value !== 'number' && typeof value !== 'bigint') throw new Error('Corrupt ledger row')
  return Number(value)
}
