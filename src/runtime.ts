import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createManifest, verifyManifest, type Manifest, type Verification } from './artifacts.ts'
import type { Executor } from './core/executor.ts'
import {
  cancel as cancelTicket, escalate, open as openTicket, pending,
  type Report, type Task, type Ticket,
} from './core/review.ts'
import { dispatch } from './dispatch.ts'
import { Store, type Assignment, type Stored } from './store.ts'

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
}

export type Step =
  | { readonly status: 'idle' }
  | { readonly status: 'accepted', readonly assignmentId: string } & Stored
  | { readonly status: 'escalated', readonly assignmentId: string, readonly reason: string } & Stored
  | { readonly status: 'revoked', readonly assignmentId: string }

const SNAPSHOT_ID = /^sha256:([0-9a-f]{64})$/
const MAX_REASON = 200
const BROKEN: Verification = Object.freeze({
  ok: false, issues: Object.freeze([Object.freeze({ path: '', problem: 'manifest' as const })]),
})

export class Runtime {
  readonly #store: Store
  readonly #state: string
  readonly #workspace: string
  readonly #allow: readonly string[]
  readonly #executors: ReadonlyMap<string, Executor>
  readonly #owner: string
  readonly #lock: Lock
  readonly #running = new Map<string, AbortController>()
  // Tail of the step queue: the next step starts only after this one has settled.
  #queue: Promise<unknown> = Promise.resolve()
  #closed = false
  // Assignments found claimed by a previous engine process, now marked unknown.
  readonly recovered: readonly Assignment[]

  private constructor(fields: {
    store: Store, state: string, workspace: string, allow: readonly string[],
    executors: ReadonlyMap<string, Executor>, owner: string, lock: Lock, recovered: readonly Assignment[],
  }) {
    this.#store = fields.store
    this.#state = fields.state
    this.#workspace = fields.workspace
    this.#allow = fields.allow
    this.#executors = fields.executors
    this.#owner = fields.owner
    this.#lock = fields.lock
    this.recovered = fields.recovered
  }

  // The only way to obtain a runtime. Takes the engine lock, opens the store and runs
  // store.recoverAndEscalate() exactly once, before any claim. Tickets whose run was in
  // flight when an earlier engine stopped go to needs_human instead of being run again,
  // even if a previous start-up stopped between recovery and escalation.
  static async start(options: RuntimeOptions): Promise<Runtime> {
    const state = absolute(options.stateDir, 'State directory')
    const workspace = absolute(options.workspace, 'Workspace')
    if (inside(workspace, state) || inside(state, workspace)) {
      throw new Error('State directory and workspace must not contain each other')
    }
    if (!options.allow.length) throw new Error('Empty authorization')
    const executors = new Map<string, Executor>()
    for (const executor of options.executors) {
      if (executors.has(executor.id)) throw new Error('Duplicate executor ' + executor.id)
      for (const other of executors.values()) {
        if (sameInstance(executor, other)) {
          throw new Error('Executor ' + executor.id + ' is an alias of ' + other.id)
        }
      }
      executors.set(executor.id, executor)
    }
    await mkdir(join(state, 'manifests'), { recursive: true })
    await mkdir(join(state, 'baselines'), { recursive: true })

    const lock = await Lock.acquire(join(state, 'engine.lock'))
    let store: Store | undefined
    try {
      store = new Store(join(state, 'bridge.db'))
      const recovered = store.recoverAndEscalate()
      return new Runtime({
        store, state, workspace, allow: Object.freeze([...options.allow]), executors,
        owner: options.owner ?? 'engine-' + process.pid, lock, recovered,
      })
    } catch (error) {
      store?.close()
      await lock.release()
      throw error
    }
  }

