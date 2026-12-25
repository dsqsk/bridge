import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, readdir, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createManifest, sealManifest, verifyManifest, type Issue, type Manifest, type Verification } from './artifacts.ts'
import { Unconfirmed, type Executor, type Work } from './core/executor.ts'
import {
  cancel as cancelTicket, escalate, open as openTicket, pending, stopOf,
  type Report, type Ruling, type Task, type Ticket,
} from './core/review.ts'
import { dispatch, perform } from './dispatch.ts'
import {
  Ledger, type AppliedState, type Brief, type CheckRecord, type Claim, type Command, type CommandResult, type Definition, type Outcome, type Proof, type Purpose,
  type Ready, type Run, type RunReason, type RunReport, type RunResult, type Stop, type View, type WaitReason,
} from './ledger.ts'
import { completeRunBasis, EngineLock, type RunBasis, type TakeOver } from './lock.ts'
import type { Policy } from './policy.ts'
import { assess, unready, type Audit, type Readiness } from './readiness.ts'
import {
  openDatabase, Store, type Assignment, type Database, type OccupantDetails, type ReconcileResult, type ResumeResult, type Stored,
} from './store.ts'
import { termsFault, type Inputs } from './terms.ts'

// The single local engine: it claims one stored assignment at a time, runs it through
// the dispatcher, binds authored work to a snapshot manifest it computes itself, checks
// that manifest again before and after review, and records the outcome in the store.
//
// A run that ends without an acceptable report (executor error, rejected report,
// evidence that changed) moves the ticket to needs_human in the same transaction that
// revokes the assignment. Nothing is retried automatically.
//
// One runtime owns one workspace and runs one assignment at a time: a step does not
// start while an earlier run, even a cancelled one, has not returned from its executor.
// Before every author run the workspace must still match the last accepted snapshot
// (or the baseline taken at submit), so outside edits are never credited to the author.
//
// Evidence entries are references: the first word, up to an optional '#anchor', must
// name a file of the snapshot under review (for example 'src/a.ts#L12 header missing').
//
// With a project, the engine also works on goals. The ledger decides what may start and what counts;
// the engine runs it and adds what only it can see: whether the workspace is the one the work expects.
// Tickets and goals take turns. Every change follows one order: files, then one transaction, then
// memory, signals to executors and waking. Design: docs/reviews/B12-claude-r3.md.

export interface RuntimeOptions {
  // Absolute directory for the engine's own state: bridge.db, manifests/, engine.lock.
  // Must lie outside the workspace so engine writes never become evidence.
  readonly stateDir: string
  // Absolute workspace the author may write and the reviewer reads.
  readonly workspace: string
  // Relative paths of the workspace the mandate authorizes as evidence ('.' for all).
  readonly allow: readonly string[]
  readonly executors: readonly Executor[]
  // Name recorded on claims. Defaults to engine-<pid>.
  readonly owner?: string
  // Without it the engine handles tickets only.
  readonly project?: ProjectOptions
  // Takes the workspace over from a state directory that is lost, as confirmed by a user.
  readonly takeOver?: TakeOver
}

// Performs checks that need no judgement. It must not change the workspace.
export interface Checker {
  readonly id: string
  readonly checks: readonly string[]
  // Those among them that never read the workspace. They do not wait for it and get an empty path.
  readonly detached?: readonly string[]
  // Absolute paths it reads or writes on its own account. None may lie in the workspace, where the author could
  // change them. The engine makes sure of that when it starts.
  readonly outside?: readonly string[]
  // What the claimed checks are going to read. Without it, nothing may be read once the user has set terms.
  inputs?(claim: Claim): Inputs
  // With the files of the input snapshot, unless the work has no access to the workspace.
  run(claim: Claim, workspace: string, signal: AbortSignal, manifest?: Manifest): Promise<CheckRecord | Inconclusive>
  // Looks again at what a run left behind. Without it, its results cannot carry a delivery.
  audit?(subject: AuditSubject): Promise<Audit>
}
// Nothing can be said, neither pass nor fail. The user is shown why, in these words.
export interface Inconclusive {
  readonly blocked: string
  readonly cause: 'permission' | 'invalid'
}
// What the ledger holds about a run, for comparison with its materials.
export interface AuditSubject {
  readonly runId: number
  readonly purpose: Purpose
  readonly definition: Definition
  readonly definitionDigest: string
  readonly inputSnapshot: string
  readonly record: CheckRecord
  readonly cited: Proof['cited']
}
export type { Audit }
export interface ProjectOptions {
  readonly users: readonly string[]
  // Who really does the work, for every executor and checker. Aliases of one model share a principal.
  readonly principals: Readonly<Record<string, string>>
  readonly checkers?: readonly Checker[]
  // By version. A goal keeps the version it was created with; if that is missing, it gets no new work.
  readonly policies: Readonly<Record<string, Policy>>
  readonly policyVersion: string
  // Go on by itself after the start, commands and answers. Otherwise only step, drain and wake do.
  readonly auto?: boolean
}
type CreateCommand = Extract<Command, { readonly kind: 'create' }>
// The engine adds the snapshot the goal starts from.
export type NewGoal = Omit<CreateCommand, 'kind' | 'baseline'>
// Writing of other tickets and goals that is not finished. It may change what this one starts from.
export interface Neighbours { readonly unfinished: readonly string[] }

export interface ResumeRequest {
  readonly taskId: string
  // The version the user saw.
  readonly version: number
  readonly ruling: Ruling
}
export type Target = { readonly runId: number } | { readonly assignmentId: string }
export interface Reconciled {
  readonly outcome: ReconcileResult['outcome'] | RunReason | 'unknown_run'
}

// What the ledger knows, and what only the engine can see.
export type EngineWait = Omit<Brief['waiting'][number], 'reason'> & { readonly reason: WaitReason | 'workspace_changed' | 'unsupported' }
export type GoalBrief = Omit<Brief, 'waiting'> & { readonly waiting: readonly EngineWait[] }
export interface Origin {
  // Exactly what this run delivered; probably left behind by this run; or unknown, for example changed by hand.
  readonly kind: 'delivered' | 'left' | 'unknown'
  readonly by?: string
  // The ticket or goal of that run.
  readonly of?: string
  readonly text: string
}
export interface WorkspaceChange {
  readonly snapshot: string
  // Intents and tickets that need this snapshot.
  readonly waiting: readonly string[]
  readonly differences: readonly Issue[]
  readonly origin: Origin
  readonly ways: readonly string[]
}
export interface EngineBrief {
  readonly goals: readonly GoalBrief[]
  // Whatever may still be at work although nobody watches it. A user has to confirm its end.
  readonly unconfirmed: readonly (OccupantDetails & { readonly differences: readonly Issue[] })[]
  readonly changed: readonly WorkspaceChange[]
  // The last error of the policy or of a round the engine ran by itself.
  readonly failure?: string
}

