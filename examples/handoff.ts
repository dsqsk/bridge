import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { DECOY_FILE, startHandoffHost, type HandoffConfig, type Packet, type Profile } from '../src/handoff.ts'
import type { Limits } from '../src/ledger.ts'
import { createPolicy } from '../src/policy.ts'
import { createProbe } from '../src/probe.ts'
import type { NewGoal } from '../src/runtime.ts'

// Offline sample of B15: one goal handed between two simulated clients that pull their work, with the B14
// check on a frozen sample and the B13 inbox for the user's answer, in one engine and one bridge.db.
//
//   node --experimental-strip-types examples/handoff.ts     runs the joint demo in a new temporary directory
//
// Nothing here reads an account, starts a real client or calls a model. The clients are this script calling
// the hand-over command (src/handoff-cli.ts) and the user is this script calling the discuss command.

export const FILE = 'src/refunds.jsonl'
export const rows = (...items: object[]) => items.map(item => JSON.stringify(item) + '\n').join('')
export const WRONG = rows({ id: 'R1', amount: 10 }, { id: 'R2', amount: 25 })
export const RIGHT = rows({ id: 'R1', amount: 10 }, { id: 'R2', amount: 20 })

export interface Where {
  readonly base: string
  readonly workspace: string
  readonly stateDir: string
  readonly decoyDir: string
}

export function where(base = mkdtempSync(join(tmpdir(), 'bridge-b15-'))): Where {
  const workspace = join(base, 'workspace')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  // Kept when the place is opened again, for example after an engine was killed.
  if (!existsSync(join(workspace, FILE))) writeFileSync(join(workspace, FILE), '')
  mkdirSync(join(base, 'samples'), { recursive: true })
  return { base, workspace, stateDir: join(base, 'state'), decoyDir: join(base, 'other-project') }
}

export const AUTHOR: Profile = {
  id: 'client-a', role: 'author', principal: 'model:a', window: 4000, readOnly: 'prompt_only', memory: 'on', projects: 'isolated',
  billing: { capProvable: false, note: '订阅通道，按次数和时限控制，没有可证明的金额上限' },
  external: { network: 'unknown', writes: 'unknown' }, interactive: true,
}
export const REVIEWER: Profile = {
  id: 'client-b', role: 'reviewer', principal: 'model:b', window: 4000, readOnly: 'enforced', memory: 'off', projects: 'isolated',
  billing: { capProvable: false, note: '订阅通道，按次数和时限控制，没有可证明的金额上限' },
  external: { network: 'blocked', writes: 'blocked' }, interactive: false,
}

export interface Variant {
  readonly author?: Partial<Profile>
  readonly reviewer?: Partial<Profile>
  // More seats, which the policy does not name.
  readonly extra?: readonly Profile[]
  readonly demands?: HandoffConfig['demands']
  // Policies by version, and the one new goals get. Default: p1 for author client-a and reviewer client-b.
  readonly policyVersion?: string
  readonly policies?: readonly string[]
}

// The project: a refund export, judged by a trusted check against a frozen ledger sample.
export function config({ base, workspace, stateDir, decoyDir }: Where, variant: Variant = {}): HandoffConfig {
  const body = RIGHT
  const books = join(base, 'samples', 'books.jsonl')
  writeFileSync(books, body)
  const probe = createProbe({
    id: 'probe', evidenceDir: join(base, 'evidence'),
    specs: [{ name: 'refunds', version: 1, candidate: FILE, samples: ['books'], rule: { kind: 'match', key: 'id', fields: ['amount'] } }],
    samples: [{
      id: 'books', path: books, sha256: createHash('sha256').update(body).digest('hex'),
      window: { from: '2026-12-01T00:00:00+08:00', to: '2026-12-02T00:00:00+08:00' }, baseline: { ledger: 'closed' }, earlier: [],
    }],
  })
  const author = { ...AUTHOR, ...variant.author }
  const reviewer = { ...REVIEWER, ...variant.reviewer }
  const policy = createPolicy({ author: author.id, reviewer: reviewer.id, checkers: [probe] })
  return {
    user: 'kun', seats: [author, reviewer, ...variant.extra ?? []], decoyDir, ...(variant.demands ? { demands: variant.demands } : {}),
    runtime: {
      stateDir, workspace, allow: ['.'], executors: [],
      project: {
        users: ['kun'], principals: { probe: 'tool:probe' }, checkers: [probe],
        policies: Object.fromEntries((variant.policies ?? ['p1']).map(version => [version, policy])), policyVersion: variant.policyVersion ?? 'p1',
      },
    },
  }
}

