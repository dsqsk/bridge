import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { accountKey, quotaBilling, readConfirmation, type QuotaOptions } from './codex-billing.ts'
import { classify, codexArgs, environment, execute, type BillingStatus, type Client, type Run } from './codex.ts'
import { ParticipantError, type Participant } from './core/discussion.ts'

// Native clients as discussion participants. Each one is the unmodified official CLI under
// the user's own login; Bridge never reads credentials. A participant only gets the
// question: it runs in an empty temporary directory, with its tools off or denied, a
// whitelisted environment without API keys or endpoints, and no saved session where the
// client allows that. Everything specific to one client lives in its Adapter below.
//
// A question goes only to the client a check verified for it. A successful check leaves one
// pass bound to the real path, the file at that path, the version, the account digest and
// the billing confirmation. The next ask spends it, then runs the same checks again right
// before sending: every one must pass and match the pass. A changed launcher, version,
// login or confirmed account, a withdrawn or expired confirmation, a failed or missing
// check, an expired pass or a second ask on the same check sends nothing.

// What the billing guard is asked about. The account digest is present for clients whose
// login status names an account (Claude, agy); Codex is checked against its usage endpoint,
// and its billing answer must name the confirmed account digest (see recordedBilling).
export interface Identity extends Client {
  readonly account?: string
}

export interface NativeOptions {
  readonly id: string
  // Absolute path of the launcher, e.g. the result of `command -v codex`.
  readonly executable: string
  // Asked during every check, after version and login. There is no default: without a
  // confirmation that extra charges are ruled out, nothing runs.
  readonly billing: (client: Identity, signal: AbortSignal) => Promise<Billing>
  readonly model?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly timeoutMs?: number
  readonly killGraceMs?: number
  // How long a passed check may wait for its question. Default 10 minutes.
  readonly checkTtlMs?: number
  readonly now?: () => number
  // Receives the raw output of each question, for local diagnosis only. It may hold account
  // details, so it must stay out of the discussion record, reports and version control.
  readonly observe?: (run: Run) => Promise<void>
}

export type Family = 'codex' | 'claude' | 'antigravity'

// A billing answer may also name the account digest its confirmation was made for. The pass
// is bound to it, so another login with its own new confirmation still counts as a change.
export type Billing = BillingStatus & { readonly account?: string }

interface Invocation {
  readonly args: readonly string[]
  readonly input: string
}

interface Adapter {
  readonly version: RegExp
  readonly loginArgs: readonly string[]
  // True only for the user's subscription login, never for an API key.
  loggedIn(run: Run): boolean
  // The account the login status names, for clients that report one. Undefined means the
  // account cannot be confirmed, and nothing is sent.
  account?(run: Run): string | undefined
  invoke(prompt: string, schema: object, dirs: { cwd: string, control: string }, model: string | undefined): Promise<Invocation>
  // The structured answer of a run that exited with code 0. Throws on anything unexpected.
  answer(stdout: string): unknown
}