// What one step may start, for executors that take work only when they ask for it (B15). Without a scope a
// step takes the oldest work of anyone, tickets included.
export interface Scope {
  // Executors whose work of a goal may be claimed. Registered checkers of the project may always run: they are
  // trusted programs and other work may wait for them. Tickets are never started.
  readonly executors: readonly string[]
  // Judges what the executor would get, inside the transaction of the claim. A reason refuses the claim, which is
  // rolled back: no run, no count, no reserve. The step then goes on to other work.
  readonly admit?: (work: Work, claim: Claim) => string | undefined
}
// What the ledger holds, for a host that may see all of it. Reads only.
export type Records = Pick<Ledger, 'goal' | 'goals' | 'runs' | 'intents' | 'events' | 'decisions' | 'independentReviewers'>

export type Step =
  | { readonly status: 'idle' }
  | { readonly status: 'accepted', readonly assignmentId: string } & Stored
  | { readonly status: 'escalated', readonly assignmentId: string, readonly reason: string } & Stored
  | { readonly status: 'revoked', readonly assignmentId: string }
  // Runs of goals. A reported run may still have been rejected or have to wait, see applied.
  | { readonly status: 'run_reported', readonly runId: number, readonly goalId: string, readonly applied: AppliedState }
  | { readonly status: 'run_failed', readonly runId: number, readonly goalId: string, readonly reason: string }
  // The executor could not confirm that its process has ended.
  | { readonly status: 'run_lost', readonly runId: number, readonly goalId: string }
  // The run lost its basis while it was going. Its result does not count.
  | { readonly status: 'run_revoked', readonly runId: number, readonly goalId: string }

const SNAPSHOT_ID = /^sha256:([0-9a-f]{64})$/
const MAX_REASON = 200
const BROKEN: Verification = Object.freeze({
  ok: false, issues: Object.freeze([Object.freeze({ path: '', problem: 'manifest' as const })]),
})

const WAYS = [
  '恢复原来的版本：用自己的版本管理恢复列出的文件，再唤醒引擎。已经转人工的任务，恢复文件后选择重试。',
  '保留现在的内容：取消等待中的目标或任务，再新建一份，它会从现在的内容开始。原来的决定不会自动带过去。',
]
const UNFINISHED = '.tmp'
const UNTIL_RESTORED = '工作区恢复为这份工作的输入版本'
const UNTIL_SUPPORTED = '引擎支持这种工作，或有对应的执行器'

interface Fields {
  readonly database: Database
  readonly store: Store
  readonly ledger: Ledger | undefined
  readonly state: string
  readonly workspace: string
  readonly allow: readonly string[]
  readonly executors: ReadonlyMap<string, Executor>
  readonly checkers: ReadonlyMap<string, Checker>
  readonly users: ReadonlySet<string> | undefined
  readonly auto: boolean
  readonly owner: string
  // Held as long as the runtime exists: an unreferenced lock would be collected and released.
  readonly lock: EngineLock
  readonly notes: Notes
  readonly recovered: readonly Assignment[]
}
// Shared with the policy, which is called from inside the ledger.
interface Notes { failure?: string }

export class Runtime {
  readonly #fields: Fields
  readonly #store: Store
  readonly #ledger: Ledger | undefined
  readonly #state: string
  readonly #workspace: string
  readonly #allow: readonly string[]
  readonly #executors: ReadonlyMap<string, Executor>
  readonly #owner: string
  // By assignment ID, or run:<number> for goals.
  readonly #running = new Map<string, AbortController>()
  // Tail of the step queue: the next step starts only after this one has settled.
  #queue: Promise<unknown> = Promise.resolve()
  // Steps and judgements that are queued or under way.
  #busy = 0
  #goalsFirst = false
  // The round the engine runs by itself, and whether something has happened since it last looked.
  #round: Promise<void> | undefined
  #again = false
  #closed = false
  // Assignments found claimed by a previous engine process, now marked unknown.
  readonly recovered: readonly Assignment[]

  private constructor(fields: Fields) {
    this.#fields = fields
    this.#store = fields.store
    this.#ledger = fields.ledger
    this.#state = fields.state
    this.#workspace = fields.workspace
    this.#allow = fields.allow
    this.#executors = fields.executors
    this.#owner = fields.owner
    this.recovered = fields.recovered
  }

  // The only way to obtain a runtime. Takes the engine lock, opens the store and recovers exactly
  // once, in one transaction and before any claim. Tickets whose run was in flight when an earlier
  // engine stopped go to needs_human instead of being run again, even if a previous start-up
  // stopped between recovery and escalation. Runs of goals wait until a user confirms their end.
  static async start(options: RuntimeOptions): Promise<Runtime> {
    const state = absolute(options.stateDir, 'State directory')
    const workspace = absolute(options.workspace, 'Workspace')
    if (inside(workspace, state) || inside(state, workspace)) {
      throw new Error('State directory and workspace must not contain each other')
    }
    if (!options.allow.length) throw new Error('Empty authorization')
    const executors = register(options.executors, 'executor')
    const checkers = register(options.project?.checkers ?? [], 'checker', executors)
    const real = await realOf(workspace)
    // Where the state really lies, links on the way and parts still to be made included (B15-14): nothing is made
    // before this holds.
    const realState = await realOf(state)
    if (inside(real, realState) || inside(realState, real)) {
      throw new Error('State directory and workspace must not contain each other')
    }
    for (const { id, outside } of checkers.values()) {
      for (const path of outside ?? []) {
        if (inside(real, await realOf(absolute(path, 'Path of ' + id)))) throw new Error(`Checker ${id} must not keep ${path} in the workspace`)
      }
    }
    await mkdir(join(state, 'manifests'), { recursive: true })

    const lock = EngineLock.acquire(state, workspace, options.takeOver)
    let database: Database | undefined
    try {
      // Left by an engine that stopped while it wrote a manifest. Nobody else writes here now.
      for (const name of await readdir(join(state, 'manifests'))) {
        if (name.endsWith(UNFINISHED)) await rm(join(state, 'manifests', name))
      }
      database = openDatabase(join(state, 'bridge.db'))
      const store = new Store(database)
      const notes: Notes = {}
      const ledger = options.project && openLedger(database, workspace, options.project, [...executors.keys()], checkers, notes)
      const recovered = database.atomic(() => {
        const assignments = store.recoverAndEscalate()
        ledger?.recover()
        ledger?.settle()
        return assignments
      })
      const runtime = new Runtime({
        database, store, ledger, state, workspace, allow: Object.freeze([...options.allow]), executors, checkers,
        users: options.project && new Set(options.project.users), auto: options.project?.auto === true,
        owner: options.owner ?? 'engine-' + process.pid, lock, notes, recovered,
      })
      runtime.#changed()
      return runtime
    } catch (error) {
      database?.close()
      lock.abandon()
      throw error
    }
  }

