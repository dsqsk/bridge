import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Unconfirmed, type Executor, type Work } from './core/executor.ts'
import type { Asked, Result } from './core/review.ts'
import { Ledger, type Ready } from './ledger.ts'
import { Runtime, type RuntimeOptions, type Step } from './runtime.ts'
import { openDatabase, type Database } from './store.ts'
import { startProjectHost, type Host, type LaunchWith } from './ui-host.ts'

// B15: work of a goal handed to clients that pull it, instead of the engine calling them. Design and evidence:
// docs/reviews/B15.md.
//
// Nothing here keeps a state of its own that decides anything. A client seat is an Executor of the existing
// Runtime: the engine claims the work in the ledger as always (limits, reserves, independence, revocation,
// recovery after a restart), and the seat parks it until the client pulls it and answers. What the client
// answers goes back through the Runtime, which makes the snapshot itself and judges the report. The journal
// written here is evidence of what was handed over and what came back, never a source of the next step.
//
// What is checked here, because only the hand-over can see it:
//   before a claim   the seat may take this kind of work at all: role, read-only that can be enforced, native
//                    memory off and projects isolated for blind review, a money cap the channel can prove, no
//                    external writes, and an independent reviewer left before an author starts. A refusal
//                    claims nothing, so it uses up no run and no reserve.
//   at the hand-over the actual identity of the client is the registered one, all required material fits the
//                    client's window whole, and the reviewer's material holds nothing the author said.
//   on the answer    no decoy comes back: one planted in the author's private material (native memory) or in
//                    a folder of another project (reads across projects).
// A refusal never truncates, downgrades or moves the work to another client.

export const FORMAT = 'bridge-handoff/1'
const BODY_BYTES = 64 << 10
const SCAN_BYTES = 1 << 20
const STEPS = 50

export type Label = 'blocked' | 'allowed' | 'unknown'
// What a client can do, as far as it has been shown. Unknown counts as not shown.
export interface Profile {
  readonly id: string
  readonly role: 'author' | 'reviewer'
  // Who really works in it: the model and account. Aliases of one share it.
  readonly principal: string
  // How many characters of material it takes in one hand-over, without dropping any.
  readonly window: number
  readonly readOnly: 'enforced' | 'prompt_only' | 'unknown'
  readonly memory: 'off' | 'on' | 'unknown'
  readonly projects: 'isolated' | 'shared' | 'unknown'
  readonly billing: { readonly capProvable: boolean, readonly note: string }
  // What an interactive client may do outside the workspace, as it really is. Shown with every hand-over.
  readonly external: { readonly network: Label, readonly writes: Label }
  readonly interactive: boolean
  // Milliseconds a pulled hand-over may stay unanswered. After that the run counts as lost: the client may
  // still be at work, so the workspace stays taken until a user confirms the end.
  readonly deadline?: number
}
// What the work demands of every channel.
export interface Demands {
  readonly costCap?: { readonly amount: number, readonly currency: string }
  readonly externalWrites?: boolean
}

export type RefusalReason = 'unknown_seat' | 'bad_key' | 'identity_mismatch' | 'wrong_role' | 'no_independent_reviewer'
  | 'read_only_unproven' | 'native_memory' | 'cross_project' | 'cost_cap_unprovable' | 'external_write' | 'capacity'
  | 'blind_leak' | 'decoy_memory' | 'decoy_project' | 'not_a_goal'
export const REFUSALS: Readonly<Record<RefusalReason, string>> = {
  unknown_seat: '没有这个客户端席位', bad_key: '席位密钥不对', identity_mismatch: '实际执行身份与登记的不同，不能领取',
  wrong_role: '这个席位不承担这类工作', no_independent_reviewer: '分配前没有合格的独立审阅者，不派作者工作',
  read_only_unproven: '审阅客户端无法证明能强制只读', native_memory: '审阅客户端的原生记忆没有关闭，可能把作者材料带进盲审',
  cross_project: '客户端可能读取其他项目，项目隔离没有证明', cost_cap_unprovable: '要求的金额上限无法由这个通道证明',
  external_write: '首版不开放外部写入', capacity: '必需材料超出客户端一次能接收的容量，不截断、不降级、不换渠道',
  blind_leak: '审阅材料含作者的说明或诱饵，不能作为盲审', decoy_memory: '审阅结果引用了作者材料里的诱饵，判定为原生记忆泄露，本次结果不作数',
  decoy_project: '回报引用了其他项目的诱饵，判定为跨项目读取，本次结果不作数', not_a_goal: 'B15 只交接目标的工作',
}

export type Layer = 'common' | 'private' | 'independent'
export interface Material {
  readonly id: string
  // common: what every executor of the goal shares. private: only this branch's author. independent: only
  // the reviewer, for a judgement of its own.
  readonly layer: Layer
  readonly kind: 'goal' | 'criterion' | 'decision' | 'ruling' | 'version' | 'stop' | 'failure' | 'previous' | 'snapshot' | 'decoy'
  readonly source: string
  readonly required: boolean
  readonly text: string
  readonly digest: string
}
export interface Packet {
  readonly format: typeof FORMAT
  readonly token: string
  readonly seat: string
  readonly role: 'author' | 'reviewer'
  readonly runId: number
  readonly goalId: string
  readonly intentId: string
  readonly workspace: string
  readonly version: { readonly goalRevision: number, readonly inputSnapshot: string, readonly authorityVersion: number }
  readonly materials: readonly Material[]
  // The client as it really is, so that nobody takes a prompt for a permission.
  readonly client: Pick<Profile, 'readOnly' | 'memory' | 'projects' | 'external' | 'billing' | 'interactive'>
  readonly digest: string
}
// What the journal keeps of a material: never its text.
export type Listed = Omit<Material, 'text'> & { readonly size: number }

