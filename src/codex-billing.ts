import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute } from 'node:path'
import { CodexReviewer, type BillingStatus, type Client, type CodexOptions } from './codex.ts'

// B06.2: the billing guard for CodexReviewer. Extra paid usage is capped at zero.
//
// Two sources must agree before a review may start:
// 1. The user's own confirmation, made in the official ChatGPT account settings, that
//    automatic credit top-up is off and no credits are left. Bridge cannot see that
//    setting, so the record is an authorization, not a technical guarantee. It is bound to
//    the client version and to the account, and expires after 24 hours by default.
// 2. A fresh read of the official usage endpoint (`codex app-server`, method
//    `account/rateLimits/read`). It calls no model. Any credits, unlimited credits, a
//    missing or unreadable credits field, or another account pause dispatch; used-up
//    included usage means waiting for the reset, never paid fallback.

export interface Confirmation {
  // Client version the user confirmed with. Another version needs a new confirmation.
  readonly version: string
  // SHA-256 of the account ID the usage endpoint reported at confirmation (see accountKey).
  readonly account: string
  // The user turned automatic top-up off in the official settings and saw no credits left.
  readonly autoTopUpOff: true
  readonly confirmedAt: string
}

export interface QuotaOptions {
  // Current confirmation, or undefined when there is none. Stored by the caller.
  readonly confirmation: () => Promise<Confirmation | undefined>
  readonly maxAgeMs?: number
  readonly now?: () => number
  // Covers the whole read, cleanup included. Default 20 s.
  readonly timeoutMs?: number
}

// A confirmation as stored on disk, with the client path it was made for. Nothing in it is
// derived from the client at dispatch time: version, path and account must all match it.
export interface ConfirmationRecord extends Confirmation {
  readonly path: string
}

const DAY = 24 * 60 * 60_000

// Account IDs are kept only as a digest: enough to notice a change, nothing to identify.
export function accountKey(accountId: string): string {
  return 'sha256:' + createHash('sha256').update(accountId, 'utf8').digest('hex')
}

export function quotaBilling(options: QuotaOptions): (client: Client, signal: AbortSignal) => Promise<BillingStatus> {
  return async (client, signal) => {
    const confirmation = await options.confirmation()
    if (!confirmed(confirmation, client, options)) return UNKNOWN
    let limits: unknown
    try {
      // The client's own frozen environment: the same login the probes and the review use.
      limits = await readRateLimits(client.path, client.env, signal, options.timeoutMs ?? 20_000)
    } catch {
      signal.throwIfAborted()
      return UNKNOWN
    }
    return assess(limits, confirmation!)
  }
}

const UNKNOWN: BillingStatus = Object.freeze({ kind: 'unknown' })

function confirmed(confirmation: Confirmation | undefined, client: Client, options: QuotaOptions): boolean {
  if (!confirmation || confirmation.autoTopUpOff !== true) return false
  if (confirmation.version !== client.version || !/^sha256:[0-9a-f]{64}$/.test(confirmation.account)) return false
  const at = Date.parse(confirmation.confirmedAt)
  const now = (options.now ?? Date.now)()
  return Number.isFinite(at) && at <= now && now - at <= (options.maxAgeMs ?? DAY)
}

// Judges one `account/rateLimits/read` result. Every snapshot (the single-bucket view and
// each metered bucket) must report credits explicitly as none.
export function assess(response: unknown, confirmation: Confirmation): BillingStatus {
  const body = record(response)
  if (!body) return UNKNOWN
  const accountId = body['accountId']
  if (typeof accountId !== 'string' || !accountId || accountKey(accountId) !== confirmation.account) return UNKNOWN

  const snapshots = [body['rateLimits']]
  const buckets = body['rateLimitsByLimitId']
  if (buckets !== null && buckets !== undefined) {
    const map = record(buckets)
    if (!map) return UNKNOWN
    snapshots.push(...Object.values(map))
  }
  let exhausted = body['ordinaryUsageAllowed'] === false
  for (const value of snapshots) {
    const snapshot = record(value)
    if (!snapshot) return UNKNOWN
    const credits = record(snapshot['credits'])
    if (!credits) return UNKNOWN
    if (credits['hasCredits'] === true || credits['unlimited'] === true) return Object.freeze({ kind: 'may-charge' })
    if (credits['hasCredits'] !== false || credits['unlimited'] !== false) return UNKNOWN
    const balance = credits['balance']
    if (balance !== null && !(typeof balance === 'string' && /^0+(\.0+)?$/.test(balance.trim()))) {
      return Object.freeze({ kind: 'may-charge' })
    }
    if (snapshot['spendControlReached'] === true || (snapshot['rateLimitReachedType'] ?? null) !== null) exhausted = true
    for (const key of ['primary', 'secondary']) {
      const window = record(snapshot[key])
      if (window && typeof window['usedPercent'] === 'number' && window['usedPercent'] >= 100) exhausted = true
    }
  }
  if (exhausted) return Object.freeze({ kind: 'exhausted' })
  return Object.freeze({ kind: 'no-extra-charges', version: confirmation.version, checkedAt: confirmation.confirmedAt })
}