const ADAPTERS: Readonly<Record<Family, Adapter>> = {
  codex: {
    version: /^codex-cli\s+(\S+)\s*$/m,
    loginArgs: ['login', 'status'],
    loggedIn: run => run.code === 0 && /Logged in using ChatGPT/.test(run.stdout + '\n' + run.stderr),
    async invoke(prompt, schema, { cwd, control }, model) {
      const file = join(control, 'schema.json')
      await writeFile(file, JSON.stringify(schema), { mode: 0o600 })
      const args = codexArgs(cwd, file, 'bridge-review-' + randomBytes(8).toString('hex'))
      return { args: model ? [...args.slice(0, -1), '-m', model, '-'] : args, input: prompt }
    },
    answer(stdout) {
      let message: unknown
      const events = stdout.trimEnd().split('\n').map(line => record(JSON.parse(line)))
      for (const event of events) {
        // An 'error' event alone may be a reconnect; whether the turn completed decides below.
        if (event['type'] === 'turn.failed') throw new Error('failed')
        if (event['item'] === undefined) continue
        const item = record(event['item'])
        // A discussion needs no tools: any other item means the client did something else.
        if (!['agent_message', 'reasoning', 'todo_list', 'error'].includes(String(item['type']))) throw new ParticipantError(REASONS.tool)
        if (event['type'] === 'item.completed' && item['type'] === 'agent_message') message = item['text']
      }
      if (events.at(-1)?.['type'] !== 'turn.completed') throw new Error('incomplete')
      return parse(message)
    },
  },
  claude: {
    version: /^(\S+) \(Claude Code\)\s*$/m,
    loginArgs: ['auth', 'status', '--json'],
    loggedIn(run) {
      const status = record(JSON.parse(run.stdout))
      return run.code === 0 && status['loggedIn'] === true && status['authMethod'] === 'claude.ai' && status['apiProvider'] === 'firstParty'
    },
    // The field name follows the documentation; the real client still has to confirm it.
    account(run) {
      const email = record(JSON.parse(run.stdout))['email']
      return typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : undefined
    },
    async invoke(prompt, schema, _dirs, model) {
      return {
        args: ['-p', '--output-format', 'json', '--json-schema', JSON.stringify(schema), '--tools', '', '--safe-mode',
          '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--permission-prompts', 'none',
          ...(model ? ['--model', model] : [])],
        input: prompt,
      }
    },
    answer(stdout) {
      const body = record(JSON.parse(stdout))
      if (body['type'] !== 'result' || body['subtype'] !== 'success' || body['is_error'] !== false) throw new Error('failed')
      return body['structured_output'] ?? parse(body['result'])
    },
  },
  antigravity: {
    version: /^(\d+\.\d+\.\S+)\s*$/m,
    loginArgs: ['login', '--status'],
    loggedIn: run => run.code === 0 && /Google OAuth/.test(run.stdout + '\n' + run.stderr),
    // Same caveat as for Claude: the wording of the real status line is not verified yet.
    account: run => /Signed in as (\S+) \(Google OAuth\)/.exec(run.stdout + '\n' + run.stderr)?.[1]?.toLowerCase(),
    async invoke(prompt, schema, _dirs, model) {
      return {
        // The prompt has to be an argument: json output cannot be combined with stdin.
        args: ['--output-format', 'json', '--json-schema', JSON.stringify(schema), '--sandbox',
          '--disable-slash-commands', '--settings', JSON.stringify(ANTIGRAVITY_SETTINGS), '--model', model!, '--print', prompt],
        input: '',
      }
    },
    answer(stdout) {
      const body = record(JSON.parse(stdout))
      if (body['status'] !== 'SUCCESS') throw new Error('failed')
      return body['structured_output'] ?? parse(body['response'])
    },
  },
}

// Deny rules win over allow rules in every mode, and credits never replace used-up quota.
const ANTIGRAVITY_SETTINGS = {
  useG1Credits: false,
  permissions: {
    deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)'],
  },
}

const CHECK_ATTEMPTS = 3

// The account digest written by accountKey.
const DIGEST = /^sha256:[0-9a-f]{64}$/

// The check could not get a clear answer, which may be a dropped connection.
class Unconfirmed extends ParticipantError {}

const REASONS = {
  client: '客户端不可用或版本无法识别',
  login: '客户端未用订阅账户登录',
  account: '无法确认登录账户',
  unchecked: '本次提问前没有通过检查',
  changed: '客户端在检查后发生变化',
  billing: '未确认不会产生额外费用',
  unbound: '未确认不会产生额外费用：计费结果没有绑定有效的账户摘要，Codex 请用 recordedBilling',
  exhausted: '订阅额度已用完，等待重置',
  timeout: '回答超时',
  quota: '客户端报告额度或频率受限',
  auth: '客户端报告登录失效',
  failed: '客户端运行失败',
  output: '客户端输出无法解析',
  tool: '客户端使用了讨论中不允许的工具',
}

// The file a path names. A replaced or rewritten launcher differs in at least one of these.
interface FileId {
  readonly dev: number
  readonly ino: number
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
}

// What one run of the checks verified.
interface Grant extends FileId {
  readonly path: string
  readonly version: string
  // Login account digest (Claude, agy) and the account the billing confirmation names.
  readonly account: string | undefined
  readonly billed: string | undefined
}

interface Pass extends Grant {
  readonly at: number
}

const sameFile = (a: FileId, b: FileId) =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs

const sameGrant = (a: Grant, b: Grant) =>
  a.path === b.path && sameFile(a, b) && a.version === b.version && a.account === b.account && a.billed === b.billed

export class NativeParticipant implements Participant {
  readonly id: string
  readonly family: Family
  readonly #options: NativeOptions
  readonly #adapter: Adapter
  readonly #env: Readonly<Record<string, string>>
  #pass: Pass | undefined
  #checks = 0
  #observed: Omit<Identity, 'env'> | undefined