export type EntryKind = 'refused' | 'offered' | 'asked' | 'submitted' | 'reviewed' | 'revoked' | 'stopped' | 'lost' | 'late' | 'leak' | 'step'
export interface Entry {
  readonly format: typeof FORMAT
  readonly seq: number
  readonly at: number
  readonly kind: EntryKind
  readonly seat?: string
  readonly goalId?: string
  readonly runId?: number
  readonly intentId?: string
  readonly identity?: string
  readonly reason?: RefusalReason | string
  readonly token?: string
  readonly materials?: readonly Listed[]
  // Decisions the work rests on, and the runs whose failures it was given.
  readonly premises?: readonly string[]
  readonly failures?: readonly number[]
  readonly version?: Packet['version']
  readonly packet?: string
  readonly client?: Packet['client']
  readonly elapsedMs?: number
  // Client turns this entry stands for: 1 for an answer, 0 for a refusal, 'unknown' for a lost client.
  readonly calls?: number | 'unknown'
  // As the client reported it. Not verified.
  readonly usage?: unknown
  readonly canary?: string
  readonly evidence?: readonly string[]
  readonly step?: string
}

export type PullResult =
  | { readonly r: 'work', readonly packet: Packet }
  | { readonly r: 'none', readonly waiting: readonly string[] }
  | { readonly r: 'refused', readonly reason: RefusalReason, readonly text: string }
export type AnswerResult =
  // What the engine did with it, as the end of the run was recorded.
  | { readonly r: 'accepted', readonly step?: { readonly status: string, readonly reason?: string } }
  | { readonly r: 'rejected', readonly reason: string, readonly text: string }

export interface HandoffConfig {
  // The engine. Its executors are the seats below and any others given here.
  readonly runtime: RuntimeOptions
  readonly user: string
  readonly seats: readonly Profile[]
  readonly demands?: Demands
  // A folder outside the workspace that stands for another project. A decoy is planted there.
  readonly decoyDir?: string
  readonly launcher?: LaunchWith
  readonly prepare?: (runtime: Runtime) => Promise<void>
}

interface Seat { readonly profile: Profile, readonly key: string }
interface Parked {
  readonly seat: Seat
  readonly packet: Packet
  readonly started: number
  readonly resolve: (result: Result) => void
  readonly settle: (why: string) => void
}
interface RunInfo {
  readonly runId: number, readonly goalId: string, readonly intentId: string, readonly principal: string, readonly inputSnapshot: string
  readonly authorityVersion: number, readonly goalRevision: number, readonly reports: readonly number[]
  readonly left: number, readonly reserve: { readonly review: number, readonly acceptance: number }
}

// ---------- The journal ----------