// One short `codex app-server` session over stdio: initialize, initialized, then
// account/rateLimits/read. The answer counts only if the server's process group is gone and
// its output closed before the deadline, which covers the cleanup too. A process that left
// the group and keeps the output open, a timeout, or an early exit all reject; a cancel
// rejects with the signal's reason.
export function readRateLimits(path: string, env: Readonly<Record<string, string>>, signal: AbortSignal,
  timeoutMs: number, graceMs = 500): Promise<unknown> {
  signal.throwIfAborted()
  return new Promise((resolvePromise, reject) => {
    const child = spawn(path, ['app-server'], { cwd: tmpdir(), env: { ...env }, shell: false, detached: true, stdio: ['pipe', 'pipe', 'ignore'] })
    let buffer = ''
    let answered = false
    let result: unknown
    let failure: Error | undefined
    let aborted = false
    let settled = false
    const timers: NodeJS.Timeout[] = []
    const kill = () => {
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
    const fail = (error: Error) => {
      failure ??= error
      kill()
    }
    const settle = () => {
      if (settled) return
      settled = true
      for (const timer of timers) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (aborted) reject(signal.reason ?? new Error('Aborted'))
      else if (failure) reject(failure)
      else if (!answered) reject(new Error('app server exited without an answer'))
      else resolvePromise(result)
    }
    const onAbort = () => {
      aborted = true
      kill()
      if (child.exitCode !== null || child.signalCode !== null) {
        child.stdout.destroy()
        settle()
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    timers.push(setTimeout(() => {
      fail(new Error('rate limit read timed out'))
      // If the output is still held open after the kill, stop waiting for it.
      timers.push(setTimeout(() => { child.stdout.destroy(); settle() }, graceMs))
    }, timeoutMs))

    child.on('error', error => {
      fail(error)
      if (child.pid === undefined) settle()
    })
    child.on('exit', () => {
      kill()
      // A cancel does not wait for output a stray process may hold: the server itself is gone.
      if (aborted) {
        child.stdout.destroy()
        settle()
        return
      }
      // Output still open after the group is gone: something escaped the group.
      timers.push(setTimeout(() => {
        fail(new Error('output held open after exit'))
        child.stdout.destroy()
        settle()
      }, graceMs))
    })
    child.on('close', settle)
    child.stdin.on('error', () => {})
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n')
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      if (buffer.length > 1024 * 1024) return fail(new Error('response too large'))
      let newline
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        let message: Record<string, unknown> | undefined
        try {
          message = record(JSON.parse(line))
        } catch {
          return fail(new Error('invalid message'))
        }
        if (!message || !('id' in message)) continue // notifications
        if (message['error'] !== undefined) return fail(new Error('request failed'))
        if (message['id'] === 0) {
          send({ method: 'initialized', params: {} })
          send({ method: 'account/rateLimits/read', id: 1, params: { excludeResetCreditDetails: true } })
        } else if (message['id'] === 1 && !answered) {
          answered = true
          result = message['result']
          // Done: end the server. The answer stands only if the output closes in time.
          kill()
        }
      }
    })
    send({ method: 'initialize', id: 0, params: { clientInfo: { name: 'bridge', title: 'Bridge', version: '0.0.0' } } })
  })
}

// Reads a stored confirmation record. Anything incomplete or malformed counts as none.
export async function readConfirmation(file: string): Promise<ConfirmationRecord | undefined> {
  let value: Record<string, unknown> | undefined
  try {
    value = record(JSON.parse(await readFile(file, 'utf8')))
  } catch {
    return undefined
  }
  if (!value) return undefined
  const { version, account, autoTopUpOff, confirmedAt, path } = value
  if (typeof version !== 'string' || !version || typeof account !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(account) ||
    autoTopUpOff !== true || typeof confirmedAt !== 'string' || !Number.isFinite(Date.parse(confirmedAt)) ||
    typeof path !== 'string' || !isAbsolute(path)) return undefined
  return Object.freeze({ version, account, autoTopUpOff, confirmedAt, path })
}

// A reviewer whose client path, accepted version and billing confirmation all come from the
// stored record, never from the client found at dispatch time. The record is read again on
// every dispatch, so replacing or deleting it takes effect at once. Undefined without a
// valid record: the caller must not dispatch.
export async function confirmedReviewer(options: Omit<CodexOptions, 'expectedPath' | 'versions' | 'billing'> & {
  readonly confirmationFile: string
  readonly quota?: Omit<QuotaOptions, 'confirmation'>
}): Promise<CodexReviewer | undefined> {
  const { confirmationFile, quota, ...rest } = options
  const stored = await readConfirmation(confirmationFile)
  if (!stored) return undefined
  return new CodexReviewer({
    ...rest,
    expectedPath: stored.path,
    versions: [stored.version],
    billing: quotaBilling({
      ...quota,
      confirmation: async () => {
        const current = await readConfirmation(confirmationFile)
        // A record changed after construction must still name the pinned client.
        return current && current.path === stored.path && current.version === stored.version ? current : undefined
      },
    }),
  })
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
