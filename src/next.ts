import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DISCUSSION_LIMITS, ParticipantError, type ClaimOutcome, type Proposal, type Critique } from './core/discussion.ts'

// Turns a stored decision into the next task by fixed rules, without a model. Two forms:
// a follow-up question Bridge can run now, and a brief for an agent, which the user still
// has to hand over because Bridge cannot let an agent change code yet.

export interface Source {
  readonly question: string
  readonly seats: readonly { readonly name: string, readonly proposal?: Proposal, readonly critique?: Critique }[]
  readonly outcomes: readonly ClaimOutcome[]
  readonly decision: { readonly choice: string, readonly note: string }
}

export interface NextTask {
  readonly question: string
  readonly brief: string
}

const clip = (value: string, limit: number) => value.length <= limit ? value : value.slice(0, limit) + '……（过长，已截断）'

// Undefined when the user adopted nobody and wrote no direction: there is nothing to do yet.
export function nextTask({ question, seats, outcomes, decision }: Source): NextTask | undefined {
  const seat = seats.find(item => item.name === decision.choice)
  const direction = seat ? seat.critique?.position ?? seat.proposal?.position : decision.note
  if (!direction) return undefined
  const note = seat ? decision.note : ''
  const objections = outcomes.filter(item => seat && item.id[0] === seat.name).flatMap(item =>
    item.responses.filter(response => response.stance === 'disagree').map(response => ({ claim: item.claim.text, reason: response.reason })))
  const unknowns = seat?.proposal?.unknowns ?? []

  const followUp = [
    '背景：', '之前讨论的内容：', clip(question, 1500), '',
    '我已经选定的方向：', clip(direction, 3000), '',
    ...(note ? ['我的补充：', clip(note, 1000), ''] : []),
    ...(objections.length ? ['对这个方向的反对意见，供你防范风险：',
      clip(objections.map(item => '- ' + item.reason).join('\n'), 1500), ''] : []),
    '问题：按已经选定的方向，第一步具体做什么？写清改动范围、不做什么、怎样算做成。不要重新争论方向。',
  ].join('\n')
  if (followUp.length > DISCUSSION_LIMITS.questionChars) throw new Error('Follow-up question too long')

  const brief = [
    '# 任务说明', '',
    '## 选定的方向', '', direction, '',
    ...(note ? ['## 补充要求', '', note, ''] : []),
    '## 起因', '', question, '',
    ...(objections.length ? ['## 动手前要回应的反对意见', '', ...objections.map(item => '- 针对“' + item.claim + '”：' + item.reason), ''] : []),
    ...(unknowns.length ? ['## 还不确定的事', '', ...unknowns.map(item => '- ' + item), ''] : []),
    '## 怎么做', '',
    '1. 先写出改动范围、不做什么和验收标准，等我确认后再动手。',
    '2. 只在当前项目内修改，不合并、不发布、不向外发送内容。',
    '3. 完成后给出改动说明、测试结果和没有验证的部分。', '',
  ].join('\n')
  return { question: followUp, brief }
}

export interface Readiness {
  readonly id: string
  readonly ready: boolean
  readonly reason: string
}

export interface Launcher {
  // Checks clients, login and billing. Must not call a model.
  check(): Promise<readonly Readiness[]>
  // Runs one real discussion, which spends quota. Settles when its process has ended.
  run(question: string): Promise<void>
}

// Goes through the discuss command, so the page and the terminal share one set of checks.
export function commandLauncher(root: string): Launcher {
  const command = (args: readonly string[], timeout?: number) => new Promise<{ code: number | null, output: string }>((done, fail) => {
    const child = spawn(process.execPath,
      ['--experimental-strip-types', fileURLToPath(new URL('./discuss-cli.ts', import.meta.url)), ...args],
      { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], ...(timeout ? { timeout } : {}) })
    let output = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk })
    child.on('error', fail)
    child.on('close', code => done({ code, output }))
  })
  return {
    async check() {
      const { code, output } = await command(['--', '预检'], 120_000)
      const found = [...output.matchAll(/^- (.+?)：(可用|不可用，(.*))$/gm)]
        .map(match => ({ id: match[1]!, ready: match[2] === '可用', reason: match[3] ?? '' }))
      if (code !== 0 || !found.length) throw new ParticipantError('检查没有完成。请确认 ' + join('.bridge', 'discuss.json') + ' 配置正确')
      // The command prints whoever answers first.
      return found.sort((a, b) => a.id < b.id ? -1 : 1)
    },
    async run(question) {
      await command(['--live', '--', question])
    },
  }
}
