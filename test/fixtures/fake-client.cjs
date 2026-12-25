#!/usr/bin/env node
// Stand-in for the three native clients in discussion tests. It never contacts a model.
// scenario.json beside this script picks the family and the behaviour.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const home = path.dirname(fs.realpathSync(process.argv[1]))
const scenario = JSON.parse(fs.readFileSync(path.join(home, 'scenario.json'), 'utf8'))
const args = process.argv.slice(2)
const out = value => process.stdout.write(value + '\n')
const { family } = scenario

if (args[0] === '--version') {
  out({ codex: 'codex-cli 1.0.0', claude: '1.0.0 (Claude Code)', antigravity: '1.0.0' }[family])
} else if (args[0] === 'login' || args[0] === 'auth') {
  const log = path.join(home, 'logins')
  fs.appendFileSync(log, 'x')
  if (fs.statSync(log).size <= (scenario.loginDrops ?? 0)) process.exitCode = 1
  else if (scenario.login !== undefined) out(scenario.login)
  else out({
    codex: 'Logged in using ChatGPT',
    claude: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'someone@example.invalid' }),
    antigravity: 'Signed in as someone (Google OAuth).',
  }[family])
} else {
  const stdin = fs.readFileSync(0, 'utf8')
  const calls = path.join(home, 'calls.jsonl')
  // answers: one answer per call in order, e.g. the first round and then the critique.
  const earlier = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).length : 0
  if (scenario.answers) scenario.answer = scenario.answers[earlier]
  fs.appendFileSync(calls, JSON.stringify({
    args, stdin, env: process.env, cwd: process.cwd(), files: fs.readdirSync(process.cwd()),
  }) + '\n')
  if (scenario.hang) setInterval(() => {}, 1000)
  else if (scenario.stderr) {
    process.stderr.write(scenario.stderr)
    process.exitCode = 1
  } else if (scenario.raw !== undefined) out(scenario.raw)
  else if (family === 'codex') {
    out(JSON.stringify({ type: 'thread.started' }))
    out(JSON.stringify({ type: 'turn.started' }))
    if (scenario.reconnect) out(JSON.stringify({ type: 'error', message: 'Reconnecting... 2/5' }))
    if (scenario.tool) out(JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'command_execution' } }))
    out(JSON.stringify({ type: 'item.completed', item: { id: '2', type: 'agent_message', text: JSON.stringify(scenario.answer) } }))
    if (!scenario.cutOff) out(JSON.stringify({ type: 'turn.completed' }))
  } else if (family === 'claude') {
    out(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: scenario.answer }))
  } else {
    out(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify(scenario.answer), structured_output: scenario.answer }))
  }
}