  constructor(family: Family, options: NativeOptions) {
    if (!options.id.trim()) throw new Error('Participant id required')
    if (!isAbsolute(options.executable)) throw new Error('Client path must be absolute')
    if (typeof options.billing !== 'function') throw new Error('Billing guard required')
    // This client also serves models of the other families, which would not be a third voice.
    if (family === 'antigravity' && !/^gemini-/.test(options.model ?? '')) throw new Error('Antigravity needs an explicit gemini- model')
    this.id = options.id
    this.family = family
    this.#options = options
    this.#adapter = ADAPTERS[family]
    this.#env = environment(options.env ?? process.env)
  }

  // What the last check saw before asking about billing, so the user can write a matching
  // statement. Carries only the account digest and is never written to a record.
  observed(): Omit<Identity, 'env'> | undefined {
    return this.#observed
  }

  async check(signal: AbortSignal): Promise<void> {
    // A new check voids the old pass at once, whatever its outcome.
    this.#pass = undefined
    this.#observed = undefined
    const turn = ++this.#checks
    const grant = await this.#verify(signal)
    if (turn === this.#checks) this.#pass = Object.freeze({ ...grant, at: this.#now() })
  }

  async #verify(signal: AbortSignal): Promise<Grant> {
    const { path, file } = await this.#resolve()
    const version = await this.#run(path, ['--version'], '', tmpdir(), 30_000, signal)
    const found = this.#adapter.version.exec(version.stdout)?.[1]
    if (version.code !== 0 || !found) throw new ParticipantError(REASONS.client)

    // Both checks go over the network but call no model, so a dropped connection is worth
    // another try. Each try still needs a clear yes; a clear no on charges or quota is final.
    let bound: { account: string | undefined, billed: string | undefined }
    for (let attempt = 1; ; attempt++) {
      try {
        bound = await this.#authorize(path, found, signal)
        break
      } catch (error) {
        if (!(error instanceof Unconfirmed) || attempt === CHECK_ATTEMPTS) throw error
      }
    }
    // Every probe above ran this file; the launcher must still name it, unchanged.
    const after = await this.#resolve()
    if (after.path !== path || !sameFile(after.file, file)) throw new ParticipantError(REASONS.changed)
    return { path, ...file, version: found, ...bound }
  }

  async #authorize(path: string, version: string, signal: AbortSignal): Promise<{ account: string | undefined, billed: string | undefined }> {
    const login = await this.#run(path, this.#adapter.loginArgs, '', tmpdir(), 30_000, signal)
    let loggedIn = false
    try {
      loggedIn = this.#adapter.loggedIn(login)
    } catch {
      // Unreadable status counts as not logged in.
    }
    if (!loggedIn) throw new Unconfirmed(REASONS.login)
    let account: string | undefined
    if (this.#adapter.account) {
      let named: string | undefined
      try {
        named = this.#adapter.account(login)
      } catch {
        // Unreadable counts as unnamed.
      }
      if (!named) throw new ParticipantError(REASONS.account)
      // Only the digest leaves this function.
      account = accountKey(named)
    }
    this.#observed = Object.freeze({ path, version, ...(account ? { account } : {}) })

    let status: Billing | undefined
    try {
      status = await this.#options.billing(Object.freeze({ path, version, env: this.#env, ...(account ? { account } : {}) }), signal)
    } catch {
      signal.throwIfAborted()
    }
    if (status?.kind === 'exhausted') throw new ParticipantError(REASONS.exhausted)
    if (status === undefined || status.kind === 'unknown') throw new Unconfirmed(REASONS.billing)
    if (status.kind !== 'no-extra-charges' || status.version !== version) throw new ParticipantError(REASONS.billing)
    // A confirmation for another account than the login names is no confirmation.
    if (account && status.account !== undefined && status.account !== account) throw new ParticipantError(REASONS.billing)
    // Codex names no account at login, so only the billing answer can bind the pass to one.
    // Without a valid digest a switch of account and confirmation would go unseen.
    if (status.account !== undefined ? !DIGEST.test(status.account) : !this.#adapter.account) throw new ParticipantError(REASONS.unbound)
    return { account, billed: status.account }
  }

