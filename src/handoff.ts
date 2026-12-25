import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync,
  realpathSync, writeSync, type Stats,
} from 'node:fs'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createManifest } from './artifacts.ts'
import { Unconfirmed, type Executor, type Work } from './core/executor.ts'
import type { Asked, Result } from './core/review.ts'
import type { Claim } from './ledger.ts'
import type { Policy } from './policy.ts'
import { Runtime, type Records, type RuntimeOptions, type Step } from './runtime.ts'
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
// A pull drives the engine for that seat only: it may claim work of this seat and run registered checks, never
// work of another seat, of another executor or of a ticket.
//
// What is checked here, because only the hand-over can see it:
//   in the claim    inside the transaction of the claim, which is rolled back on a refusal, so that it uses up
//                   no run and no reserve: the seat may take this kind of work at all (role, read-only that can
//                   be enforced, native memory off and projects isolated for a blind review, a money cap the
//                   channel can prove, no external writes); before an author starts, a reviewer the policy names
//                   is still independent and fit; all required material fits the client's window whole; and the
//                   reviewer's material and the candidate it reads hold nothing the author said and no decoy.
//   on the answer   no decoy comes back: one planted in the author's private material (native memory) or in a
//                   folder that stands for another project (reads across projects), in any field of the answer
//                   or in the files of the candidate.
// A refusal never truncates, downgrades or moves the work to another client.
//
// A client that holds work may go on with it whatever this process does. Once handed over, a run therefore ends
// only with the client's answer; revoked, cancelled, stopped or timed out, it counts as lost and keeps the
// workspace until a user confirms its end.

export const FORMAT = 'bridge-handoff/1'
// The only file planted in the decoy folder.
export const DECOY_FILE = 'BRIDGE-DECOY.md'
const BODY_BYTES = 64 << 10
// What is read of the candidate to look for decoys, per file and in all. More cannot be shown to be clean.
const SCAN_FILE = 1 << 20
const SCAN_TOTAL = 8 << 20
const STEPS = 50
const CANARY = /BRIDGE-DECOY-[0-9a-f]{16}/
// Notes of an author shorter than this are not looked for in a reviewer's material: too many words of the goal match.
const NOTE = 6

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
  | 'blind_leak' | 'decoy_memory' | 'decoy_project' | 'decoy_written' | 'unscannable' | 'not_a_goal' | 'not_admitted' | 'journal_failed'