  // Opens the ticket and records the workspace as it is now: the first author run
  // must start from exactly this state.
  async submit(task: Task): Promise<Stored> {
    this.#open()
    const ticket = openTicket(task)
    for (const id of [task.author, task.reviewer]) {
      if (!this.#executors.has(id)) throw new Error('Executor not registered: ' + id)
    }
    const { manifest } = await createManifest({ root: this.#workspace, allow: this.#allow })
    await this.#save(manifest)
    this.#open()
    const stored = this.#store.create(ticket)
    await writeFile(this.#baselinePath(task.id), JSON.stringify({ task: task.id, snapshot: manifest.id }), { flag: 'wx' })
    return stored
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
    const { revoked, ...result } = this.#store.update(taskId, stored.version, cancelTicket(stored.ticket, reason))
    for (const id of revoked) this.#running.get(id)?.abort(new Error('Cancelled by user'))
    return result
  }

  // Claim and run the oldest queued assignment. Returns idle when none can be claimed.
  // Concurrent calls queue up behind each other.
  step(): Promise<Step> {
    this.#open()
    const next = this.#queue.then(() => this.#step())
    this.#queue = next.catch(() => undefined)
    return next
  }

  async #step(): Promise<Step> {
    this.#open()
    const assignment = this.#store.claim(this.#owner)
    if (!assignment) return { status: 'idle' }
    const controller = new AbortController()
    this.#running.set(assignment.id, controller)
    try {
      return await this.#run(assignment, controller.signal)
    } finally {
      this.#running.delete(assignment.id)
    }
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

  // Path of the stored manifest for a snapshot ID.
  manifestPath(snapshot: string): string {
    const match = SNAPSHOT_ID.exec(snapshot)
    if (!match) throw new Error('Invalid snapshot ID')
    return join(this.#state, 'manifests', match[1] + '.json')
  }

  // Stops running executors, closes the store and releases the engine lock.
  async close() {
    if (this.#closed) return
    this.#closed = true
    for (const controller of this.#running.values()) controller.abort(new Error('Engine stopped'))
    // The workspace is not released before the executor has returned.
    await this.#queue
    this.#store.close()
    await this.#lock.release()
  }

  async #run(assignment: Assignment, signal: AbortSignal): Promise<Step> {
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
      const from = ticket.state === 'reviewing' ? ticket.artifact.snapshot
        : ticket.state === 'authoring' && ticket.previous ? ticket.previous.snapshot
        : await this.#baseline(ticket.task.id)
      start = await this.#load(from)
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
    try {
      const { outcome: _outcome, ...result } = this.#store.report(report)
      return { status: 'accepted', assignmentId: assignment.id, ...result }
    } catch (error) {
      return this.#stop(assignment, 'report rejected: ' + reasonFor(error))
    }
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
    const files = JSON.stringify(manifest.files)
    for (const { assignmentId, result } of ticket.history) {
      if (result.kind !== 'submitted') continue
      let earlier: Manifest
      try {
        earlier = await this.#load(result.artifact.snapshot)
      } catch {
        throw new Error('earlier manifest unavailable: ' + assignmentId)
      }
      if (JSON.stringify(earlier.files) === files) throw new Error('submitted content repeats ' + assignmentId)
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
    const stored = escalateIfCurrent(this.#store, assignment.taskId, assignment.id, short)
    if (!stored) throw new Error('Task disappeared: ' + assignment.taskId)
    return { status: 'escalated', assignmentId: assignment.id, reason: short, ...stored }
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
    const body = JSON.parse(await readFile(this.#baselinePath(taskId), 'utf8')) as { task?: unknown, snapshot?: unknown }
    if (body.task !== taskId || typeof body.snapshot !== 'string') throw new Error('Invalid baseline record')
    return body.snapshot
  }

  async #load(snapshot: string): Promise<Manifest> {
    const manifest = JSON.parse(await readFile(this.manifestPath(snapshot), 'utf8')) as Manifest
    // verifyManifest and createManifest reseal the body; the stored ID must also be the one asked for.
    if (manifest.id !== snapshot) throw new Error('Manifest does not match snapshot')
    return manifest
  }

  async #save(manifest: Manifest) {
    const body = JSON.stringify(manifest)
    try {
      await writeFile(this.manifestPath(manifest.id), body, { flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      // Same ID means same content; a different body on disk was altered.
      if (await readFile(this.manifestPath(manifest.id), 'utf8') !== body) {
        throw new Error('Stored manifest differs from its ID')
      }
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
    async run(work, signal) {
      try {
        return await executor.run(work, signal)
      } catch (error) {
        throw new ExecutorFailure(error)
      }
    },
  } satisfies Executor)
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

// Two registrations of one executor would let it review its own work. Catches the same
// object, objects derived from one another and copies that share an own run function.
function sameInstance(a: Executor, b: Executor) {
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

function unchanged(previous: Manifest, next: Manifest) {
  return next.deleted.length === 0 &&
    JSON.stringify(previous.files) === JSON.stringify(next.files) &&
    JSON.stringify(previous.paths) === JSON.stringify(next.paths)
}

function absolute(path: string, label: string) {
  if (typeof path !== 'string' || !path.trim() || !isAbsolute(path)) throw new Error(label + ' must be an absolute path')
  return resolve(path)
}

function inside(parent: string, child: string) {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path))
}

// One engine per state directory: store.recover() would mark another engine's running
// assignments unknown. A lock left by a process that no longer exists is taken over.
class Lock {
  readonly #path: string
  readonly #token: string

  private constructor(path: string, token: string) {
    this.#path = path
    this.#token = token
  }

  static async acquire(path: string): Promise<Lock> {
    const token = randomUUID()
    const body = JSON.stringify({ pid: process.pid, token })
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await writeFile(path, body, { flag: 'wx' })
        return new Lock(path, token)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      const pid = await holder(path)
      // An unreadable lock may be one being written right now: leave it to a human.
      if (pid === undefined) throw new Error('Unreadable engine lock: ' + path)
      if (alive(pid)) throw new Error('Another engine is running on this state directory')
      await rm(path, { force: true })
    }
    throw new Error('Could not take the engine lock')
  }

  async release() {
    try {
      const current = JSON.parse(await readFile(this.#path, 'utf8')) as { token?: unknown }
      if (current.token === this.#token) await rm(this.#path, { force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

async function holder(path: string): Promise<number | undefined> {
  try {
    const pid = (JSON.parse(await readFile(path, 'utf8')) as { pid?: unknown }).pid
    return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
  } catch {
    return undefined
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}
