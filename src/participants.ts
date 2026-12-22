import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { classify, codexArgs, environment, execute, type BillingStatus, type Client, type Run } from './codex.ts'
import { ParticipantError, type Participant } from './core/discussion.ts'

// Native clients as discussion participants. Each one is the unmodified official CLI under
// the user's own login; Bridge never reads credentials. A participant only gets the
// question: it runs in an empty temporary directory, with its tools off or denied, a
// whitelisted environment without API keys or endpoints, and no saved session where the
// client allows that. Everything specific to one client lives in its Adapter below.

export interface NativeOptions {
  readonly id: string
  // Absolute path of the launcher, e.g. the result of `command -v codex`.
  readonly executable: string
  // Asked before every call, after version and login. There is no default: without a
  // confirmation that extra charges are ruled out, nothing runs.
  readonly billing: (client: Client, signal: AbortSignal) => Promise<BillingStatus>
  readonly model?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly timeoutMs?: number
  readonly killGraceMs?: number
  // Receives the raw output of each question, for local diagnosis only. It may hold account
  // details, so it must stay out of the discussion record, reports and version control.
  readonly observe?: (run: Run) => Promise<void>
}

export type Family = 'codex' | 'claude' | 'antigravity'

interface Invocation {
  readonly args: readonly string[]
  readonly input: string
}

interface Adapter {
  readonly version: RegExp
  readonly loginArgs: readonly string[]
  // True only for the user's subscription login, never for an API key.
  loggedIn(run: Run): boolean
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

// The check could not get a clear answer, which may be a dropped connection.
class Unconfirmed extends ParticipantError {}

const REASONS = {
  client: '客户端不可用或版本无法识别',
  login: '客户端未用订阅账户登录',
  billing: '未确认不会产生额外费用',
  exhausted: '订阅额度已用完，等待重置',
  timeout: '回答超时',
  quota: '客户端报告额度或频率受限',
  auth: '客户端报告登录失效',
  failed: '客户端运行失败',
  output: '客户端输出无法解析',
  tool: '客户端使用了讨论中不允许的工具',
}

export class NativeParticipant implements Participant {
  readonly id: string
  readonly family: Family
  readonly #options: NativeOptions
  readonly #adapter: Adapter
  readonly #env: Readonly<Record<string, string>>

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

  async check(signal: AbortSignal): Promise<void> {
    const path = await realpath(this.#options.executable).catch(() => { throw new ParticipantError(REASONS.client) })
    const version = await this.#run(path, ['--version'], '', tmpdir(), 30_000, signal)
    const found = this.#adapter.version.exec(version.stdout)?.[1]
    if (version.code !== 0 || !found) throw new ParticipantError(REASONS.client)

    // Both checks go over the network but call no model, so a dropped connection is worth
    // another try. Each try still needs a clear yes; a clear no on charges or quota is final.
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#authorize(path, found, signal)
      } catch (error) {
        if (!(error instanceof Unconfirmed) || attempt === CHECK_ATTEMPTS) throw error
      }
    }
  }

  async #authorize(path: string, version: string, signal: AbortSignal): Promise<void> {
    const login = await this.#run(path, this.#adapter.loginArgs, '', tmpdir(), 30_000, signal)
    let loggedIn = false
    try {
      loggedIn = this.#adapter.loggedIn(login)
    } catch {
      // Unreadable status counts as not logged in.
    }
    if (!loggedIn) throw new Unconfirmed(REASONS.login)

    let status: BillingStatus | undefined
    try {
      status = await this.#options.billing(Object.freeze({ path, version, env: this.#env }), signal)
    } catch {
      signal.throwIfAborted()
    }
    if (status?.kind === 'exhausted') throw new ParticipantError(REASONS.exhausted)
    if (status === undefined || status.kind === 'unknown') throw new Unconfirmed(REASONS.billing)
    if (status.kind !== 'no-extra-charges' || status.version !== version) throw new ParticipantError(REASONS.billing)
  }

  async ask(prompt: string, schema: object, signal: AbortSignal): Promise<unknown> {
    const path = await realpath(this.#options.executable).catch(() => { throw new ParticipantError(REASONS.client) })
    const home = await mkdtemp(join(await realpath(tmpdir()), 'bridge-discuss-'))
    try {
      const dirs = { cwd: join(home, 'empty'), control: join(home, 'control') }
      await mkdir(dirs.cwd, { mode: 0o700 })
      await mkdir(dirs.control, { mode: 0o700 })
      const { args, input } = await this.#adapter.invoke(prompt, schema, dirs, this.#options.model)
      const run = await this.#run(path, args, input, dirs.cwd, this.#options.timeoutMs ?? 10 * 60_000, signal)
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
// version cannot draw paid usage. A new version or an old statement needs a new check.
export function statedBilling(stated: { readonly version: string, readonly confirmedAt: string } | undefined,
  now: () => number = Date.now, maxAgeMs = 30 * 24 * 60 * 60_000): NativeOptions['billing'] {
  return async client => {
    const at = Date.parse(stated?.confirmedAt ?? '')
    if (!stated || stated.version !== client.version || !Number.isFinite(at) || at > now() || now() - at > maxAgeMs) return { kind: 'unknown' }
    return { kind: 'no-extra-charges', version: stated.version, checkedAt: stated.confirmedAt }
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