  async ask(prompt: string, schema: object, signal: AbortSignal): Promise<unknown> {
    // Spent before anything else: whatever happens next, another ask needs another check.
    const pass = this.#pass
    this.#pass = undefined
    if (!pass || this.#now() - pass.at > (this.#options.checkTtlMs ?? 10 * 60_000)) throw new ParticipantError(REASONS.unchecked)
    const { path, file } = await this.#resolve()
    if (path !== pass.path || !sameFile(file, pass)) throw new ParticipantError(REASONS.changed)
    // The pass may be minutes old: version, login and billing are asked again, right now,
    // and must name the same client and account the check saw. Any failure sends nothing.
    if (!sameGrant(await this.#verify(signal), pass)) throw new ParticipantError(REASONS.changed)
    const home = await mkdtemp(join(await realpath(tmpdir()), 'bridge-discuss-'))
    try {
      const dirs = { cwd: join(home, 'empty'), control: join(home, 'control') }
      await mkdir(dirs.cwd, { mode: 0o700 })
      await mkdir(dirs.control, { mode: 0o700 })
      const { args, input } = await this.#adapter.invoke(prompt, schema, dirs, this.#options.model)
      // The verified real path, not the launcher, which could be switched from here on.
      const run = await this.#run(pass.path, args, input, dirs.cwd, this.#options.timeoutMs ?? 10 * 60_000, signal)
      await this.#options.observe?.(run)
      // Client text only selects a fixed reason; it is never passed on.
      if (run.code !== 0) throw new ParticipantError(REASONS[classify(run.stdout + ' ' + run.stderr) as 'quota' | 'auth' | 'failed'])
      try {
        return this.#adapter.answer(run.stdout)
      } catch (error) {
        if (error instanceof ParticipantError) throw error
        throw new ParticipantError(REASONS.output)
      }
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }

  async #resolve(): Promise<{ path: string, file: FileId }> {
    try {
      const path = await realpath(this.#options.executable)
      const { dev, ino, size, mtimeMs, ctimeMs } = await stat(path)
      return { path, file: { dev, ino, size, mtimeMs, ctimeMs } }
    } catch {
      throw new ParticipantError(REASONS.client)
    }
  }

  #now() {
    return (this.#options.now ?? Date.now)()
  }

  async #run(path: string, args: readonly string[], input: string, cwd: string, timeoutMs: number, signal: AbortSignal): Promise<Run> {
    signal.throwIfAborted()
    const run = await execute(path, args, { cwd, env: this.#env, input, timeoutMs, killGraceMs: this.#options.killGraceMs ?? 5_000, signal })
      .catch(() => { throw new ParticipantError(REASONS.client) })
    signal.throwIfAborted()
    if (run.timedOut) throw new ParticipantError(REASONS.timeout)
    if (run.overflow) throw new ParticipantError(REASONS.output)
    if (run.lingering) throw new ParticipantError(REASONS.failed)
    return run
  }
}

// The user's statement, made after checking the official account settings, that this client
// cannot draw paid usage. It names the client by real path and version, and the account by
// the digest the check prints. Another binary, version or login needs a new statement.
export interface Statement {
  readonly path: string
  readonly version: string
  readonly account: string
  readonly confirmedAt: string
}

export function statedBilling(stated: Statement | undefined,
  now: () => number = Date.now, maxAgeMs = 30 * 24 * 60 * 60_000): NativeOptions['billing'] {
  return async client => {
    const at = Date.parse(stated?.confirmedAt ?? '')
    if (!stated || stated.path !== client.path || stated.version !== client.version || !client.account || stated.account !== client.account
      || !Number.isFinite(at) || at > now() || now() - at > maxAgeMs) return { kind: 'unknown' }
    return { kind: 'no-extra-charges', version: stated.version, checkedAt: stated.confirmedAt, account: stated.account }
  }
}

// Codex: the record its confirmation script wrote, read again on every check. quotaBilling
// matches version and account against the live usage endpoint; the record must also name
// the real path the check just verified. The answer names the confirmed account, which the
// live endpoint just matched, so the pass stays bound to that account.
export function recordedBilling(file: string, options: Omit<QuotaOptions, 'confirmation'> = {}): NativeOptions['billing'] {
  return async (client, signal) => {
    let account: string | undefined
    const status = await quotaBilling({
      ...options,
      confirmation: async () => {
        const stored = await readConfirmation(file)
        account = stored?.account
        return stored && stored.path === client.path ? stored : undefined
      },
    })(client, signal)
    if (status.kind !== 'no-extra-charges') return status
    return account ? { ...status, account } : { kind: 'unknown' }
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('not an object')
  return value as Record<string, unknown>
}

function parse(value: unknown): unknown {
  if (typeof value !== 'string') throw new Error('no answer')
  return JSON.parse(value)
}