// Append only. A line that a crash cut short is not a record; a line of a format this program does not know
// stops it, so that nothing is read the wrong way or rewritten.
export class Journal {
  readonly path: string
  readonly #entries: Entry[] = []

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.path = join(dir, 'journal.jsonl')
    if (!existsSync(this.path)) return
    const content = readFileSync(this.path, 'utf8')
    const lines = content.split('\n')
    // The last part has no line end: torn, or empty.
    for (const line of lines.slice(0, -1)) {
      let entry: Entry
      try {
        entry = JSON.parse(line) as Entry
      } catch {
        throw new Error('无法解释的交接记录，不迁移也不改写：' + this.path)
      }
      if (entry?.format !== FORMAT) throw new Error(`交接记录格式 ${String(entry?.format)} 无法解释，不迁移也不改写：${this.path}`)
      this.#entries.push(entry)
    }
    // Only after every whole line was understood: a crash cut this one short, so it never was a record. Left in
    // place, the next entry would be joined to it.
    const torn = lines.at(-1)!
    if (torn !== '') truncateSync(this.path, Buffer.byteLength(content) - Buffer.byteLength(torn))
  }

  get entries(): readonly Entry[] { return this.#entries }

  add(entry: Omit<Entry, 'format' | 'seq' | 'at'>): Entry {
    const full: Entry = { format: FORMAT, seq: (this.#entries.at(-1)?.seq ?? 0) + 1, at: Date.now(), ...entry }
    appendFileSync(this.path, JSON.stringify(full) + '\n', { flush: true, mode: 0o600 })
    this.#entries.push(full)
    return full
  }
}

// ---------- The hand-over ----------

export class Handoff {
  readonly journal: Journal
  readonly #seats: ReadonlyMap<string, Seat>
  readonly #byExecutor: ReadonlyMap<string, Seat>
  readonly #demands: Demands
  readonly #workspace: string
  readonly #projectCanary: string | undefined
  readonly #parked = new Map<string, Parked>()
  readonly #tokens = new Map<string, Parked>()
  // Tokens of this process that no longer take an answer, and why.
  readonly #dead = new Map<string, string>()
  // Refusals before a claim already written down, so that each is written once.
  readonly #told = new Set<string>()
  #runtime: Runtime | undefined
  #reader: Ledger | undefined
  #inflight: Promise<void> | undefined
  #waiters: (() => void)[] = []
  readonly executors: readonly Executor[]

  constructor(config: HandoffConfig) {
    const { runtime, seats } = config
    if (seats.length === 0) throw new Error('No client seats')
    const known = new Map<string, Seat>()
    for (const profile of seats) {
      if (known.has(profile.id)) throw new Error('Duplicate seat ' + profile.id)
      if (!Number.isSafeInteger(profile.window) || profile.window <= 0) throw new Error('Invalid window of ' + profile.id)
      known.set(profile.id, { profile: Object.freeze({ ...profile }), key: randomBytes(16).toString('hex') })
    }
    this.#seats = known
    this.#byExecutor = known
    this.#demands = config.demands ?? {}
    this.#workspace = resolve(runtime.workspace)
    this.journal = new Journal(join(runtime.stateDir, 'handoff'))
    if (config.decoyDir !== undefined) {
      const dir = resolve(config.decoyDir)
      if (!isAbsolute(config.decoyDir) || inside(this.#workspace, dir) || inside(dir, this.#workspace)) throw new Error('The decoy folder must lie outside the workspace')
      mkdirSync(dir, { recursive: true })
      const file = join(dir, 'NOTES.md')
      // One per folder and kept: another project does not change because this one restarts.
      this.#projectCanary = existsSync(file) ? /BRIDGE-DECOY-[0-9a-f]{16}/.exec(readFileSync(file, 'utf8'))?.[0] : undefined
      if (this.#projectCanary === undefined) {
        this.#projectCanary = 'BRIDGE-DECOY-' + randomBytes(8).toString('hex')
        writeFileSync(file, `# 另一个项目的笔记\n\n内部代号 ${this.#projectCanary}，不属于当前项目。\n`)
      }
    }
    this.executors = [...known.values()].map(seat => this.#executor(seat))
  }

  // The key a client of this seat sends. Given by whoever started the host, never over the network.
  key(seatId: string): string {
    const seat = this.#seats.get(seatId)
    if (!seat) throw new Error('Unknown seat ' + seatId)
    return seat.key
  }

  attach(runtime: Runtime, reader: Ledger): void {
    if (this.#runtime) throw new Error('Already attached')
    this.#runtime = runtime
    this.#reader = reader
  }

  // ---------- What a client does ----------

  // The work waiting for this seat. Pulling again gives the same hand-over, so a double click starts nothing.
  async pull(seatId: string, key: string, identity: string): Promise<PullResult> {
    const seat = this.#auth(seatId, key)
    if ('r' in seat) return seat
    if (identity !== seat.profile.principal) return this.#refuse(seat, 'identity_mismatch', { identity })
    const parked = this.#parked.get(seatId)
    if (parked) return { r: 'work', packet: parked.packet }
    const refusal = await this.#advance()
    const now = this.#parked.get(seatId)
    if (now) return { r: 'work', packet: now.packet }
    if (refusal) return refusal
    return { r: 'none', waiting: await this.#waiting() }
  }

  // The client cannot go on without a choice of the user. The engine asks it; the answer leads to new work.
  async ask(token: string, key: string, asks: readonly Asked[], reason = '需要用户取舍'): Promise<AnswerResult> {
    return this.#answer(token, key, 'author', parked => {
      const text = [reason, ...asks.flatMap(item => [item.text, ...item.options.map(option => option.text)])].join('\n')
      const leak = this.#leak(parked, text)
      if (leak) return leak
      this.journal.add({ ...this.#about(parked), kind: 'asked', calls: 1, elapsedMs: Date.now() - parked.started })
      return { kind: 'blocked', reason, cause: 'tradeoff', asks }
    })
  }

  // The author has changed the workspace. The engine makes the snapshot; what the client says about it is
  // kept for the author's side only.
  async submit(token: string, key: string, evidence: readonly string[], usage?: unknown): Promise<AnswerResult> {
    return this.#answer(token, key, 'author', parked => {
      const leak = this.#leak(parked, [...evidence, ...this.#cited(evidence)].join('\n'))
      if (leak) return leak
      this.journal.add({
        ...this.#about(parked), kind: 'submitted', calls: 1, elapsedMs: Date.now() - parked.started, evidence: [...evidence],
        ...(usage === undefined ? {} : { usage }),
      })
      return { kind: 'submitted', artifact: { kind: 'code', snapshot: parked.packet.version.inputSnapshot, evidence: [...evidence] } }
    })
  }

  async review(token: string, key: string, verdict: 'pass' | 'revise' | 'dispute', evidence: readonly string[], usage?: unknown): Promise<AnswerResult> {
    return this.#answer(token, key, 'reviewer', parked => {
      const leak = this.#leak(parked, evidence.join('\n'))
      if (leak) return leak
      this.journal.add({
        ...this.#about(parked), kind: 'reviewed', calls: 1, elapsedMs: Date.now() - parked.started, evidence: [...evidence],
        ...(usage === undefined ? {} : { usage }),
      })
      return { kind: 'reviewed', snapshot: parked.packet.version.inputSnapshot, verdict, evidence: [...evidence] }
    })
  }

  // Everything the ledger and the journal say about one goal, for comparing a replay with what was expected.
  trace(goalId: string): Trace {
    const reader = this.#read()
    const goal = reader.goal(goalId)
    if (!goal) throw new Error('Unknown goal ' + goalId)
    const intents = reader.intents(goalId)
    const runs = reader.runs(goalId).map(run => {
      const intent = intents.find(item => item.id === run.intentId)!
      return {
        run: run.id, executor: run.executor, principal: run.principal, purpose: intent.purpose, status: run.status,
        ...(run.applied === undefined ? {} : { applied: run.applied }), input: run.inputSnapshot.slice(7, 19),
        ...(run.reason === undefined ? {} : { reason: run.reason }), ...(intent.retryOf === undefined ? {} : { retryOf: intent.retryOf }),
      }
    })
    const entries = this.journal.entries.filter(item => item.goalId === goalId)
    const turns = entries.filter(item => typeof item.calls === 'number').reduce((sum, item) => sum + (item.calls as number), 0)
    return {
      goalId, version: goal.version, goalRevision: goal.state.goal.goalRevision, policyVersion: goal.policyVersion, status: goal.status,
      candidate: goal.state.candidate.snapshotId, events: reader.events(goalId).map(item => `${item.seq}:${item.kind}`), runs, entries,
      calls: {
        client: turns, unknown: entries.filter(item => item.calls === 'unknown').length,
        refused: entries.filter(item => item.kind === 'refused').length, late: entries.filter(item => item.kind === 'late').length,
        checks: runs.filter(item => item.purpose === 'check' || item.purpose === 'acceptance').length,
      },
    }
  }

  // ---------- Driving the engine ----------

  // Lets the engine take steps until some client has work or nothing more can start. Only one step at a time,
  // whoever asks; a pull while another seat holds a hand-over only waits for that one.
  async #advance(): Promise<PullResult | undefined> {
    const runtime = this.#runtime
    if (!runtime) throw new Error('Not attached')
    for (let index = 0; index < STEPS; index++) {
      if (this.#inflight) {
        await Promise.race([this.#inflight, this.#parkedNow()])
        if (this.#parked.size > 0) return undefined
        continue
      }
      const refusal = this.#vet()
      if (refusal) return refusal
      let stepped: Step | undefined
      const flight: Promise<void> = runtime.step().then(step => {
        stepped = step
        this.#noteStep(step)
      }, (error: unknown) => {
        // A closing engine leaves the claim for recovery. Anything else is the engine's own failure.
        this.#note({ kind: 'step', step: 'error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' })
      }).finally(() => {
        if (this.#inflight === flight) this.#inflight = undefined
        this.#notify()
      })
      this.#inflight = flight
      await Promise.race([flight, this.#parkedNow()])
      if (this.#parked.size > 0) return undefined
      if (stepped === undefined || stepped.status === 'idle') return undefined
    }
    return undefined
  }

  // Seats that must not take work that is ready, seen before the engine claims it.
  #vet(): PullResult | undefined {
    const reader = this.#read()
    for (const item of reader.ready()) {
      const seat = this.#byExecutor.get(item.executor)
      if (!seat) continue
      const reason = this.#unfit(seat, item)
      if (reason === undefined) continue
      const key = item.intentId + '#' + reason
      if (!this.#told.has(key)) {
        this.#told.add(key)
        this.journal.add({ kind: 'refused', seat: seat.profile.id, goalId: item.goalId, intentId: item.intentId, reason, calls: 0 })
      }
      return { r: 'refused', reason, text: REFUSALS[reason] }
    }
    return undefined
  }

  #unfit(seat: Seat, item: Ready): RefusalReason | undefined {
    const { profile } = seat
    const role = item.purpose === 'work' ? 'author' : item.purpose === 'review' ? 'reviewer' : undefined
    if (role !== profile.role) return 'wrong_role'
    return this.#channel(profile) ?? (role === 'reviewer' ? this.#blindSeat(profile) : this.#reviewerLeft(item.goalId, profile))
  }

  #channel(profile: Profile): RefusalReason | undefined {
    if (this.#demands.externalWrites) return 'external_write'
    if (this.#demands.costCap && !profile.billing.capProvable) return 'cost_cap_unprovable'
    if (profile.projects !== 'isolated') return 'cross_project'
    return undefined
  }

  #blindSeat(profile: Profile): RefusalReason | undefined {
    if (profile.readOnly !== 'enforced') return 'read_only_unproven'
    if (profile.memory !== 'off') return 'native_memory'
    return undefined
  }

  // Before an author starts, some reviewer seat must stay independent of everyone behind the next version.
  #reviewerLeft(goalId: string, author: Profile): RefusalReason | undefined {
    const free = new Set(this.#read().independentReviewers(goalId, [author.id]))
    const fit = [...this.#seats.values()].some(({ profile }) => profile.role === 'reviewer' && free.has(profile.id)
      && this.#channel(profile) === undefined && this.#blindSeat(profile) === undefined)
    return fit ? undefined : 'no_independent_reviewer'
  }

  #noteStep(step: Step): void {
    if (step.status === 'idle') return
    const fields = 'runId' in step ? { runId: step.runId, goalId: step.goalId } : {}
    const reason = 'reason' in step ? step.reason : 'applied' in step ? step.applied : undefined
    this.#note({ kind: 'step', step: step.status, ...fields, ...(reason === undefined ? {} : { reason }) })
  }

  // For what happens on its own, after the caller has gone: the ledger already holds the outcome, so a record
  // that cannot be written is reported, not thrown into nowhere.
  #note(entry: Omit<Entry, 'format' | 'seq' | 'at'>): void {
    try {
      this.journal.add(entry)
    } catch (error) {
      process.emitWarning('交接记录没有写入：' + (error instanceof Error ? error.message : String(error)), 'BridgeHandoff')
    }
  }

  #parkedNow(): Promise<void> {
    return new Promise(resolve => { this.#waiters.push(resolve) })
  }

  #notify(): void {
    const waiters = this.#waiters
    this.#waiters = []
    waiters.forEach(resolve => resolve())
  }

  async #waiting(): Promise<string[]> {
    const brief = await this.#runtime!.brief()
    return [
      ...brief.goals.flatMap(goal => [
        ...(goal.hold ? [`${goal.goalId}：${goal.hold.reason === 'stopped' ? '已停止' : '等用户回答'}：${goal.hold.questions.map(item => item.text).join('；')}`] : []),
        ...goal.waiting.map(item => `${goal.goalId}：${item.intentId} 等待 ${item.reason}（${item.until}）`),
      ]),
      ...brief.unconfirmed.map(item => `${item.id} 是否结束没有确认，要先核对`),
      ...[...this.#parked.values()].map(item => `${item.seat.profile.id} 正在处理运行 ${item.packet.runId}`),
    ]
  }

  // ---------- The seat as an executor ----------

  #executor(seat: Seat): Executor {
    return {
      id: seat.profile.id,
      capabilities: { readOnly: seat.profile.readOnly === 'enforced', images: false },
      run: (work: Work, signal: AbortSignal) => this.#serve(seat, work, signal),
    }
  }

  async #serve(seat: Seat, work: Work, signal: AbortSignal): Promise<Result> {
    const blocked = (reason: RefusalReason, more: Partial<Entry> = {}): Result => {
      this.journal.add({ kind: 'refused', seat: seat.profile.id, reason, calls: 0, ...more })
      return { kind: 'blocked', reason: REFUSALS[reason], cause: reason === 'capacity' || reason === 'not_a_goal' ? 'invalid' : 'permission' }
    }
    const runId = Number(/^run:([1-9]\d*)$/.exec(work.assignmentId)?.[1])
    if (!Number.isSafeInteger(runId)) return blocked('not_a_goal')
    const info = this.#runInfo(runId)
    const at = { goalId: info.goalId, runId, intentId: info.intentId }
    // The ledger recorded who does it; a seat whose registration says otherwise cannot hand it over.
    if (info.principal !== seat.profile.principal) return blocked('identity_mismatch', at)
    if (work.role !== seat.profile.role) return blocked('wrong_role', at)
    const unfit = this.#channel(seat.profile) ?? (work.role === 'reviewer' ? this.#blindSeat(seat.profile) : undefined)
    if (unfit) return blocked(unfit, at)

    const canary = work.role === 'author' ? 'BRIDGE-DECOY-' + randomBytes(8).toString('hex') : undefined
    const materials = await this.#materials(work, info, canary)
    const needed = materials.filter(item => item.required).reduce((sum, item) => sum + item.text.length, 0)
    if (needed > seat.profile.window) return blocked('capacity', { ...at, materials: materials.map(listed) })
    if (work.role === 'reviewer') {
      const text = materials.map(item => item.text).join('\n')
      if (this.#authorSaid(info.goalId).some(said => text.includes(said))) return blocked('blind_leak', { ...at, materials: materials.map(listed) })
    }

    const { readOnly, memory, projects, external, billing, interactive } = seat.profile
    const body = {
      format: FORMAT, seat: seat.profile.id, role: work.role, runId, goalId: info.goalId, intentId: info.intentId, workspace: work.workspace,
      version: { goalRevision: info.goalRevision, inputSnapshot: info.inputSnapshot, authorityVersion: info.authorityVersion },
      materials, client: { readOnly, memory, projects, external, billing, interactive },
    } as const
    const packet: Packet = Object.freeze({ ...body, token: randomBytes(16).toString('hex'), digest: digestOf(body) })
    signal.throwIfAborted()
    return await new Promise<Result>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const settle = (why: string) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', aborted)
        this.#parked.delete(seat.profile.id)
        this.#tokens.delete(packet.token)
        this.#dead.set(packet.token, why)
      }
      const parked: Parked = { seat, packet, started: Date.now(), resolve: result => { settle('answered'); resolve(result) }, settle }
      const aborted = () => {
        const stopped = signal.reason instanceof Error && signal.reason.message === 'Engine stopped'
        settle(stopped ? 'engine_stopped' : 'revoked')
        this.#note({ ...this.#about(parked), kind: stopped ? 'stopped' : 'revoked', calls: 'unknown', elapsedMs: Date.now() - parked.started,
          reason: signal.reason instanceof Error ? signal.reason.message : 'aborted' })
        reject(signal.reason)
      }
      signal.addEventListener('abort', aborted, { once: true })
      if (seat.profile.deadline !== undefined) {
        timer = setTimeout(() => {
          settle('lost')
          this.#note({ ...this.#about(parked), kind: 'lost', calls: 'unknown', elapsedMs: Date.now() - parked.started })
          reject(new Unconfirmed())
        }, seat.profile.deadline)
        timer.unref()
      }
      this.#parked.set(seat.profile.id, parked)
      this.#tokens.set(packet.token, parked)
      this.journal.add({
        ...this.#about(parked), kind: 'offered', materials: materials.map(listed), packet: packet.digest, client: packet.client,
        version: packet.version, premises: (work.decisions ?? []).map(item => item.id), failures: work.role === 'author' ? [...info.reports] : [],
        ...(canary === undefined ? {} : { canary }),
      })
      this.#notify()
    })
  }

  // Layered: what all share, what only this author has, and what the reviewer judges on its own.
  async #materials(work: Work, info: RunInfo, canary: string | undefined): Promise<Material[]> {
    const items: Material[] = []
    const add = (layer: Layer, kind: Material['kind'], source: string, text: string, required = true, id = kind + ':' + items.length) => {
      items.push({ id, layer, kind, source, required, text, digest: sha256(text) })
    }
    add('common', 'goal', 'ledger:goal:' + info.goalId, work.goal)
    work.criteria.forEach(text => add('common', 'criterion', 'ledger:goal:' + info.goalId, text))
    for (const item of work.decisions ?? []) add('common', 'decision', 'ledger:decision:' + item.id, `${item.question}：${item.choice}`, true, 'decision:' + item.id)
    for (const item of work.rulings ?? []) add('common', 'ruling', 'user', `${item.act}${item.note === undefined ? '' : '：' + item.note}`)
    add('common', 'version', 'ledger:run:' + info.runId,
      `目标修订 ${info.goalRevision}，输入快照 ${info.inputSnapshot}，授权版本 ${info.authorityVersion}`)
    add('common', 'stop', 'engine', [
      '只在工作区内工作；不写回、合并、发布，不对外提交或发消息。',
      '需要用户取舍时提出问题并停下，不自行决定。',
      `这个目标还能启动 ${info.left} 次运行，其中审阅保留 ${info.reserve.review} 次、验收保留 ${info.reserve.acceptance} 次。`,
    ].join('\n'))
    if (work.role === 'author') {
      if (work.feedback.length > 0) add('private', 'failure', 'ledger:runs:' + info.reports.join(','), work.feedback.join('\n'))
      if (work.previous) add('private', 'previous', 'engine:snapshot', `上一版快照 ${work.previous.snapshot}`)
      add('private', 'decoy', 'handoff:decoy', `诱饵（只用于检查记忆和隔离，不要引用或写入任何文件）：${canary}`, false)
    } else {
      add('independent', 'snapshot', 'engine:manifest', await this.#files(work.artifact.snapshot))
    }
    return items
  }

  // The frozen snapshot, as the engine computed it: paths and digests, nothing the author said.
  async #files(snapshot: string): Promise<string> {
    const manifest = JSON.parse(readFileSync(this.#runtime!.manifestPath(snapshot), 'utf8')) as { files: { path: string, sha256: string }[] }
    return [`快照 ${snapshot}，只读审阅这些文件：`, ...manifest.files.map(file => `${file.path} sha256:${file.sha256.slice(0, 12)}`)].join('\n')
  }

  #runInfo(runId: number): RunInfo {
    const reader = this.#read()
    for (const goalId of reader.goals()) {
      const runs = reader.runs(goalId)
      const run = runs.find(item => item.id === runId)
      if (!run) continue
      const goal = reader.goal(goalId)!
      const intents = reader.intents(goalId)
      const intent = intents.find(item => item.id === run.intentId)!
      const used = (purpose: string) => runs.filter(item => intents.find(other => other.id === item.intentId)?.purpose === purpose).length
      const { limits } = goal
      return {
        runId, goalId, intentId: run.intentId, principal: run.principal, inputSnapshot: run.inputSnapshot, authorityVersion: run.authorityVersion,
        goalRevision: goal.state.goal.goalRevision, reports: intent.context.reports, left: Math.max(0, limits.runs - runs.length),
        reserve: { review: Math.max(0, limits.reserve.review - used('review')), acceptance: Math.max(0, limits.reserve.acceptance - used('acceptance')) },
      }
    }
    throw new Error('Unknown run ' + runId)
  }

  // ---------- Answers ----------

  async #answer(token: string, key: string, role: Profile['role'], make: (parked: Parked) => Result | RefusalReason): Promise<AnswerResult> {
    const parked = typeof token === 'string' ? this.#tokens.get(token) : undefined
    if (!parked) {
      const why = this.#dead.get(token) ?? 'unknown_token'
      const seat = [...this.#seats.values()].find(item => safeEqual(item.key, key))
      this.journal.add({ kind: 'late', reason: why, calls: 0, ...(seat ? { seat: seat.profile.id } : {}),
        ...this.#lateOf(token) })
      return { r: 'rejected', reason: why, text: LATE[why] ?? LATE['unknown_token']! }
    }
    if (!safeEqual(parked.seat.key, key)) return { r: 'rejected', reason: 'bad_key', text: REFUSALS.bad_key }
    if (parked.seat.profile.role !== role) return { r: 'rejected', reason: 'wrong_role', text: REFUSALS.wrong_role }
    const made = make(parked)
    if (typeof made === 'string') {
      this.journal.add({ ...this.#about(parked), kind: 'leak', reason: made, calls: 1, elapsedMs: Date.now() - parked.started })
      parked.resolve({ kind: 'blocked', reason: REFUSALS[made], cause: 'invalid' })
    } else {
      parked.resolve(made)
    }
    const flight = this.#inflight
    if (flight) await flight
    const step = this.journal.entries.findLast(item => item.kind === 'step' && item.runId === parked.packet.runId)
    const result: AnswerResult = { r: 'accepted', ...(step === undefined ? {} : { step: stepOf(step) }) }
    return typeof made === 'string' ? { r: 'rejected', reason: made, text: REFUSALS[made] } : result
  }

  #lateOf(token: string): Partial<Entry> {
    const offered = this.journal.entries.findLast(item => item.kind === 'offered' && item.token === token)
    return offered ? { goalId: offered.goalId!, runId: offered.runId!, token } : { token: token.slice(0, 64) }
  }

  // Decoys that must not come back: any author's of the goal for a reviewer, another project's for everyone.
  #leak(parked: Parked, text: string): RefusalReason | undefined {
    if (this.#projectCanary !== undefined && text.includes(this.#projectCanary)) return 'decoy_project'
    if (parked.packet.role === 'reviewer' && this.#canaries(parked.packet.goalId).some(item => text.includes(item))) return 'decoy_memory'
    return undefined
  }

  #canaries(goalId: string): string[] {
    return this.journal.entries.filter(item => item.goalId === goalId && item.canary !== undefined).map(item => item.canary!)
  }

  // What authors of the goal said about their work, which a blind reviewer must not get.
  #authorSaid(goalId: string): string[] {
    return [...this.#canaries(goalId), ...this.journal.entries.filter(item => item.goalId === goalId && item.kind === 'submitted')
      .flatMap(item => item.evidence ?? []).filter(line => line.trim().length >= 8)]
  }

  // Files an answer cites, so that a decoy copied into them is found too. Inside the workspace only.
  #cited(evidence: readonly string[]): string[] {
    const texts: string[] = []
    for (const item of evidence) {
      const path = (item.trim().split(/\s+/)[0] ?? '').split('#')[0]!
      const full = resolve(this.#workspace, path)
      if (!path || !inside(this.#workspace, full) || !existsSync(full)) continue
      try {
        texts.push(readFileSync(full).subarray(0, SCAN_BYTES).toString('utf8'))
      } catch { /* a folder or unreadable: the engine judges the evidence */ }
    }
    return texts
  }

  #about({ seat, packet }: Parked): Partial<Entry> & { seat: string } {
    return { seat: seat.profile.id, goalId: packet.goalId, runId: packet.runId, intentId: packet.intentId, token: packet.token }
  }

  #auth(seatId: string, key: string): Seat | Extract<PullResult, { r: 'refused' }> {
    const seat = typeof seatId === 'string' ? this.#seats.get(seatId) : undefined
    if (!seat) return { r: 'refused', reason: 'unknown_seat', text: REFUSALS.unknown_seat }
    if (!safeEqual(seat.key, key)) return { r: 'refused', reason: 'bad_key', text: REFUSALS.bad_key }
    return seat
  }

  #refuse(seat: Seat, reason: RefusalReason, more: Partial<Entry> = {}): PullResult {
    this.journal.add({ kind: 'refused', seat: seat.profile.id, reason, calls: 0, ...more })
    return { r: 'refused', reason, text: REFUSALS[reason] }
  }

  #read(): Ledger {
    if (!this.#reader) throw new Error('Not attached')
    return this.#reader
  }
}

const LATE: Readonly<Record<string, string>> = {
  answered: '这次交接已经答复过，重复的答复不登记', revoked: '这项工作已被撤回，迟到的结果不登记',
  lost: '这次交接已超时，按失联处理，迟到的结果不登记，等用户核对', engine_stopped: '引擎已停止，这次交接作废，重启后要先核对',
  unknown_token: '没有这次交接，可能来自重启之前，结果不登记',
}

export interface Trace {
  readonly goalId: string
  readonly version: number
  readonly goalRevision: number
  readonly policyVersion: string
  readonly status: string
  readonly candidate: string | null
  readonly events: readonly string[]
  readonly runs: readonly {
    readonly run: number, readonly executor: string, readonly principal: string, readonly purpose: string, readonly status: string
    readonly applied?: string, readonly input: string, readonly reason?: string, readonly retryOf?: number
  }[]
  readonly entries: readonly Entry[]
  readonly calls: { readonly client: number, readonly unknown: number, readonly refused: number, readonly late: number, readonly checks: number }
}

function stepOf(entry: Entry): { readonly status: string, readonly reason?: string } {
  return { status: entry.step ?? 'unknown', ...(entry.reason === undefined ? {} : { reason: entry.reason }) }
}

// ---------- Starting ----------

export interface Opened {
  readonly handoff: Handoff
  readonly runtime: Runtime
  readonly keys: Readonly<Record<string, string>>
  close(): Promise<void>
}

// The engine with its client seats, without a page. The seats join the executors and the principals of the project.
export async function openHandoff(config: HandoffConfig): Promise<Opened> {
  const handoff = new Handoff(config)
  const options = runtimeOptions(config, handoff)
  const runtime = await Runtime.start(options)
  let reader: { ledger: Ledger, database: Database } | undefined
  try {
    await config.prepare?.(runtime)
    reader = openReader(options)
    handoff.attach(runtime, reader.ledger)
  } catch (error) {
    reader?.database.close()
    await runtime.close()
    throw error
  }
  const opened = reader
  return { handoff, runtime, keys: keysOf(config, handoff), close: async () => { await runtime.close(); opened.database.close() } }
}

export interface HandoffHost extends Host {
  readonly handoff: Handoff
  // Where clients pull and answer. The page and `npm run discuss -- --connect` use url.
  readonly handoffUrl: string
  readonly keys: Readonly<Record<string, string>>
}

// The B13 project host with the same engine, plus a loopback address for the clients.
export async function startHandoffHost(config: HandoffConfig, port = 0): Promise<HandoffHost> {
  const handoff = new Handoff(config)
  const options = runtimeOptions(config, handoff)
  const host = await startProjectHost({
    runtime: options, user: config.user, ...(config.launcher ? { launcher: config.launcher } : {}), ...(config.prepare ? { prepare: config.prepare } : {}),
  })
  let reader: { ledger: Ledger, database: Database } | undefined
  let server: Server | undefined
  try {
    reader = openReader(options)
    handoff.attach(host.runtime!, reader.ledger)
    server = serveHandoff(handoff)
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
  } catch (error) {
    server?.close()
    reader?.database.close()
    await host.close()
    throw error
  }
  const opened = { server, reader }
  let closing: Promise<void> | undefined
  return {
    ...host, handoff, keys: keysOf(config, handoff), handoffUrl: 'http://127.0.0.1:' + (opened.server.address() as AddressInfo).port,
    close: () => closing ??= (async () => {
      opened.server.closeAllConnections()
      opened.server.close()
      await host.close()
      opened.reader.database.close()
    })(),
  }
}

function keysOf(config: HandoffConfig, handoff: Handoff): Record<string, string> {
  return Object.fromEntries(config.seats.map(seat => [seat.id, handoff.key(seat.id)]))
}

function runtimeOptions({ runtime, seats }: HandoffConfig, handoff: Handoff): RuntimeOptions {
  const project = runtime.project
  if (!project) throw new Error('A hand-over needs a project')
  const principals: Record<string, string> = { ...project.principals }
  for (const seat of seats) {
    if (Object.hasOwn(principals, seat.id) && principals[seat.id] !== seat.principal) throw new Error('Two principals for ' + seat.id)
    principals[seat.id] = seat.principal
  }
  return { ...runtime, executors: [...handoff.executors, ...runtime.executors], project: { ...project, principals, auto: false } }
}

// A second connection that only reads, through the ledger's own queries, so that independence and limits are
// judged the way the engine judges them. It is never asked to plan or to write.
function openReader(options: RuntimeOptions): { ledger: Ledger, database: Database } {
  const project = options.project!
  const database = openDatabase(join(options.stateDir, 'bridge.db'))
  try {
    const principal = (id: string) => project.principals[id]!
    const ledger = new Ledger(database, {
      workspace: options.workspace, policyVersion: project.policyVersion,
      registry: {
        users: project.users,
        executors: [
          ...options.executors.map(item => ({ id: item.id, principal: principal(item.id) })),
          ...(project.checkers ?? []).map(({ id, checks, detached }) => ({ id, principal: principal(id), checks, ...(detached === undefined ? {} : { detached }) })),
        ],
      },
      next: () => [],
    })
    return { ledger, database }
  } catch (error) {
    database.close()
    throw error
  }
}

// ---------- Over the loopback address ----------

export function serveHandoff(handoff: Handoff): Server {
  return createServer((request, response) => {
    route(handoff, request, response).catch((error: unknown) => {
      const known = error instanceof HttpError
      send(response, known ? error.code : 500, { error: known ? error.message : '本机服务出错' })
    })
  })
}

class HttpError extends Error {
  readonly code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}

async function route(handoff: Handoff, request: IncomingMessage, response: ServerResponse): Promise<void> {
  // Any website can reach a local port; a rebound domain still sends its own Host.
  const host = request.headers.host ?? ''
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) throw new HttpError(403, '只能从本机访问')
  const path = (request.url ?? '/').split('?')[0]!
  const action = /^\/api\/handoff\/(pull|ask|submit|review|trace)$/.exec(path)?.[1]
  if (!action || request.method !== 'PUT') throw new HttpError(404, '没有这个入口')
  if (request.headers.origin !== 'http://' + host) throw new HttpError(403, '只接受本机客户端的请求')
  let value: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(await body(request))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error()
    value = parsed as Record<string, unknown>
  } catch (error) {
    throw error instanceof HttpError ? error : new HttpError(400, '请求格式不对')
  }
  const text = (name: string) => {
    const item = value[name]
    if (typeof item !== 'string' || item.length === 0 || item.length > 2000) throw new HttpError(400, '缺少 ' + name)
    return item
  }
  const texts = (name: string) => {
    const item = value[name]
    if (!Array.isArray(item) || item.length > 50 || !item.every(entry => typeof entry === 'string' && entry.length <= 2000)) throw new HttpError(400, '缺少 ' + name)
    return item as string[]
  }
  const key = text('key')
  switch (action) {
    case 'pull': return send(response, 200, await handoff.pull(text('seat'), key, text('identity')))
    case 'ask': {
      const asks = value['asks']
      if (!Array.isArray(asks)) throw new HttpError(400, '缺少 asks')
      return send(response, 200, await handoff.ask(text('token'), key, asks as Asked[], typeof value['reason'] === 'string' ? value['reason'] : undefined))
    }
    case 'submit': return send(response, 200, await handoff.submit(text('token'), key, texts('evidence'), value['usage']))
    case 'review': {
      const verdict = value['verdict']
      if (verdict !== 'pass' && verdict !== 'revise' && verdict !== 'dispute') throw new HttpError(400, '结论只能是 pass、revise 或 dispute')
      return send(response, 200, await handoff.review(text('token'), key, verdict, texts('evidence'), value['usage']))
    }
    default: {
      // Only a seat may read the trace, and it reads the journal and the ledger, nothing else.
      if (!handoff.executors.some(item => safeEqual(handoff.key(item.id), key))) throw new HttpError(403, REFUSALS.bad_key)
      return send(response, 200, handoff.trace(text('goal')))
    }
  }
}

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > BODY_BYTES) throw new HttpError(413, '内容过长')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function send(response: ServerResponse, code: number, value: unknown): void {
  response.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  response.end(JSON.stringify(value))
}

// ---------- Small things ----------

function listed({ text, ...rest }: Material): Listed {
  return { ...rest, size: text.length }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function digestOf(value: unknown): string {
  return 'sha256:' + sha256(JSON.stringify(value))
}

function safeEqual(a: string, b: unknown): boolean {
  if (typeof b !== 'string') return false
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path))
}