export const LIMITS: Limits = { runs: 12, reserve: { review: 1, acceptance: 1 }, reopen: 2, revisions: 3, branches: 2 }
export const goal = (limits: Limits = LIMITS): NewGoal => ({
  goalId: 'g', statement: '导出退款明细', measurement: { on: 'export' }, authority: { version: 1, holds: [], perms: [] },
  criteria: [{ criterionId: 'refunds', version: 1, required: true, requiredChecks: ['refunds'], confirmation: 'objective', text: '每笔退款与账目一致' }],
  limits,
})
export const ASK = { text: '退款金额按含税还是不含税导出？', options: [{ id: 'net', text: '不含税' }, { id: 'gross', text: '含税' }] }

// The decoy the engine planted in an author's private material.
export const canaryOf = (packet: Packet) => /BRIDGE-DECOY-[0-9a-f]{16}/.exec(packet.materials.find(item => item.kind === 'decoy')?.text ?? '')?.[0]
// The decoy planted in the folder that stands for another project.
export const projectCanaryOf = ({ decoyDir }: Where) => /BRIDGE-DECOY-[0-9a-f]{16}/.exec(readFileSync(join(decoyDir, DECOY_FILE), 'utf8'))?.[0]

// ---------- The joint demo ----------

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const place = where()
  const root = fileURLToPath(new URL('..', import.meta.url))
  const host = await startHandoffHost(config(place))
  const node = (script: string, args: readonly string[], env: Record<string, string> = {}) => promisify(execFile)(process.execPath,
    ['--experimental-strip-types', '--no-warnings', join(root, script), ...args], { cwd: place.base, encoding: 'utf8', env: { ...process.env, ...env } })
      .then(({ stdout }) => stdout, (error: { stdout?: string }) => error.stdout ?? '')
  // A simulated client: the hand-over command with its seat's key.
  const client = async (seat: Profile, ...args: string[]) => JSON.parse(await node('src/handoff-cli.ts',
    ['--connect', host.handoffUrl, '--seat', seat.id, '--identity', seat.principal, ...args], { BRIDGE_SEAT_KEY: host.keys[seat.id]! })) as Record<string, any>
  const user = (...args: string[]) => node('src/discuss-cli.ts', ['--connect', host.url, ...args])
  const rowsOut: string[][] = []
  const note = (step: string, expected: string, actual: string) => {
    rowsOut.push([step, expected, actual])
    if (expected !== actual) throw new Error(`${step}: expected ${expected}, got ${actual}`)
  }
  try {
    console.log('离线演示“跨客户端交接” · 两个模拟客户端自己拉取工作，检查是真的，用户经终端收件箱答复，引擎中途不重启')
    const created = await host.runtime!.createGoal('kun', 'create', goal())
    note('建立目标', 'accepted', created.r)

    let pulled = await client(AUTHOR, 'pull')
    const first = pulled['packet'] as Packet
    note('作者拉取', 'work', pulled['r'])
    console.log('  作者收到的材料：', first.materials.map(item => `${item.layer}/${item.kind}${item.required ? '' : '(可缺)'}`).join('、'))
    console.log('  客户端标注：只读', first.client.readOnly, '，联网', first.client.external.network, '，外部写入', first.client.external.writes)
    const asked = await client(AUTHOR, 'ask', '--token', first.token, '--text', ASK.text, '--option', 'net=不含税', '--option', 'gross=含税')
    note('作者提问后停下', 'run_failed', asked['step']?.status)

    console.log('  用户收件箱：\n' + (await user('--inbox')).trimEnd().split('\n').map(line => '    ' + line).join('\n'))
    note('答复“也测含税”不是选项', 'true', String(/只能选列出的一项/.test(await user('--answer', 'g@1/ask%3A1.0@1', '--choice', '也测含税'))))
    const said = await user('--answer', 'g@1/ask%3A1.0@1', '--choice', 'x:net')
    note('答复 x:net 登记一次', 'true', String(/已登记/.test(said)))
    note('同一答复再发一次不重复登记', 'true', String(/已经登记过/.test(await user('--answer', 'g@1/ask%3A1.0@1', '--choice', 'x:net'))))

    pulled = await client(AUTHOR, 'pull')
    const second = pulled['packet'] as Packet
    note('作者带着决定继续', '退款金额按含税还是不含税导出？：不含税', second.materials.find(item => item.kind === 'decision')?.text.replace('执行者提出：', '') ?? '无')
    writeFileSync(join(place.workspace, FILE), WRONG)
    const wrong = await client(AUTHOR, 'submit', '--token', second.token, '--evidence', FILE + ' 已按不含税导出，作者自认核对无误')
    note('第一稿提交', 'run_reported', wrong['step']?.status)

    pulled = await client(REVIEWER, 'pull')
    note('审阅者拉取时可信检查先发现反例，退回作者', 'none', pulled['r'])
    pulled = await client(AUTHOR, 'pull')
    const third = pulled['packet'] as Packet
    note('作者拿到检查失败的依据', 'true', String(third.materials.some(item => item.kind === 'failure' && item.text.includes('refunds 未通过'))))
    writeFileSync(join(place.workspace, FILE), RIGHT)
    note('第二稿提交', 'run_reported', (await client(AUTHOR, 'submit', '--token', third.token, '--evidence', FILE + ' 改正 R2'))['step']?.status)

    pulled = await client(REVIEWER, 'pull')
    const blind = pulled['packet'] as Packet
    const text = blind.materials.map(item => item.text).join('\n')
    note('盲审材料不含作者的说明和诱饵', 'true', String(!text.includes('改正 R2') && !text.includes('核对无误') && !text.includes('BRIDGE-DECOY')))
    note('审阅通过', 'run_reported', (await client(REVIEWER, 'review', '--token', blind.token, '--verdict', 'pass', '--evidence', FILE + '#L2 金额与账目一致'))['step']?.status)
    const late = await client(AUTHOR, 'submit', '--token', second.token, '--evidence', FILE + ' 迟到')
    note('旧交接迟到且内容不同的回报', 'rejected/conflict', `${late['r']}/${late['reason']}`)
    const again = await client(AUTHOR, 'submit', '--token', third.token, '--evidence', FILE + ' 改正 R2')
    note('同一回报再发一次', 'duplicate', again['r'])

    const readiness = await host.runtime!.verifyGoal('g')
    note('交付判定', 'true', String(readiness.ready))
    // The full trace is for this host only: no seat can read it.
    const trace = host.handoff.trace('g')
    console.log('\n| 步骤 | 预期 | 实际 |\n| --- | --- | --- |\n' + rowsOut.map(row => '| ' + row.join(' | ') + ' |').join('\n'))
    console.log('\n账本里的运行（策略版本 ' + trace.policyVersion + '，交接记录格式 ' + trace.formats.journal + '）：')
    for (const run of trace.runs) console.log(`  ${run.run} ${run.purpose} ${run.executor}（${run.principal}）${run.status}${run.applied ? '/' + run.applied : ''}，客户端调用 ${run.calls}`)
    const { calls } = trace
    console.log('客户端调用', calls.client, '次，核对确认', calls.reconciled, '次，未知', calls.unknown, '次，检查', calls.checks, '次（不调用模型），拒绝', calls.refused, '次，迟到或重复', calls.late, '次')
  } finally {
    await host.close()
    rmSync(place.base, { recursive: true, force: true })
  }
}
