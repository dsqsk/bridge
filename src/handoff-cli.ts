import { parseArgs } from 'node:util'

// A client's side of the hand-over (B15), against the loopback address a hand-over host prints. It never
// starts an author or any client by itself: it only pulls, asks, submits and reviews when it is run.
//
//   npm run handoff -- --connect <http://127.0.0.1:port> --seat <id> --identity <principal> pull
//   ... ask --token <t> --text <question> --option <id>=<wording> --option <id>=<wording> [--reason <text>]
//   ... submit --token <t> --evidence "<file>[#anchor] <note>" [--evidence ...]      after changing the workspace
//   ... review --token <t> --verdict pass|revise|dispute --evidence "<file>[#anchor] <note>"
//   [--usage '<json>']   what the client says it used, kept as unverified
//
// A seat sees only its own hand-overs. The full trace of a goal is for the host that started the engine.
// The seat key comes from BRIDGE_SEAT_KEY, not from the command line where other accounts may read it.
// The answer is printed as JSON. Exit 0 when it was taken or there is nothing to do, 1 when it was refused, 2 on
// a wrong command.

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    connect: { type: 'string' }, seat: { type: 'string' }, identity: { type: 'string' }, token: { type: 'string' },
    text: { type: 'string' }, option: { type: 'string', multiple: true }, reason: { type: 'string' },
    evidence: { type: 'string', multiple: true }, verdict: { type: 'string' }, usage: { type: 'string' },
  },
})

function fail(message: string): never {
  console.error(message)
  process.exit(2)
}

const [action] = positionals
const address = values.connect ?? fail('缺少 --connect')
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/.test(address)) fail('--connect 只接受本机回环地址，例如 http://127.0.0.1:4871')
const key = process.env['BRIDGE_SEAT_KEY'] ?? fail('缺少环境变量 BRIDGE_SEAT_KEY（席位密钥）')
const need = (value: string | undefined, name: string) => value ?? fail('缺少 --' + name)
let usage: { usage?: unknown } = {}
try {
  if (values.usage !== undefined) usage = { usage: JSON.parse(values.usage) as unknown }
} catch {
  fail('--usage 要写成 JSON')
}

let body: Record<string, unknown>
switch (action) {
  case 'pull':
    body = { seat: need(values.seat, 'seat'), identity: need(values.identity, 'identity') }
    break
  case 'ask': {
    const options = (values.option ?? []).map(item => {
      const at = item.indexOf('=')
      if (at < 1) fail('--option 写成 编号=说明')
      return { id: item.slice(0, at), text: item.slice(at + 1) }
    })
    body = { token: need(values.token, 'token'), asks: [{ text: need(values.text, 'text'), options }], ...(values.reason ? { reason: values.reason } : {}), ...usage }
    break
  }
  case 'submit':
    body = { token: need(values.token, 'token'), evidence: values.evidence ?? fail('缺少 --evidence'), ...usage }
    break
  case 'review':
    body = { token: need(values.token, 'token'), verdict: need(values.verdict, 'verdict'), evidence: values.evidence ?? fail('缺少 --evidence'), ...usage }
    break
  default:
    fail('要做什么：pull、ask、submit 或 review')
}

// Only the host named: a redirect, wherever it points, is an error and is not followed.
const response = await fetch(address + '/api/handoff/' + action, {
  method: 'PUT', redirect: 'error', headers: { origin: address, 'content-type': 'application/json' }, body: JSON.stringify({ ...body, key }),
})
const value = await response.json() as Record<string, unknown>
console.log(JSON.stringify(value, null, 2))
// A duplicate was taken once before: nothing new happened, which is not a failure.
process.exit(response.ok && value['r'] !== 'refused' && value['r'] !== 'rejected' ? 0 : 1)