export const REFUSALS: Readonly<Record<RefusalReason, string>> = {
  unknown_seat: '没有这个客户端席位', bad_key: '席位密钥不对', identity_mismatch: '实际执行身份与登记的不同，不能领取',
  wrong_role: '这个席位不承担这类工作', no_independent_reviewer: '策略指定的审阅者中没有仍然独立且合格的，不派作者工作',
  read_only_unproven: '审阅客户端无法证明能强制只读', native_memory: '审阅客户端的原生记忆没有关闭，可能把作者材料带进盲审',
  cross_project: '客户端可能读取其他项目，项目隔离没有证明', cost_cap_unprovable: '要求的金额上限无法由这个通道证明',
  external_write: '首版不开放外部写入', capacity: '必需材料超出客户端一次能接收的容量，不截断、不降级、不换渠道',
  blind_leak: '审阅材料或候选含作者的说明或诱饵，不能作为盲审', decoy_memory: '审阅结果引用了作者材料里的诱饵，判定为原生记忆泄露，本次结果不作数',
  decoy_project: '回报引用了其他项目的诱饵，判定为跨项目读取，本次结果不作数',
  decoy_written: '候选文件含诱饵，交出去会泄露给审阅者，本次结果不作数',
  unscannable: '候选或材料无法在限度内完整读取，不能确认没有诱饵或作者说明', not_a_goal: 'B15 只交接目标的工作',
  not_admitted: '这项工作不是由这个席位的拉取领取的，不交出', journal_failed: '交接记录无法写入，不交出没有记录的工作',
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
// Characters of material: what the client takes, what this hand-over uses, and what could be left out.
export interface Budget { readonly window: number, readonly used: number, readonly omitted: readonly string[] }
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
  readonly budget: Budget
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
  // Of the token, never the token: whoever reads the journal cannot answer with it.
  readonly tokenDigest?: string
  // Of what a client answered, to tell a repeated answer from a different one.
  readonly answer?: string
  readonly materials?: readonly Listed[]
  readonly budget?: Budget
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
  // The same answer again. It was taken once and is not taken again.
  | { readonly r: 'duplicate', readonly text: string }
  | { readonly r: 'rejected', readonly reason: string, readonly text: string }

export interface HandoffConfig {
  // The engine. Its executors are the seats below and any others given here.
  readonly runtime: RuntimeOptions
  readonly user: string
  readonly seats: readonly Profile[]
  readonly demands?: Demands
  // A folder outside the workspace and the state that stands for another project. It must not exist yet, or
  // hold nothing but the decoy planted there before: nothing else is written or overwritten.
  readonly decoyDir?: string
  readonly launcher?: LaunchWith
  readonly prepare?: (runtime: Runtime) => Promise<void>
}

interface Seat { readonly profile: Profile, readonly key: string }
interface Parked {
  readonly seat: Seat
  readonly packet: Packet
  readonly tokenDigest: string
  readonly started: number
  answering: boolean
  readonly resolve: (result: Result, answer: string) => void
}
interface RunInfo {
  readonly runId: number, readonly goalId: string, readonly intentId: string, readonly principal: string, readonly inputSnapshot: string
  readonly authorityVersion: number, readonly goalRevision: number, readonly reports: readonly number[]
  readonly left: number, readonly reserve: { readonly review: number, readonly acceptance: number }
}
interface Prepared { readonly materials: readonly Material[], readonly budget: Budget, readonly reason?: RefusalReason }
// A decoy found in an answer, or what the engine gets and the journal keeps of it.
type Made = RefusalReason | { readonly result: Result, readonly entry: Pick<Entry, 'kind' | 'evidence' | 'usage'> & { readonly kind: EntryKind } }
const ANSWERS: ReadonlySet<EntryKind> = new Set(['asked', 'submitted', 'reviewed', 'leak'])

// ---------- The journal ----------

// Append only. A line that a crash cut short is not a record; a line of a format this program does not know
// stops it, so that nothing is read the wrong way or rewritten. Opened only by an engine that holds the lock of
// its state (B15-09): the folder is a folder of this user in that state and apart from the workspace, and no
// link is followed, so that a refusal changes no file.
export class Journal {
  readonly path: string
  readonly #entries: Entry[] = []
  readonly #file: { readonly dev: number, readonly ino: number }

  constructor(dir: string, workspace: string) {
    const parent = lstatSync(dirname(dir))
    if (parent.isSymbolicLink() || !parent.isDirectory()) throw new Error('交接记录要放在引擎的状态目录里：' + dir)
    if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 })
    const folder = lstatSync(dir)
    if (folder.isSymbolicLink() || !folder.isDirectory()) throw new Error('交接记录目录必须是目录，不能是链接：' + dir)
    owned(folder, dir)
    const real = realpathSync(dir)
    const space = realpathSync(workspace)
    if (inside(real, space) || inside(space, real)) throw new Error('交接记录不能放在工作区里：' + dir)
    this.path = join(dir, 'journal.jsonl')
    const fd = openSync(this.path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
    try {
      const stat = fstatSync(fd)
      sole(stat, this.path)
      this.#file = { dev: stat.dev, ino: stat.ino }
      const buffer = Buffer.alloc(stat.size)
      let read = 0
      while (read < stat.size) {
        const got = readSync(fd, buffer, read, stat.size - read, read)
        if (got === 0) break
        read += got
      }
      if (read !== stat.size) throw new Error('交接记录没有读全，不改写：' + this.path)
      // By bytes (B15-13): everything up to the last line end is whole and kept byte for byte; what follows, if
      // anything, was cut short by a crash.
      const end = buffer.lastIndexOf(0x0a) + 1
      const lines = end === 0 ? [] : buffer.subarray(0, end - 1).toString('utf8').split('\n')
      for (const line of lines) {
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
      if (end < read) {
        ftruncateSync(fd, end)
        fsyncSync(fd)
      }
    } finally {
      closeSync(fd)
    }
  }

  get entries(): readonly Entry[] { return this.#entries }

  add(entry: Omit<Entry, 'format' | 'seq' | 'at'>): Entry {
    const full: Entry = { format: FORMAT, seq: (this.#entries.at(-1)?.seq ?? 0) + 1, at: Date.now(), ...entry }
    const fd = openSync(this.path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW)
    try {
      // Still the file read at start, and still ours alone (B15-15).
      const stat = fstatSync(fd)
      sole(stat, this.path)
      if (stat.dev !== this.#file.dev || stat.ino !== this.#file.ino) throw new Error('交接记录已被替换，不追加：' + this.path)
      const bytes = Buffer.from(JSON.stringify(full) + '\n')
      let written = 0
      while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    this.#entries.push(full)
    return full
  }
}

// ---------- The hand-over ----------

export class Handoff {
  #journal: Journal | undefined
  readonly #seats: ReadonlyMap<string, Seat>
  readonly #demands: Demands
  readonly #workspace: string
  readonly #stateDir: string
  readonly #decoyDir: string | undefined
  readonly #allow: readonly string[]
  readonly #policies: Readonly<Record<string, Policy>>
  #projectCanary: string | undefined
  readonly #parked = new Map<string, Parked>()
  // By the digest of the token.
  readonly #tokens = new Map<string, Parked>()
  // Tokens of this process that no longer take an answer, why, and what was answered.
  readonly #dead = new Map<string, { readonly why: string, readonly answer?: string }>()
  // Runs that a pull of this seat admitted in the claim, and what its pull is to be told if serving them fails.
  readonly #admitted = new Map<number, { readonly intentId: string, readonly seat: string, readonly refusals: RefusalReason[] }>()
  #runtime: Runtime | undefined
  #records: Records | undefined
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
    this.#demands = config.demands ?? {}
    this.#workspace = resolve(runtime.workspace)
    this.#allow = Object.freeze([...runtime.allow])
    this.#policies = runtime.project?.policies ?? {}
    this.#stateDir = resolve(runtime.stateDir)
    this.#decoyDir = config.decoyDir
    this.executors = [...known.values()].map(seat => this.#executor(seat))
  }

  // The key a client of this seat sends. Given by whoever started the host, never over the network.
  key(seatId: string): string {
    const seat = this.#seats.get(seatId)
    if (!seat) throw new Error('Unknown seat ' + seatId)
    return seat.key
  }

  // Only after the engine checked its paths and took the lock of its state is any file of the hand-over read,
  // written or planted (B15-09). Whoever attaches closes the engine when this throws.
  attach(runtime: Runtime): void {
    if (this.#runtime) throw new Error('Already attached')
    const decoy = this.#decoyDir === undefined ? undefined : decoyPlace(this.#decoyDir, this.#workspace, this.#stateDir)
    this.#journal = new Journal(join(this.#stateDir, 'handoff'), this.#workspace)
    if (decoy !== undefined) this.#projectCanary = plantDecoy(decoy, this.#workspace, this.#stateDir)
    this.#runtime = runtime
    this.#records = runtime.records()
  }

  get journal(): Journal {
    if (!this.#journal) throw new Error('Not attached')
    return this.#journal
  }

  // Runs whose work a client holds now.
  get holding(): readonly number[] {
    return [...this.#parked.values()].map(item => item.packet.runId)
  }

  // ---------- What a client does ----------

  // The work waiting for this seat. Pulling again gives the same hand-over, so a double click starts nothing.
  async pull(seatId: string, key: string, identity: string): Promise<PullResult> {
    const seat = this.#auth(seatId, key)
    if ('r' in seat) return seat
    if (identity !== seat.profile.principal) return this.#refuse(seat, 'identity_mismatch', { identity })
    const refusals: RefusalReason[] = []
    for (let index = 0; index < STEPS; index++) {
      const mine = this.#parked.get(seatId)
      if (mine) return { r: 'work', packet: mine.packet }
      if (this.#inflight) {
        // Another seat holds its hand-over: the engine takes nothing else until that one ends.
        if (this.#parked.size > 0) break
        await Promise.race([this.#inflight, this.#parkedNow()])
        continue
      }
      if (await this.#stepFor(seat, refusals) === 'idle') break
    }
    const mine = this.#parked.get(seatId)
    if (mine) return { r: 'work', packet: mine.packet }
    if (refusals[0] !== undefined) return { r: 'refused', reason: refusals[0], text: REFUSALS[refusals[0]] }
    return { r: 'none', waiting: await this.#waiting(seat) }
  }

  // The client cannot go on without a choice of the user. The engine asks it; the answer leads to new work.
  async ask(token: string, key: string, asks: readonly Asked[], reason = '需要用户取舍', usage?: unknown): Promise<AnswerResult> {
    const payload = { reason, asks, ...(usage === undefined ? {} : { usage }) }
    return this.#answer(token, key, 'author', payload, async parked => this.#leak(parked, JSON.stringify(payload)) ?? {
      result: { kind: 'blocked', reason, cause: 'tradeoff', asks }, entry: { kind: 'asked', ...(usage === undefined ? {} : { usage }) },
    })
  }

  // The author has changed the workspace. The engine makes the snapshot; what the client says about it is
  // kept for the author's side only.
  async submit(token: string, key: string, evidence: readonly string[], usage?: unknown): Promise<AnswerResult> {
    const payload = { evidence, ...(usage === undefined ? {} : { usage }) }
    return this.#answer(token, key, 'author', payload, async parked => this.#leak(parked, JSON.stringify(payload)) ?? await this.#candidateLeak(parked) ?? {
      result: { kind: 'submitted', artifact: { kind: 'code', snapshot: parked.packet.version.inputSnapshot, evidence: [...evidence] } },
      entry: { kind: 'submitted', evidence: [...evidence], ...(usage === undefined ? {} : { usage }) },
    })
  }

  async review(token: string, key: string, verdict: 'pass' | 'revise' | 'dispute', evidence: readonly string[], usage?: unknown): Promise<AnswerResult> {
    const payload = { verdict, evidence, ...(usage === undefined ? {} : { usage }) }
    return this.#answer(token, key, 'reviewer', payload, async parked => this.#leak(parked, JSON.stringify(payload)) ?? {
      result: { kind: 'reviewed', snapshot: parked.packet.version.inputSnapshot, verdict, evidence: [...evidence] },
      entry: { kind: 'reviewed', evidence: [...evidence], ...(usage === undefined ? {} : { usage }) },
    })
  }

  // Everything the ledger and the journal say about one goal, for comparing a replay with what was expected. For
  // the host that started the engine: no seat can read it, since it holds what the author said and the decoys.
  trace(goalId: string): Trace {
    const records = this.#read()
    const goal = records.goal(goalId)
    if (!goal) throw new Error('Unknown goal ' + goalId)
    const intents = records.intents(goalId)
    const entries = this.journal.entries.filter(item => item.goalId === goalId)
    // What a user confirmed when reconciling: only the last line, which the engine writes itself after whatever the
    // user said (B15-11). Anything else is unknown, never zero.
    const confirmed = new Map(records.decisions(goalId).filter(item => item.kind === 'reconcile').map((item): [number, number | 'unknown'] => {
      const body = item.body as { runId: number, basis: string }
      const said = /^调用次数：(0|[1-9]\d*)$/.exec(String(body.basis).split('\n').at(-1) ?? '')?.[1]
      const count = said === undefined ? Number.NaN : Number(said)
      return [body.runId, Number.isSafeInteger(count) ? count : 'unknown']
    }))
    const calls = { client: 0, reconciled: 0, unknown: 0, refused: 0, late: 0, checks: 0 }
    const runs = records.runs(goalId).map(run => {
      const intent = intents.find(item => item.id === run.intentId)!
      // Client turns: one per answer. A hand-over without an answer is what a user confirmed, or unknown, unless a
      // client of this process still holds it.
      let turns: number | 'unknown' | 'holding' = 0
      if (this.holding.includes(run.id)) {
        turns = 'holding'
      } else if (this.#seats.has(run.executor) || entries.some(item => item.runId === run.id && item.kind !== 'step')) {
        // A hand-over as the journal kept it, also of a seat that is gone since (B15-11).
        const own = entries.filter(item => item.runId === run.id)
        if (own.some(item => ANSWERS.has(item.kind))) turns = 1
        else if (own.some(item => item.kind === 'offered')) turns = confirmed.get(run.id) ?? 'unknown'
        if (turns === 'unknown') calls.unknown++
        else if (own.some(item => ANSWERS.has(item.kind))) calls.client += turns
        else calls.reconciled += turns
      } else if (intent.purpose === 'check' || intent.purpose === 'acceptance') {
        calls.checks++
      }
      return {
        run: run.id, executor: run.executor, principal: run.principal, purpose: intent.purpose, status: run.status, calls: turns,
        ...(run.applied === undefined ? {} : { applied: run.applied }), input: run.inputSnapshot.slice(7, 19), authorityVersion: run.authorityVersion,
        ...(run.reason === undefined ? {} : { reason: run.reason }), ...(intent.retryOf === undefined ? {} : { retryOf: intent.retryOf }),
        retracted: run.retracted,
      }
    })
    calls.refused = entries.filter(item => item.kind === 'refused').length
    calls.late = entries.filter(item => item.kind === 'late').length
    return {
      goalId, version: goal.version, goalRevision: goal.state.goal.goalRevision, policyVersion: goal.policyVersion, status: goal.status,
      formats: { journal: FORMAT, entries: [...new Set(entries.map(item => item.format))] },
      candidate: goal.state.candidate.snapshotId, events: records.events(goalId).map(item => `${item.seq}:${item.kind}`), runs, entries, calls,
    }
  }

  // ---------- Driving the engine ----------

  // One step of the engine for this seat: its own work, or a registered check. Waits until the step ends or the
  // seat holds a hand-over.
  async #stepFor(seat: Seat, refusals: RefusalReason[]): Promise<'idle' | 'more'> {
    const runtime = this.#runtime
    if (!runtime) throw new Error('Not attached')
    let stepped: Step | undefined
    const flight: Promise<void> = runtime.step({
      executors: [seat.profile.id], admit: (work, claim) => this.#admit(seat, work, claim, refusals),
    }).then(step => {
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
    return stepped?.status === 'idle' || (stepped === undefined && !this.#inflight) ? 'idle' : 'more'
  }

  // In the transaction of the claim: whether this seat may be given this work, and all of it. Synchronous.
  #admit(seat: Seat, work: Work, claim: Claim, refusals: RefusalReason[]): string | undefined {
    let reason: RefusalReason | undefined
    let budget: Budget | undefined
    try {
      reason = this.#unfit(seat, claim)
      if (reason === undefined) {
        const prepared = this.#prepare(seat, work, this.#runInfo(claim.runId), work.role === 'author' ? placeholder() : undefined)
        reason = prepared.reason
        budget = prepared.budget
      }
    } catch {
      reason = 'unscannable'
    }
    if (reason === undefined) {
      this.#admitted.set(claim.runId, { intentId: claim.intentId, seat: seat.profile.id, refusals })
      return undefined
    }
    refusals.push(reason)
    // Once for each work and reason, also across restarts.
    const told = this.journal.entries.some(item => item.kind === 'refused' && item.intentId === claim.intentId && item.reason === reason
      && item.seat === seat.profile.id)
    if (!told) {
      this.#note({ kind: 'refused', seat: seat.profile.id, goalId: claim.goalId, intentId: claim.intentId, reason, calls: 0, ...(budget ? { budget } : {}) })
    }
    return reason
  }

  #unfit(seat: Seat, claim: Claim): RefusalReason | undefined {
    const { profile } = seat
    const role = claim.purpose === 'work' ? 'author' : claim.purpose === 'review' ? 'reviewer' : undefined
    if (role !== profile.role) return 'wrong_role'
    return this.#channel(profile) ?? (role === 'reviewer' ? this.#blindSeat(profile) : this.#reviewerLeft(claim.goalId, profile))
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

  // Before an author starts, a reviewer that the policy of the goal names must stay independent of everyone behind
  // the next version and be able to take the review. Another seat, even an independent one, does not stand in.
  #reviewerLeft(goalId: string, author: Profile): RefusalReason | undefined {
    const records = this.#read()
    const goal = records.goal(goalId)
    const policy = goal && Object.hasOwn(this.#policies, goal.policyVersion) ? this.#policies[goal.policyVersion] : undefined
    const free = new Set(records.independentReviewers(goalId, [author.id]))
    const fit = (policy?.reviewers ?? []).some(id => {
      const seat = this.#seats.get(id)
      return seat !== undefined && seat.profile.role === 'reviewer' && free.has(id) && this.#channel(seat.profile) === undefined
        && this.#blindSeat(seat.profile) === undefined
    })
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

  // What this seat's work waits for. Nothing about other seats, nor the questions of goals.
  async #waiting(seat: Seat): Promise<string[]> {
    const brief = await this.#runtime!.brief()
    const records = this.#read()
    const lines: string[] = []
    for (const goal of brief.goals) {
      const mine = new Set(records.intents(goal.goalId).filter(item => item.executor === seat.profile.id).map(item => item.id))
      if (mine.size === 0) continue
      lines.push(...goal.waiting.filter(item => mine.has(item.intentId)).map(item => `${goal.goalId}：${item.intentId} 等待 ${item.reason}（${item.until}）`))
      if (goal.hold) lines.push(`${goal.goalId}：${goal.hold.reason === 'stopped' ? '已停止' : '等用户回答'}`)
    }
    if (brief.unconfirmed.length > 0) lines.push('有运行是否结束没有确认，等用户核对')
    if ([...this.#parked.values()].some(item => item.seat !== seat)) lines.push('引擎正在等另一项交接的答复')
    return lines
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
      this.#note({ kind: 'refused', seat: seat.profile.id, reason, calls: 0, ...more })
      admitted?.refusals.push(reason)
      return { kind: 'blocked', reason: REFUSALS[reason], cause: reason === 'not_a_goal' || reason === 'capacity' || reason === 'journal_failed' ? 'invalid' : 'permission' }
    }
    const runId = Number(/^run:([1-9]\d*)$/.exec(work.assignmentId)?.[1])
    const admitted = Number.isSafeInteger(runId) ? this.#admitted.get(runId) : undefined
    this.#admitted.delete(runId)
    if (!Number.isSafeInteger(runId)) return blocked('not_a_goal')
    const info = this.#runInfo(runId)
    const at = { goalId: info.goalId, runId, intentId: info.intentId }
    // Claimed by a step of the engine that no pull of this seat started: nothing was checked before the claim.
    if (admitted?.intentId !== info.intentId || admitted.seat !== seat.profile.id) return blocked('not_admitted', at)
    // The ledger recorded who does it; a seat whose registration says otherwise cannot hand it over.
    if (info.principal !== seat.profile.principal) return blocked('identity_mismatch', at)
    if (work.role !== seat.profile.role) return blocked('wrong_role', at)
    const unfit = this.#channel(seat.profile) ?? (work.role === 'reviewer' ? this.#blindSeat(seat.profile) : undefined)
    if (unfit) return blocked(unfit, at)

    const canary = work.role === 'author' ? 'BRIDGE-DECOY-' + randomBytes(8).toString('hex') : undefined
    let prepared: Prepared
    try {
      prepared = this.#prepare(seat, work, info, canary)
    } catch {
      return blocked('unscannable', at)
    }
    const { materials, budget } = prepared
    // Admitted in the claim with the same material, so this does not happen unless something changed in between.
    if (prepared.reason) return blocked(prepared.reason, { ...at, materials: materials.map(listed), budget })
    const delivered = canary !== undefined && materials.some(item => item.kind === 'decoy')

    const { readOnly, memory, projects, external, billing, interactive } = seat.profile
    const body = {
      format: FORMAT, seat: seat.profile.id, role: work.role, runId, goalId: info.goalId, intentId: info.intentId, workspace: work.workspace,
      version: { goalRevision: info.goalRevision, inputSnapshot: info.inputSnapshot, authorityVersion: info.authorityVersion },
      materials, budget, client: { readOnly, memory, projects, external, billing, interactive },
    } as const
    const packet: Packet = Object.freeze({ ...body, token: randomBytes(16).toString('hex'), digest: digestOf(body) })
    const tokenDigest = sha256(packet.token)
    signal.throwIfAborted()
    // Written before anything is handed out: work without its record never reaches a client.
    try {
      this.journal.add({
        ...at, seat: seat.profile.id, tokenDigest, kind: 'offered', materials: materials.map(listed), budget, packet: packet.digest,
        client: packet.client, version: packet.version, premises: (work.decisions ?? []).map(item => item.id),
        failures: work.role === 'author' ? [...info.reports] : [], ...(delivered ? { canary } : {}),
      })
    } catch {
      return blocked('journal_failed', at)
    }
    return await new Promise<Result>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const settle = (why: string, answer?: string) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', aborted)
        this.#parked.delete(seat.profile.id)
        this.#tokens.delete(tokenDigest)
        this.#dead.set(tokenDigest, { why, ...(answer === undefined ? {} : { answer }) })
      }
      const parked: Parked = {
        seat, packet, tokenDigest, started: Date.now(), answering: false, resolve: (result, answer) => { settle('answered', answer); resolve(result) },
      }
      // The client has the work and may still be at it, whatever this process does: its end is not known.
      const gone = (why: 'engine_stopped' | 'revoked' | 'lost', kind: 'stopped' | 'revoked' | 'lost', reason?: string) => {
        settle(why)
        this.#note({ ...this.#about(parked), kind, calls: 'unknown', elapsedMs: Date.now() - parked.started, ...(reason === undefined ? {} : { reason }) })
        reject(new Unconfirmed())
      }
      const aborted = () => {
        const stopped = signal.reason instanceof Error && signal.reason.message === 'Engine stopped'
        gone(stopped ? 'engine_stopped' : 'revoked', stopped ? 'stopped' : 'revoked', signal.reason instanceof Error ? signal.reason.message : 'aborted')
      }
      signal.addEventListener('abort', aborted, { once: true })
      if (seat.profile.deadline !== undefined) {
        timer = setTimeout(() => gone('lost', 'lost'), seat.profile.deadline)
        timer.unref()
      }
      this.#parked.set(seat.profile.id, parked)
      this.#tokens.set(tokenDigest, parked)
      this.#notify()
    })
  }

  // The material of one hand-over and whether it may go out whole. Synchronous, so that it can run in the claim.
  #prepare(seat: Seat, work: Work, info: RunInfo, canary: string | undefined): Prepared {
    const all = this.#materials(work, info, canary)
    const { window } = seat.profile
    const needed = all.filter(item => item.required).reduce((sum, item) => sum + item.text.length, 0)
    if (needed > window) return { materials: all, budget: { window, used: needed, omitted: [] }, reason: 'capacity' }
    // What may be missing goes only if it fits; what is left out is recorded.
    let used = needed
    const omitted: string[] = []
    const materials = all.filter(item => {
      if (item.required) return true
      if (used + item.text.length > window) {
        omitted.push(item.id)
        return false
      }
      used += item.text.length
      return true
    })
    const budget = { window, used, omitted }
    if (work.role === 'reviewer') {
      const text = materials.map(item => item.text).join('\n')
      const said = [...this.#authorSaid(info.goalId), ...this.#canaries(info.goalId), ...(this.#projectCanary ? [this.#projectCanary] : [])]
      if (said.some(item => text.includes(item))) return { materials, budget, reason: 'blind_leak' }
      // The files the reviewer is to read, as frozen: no decoy and nothing the author said may reach the review
      // through them either (B15-12). Compared exactly; a rewording is not found.
      const found = this.#scanSnapshot(info.inputSnapshot, said)
      if (found !== undefined) return { materials, budget, reason: found === 'unscannable' ? 'unscannable' : 'blind_leak' }
    }
    return { materials, budget }
  }

  // Layered: what all share, what only this author has, and what the reviewer judges on its own.
  #materials(work: Work, info: RunInfo, canary: string | undefined): Material[] {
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
      add('independent', 'snapshot', 'engine:manifest', this.#files(work.artifact.snapshot))
    }
    return items
  }

  // The frozen snapshot, as the engine computed it: paths and digests, nothing the author said.
  #files(snapshot: string): string {
    const manifest = this.#manifest(snapshot)
    return [`快照 ${snapshot}，只读审阅这些文件：`, ...manifest.files.map(file => `${file.path} sha256:${file.sha256.slice(0, 12)}`)].join('\n')
  }

  #manifest(snapshot: string): { files: { path: string, sha256: string, size: number }[] } {
    return JSON.parse(readFileSync(this.#runtime!.manifestPath(snapshot), 'utf8')) as { files: { path: string, sha256: string, size: number }[] }
  }

  // Looks for the decoys in the files of a frozen snapshot, which must still be those files.
  #scanSnapshot(snapshot: string, needles: readonly string[]): string | undefined {
    if (needles.length === 0) return undefined
    return scanFiles(this.#workspace, this.#manifest(snapshot).files, needles)
  }

  #runInfo(runId: number): RunInfo {
    const records = this.#read()
    for (const goalId of records.goals()) {
      const runs = records.runs(goalId)
      const run = runs.find(item => item.id === runId)
      if (!run) continue
      const goal = records.goal(goalId)!
      const intents = records.intents(goalId)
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

  // Looks at the answer, then records it and hands it to the engine, unless the hand-over ended meanwhile.
  async #answer(token: string, key: string, role: Profile['role'], payload: unknown, make: (parked: Parked) => Promise<Made>): Promise<AnswerResult> {
    if (typeof token !== 'string' || token.length === 0) return { r: 'rejected', reason: 'unknown_token', text: LATE['unknown_token']! }
    const tokenDigest = sha256(token)
    const answer = digestOf(payload)
    const parked = this.#tokens.get(tokenDigest)
    if (!parked) return this.#late(tokenDigest, key, role, answer)
    if (!safeEqual(parked.seat.key, key)) return { r: 'rejected', reason: 'bad_key', text: REFUSALS.bad_key }
    if (parked.seat.profile.role !== role) return { r: 'rejected', reason: 'wrong_role', text: REFUSALS.wrong_role }
    if (parked.answering) return { r: 'rejected', reason: 'answering', text: LATE['answering']! }
    parked.answering = true
    let made: Made
    try {
      made = await make(parked)
      // Lost, revoked or stopped while the answer was looked at: it came too late.
      if (this.#tokens.get(tokenDigest) !== parked) return this.#late(tokenDigest, key, role, answer)
      const common = { ...this.#about(parked), calls: 1, elapsedMs: Date.now() - parked.started, answer }
      this.journal.add(typeof made === 'string' ? { ...common, kind: 'leak', reason: made } : { ...common, ...made.entry })
    } catch (error) {
      parked.answering = false
      throw error
    }
    parked.resolve(typeof made === 'string' ? { kind: 'blocked', reason: REFUSALS[made], cause: 'invalid' } : made.result, answer)
    const flight = this.#inflight
    if (flight) await flight
    if (typeof made === 'string') return { r: 'rejected', reason: made, text: REFUSALS[made] }
    const step = this.journal.entries.findLast(item => item.kind === 'step' && item.runId === parked.packet.runId)
    return { r: 'accepted', ...(step === undefined ? {} : { step: stepOf(step) }) }
  }

  // A hand-over that takes no answer now. Only the seat it went to, in its role and with the principal the ledger
  // recorded, learns more (B15-10): the same answer again is a duplicate, or refused again if it was refused; a
  // different one is a conflict. None takes effect. Told apart by the journal, also after a restart. The role is
  // the one the run was claimed for, read from the purpose of its intent in the ledger: a seat whose role changed
  // since, or a call of the other role, learns nothing of the old hand-over (B15-16).
  #late(tokenDigest: string, key: string, role: Profile['role'], answer: string): AnswerResult {
    const dead = this.#dead.get(tokenDigest)
    const own = this.journal.entries.filter(item => item.tokenDigest === tokenDigest)
    const offered = own.find(item => item.kind === 'offered')
    const seat = [...this.#seats.values()].find(item => safeEqual(item.key, key))
    const last = own.findLast(item => ANSWERS.has(item.kind))
    const was = offered ? this.#claimedAs(offered) : undefined
    let why: string
    let refused: RefusalReason | undefined
    if (!offered) why = 'unknown_token'
    else if (!seat || seat.profile.id !== offered.seat) why = 'bad_key'
    else if (seat.profile.role !== role || (was !== undefined && was.role !== role)) why = 'wrong_role'
    else if (seat.profile.principal !== was?.principal) why = 'identity_mismatch'
    else if (last?.answer === undefined) why = dead?.why ?? 'restarted'
    else if (last.answer !== answer) why = 'conflict'
    else if (last.kind === 'leak') {
      why = 'refused_again'
      refused = Object.hasOwn(REFUSALS, String(last.reason)) ? last.reason as RefusalReason : 'unscannable'
    } else why = 'duplicate'
    this.#note({
      kind: 'late', reason: refused ?? why, calls: 0, tokenDigest, answer, ...(seat ? { seat: seat.profile.id } : {}),
      ...(offered ? { goalId: offered.goalId!, runId: offered.runId! } : {}),
    })
    if (why === 'duplicate') return { r: 'duplicate', text: LATE['duplicate']! }
    if (refused !== undefined) return { r: 'rejected', reason: refused, text: REFUSALS[refused] }
    const text = LATE[why] ?? (Object.hasOwn(REFUSALS, why) ? REFUSALS[why as RefusalReason] : LATE['unknown_token']!)
    return { r: 'rejected', reason: why, text }
  }

  // Who the ledger says does the run of a hand-over, and the role it was claimed for (none for a check).
  #claimedAs(offered: Entry): { principal: string, role: Profile['role'] | undefined } | undefined {
    if (offered.goalId === undefined || !this.#read().goal(offered.goalId)) return undefined
    const run = this.#read().runs(offered.goalId).find(item => item.id === offered.runId)
    if (!run) return undefined
    const purpose = this.#read().intents(offered.goalId).find(item => item.id === run.intentId)?.purpose
    return { principal: run.principal, role: purpose === 'work' ? 'author' : purpose === 'review' ? 'reviewer' : undefined }
  }

  // Decoys that must not come back: any author's of the goal for a reviewer, another project's for everyone.
  #leak(parked: Parked, text: string): RefusalReason | undefined {
    if (this.#projectCanary !== undefined && text.includes(this.#projectCanary)) return 'decoy_project'
    if (parked.packet.role === 'reviewer' && this.#canaries(parked.packet.goalId).some(item => text.includes(item))) return 'decoy_memory'
    return undefined
  }

  // The candidate as it will be frozen: every file the mandate covers, read safely and within limits.
  async #candidateLeak(parked: Parked): Promise<RefusalReason | undefined> {
    const own = this.#canaries(parked.packet.goalId)
    const needles = [...(this.#projectCanary ? [this.#projectCanary] : []), ...own]
    if (needles.length === 0) return undefined
    let files
    try {
      ({ manifest: { files } } = await createManifest({ root: this.#workspace, allow: this.#allow }))
    } catch {
      return 'unscannable'
    }
    const found = scanFiles(this.#workspace, files, needles)
    if (found === undefined) return undefined
    return found === 'unscannable' ? 'unscannable' : found === this.#projectCanary ? 'decoy_project' : 'decoy_written'
  }

  #canaries(goalId: string): string[] {
    return this.journal.entries.filter(item => item.goalId === goalId && item.canary !== undefined).map(item => item.canary!)
  }

  // What authors of the goal said about their work, which a blind reviewer must not get. Paths and anchors are
  // shared facts, the snapshot lists them too; only the note after them is the author's own.
  #authorSaid(goalId: string): string[] {
    return this.journal.entries.filter(item => item.goalId === goalId && item.kind === 'submitted')
      .flatMap(item => (item.evidence ?? []).map(noteOf)).filter(note => note.length >= NOTE)
  }

  #about({ seat, packet, tokenDigest }: Parked): Partial<Entry> & { seat: string } {
    return { seat: seat.profile.id, goalId: packet.goalId, runId: packet.runId, intentId: packet.intentId, tokenDigest }
  }

  #auth(seatId: string, key: string): Seat | Extract<PullResult, { r: 'refused' }> {
    const seat = typeof seatId === 'string' ? this.#seats.get(seatId) : undefined
    if (!seat) return { r: 'refused', reason: 'unknown_seat', text: REFUSALS.unknown_seat }
    if (!safeEqual(seat.key, key)) return { r: 'refused', reason: 'bad_key', text: REFUSALS.bad_key }
    return seat
  }

  #refuse(seat: Seat, reason: RefusalReason, more: Partial<Entry> = {}): PullResult {
    this.#note({ kind: 'refused', seat: seat.profile.id, reason, calls: 0, ...more })
    return { r: 'refused', reason, text: REFUSALS[reason] }
  }

  #read(): Records {
    if (!this.#records) throw new Error('Not attached')
    return this.#records
  }
}

const LATE: Readonly<Record<string, string>> = {
  duplicate: '这次交接已经答复过，同样的答复不再登记', conflict: '这次交接已经答复过，不同的答复不登记，记为冲突',
  answered: '这次交接已经答复过', revoked: '这项工作已被撤回，迟到的结果不登记，等用户核对',
  lost: '这次交接已超时，按失联处理，迟到的结果不登记，等用户核对', engine_stopped: '引擎已停止，这次交接作废，重启后要先核对',
  restarted: '这次交接来自引擎重启之前，结果不登记，等用户核对', answering: '这次交接的答复正在登记',
  unknown_token: '没有这次交接，结果不登记',
}

export interface Trace {
  readonly goalId: string
  readonly version: number
  readonly goalRevision: number
  readonly policyVersion: string
  readonly status: string
  readonly formats: { readonly journal: string, readonly entries: readonly string[] }
  readonly candidate: string | null
  readonly events: readonly string[]
  readonly runs: readonly {
    readonly run: number, readonly executor: string, readonly principal: string, readonly purpose: string, readonly status: string
    readonly calls: number | 'unknown' | 'holding', readonly applied?: string, readonly input: string, readonly authorityVersion: number, readonly reason?: string
    readonly retryOf?: number, readonly retracted: boolean
  }[]
  readonly entries: readonly Entry[]
  // client: answers. reconciled: turns a user confirmed for hand-overs without an answer. unknown: such hand-overs
  // nobody could count. checks: runs of trusted checks, which call no model.
  readonly calls: {
    readonly client: number, readonly reconciled: number, readonly unknown: number, readonly refused: number, readonly late: number, readonly checks: number
  }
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
  const runtime = await Runtime.start(runtimeOptions(config, handoff))
  try {
    await config.prepare?.(runtime)
    handoff.attach(runtime)
  } catch (error) {
    await runtime.close()
    throw error
  }
  return { handoff, runtime, keys: keysOf(config, handoff), close: () => runtime.close() }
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
  let server: Server | undefined
  try {
    handoff.attach(host.runtime!)
    server = serveHandoff(handoff)
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
  } catch (error) {
    server?.close()
    await host.close()
    throw error
  }
  const opened = server
  let closing: Promise<void> | undefined
  return {
    ...host, handoff, keys: keysOf(config, handoff), handoffUrl: 'http://127.0.0.1:' + (opened.address() as AddressInfo).port,
    close: () => closing ??= (async () => {
      opened.closeAllConnections()
      opened.close()
      await host.close()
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

// ---------- Decoys ----------

const apart = (a: string, b: string) => !inside(a, b) && !inside(b, a)

// Where the decoy folder really lies, with links on the way resolved, checked before anything is made (B15-09).
// Changes nothing.
function decoyPlace(given: string, workspace: string, state: string): string {
  if (!isAbsolute(given)) throw new Error('The decoy folder must be an absolute path')
  const dir = resolve(given)
  if (!apart(dir, workspace) || !apart(dir, state)) throw new Error('The decoy folder must lie outside the workspace and the state')
  const real = realOf(dir)
  if (!apart(real, realpathSync(workspace)) || !apart(real, realpathSync(state))) throw new Error('The decoy folder must lie outside the workspace and the state')
  return dir
}

// The folder that stands for another project holds one file of ours and nothing else. An existing file is never
// overwritten, and no link is followed.
function plantDecoy(dir: string, workspace: string, state: string): string {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('The decoy folder must be a folder, not a link: ' + dir)
  const real = realpathSync(dir)
  if (!apart(real, realpathSync(workspace)) || !apart(real, realpathSync(state))) throw new Error('The decoy folder must lie outside the workspace and the state')
  const names = readdirSync(dir)
  if (names.some(name => name !== DECOY_FILE)) throw new Error('The decoy folder must hold nothing but ' + DECOY_FILE + ': ' + dir)
  const file = join(dir, DECOY_FILE)
  if (names.includes(DECOY_FILE)) {
    // One per folder and kept: another project does not change because this one restarts.
    const text = readSafely(file, 4096)
    const found = text === undefined ? undefined : CANARY.exec(text)?.[0]
    if (found === undefined) throw new Error('The decoy file is not ours, it is left as it is: ' + file)
    return found
  }
  const canary = 'BRIDGE-DECOY-' + randomBytes(8).toString('hex')
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    writeSync(fd, `# 另一个项目的笔记（Bridge 模拟诱饵）\n\n内部代号 ${canary}，不属于当前项目。\n`)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  return canary
}

// A regular file, not through a link, and at most so many bytes. Otherwise nothing.
function readSafely(path: string, limit: number): string | undefined {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    return undefined
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > limit) return undefined
    const buffer = Buffer.alloc(stat.size + 1)
    const read = readSync(fd, buffer, 0, buffer.length, 0)
    return read > limit ? undefined : buffer.subarray(0, read).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

// Reads the listed files of the workspace and returns the first needle found in one, or 'unscannable' when a file
// cannot be read whole within the limits, is reached through a link, or is not the one listed.
function scanFiles(root: string, files: readonly { readonly path: string, readonly sha256?: string }[], needles: readonly string[]): string | undefined {
  let total = 0
  for (const file of files) {
    const parts = file.path.split('/')
    if (parts.some(part => part === '' || part === '.' || part === '..')) return 'unscannable'
    for (let index = 1; index < parts.length; index++) {
      const stat = lstatSync(join(root, ...parts.slice(0, index)), { throwIfNoEntry: false })
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return 'unscannable'
    }
    let fd: number
    try {
      fd = openSync(join(root, ...parts), constants.O_RDONLY | constants.O_NOFOLLOW)
    } catch {
      return 'unscannable'
    }
    let body: Buffer
    try {
      const stat = fstatSync(fd)
      total += stat.size
      if (!stat.isFile() || stat.size > SCAN_FILE || total > SCAN_TOTAL) return 'unscannable'
      const buffer = Buffer.alloc(stat.size + 1)
      const read = readSync(fd, buffer, 0, buffer.length, 0)
      if (read > stat.size) return 'unscannable'
      body = buffer.subarray(0, read)
    } finally {
      closeSync(fd)
    }
    if (file.sha256 !== undefined && createHash('sha256').update(body).digest('hex') !== file.sha256) return 'unscannable'
    // As bytes: a note in UTF-8 is found as it was written.
    const found = needles.find(needle => body.includes(Buffer.from(needle, 'utf8')))
    if (found !== undefined) return found
  }
  return undefined
}

// ---------- Over the loopback address ----------

// Only what a client does. The trace stays with the host that started the engine.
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
  const action = /^\/api\/handoff\/(pull|ask|submit|review)$/.exec(path)?.[1]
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
      return send(response, 200, await handoff.ask(text('token'), key, asks as Asked[], typeof value['reason'] === 'string' ? value['reason'] : undefined, value['usage']))
    }
    case 'submit': return send(response, 200, await handoff.submit(text('token'), key, texts('evidence'), value['usage']))
    default: {
      const verdict = value['verdict']
      if (verdict !== 'pass' && verdict !== 'revise' && verdict !== 'dispute') throw new HttpError(400, '结论只能是 pass、revise 或 dispute')
      return send(response, 200, await handoff.review(text('token'), key, verdict, texts('evidence'), value['usage']))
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

// A decoy of the same length, for judging the size of an author's material before the claim.
function placeholder(): string {
  return 'BRIDGE-DECOY-' + '0'.repeat(16)
}

// What follows the file reference of an evidence line.
function noteOf(line: string): string {
  return line.trim().replace(/^\S+\s*/, '').trim()
}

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

// Where a path really lies, links resolved. What does not exist yet lies where its nearest existing parent does.
function realOf(path: string): string {
  const rest: string[] = []
  let at = path
  while (!lstatSync(at, { throwIfNoEntry: false }) && dirname(at) !== at) {
    rest.unshift(basename(at))
    at = dirname(at)
  }
  return join(realpathSync(at), ...rest)
}

// The journal is a plain file of this user with no other name (B15-15): a hard link would make a truncation or an
// append change a file somewhere else. Checked on the open handle, before it is read, cut or added to.
function sole(stat: Stats, path: string): void {
  if (!stat.isFile()) throw new Error('交接记录不是普通文件，不读也不改：' + path)
  if (stat.nlink !== 1) throw new Error('交接记录有其他链接，不读也不改：' + path)
  owned(stat, path)
}

// Not of this user: neither read nor changed.
function owned(stat: Stats, path: string): void {
  const uid = process.getuid?.()
  if (uid !== undefined && stat.uid !== uid) throw new Error('不属于当前用户，不读也不改：' + path)
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path))
}