  // Opens the ticket and records the workspace as it is now: the first author run
  // must start from exactly this state.
  async submit(task: Task): Promise<Stored & Neighbours> {
    this.#open()
    const ticket = openTicket(task)
    for (const id of [task.author, task.reviewer]) {
      if (!this.#executors.has(id)) throw new Error('Executor not registered: ' + id)
    }
    const baseline = await this.#capture()
    this.#open()
    const unfinished = this.#store.unfinishedWrites()
    const stored = this.#store.create(ticket, baseline)
    this.#changed()
    return { ...stored, unfinished }
  }

  // Creates a goal that starts from the workspace as it is now. Sent again, it gives the first result,
  // whatever the workspace looks like by then.
  async createGoal(userId: string, commandId: string, goal: NewGoal): Promise<CommandResult & Neighbours> {
    const ledger = this.#project()
    const captured = ledger.baseline(goal.goalId) ?? await this.#capture()
    this.#open()
    // Somebody may have created it while the files were read.
    const known = ledger.baseline(goal.goalId)
    const unfinished = this.#store.unfinishedWrites()
    // Each criterion needs a branch for its checks.
    if (known === undefined && goal.criteria.length > goal.limits.branches) return { r: 'rejected', reason: 'branch_limit', unfinished: [] }
    const result = ledger.command(userId, commandId, { ...goal, kind: 'create', baseline: known ?? captured })
    this.#after(result)
    return { ...result, unfinished: result.r === 'accepted' ? unfinished : [] }
  }

  // Any other command of a user about a goal.
  command(userId: string, commandId: string, command: Exclude<Command, CreateCommand>): CommandResult {
    const ledger = this.#project()
    if ((command as Command).kind === 'create') throw new Error('Use createGoal, which records where the goal starts')
    const result = ledger.command(userId, commandId, command)
    this.#after(result)
    return result
  }

  // Lets a stopped ticket go on as the user decided.
  resume(userId: string, commandId: string, { taskId, version, ruling }: ResumeRequest): ResumeResult | { readonly outcome: 'unknown_user' } {
    this.#open()
    if (!this.#knows(userId)) return { outcome: 'unknown_user' }
    const result = this.#commit(() => this.#store.resume({ principal: 'user:' + userId, commandId, taskId, version, ruling }))
    if (result.outcome === 'accepted') this.#changed()
    return result
  }

  // A user confirms that a process nobody watches has ended. This frees the workspace and nothing else.
  reconcile(userId: string, commandId: string, target: Target, basis: RunBasis): Reconciled {
    this.#open()
    if (!this.#knows(userId)) return { outcome: 'unknown_user' }
    if (!completeRunBasis(basis)) return { outcome: 'basis_required' }
    // Cancelled, but its executor has not returned to this engine.
    if (this.#running.has('runId' in target ? 'run:' + target.runId : target.assignmentId)) return { outcome: 'still_running' }
    const result = 'runId' in target ? this.#reconcileRun(userId, target.runId, basis) : { outcome: this.#commit(() =>
      this.#store.reconcile({ principal: 'user:' + userId, commandId, assignmentId: target.assignmentId, basis })).outcome }
    if (result.outcome === 'accepted') this.#changed()
    return result
  }

  #reconcileRun(userId: string, runId: number, { process, ownership, effects, calls }: RunBasis): Reconciled {
    const ledger = this.#project()
    if (!ledger.goals().some(goalId => ledger.runs(goalId).some(run => run.id === runId))) return { outcome: 'unknown_run' }
    const result = ledger.reconcile(userId, runId,
      `进程：${process}\n改动归属：${ownership}\n外部操作：${effects}\n调用次数：${calls === 'unknown' ? '无法确定' : calls}`)
    if (result.r === 'rejected') return { outcome: result.reason }
    this.#signal(result.outcome)
    return { outcome: result.r }
  }

  // A registered checker withdraws what it observed in a run, for example because its sample turned out to be
  // wrong. The goal no longer rests on it; whatever it carried has to be shown again.
  retract(checkerId: string, runId: number, reason: string): RunResult | { readonly r: 'rejected', readonly reason: 'unknown_run' | 'not_the_checker' } {
    const ledger = this.#project()
    const run = ledger.goals().flatMap(goalId => ledger.runs(goalId)).find(item => item.id === runId)
    if (!run) return { r: 'rejected', reason: 'unknown_run' }
    if (!this.#fields.checkers.has(checkerId) || run.executor !== checkerId) return { r: 'rejected', reason: 'not_the_checker' }
    const result = ledger.retract(runId, redact(reason))
    if (result.r === 'accepted') {
      this.#signal(result.outcome)
      this.#changed()
    }
    return result
  }

  // Everything the ledger holds, read only, for a trusted host. Executors never get it.
  records(): Records {
    const ledger = this.#project()
    const read = <K extends keyof Records>(name: K) => ((...args: never[]) => {
      this.#open()
      return (ledger[name] as (...values: never[]) => unknown).apply(ledger, args)
    }) as unknown as Records[K]
    return Object.freeze({
      goal: read('goal'), goals: read('goals'), runs: read('runs'), intents: read('intents'), events: read('events'),
      decisions: read('decisions'), independentReviewers: read('independentReviewers'),
    })
  }

  read(taskId: string): Stored | undefined {
    this.#open()
    return this.#store.read(taskId)
  }

  assignments(taskId: string): Assignment[] {
    this.#open()
    return this.#store.assignments(taskId)
  }

  // User cancel: revoke the pending assignment first, then stop its executor.
  // A result that arrives afterwards is dropped and nothing new is queued.
  cancel(taskId: string, reason: string): Stored {
    this.#open()
    const stored = this.#store.read(taskId)
    if (!stored) throw new Error('Unknown task ' + taskId)
    const { revoked, ...result } = this.#commit(() => this.#store.update(taskId, stored.version, cancelTicket(stored.ticket, reason)))
    for (const id of revoked) this.#running.get(id)?.abort(new Error('Cancelled by user'))
    this.#changed()
    return result
  }

  // Claim and run the oldest work that can start, of a ticket or of a goal in turn. Returns idle
  // when there is none. Concurrent calls queue up behind each other.
  step(scope?: Scope): Promise<Step> {
    this.#open()
    return this.#enqueue(() => (scope === undefined ? this.#step() : this.#scopedStep(scope)))
  }

  // Only work of goals, and only what the scope allows. Tickets keep their turn for unscoped steps.
  async #scopedStep(scope: Scope): Promise<Step> {
    return await this.#goalStep(scope) ?? { status: 'idle' }
  }

  #enqueue<T>(body: () => Promise<T>): Promise<T> {
    this.#busy++
    const next = this.#queue.then(body).finally(() => { this.#busy-- })
    this.#queue = next.catch(() => undefined)
    return next
  }

  async #step(): Promise<Step> {
    for (const goals of [this.#goalsFirst, !this.#goalsFirst]) {
      const step = goals ? await this.#goalStep() : await this.#ticketStep()
      if (!step) continue
      this.#goalsFirst = !goals
      return step
    }
    return { status: 'idle' }
  }

  async #ticketStep(): Promise<Step | undefined> {
    this.#open()
    const assignment = this.#store.claim(this.#owner)
    if (!assignment) return undefined
    const controller = new AbortController()
    this.#running.set(assignment.id, controller)
    let returned = true
    try {
      return await this.#run(assignment, controller.signal, () => { returned = false })
    } finally {
      this.#running.delete(assignment.id)
      // An engine that is closing leaves it to the next start, which asks the user.
      if (!this.#closed && returned) this.#store.ended(assignment.id)
    }
  }

  // Goes on until nothing can be done, unless a round is already under way: then that one looks again.
  wake(): void {
    this.#open()
    this.#again = true
    this.#round ??= this.#go()
  }

  async #go(): Promise<void> {
    try {
      while (this.#again) {
        this.#again = false
        while ((await this.step()).status !== 'idle') { /* each step has recorded what it did */ }
      }
    } catch (error) {
      if (!this.#closed) this.#fields.notes.failure = redact(reasonFor(error))
    } finally {
      this.#round = undefined
    }
  }

  // Resolves when the engine has nothing left to do by itself. Errors are in brief().failure.
  async idle(): Promise<void> {
    while (this.#round) await this.#round
  }

  // Run steps until no assignment can be claimed. Returns the steps taken.
  async drain(limit = 100): Promise<Step[]> {
    const steps: Step[] = []
    for (let index = 0; index < limit; index++) {
      const step = await this.step()
      if (step.status === 'idle') return steps
      steps.push(step)
    }
    throw new Error('Step limit reached')
  }

  // Before handing a ready ticket to the user: the workspace must still match the
  // snapshot that passed review.
  async verifyReady(taskId: string): Promise<Verification> {
    this.#open()
    const stored = this.#store.read(taskId)
    if (stored?.ticket.state !== 'ready') throw new Error('Ticket is not ready')
    return this.#verify(stored.ticket.artifact.snapshot)
  }

  // Whether the goal can be handed over, and everything that is missing. Only reads. It takes the place of
  // a step, so that the engine starts nothing meanwhile, and does not wait for one that is under way.
  // Holds for the moment it was judged: ask again before the delivery.
  async verifyGoal(goalId: string): Promise<Readiness> {
    const ledger = this.#project()
    const examination = ledger.examine(goalId)
    if (!examination) throw new Error('Unknown goal ' + goalId)
    return this.#busy > 0 ? unready(examination, 'engine_busy') : this.#enqueue(() => this.#judge(ledger, goalId))
  }

  async #judge(ledger: Ledger, goalId: string): Promise<Readiness> {
    for (let attempt = 0; ; attempt++) {
      this.#open()
      const examination = ledger.examine(goalId)!
      const writers = () => this.#store.unended().filter(item => item.access === 'write').map(item => item.id)
      const before = writers()
      const audits = []
      for (const proof of examination.evidence) audits.push(await this.#audit(proof))
      const { snapshotId } = examination.goal.state.candidate
      const workspace = snapshotId === null ? [] : await this.#differences(snapshotId)
      // From here on nothing is awaited. Commands of users do not queue, so they may have come in between.
      this.#open()
      // A lost writer that a user confirmed as ended meanwhile may have written after the files were compared.
      const writing = writers()
      if (ledger.goal(goalId)!.version === examination.goal.version && before.every(id => writing.includes(id))) {
        const queuedWrites = this.#store.unfinishedWrites().filter(id => !writing.includes(id))
        return assess(examination, { audits, workspace, writing, queuedWrites })
      }
      if (attempt === 2) return unready(ledger.examine(goalId)!, 'state_changing')
    }
  }

  async #audit({ run, purpose, definition, definitionDigest, cited }: Proof): Promise<Audit | undefined> {
    const checker = this.#fields.checkers.get(run.executor)
    const record = run.report?.record
    if (!checker?.audit || !record) return undefined
    try {
      const { faults, notes } = await checker.audit({ runId: run.id, purpose, definition, definitionDigest, inputSnapshot: run.inputSnapshot, record, cited })
      return { faults: [...faults], notes: [...notes] }
    } catch {
      return { faults: ['复核时出错'], notes: [] }
    }
  }

  // What goals wait for, which runs a user has to confirm, and where the workspace is not what work
  // expects. Reads files, so that it shows the workspace as it is now.
  async brief(goalId?: string): Promise<EngineBrief> {
    this.#open()
    const ledger = this.#ledger
    const waiting = new Map<string, string[]>()
    const expects = (snapshot: string, id: string) => { waiting.set(snapshot, [...waiting.get(snapshot) ?? [], id]) }
    const goals: GoalBrief[] = []
    for (const id of goalId === undefined ? ledger?.goals() ?? [] : [goalId]) {
      const brief = ledger?.brief(id)
      if (!brief) continue
      const ready = ledger!.ready().filter(item => item.goalId === id)
      const reasons = new Map<string, EngineWait>()
      for (const item of ready) {
        const reason = !this.#supports(item) ? 'unsupported' : await this.#misses(item) ? 'workspace_changed' : undefined
        if (reason === 'workspace_changed') expects(item.inputSnapshot, item.intentId)
        if (reason) reasons.set(item.intentId, { intentId: item.intentId, reason, until: reason === 'unsupported' ? UNTIL_SUPPORTED : UNTIL_RESTORED })
      }
      goals.push({ ...brief, waiting: brief.waiting.map(item => reasons.get(item.intentId) ?? item) })
    }
    if (goalId === undefined) {
      for (const { ticket } of this.#store.stopped()) {
        if (stopOf(ticket).cause !== 'failed') continue
        const snapshot = await this.#startOf(ticket).catch(() => undefined)
        if (snapshot !== undefined && (await this.#differences(snapshot)).length > 0) expects(snapshot, ticket.task.id)
      }
    }
    const changed: WorkspaceChange[] = []
    const origin = waiting.size > 0 ? await this.#origin() : undefined
    for (const [snapshot, ids] of waiting) {
      changed.push({ snapshot, waiting: ids, differences: await this.#differences(snapshot), origin: origin!, ways: WAYS })
    }
    const unconfirmed = []
    for (const item of this.#store.occupants()) {
      if (this.#running.has(item.id)) continue
      const snapshot = await this.#inputOf(item).catch(() => undefined)
      unconfirmed.push({ ...item, differences: snapshot === undefined ? [] : await this.#differences(snapshot) })
    }
    this.#open()
    const { failure } = this.#fields.notes
    return { goals, unconfirmed, changed, ...(failure === undefined ? {} : { failure }) }
  }

  // Path of the stored manifest for a snapshot ID.
  manifestPath(snapshot: string): string {
    const match = SNAPSHOT_ID.exec(snapshot)
    if (!match) throw new Error('Invalid snapshot ID')
    return join(this.#state, 'manifests', match[1] + '.json')
  }

  // Stops running executors, closes the store and releases the engine lock. The workspace stays
  // assigned to this state directory while a writer may be left whose end nobody has confirmed.
  async close() {
    if (this.#closed) return
    this.#closed = true
    for (const controller of this.#running.values()) controller.abort(new Error('Engine stopped'))
    // The workspace is not released before the executor has returned.
    await this.#queue
    let settled = false
    try {
      settled = !this.#store.unended().some(item => item.access === 'write')
      this.#fields.database.close()
    } finally {
      this.#fields.lock.release(settled)
    }
  }

  async #run(assignment: Assignment, signal: AbortSignal, onUnconfirmed: () => void): Promise<Step> {
    const stored = this.#store.read(assignment.taskId)
    const ticket = stored?.ticket
    if (!ticket || pending(ticket)?.assignmentId !== assignment.id) {
      return this.#stop(assignment, 'assignment does not match ticket')
    }
    const executor = this.#executors.get(assignment.executor)
    if (!executor) return this.#stop(assignment, 'executor not registered: ' + assignment.executor)

    const stage = ticket.state === 'reviewing' ? 'snapshot changed before review: ' : 'workspace changed before authoring: '
    let start: Manifest
    try {
      start = await this.#load(await this.#startOf(ticket))
    } catch {
      return this.#stop(assignment, stage + 'manifest unavailable')
    }
    const before = await this.#check(start)
    if (!before.ok) return this.#stop(assignment, stage + describe(before))

    let report: Report
    try {
      report = await dispatch({ ticket, executor: guard(executor), workspace: this.#workspace, signal })
      report = await this.#bind(ticket, report, start)
    } catch (error) {
      if (error instanceof Unconfirmed) onUnconfirmed()
      return this.#stop(assignment, reasonFor(error))
    }

    if (report.result.kind === 'reviewed' && ticket.state === 'reviewing') {
      // Reload from disk: the stored manifest must still be the one that was reviewed.
      const after = await this.#verify(ticket.artifact.snapshot)
      if (!after.ok) return this.#stop(assignment, 'snapshot changed during review: ' + describe(after))
      const missing = unreferenced(report.result.evidence, start)
      if (missing) return this.#stop(assignment, 'evidence not in snapshot: ' + missing)
    }

    this.#open()
    let received
    try {
      // The refusal of a conflicting report is recorded, so it must not leave the transaction as an error.
      received = this.#commit(() => this.#store.receive(report))
    } catch (error) {
      return this.#stop(assignment, 'report rejected: ' + reasonFor(error))
    }
    if (received.outcome === 'conflict') return this.#stop(assignment, 'report rejected: Conflicting report for ' + assignment.id)
    const { ticket: next, version } = received
    return { status: 'accepted', assignmentId: assignment.id, ticket: next, version }
  }

  // The author's claimed snapshot is never trusted: the engine snapshots the workspace
  // itself and the manifest ID becomes the artifact's snapshot.
  async #bind(ticket: Ticket, report: Report, baseline: Manifest): Promise<Report> {
    const result = report.result
    if (result.kind !== 'submitted' || ticket.state !== 'authoring') return report
    const { manifest } = await createManifest({ root: this.#workspace, allow: this.#allow, baseline })
    if (unchanged(baseline, manifest)) throw new Error('submitted without changes')
    await this.#refuseRepeat(ticket, manifest)
    const missing = unreferenced(result.artifact.evidence, manifest)
    if (missing) throw new Error('evidence not in snapshot: ' + missing)
    await this.#save(manifest)
    return Object.freeze({
      assignmentId: report.assignmentId,
      executor: report.executor,
      result: Object.freeze({
        kind: 'submitted',
        artifact: Object.freeze({ kind: result.artifact.kind, snapshot: manifest.id, evidence: result.artifact.evidence }),
      }),
    })
  }

  // Content that was submitted before cannot come back in a later round. A manifest ID
  // also covers its baseline, so equal files get a new ID and must be compared directly.
  async #refuseRepeat(ticket: Ticket, manifest: Manifest) {
    for (const { assignmentId, result } of ticket.history) {
      if (result.kind !== 'submitted') continue
      let earlier: Manifest
      try {
        earlier = await this.#load(result.artifact.snapshot)
      } catch {
        throw new Error('earlier manifest unavailable: ' + assignmentId)
      }
      if (sameFiles(earlier, manifest)) throw new Error('submitted content repeats ' + assignmentId)
    }
  }

  // Ends a run without an accepted report: one transaction revokes the assignment and
  // moves the ticket to needs_human. A run revoked by the user stays cancelled.
  #stop(assignment: Assignment, reason: string): Step {
    // An engine stopped mid-run leaves the claim for recovery on the next start.
    this.#open()
    if (this.#store.assignment(assignment.id)?.status === 'void') {
      return { status: 'revoked', assignmentId: assignment.id }
    }
    const short = redact(reason)
    const stored = this.#commit(() => escalateIfCurrent(this.#store, assignment.taskId, assignment.id, short))
    if (!stored) throw new Error('Task disappeared: ' + assignment.taskId)
    return { status: 'escalated', assignmentId: assignment.id, reason: short, ...stored }
  }

  // ---------- Goals ----------

  async #goalStep(scope?: Scope): Promise<Step | undefined> {
    this.#open()
    const ledger = this.#ledger
    if (!ledger) return undefined
    ledger.settle().forEach(outcome => this.#signal(outcome))
    for (const item of ledger.ready()) {
      const checker = this.#fields.checkers.has(item.executor)
      if (scope && !checker && !scope.executors.includes(item.executor)) continue
      if (!this.#supports(item) || await this.#misses(item)) continue
      this.#open()
      // Judged again as a whole: the user may have changed something while the files were read.
      const claim = scope?.admit && !checker ? this.#admitted(ledger, item, scope.admit) : ledger.claim(this.#owner, item.executor, item.intentId)
      if (claim) return await this.#runClaim(ledger, claim)
    }
    return undefined
  }

  // Claims the work only if the scope admits what its executor would be given. A refusal rolls the claim back.
  #admitted(ledger: Ledger, item: Ready, admit: NonNullable<Scope['admit']>): Claim | undefined {
    try {
      return this.#fields.database.atomic(() => {
        const claim = ledger.claim(this.#owner, item.executor, item.intentId)
        if (claim && admit(this.#workFor(ledger, claim), claim) !== undefined) throw REFUSED
        return claim
      })
    } catch (error) {
      if (error === REFUSED) return undefined
      throw error
    }
  }

  // Whether the workspace is not the one this work starts from. Work without access does not care.
  async #misses({ access, inputSnapshot }: Ready): Promise<boolean> {
    return access !== 'none' && (await this.#differences(inputSnapshot)).length > 0
  }

  // Writing a candidate, reviewing it independently, and checks. All of them use the workspace itself,
  // except for checks that the ledger let in without access.
  #supports({ purpose, access, executor }: Ready): boolean {
    if (purpose === 'work') return access === 'write' && this.#executors.has(executor)
    if (purpose === 'review') return access === 'read' && this.#executors.has(executor)
    return access !== 'write' && this.#fields.checkers.has(executor)
  }

  async #runClaim(ledger: Ledger, claim: Claim): Promise<Step> {
    const { runId, goalId } = claim
    const name = 'run:' + runId
    const controller = new AbortController()
    this.#running.set(name, controller)
    try {
      let result: RunResult
      try {
        const terms = this.#permitted(ledger, claim)
        const report = await this.#execute(ledger, claim, controller.signal)
        // An engine stopped mid-run leaves the claim for recovery on the next start.
        this.#open()
        // Nothing is awaited between this and the report, so no command can change the terms in between.
        if (this.#permitted(ledger, claim) !== terms) throw new Blocked('授权条款在检查期间改变', { cause: 'permission' })
        result = ledger.report(runId, report)
      } catch (error) {
        this.#open()
        if (error instanceof Unconfirmed) {
          ledger.lost(runId)
          return { status: 'run_lost', runId, goalId }
        }
        const { reason, stop } = failureOf(error)
        result = ledger.fail(runId, reason, undefined, stop)
      }
      if (result.r === 'rejected') throw new Error('Run could not be ended: ' + result.reason)
      this.#signal(result.outcome)
      const { status, applied, reason } = result.outcome.run!
      if (status === 'void') return { status: 'run_revoked', runId, goalId }
      if (status === 'failed') return { status: 'run_failed', runId, goalId, reason: reason ?? '' }
      return { status: 'run_reported', runId, goalId, applied: applied! }
    } finally {
      this.#running.delete(name)
    }
  }

  // The terms a check runs under. Throws if they do not allow what it is going to read.
  #permitted(ledger: Ledger, claim: Claim): string | undefined {
    if (claim.purpose !== 'check' && claim.purpose !== 'acceptance') return undefined
    const terms = ledger.terms(claim.goalId)
    const fault = terms === undefined ? undefined : termsFault(terms, this.#fields.checkers.get(claim.executor)!.inputs?.(claim), Date.now())
    if (fault !== undefined) throw new Blocked(fault, { cause: 'permission' })
    return terms
  }

  // Runs the work and returns what may be reported. Throws whenever there is nothing usable.
  async #execute(ledger: Ledger, claim: Claim, signal: AbortSignal): Promise<RunReport> {
    if (claim.purpose === 'check' || claim.purpose === 'acceptance') {
      const checker = this.#fields.checkers.get(claim.executor)!
      const reads = claim.access !== 'none'
      const manifest = reads ? await this.#load(claim.inputSnapshot) : undefined
      const record = await guarded(() => checker.run(claim, reads ? this.#workspace : '', signal, manifest))
      signal.throwIfAborted()
      if (typeof record !== 'object' || record === null) throw new Error('Invalid result')
      if ('blocked' in record) {
        const { blocked, cause } = record
        if (typeof blocked !== 'string' || !blocked.trim() || (cause !== 'permission' && cause !== 'invalid')) throw new Error('Invalid result')
        throw new Blocked(blocked, { cause })
      }
      if (reads && (await this.#differences(claim.inputSnapshot)).length > 0) throw new Error('snapshot changed during the check')
      return { record }
    }

    const start = await this.#load(claim.inputSnapshot)
    const work = this.#workFor(ledger, claim)
    const result = await perform(guard(this.#executors.get(claim.executor)!), work, signal)
    if (result.kind === 'blocked') {
      const { reason, cause = 'error', asks } = result
      throw new Blocked(reason, { cause, ...(asks === undefined ? {} : { asks }) })
    }
    if (result.kind === 'reviewed') {
      if (result.snapshot !== claim.inputSnapshot) throw new Error('review of another snapshot')
      if ((await this.#differences(claim.inputSnapshot)).length > 0) throw new Error('snapshot changed during review')
      requireEvidence(result.evidence, start)
      return { verdict: result.verdict, text: result.evidence.join('\n') }
    }

    // As for tickets, the author's own claims about the snapshot are not used.
    if (result.artifact.kind !== 'code') throw new Error('goals take code only')
    const { manifest } = await createManifest({ root: this.#workspace, allow: this.#allow, baseline: start })
    if (unchanged(start, manifest)) throw new Error('submitted without changes')
    for (const run of ledger.runs(claim.goalId)) {
      const earlier = run.report?.snapshot
      if (earlier && sameFiles(await this.#load(earlier.id), manifest)) throw new Error('submitted content repeats run ' + run.id)
    }
    requireEvidence(result.artifact.evidence, manifest)
    await this.#save(manifest)
    return { snapshot: { id: manifest.id, base: start.id }, text: result.artifact.evidence.join('\n') }
  }

  #workFor(ledger: Ledger, claim: Claim): Work {
    const { statement, state } = ledger.goal(claim.goalId)!
    const criteria = state.questions.filter(item => item.lifecycle === 'active' && item.origin.from === 'criterion')
      .map(item => ledger.question(claim.goalId, item.ref.questionId)!.text)
    const decisions = ledger.choices(claim.goalId)
    const common = {
      assignmentId: 'run:' + claim.runId, goal: statement, criteria, workspace: this.#workspace, ...(decisions.length > 0 ? { decisions } : {}),
    }
    // Only the frozen snapshot reaches the reviewer, nothing the author said about it.
    if (claim.purpose === 'review') return { ...common, role: 'reviewer', artifact: { kind: 'code', snapshot: claim.inputSnapshot, evidence: [] } }
    const reports = ledger.runs(claim.goalId).filter(run => claim.reports.includes(run.id))
    const { snapshotId } = state.candidate
    return {
      ...common, role: 'author', feedback: reports.flatMap(feedbackFrom),
      ...(snapshotId === null ? {} : { previous: { kind: 'code', snapshot: snapshotId, evidence: [] } }),
    }
  }

  #project(): Ledger {
    this.#open()
    if (!this.#ledger) throw new Error('This engine was started without a project')
    return this.#ledger
  }

  // Without a project there is no list of users, and whoever calls is trusted to say who it is.
  #knows(userId: string): boolean {
    return userId.trim() !== '' && (this.#fields.users?.has(userId) ?? true)
  }

  // ---------- After a change ----------

  // Changes a ticket and settles the goal work tied to it in one transaction. Signals follow the commit.
  #commit<T>(body: () => T): T {
    const { result, outcomes } = this.#fields.database.atomic(() => ({ result: body(), outcomes: this.#ledger?.settle() ?? [] }))
    outcomes.forEach(outcome => this.#signal(outcome))
    return result
  }

  #after(result: CommandResult): void {
    if (result.r !== 'accepted') return
    this.#signal(result.outcome)
    this.#changed()
  }

  // Being told to stop is not the end of a run: it keeps the workspace until its executor returns.
  #signal({ terminate }: Outcome): void {
    for (const runId of terminate) this.#running.get('run:' + runId)?.abort(new Error('No longer needed'))
  }

  #changed(): void {
    if (this.#fields.auto) this.wake()
  }

  // ---------- The workspace ----------

  async #capture(): Promise<string> {
    const { manifest } = await createManifest({ root: this.#workspace, allow: this.#allow })
    await this.#save(manifest)
    return manifest.id
  }

  async #differences(snapshot: string): Promise<readonly Issue[]> {
    return (await this.#verify(snapshot)).issues
  }

  // The snapshot the next run of this ticket starts from.
  async #startOf(ticket: Ticket): Promise<string> {
    if (ticket.state === 'reviewing') return ticket.artifact.snapshot
    const last = ticket.history.findLast(({ result }) => result.kind === 'submitted')?.result
    return last?.kind === 'submitted' ? last.artifact.snapshot : await this.#baseline(ticket.task.id)
  }

  async #inputOf({ id, of }: OccupantDetails): Promise<string | undefined> {
    const stored = this.#store.read(of)
    if (!id.startsWith('run:')) return stored && await this.#startOf(stored.ticket)
    return this.#ledger?.runs(of).find(run => 'run:' + run.id === id)?.inputSnapshot
  }

  // Who the present content comes from, as far as the records tell.
  async #origin(): Promise<Origin> {
    const { manifest } = await createManifest({ root: this.#workspace, allow: this.#allow })
    const writes = this.#writes()
    for (const { id, of, snapshot } of writes.toReversed()) {
      const delivered = snapshot === undefined ? undefined : await this.#load(snapshot).catch(() => undefined)
      if (delivered && sameFiles(delivered, manifest)) return { kind: 'delivered', by: id, of, text: `由 ${id}（${of}）交付` }
    }
    const last = writes.at(-1)
    if (last && last.snapshot === undefined) return { kind: 'left', by: last.id, of: last.of, text: `可能由 ${last.id}（${last.of}）留下，无法确认` }
    return { kind: 'unknown', text: '来源不明，可能是手工改动' }
  }

  // Everything that ever wrote, oldest first, with what it delivered.
  #writes(): { readonly id: string, readonly of: string, readonly at: number, readonly snapshot: string | undefined }[] {
    const tickets = this.#store.writes().map(({ id, taskId, claimedAt }) => {
      const result = this.#store.read(taskId)?.ticket.history.find(item => item.assignmentId === id)?.result
      return { id, of: taskId, at: claimedAt!, snapshot: result?.kind === 'submitted' ? result.artifact.snapshot : undefined }
    })
    const runs = (this.#ledger?.goals() ?? []).flatMap(goalId => this.#ledger!.runs(goalId)).filter(run => run.access === 'write')
      .map((run: Run) => ({ id: 'run:' + run.id, of: run.goalId, at: run.claimedAt, snapshot: run.report?.snapshot?.id }))
    return [...tickets, ...runs].sort((a, b) => a.at - b.at)
  }

  async #verify(snapshot: string): Promise<Verification> {
    try {
      return await this.#check(await this.#load(snapshot))
    } catch {
      return BROKEN
    }
  }

  async #check(manifest: Manifest): Promise<Verification> {
    try {
      return await verifyManifest(this.#workspace, manifest)
    } catch {
      return BROKEN
    }
  }

  #baselinePath(taskId: string) {
    return join(this.#state, 'baselines', createHash('sha256').update(taskId).digest('hex') + '.json')
  }

  async #baseline(taskId: string): Promise<string> {
    const own = this.#store.baseline(taskId)
    if (own !== undefined) return own
    // Older programs kept it in a file.
    const body = JSON.parse(await readFile(this.#baselinePath(taskId), 'utf8')) as { task?: unknown, snapshot?: unknown }
    if (body.task !== taskId || typeof body.snapshot !== 'string') throw new Error('Invalid baseline record')
    return body.snapshot
  }

  async #load(snapshot: string): Promise<Manifest> {
    const manifest = JSON.parse(await readFile(this.manifestPath(snapshot), 'utf8')) as Manifest
    // The ID is computed again from the content, so an altered body does not pass for the original.
    if (manifest.id !== snapshot || sealManifest(manifest).id !== snapshot) throw new Error('Manifest does not match snapshot')
    return manifest
  }

  async #save(manifest: Manifest) {
    const body = JSON.stringify(manifest)
    const path = this.manifestPath(manifest.id)
    // Written in full before it gets its name, so that no crash leaves half a manifest under it.
    const draft = path + '.' + randomUUID() + UNFINISHED
    try {
      await writeFile(draft, body, { flag: 'wx', flush: true })
      await link(draft, path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      // Same ID means same content; a different body on disk was altered.
      if (await readFile(path, 'utf8') !== body) throw new Error('Stored manifest differs from its ID')
    } finally {
      await rm(draft, { force: true })
    }
  }

  #open() {
    if (this.#closed) throw new Error('Runtime is closed')
  }
}

// Escalates the ticket only while the given assignment is still its pending one.
function escalateIfCurrent(store: Store, taskId: string, assignmentId: string, reason: string): Stored | undefined {
  const stored = store.read(taskId)
  if (!stored || pending(stored.ticket)?.assignmentId !== assignmentId) return stored
  const { revoked: _revoked, ...result } = store.update(taskId, stored.version, escalate(stored.ticket, reason))
  return result
}

// Neither instances nor numbers may stand for two executors.
function register<T extends { readonly id: string, run(...args: never[]): unknown }>(
  items: readonly T[], label: string, others: ReadonlyMap<string, { readonly id: string, run(...args: never[]): unknown }> = new Map(),
): Map<string, T> {
  const known = new Map<string, T>()
  for (const item of items) {
    if (known.has(item.id) || others.has(item.id)) throw new Error(`Duplicate ${label} ${item.id}`)
    for (const other of [...known.values(), ...others.values()]) {
      if (sameInstance(item, other)) throw new Error(`${label[0]!.toUpperCase() + label.slice(1)} ${item.id} is an alias of ${other.id}`)
    }
    known.set(item.id, item)
  }
  return known
}

function openLedger(database: Database, workspace: string, project: ProjectOptions, executors: readonly string[],
  checkers: ReadonlyMap<string, Checker>, notes: Notes): Ledger {
  const { users, principals, policies, policyVersion } = project
  const policyOf = (version: string) => (Object.hasOwn(policies, version) ? policies[version] : undefined)
  if (!policyOf(policyVersion)) throw new Error('No policy for version ' + policyVersion)
  const principalOf = (id: string) => {
    if (!Object.hasOwn(principals, id)) throw new Error('No principal for ' + id)
    return principals[id]!
  }
  return new Ledger(database, {
    workspace, policyVersion,
    registry: {
      users, executors: [
        ...executors.map(id => ({ id, principal: principalOf(id) })),
        ...[...checkers.values()].map(({ id, checks, detached }) => ({ id, principal: principalOf(id), checks, ...(detached === undefined ? {} : { detached }) })),
      ],
    },
    next: view => {
      try {
        const proposals: unknown = policyOf(view.policyVersion)?.next(view) ?? []
        if (!Array.isArray(proposals)) throw new Error('next must return an array')
        return proposals as ReturnType<Policy['next']>
      } catch (error) {
        // A user can send a command again. What has already happened has to be recorded all the same.
        if (!RECORDS.has(view.trigger.kind)) throw error
        notes.failure = redact('policy failed: ' + reasonFor(error))
        return []
      }
    },
    ask: ended => policyOf(ended.policyVersion)?.ask(ended) ?? [],
  })
}

const RECORDS: ReadonlySet<View['trigger']['kind']> = new Set(['report', 'fail', 'reconcile', 'settle'])
// Rolls back a claim that the scope did not admit.
const REFUSED = Symbol('refused')

// An executor that stopped on its own.
class Blocked extends Error {
  readonly stop: Stop

  constructor(reason: string, stop: Stop) {
    super('blocked: ' + reason)
    this.name = 'Blocked'
    this.stop = stop
  }
}

function failureOf(error: unknown): { readonly reason: string, readonly stop: Stop } {
  if (error instanceof Blocked) return { reason: redact(error.message), stop: error.stop }
  // Messages of the file system contain absolute paths.
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return { reason: redact(code === undefined ? reasonFor(error) : 'engine error ' + code), stop: { cause: error instanceof ExecutorFailure ? 'error' : 'invalid' } }
}

// What an earlier review or check found, for the author.
// The material of a check lies in a folder of the engine: the author gets where to find it in the records, not its path.
function feedbackFrom({ id, report }: Run): string[] {
  if (report?.record) {
    return report.record.observations.filter(item => item.result === 'fail')
      .map(item => `检查 ${item.check} 未通过，记录：运行 ${id} 第 ${item.seq} 项观察，材料摘要 ${item.materialDigest.slice(0, 12)}`)
  }
  return (report?.text ?? '').split('\n').filter(line => line.trim() !== '')
}

// Executor errors may carry paths, prompts or secrets: only their class name is kept.
class ExecutorFailure extends Error {
  constructor(cause: unknown) {
    super('executor error (' + (cause instanceof Error ? cause.name : typeof cause) + ')')
    this.name = 'ExecutorFailure'
  }
}

function guard(executor: Executor): Executor {
  return Object.freeze({
    id: executor.id,
    capabilities: Object.freeze({ ...executor.capabilities }),
    run: (work, signal) => guarded(() => executor.run(work, signal)),
  } satisfies Executor)
}

async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    // Says nothing except that the process may still be there.
    if (error instanceof Unconfirmed) throw new Unconfirmed()
    throw new ExecutorFailure(error)
  }
}

function reasonFor(error: unknown): string {
  if (error instanceof ExecutorFailure) return error.message
  if (error instanceof Error && error.name === 'AbortError') return 'cancelled'
  return error instanceof Error ? error.message : 'unknown error'
}

function redact(reason: string) {
  const line = reason.replace(/\s+/g, ' ').trim() || 'unknown error'
  return line.length > MAX_REASON ? line.slice(0, MAX_REASON - 1) + '…' : line
}

function describe(verification: Verification) {
  return verification.issues.slice(0, 3).map(issue => issue.problem + (issue.path ? ' ' + issue.path : '')).join(', ')
}

// As for tickets: whoever submits or judges names at least one file of the snapshot and nothing else.
function requireEvidence(evidence: readonly string[], manifest: Manifest): void {
  if (evidence.length === 0 || evidence.some(item => !item.trim())) throw new Error('Evidence required')
  if (unreferenced(evidence, manifest) !== undefined) throw new Error('evidence not in snapshot')
}

// Two registrations of one executor would let it review its own work. Catches the same
// object, objects derived from one another and copies that share an own run function.
function sameInstance(a: { readonly run: unknown }, b: { readonly run: unknown }) {
  if (a === b || Object.prototype.isPrototypeOf.call(a, b) || Object.prototype.isPrototypeOf.call(b, a)) return true
  return Object.hasOwn(a, 'run') && Object.hasOwn(b, 'run') && a.run === b.run
}

// First evidence entry that does not point at a file of the manifest, if any.
function unreferenced(evidence: readonly string[], manifest: Manifest): string | undefined {
  const files = new Set(manifest.files.map(file => file.path))
  return evidence.find(item => {
    const path = (item.trim().split(/\s+/)[0] ?? '').split('#')[0]!.replace(/^\.\//, '')
    return !files.has(path)
  })
}

// A manifest ID also covers the baseline, so equal content is compared directly.
function sameFiles(a: Manifest, b: Manifest) {
  return JSON.stringify(a.files) === JSON.stringify(b.files)
}

function unchanged(previous: Manifest, next: Manifest) {
  return next.deleted.length === 0 && sameFiles(previous, next) &&
    JSON.stringify(previous.paths) === JSON.stringify(next.paths)
}

function absolute(path: string, label: string) {
  if (typeof path !== 'string' || !path.trim() || !isAbsolute(path)) throw new Error(label + ' must be an absolute path')
  return resolve(path)
}

// Where this path really lies, without links. What does not exist yet lies where its parent does.
async function realOf(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error
    // A link to what does not exist yet. Links in a circle have failed above with another error.
    const target = await readlink(path).catch(() => undefined)
    return target === undefined ? join(await realOf(dirname(path)), basename(path)) : realOf(resolve(dirname(path), target))
  }
}

function inside(parent: string, child: string) {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path))
}
