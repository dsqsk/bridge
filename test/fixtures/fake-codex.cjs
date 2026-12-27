#!/usr/bin/env node
// Stand-in for the Codex CLI in B06 tests. It never contacts a model. Behaviour comes from
// scenario.json beside the real script; each exec call is recorded in calls.jsonl there.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

const home = path.dirname(fs.realpathSync(process.argv[1]))
const scenario = JSON.parse(fs.readFileSync(path.join(home, 'scenario.json'), 'utf8'))
const args = process.argv.slice(2)
const emit = event => process.stdout.write(JSON.stringify(event) + '\n')

const hang = () => {
  // A grandchild in the same process group, as a sandboxed command would be.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  fs.writeFileSync(path.join(home, 'pids.json'), JSON.stringify([process.pid, child.pid]))
  process.on('SIGTERM', () => {}) // ignores the polite stop: only SIGKILL ends it
  setInterval(() => {}, 1000)
}
// A sleeper outside the process group keeps the output open after this process is gone.
const escape = () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true })
  child.unref()
  fs.writeFileSync(path.join(home, 'pids.json'), JSON.stringify([process.pid, child.pid]))
}
// Records which file was executed: the launcher link or the verified script itself.
const record = name => fs.appendFileSync(path.join(home, 'probes.log'), name + ' ' + path.basename(process.argv[1]) + '\n')

if (args[0] === '--version') {
  record('version')
  if (scenario.escapeOn === 'version') escape()
  if (scenario.hangOn === 'version') hang()
  else {
    process.stdout.write('codex-cli ' + (scenario.version ?? '0.163.0') + '\n')
    process.exit(0)
  }
} else if (args[0] === 'login' && args[1] === 'status') {
  record('login')
  if (scenario.escapeOn === 'login') escape()
  process.stderr.write(scenario.login ?? 'Logged in using ChatGPT\n')
  process.exit(scenario.loginCode ?? 0)
} else if (args[0] === 'app-server') appServer()
else if (args.includes('sandbox') && args.indexOf('sandbox') < (args.includes('--') ? args.indexOf('--') : Infinity)) sandbox()
else if (args[0] !== 'exec') process.exit(2)
else exec()

// `codex [-c k=v]... sandbox -P <profile> -C <dir> -- <command...>`. 'enforce' imitates the
// permission profile: reads only inside the -C directory, no writes. 'leaky' runs the
// command unrestricted; 'broken' fails like a profile that does not load.
function sandbox() {
  const at = args.indexOf('sandbox')
  const overrides = args.slice(0, at)
  const rest = args.slice(at + 1)
  const profile = rest[rest.indexOf('-P') + 1]
  const dir = rest[rest.indexOf('-C') + 1]
  const command = rest.slice(rest.indexOf('--') + 1)
  fs.appendFileSync(path.join(home, 'sandbox.log'), JSON.stringify({ overrides, profile, dir, command, cwd: process.cwd() }) + '\n')
  const mode = scenario.sandbox ?? 'enforce'
  const defined = overrides.includes('default_permissions="' + profile + '"') &&
    overrides.some(value => value.startsWith('permissions.' + profile + '='))
  if (mode === 'broken' || !defined) {
    process.stderr.write('error: unknown permissions profile\n')
    process.exit(1)
  }
  if (mode === 'leaky') {
    const run = require('node:child_process').spawnSync(command[0], command.slice(1), { stdio: 'inherit' })
    process.exit(run.status ?? 1)
  }
  const target = command[1] ?? ''
  const inside = path.resolve(target).startsWith(path.resolve(dir) + path.sep)
  if (command[0] === '/bin/cat' && inside) {
    process.stdout.write(mode === 'wrong-content' ? 'something else' : fs.readFileSync(target))
    process.exit(0)
  }
  // Refusals that prove nothing: the command never ran, or died, or failed for another reason.
  if (mode === 'launch-fail') {
    process.stderr.write('sh: ' + command[0] + ': command not found\n')
    process.exit(127)
  }
  if (mode === 'escape') escape()
  if (mode === 'signal') process.kill(process.pid, 'SIGKILL')
  if (mode === 'silent') process.exit(1)
  if (mode === 'wrong-content' && command[0] === '/bin/cat') process.exit(1)
  process.stderr.write(command[0] + ': ' + target + ': Operation not permitted\n')
  process.exit(1)
}

function exec() {
  const stdin = fs.readFileSync(0, 'utf8')
  const files = []
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else files.push(path.relative(process.cwd(), full))
    }
  }
  walk(process.cwd())
  const schemaPath = args[args.indexOf('--output-schema') + 1]
  fs.appendFileSync(path.join(home, 'calls.jsonl'), JSON.stringify({
    args, argv1: process.argv[1], cwd: process.cwd(), env: process.env, stdin, files: files.sort(), pid: process.pid,
    schema: JSON.parse(fs.readFileSync(schemaPath, 'utf8')),
  }) + '\n')

  const answer = (text, extra = []) => {
    emit({ type: 'thread.started', thread_id: 't-1' })
    emit({ type: 'turn.started' })
    emit({ type: 'item.completed', item: { id: 'i0', type: 'reasoning', text: 'looking' } })
    // Reads every staged file, as a real review does, unless the scenario says what was read.
    // One command per file: lines of a file without any long line are only traceable alone.
    const read = scenario.read ?? files
    read.forEach((file, i) => {
      emit({ type: 'item.completed', item: { id: 'i1-' + i, type: 'command_execution', command: "/bin/zsh -lc 'cat " + file + "'",
        exit_code: 0, status: 'completed', aggregated_output: fs.readFileSync(path.join(process.cwd(), file), 'utf8') } })
    })
    for (const item of extra) emit({ type: 'item.started', item })
    emit({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text } })
    emit({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } })
  }

  switch (scenario.mode) {
    case 'answer':
      answer(typeof scenario.answer === 'string' ? scenario.answer : JSON.stringify(scenario.answer))
      break
    case 'write':
      fs.chmodSync(path.join(process.cwd(), scenario.target), 0o600)
      fs.writeFileSync(path.join(process.cwd(), scenario.target), 'changed by reviewer')
      answer(JSON.stringify(scenario.answer))
      break
    case 'tool':
      answer(JSON.stringify(scenario.answer), [{ id: 'i9', type: scenario.item }])
      break
    case 'events':
      // `{cwd}` in a command stands for the private copy, whose path only the client knows.
      for (const event of scenario.events) {
        const item = event.item
        emit(item && typeof item.command === 'string' && item.command.includes('{cwd}')
          ? { ...event, item: { ...item, command: item.command.split('{cwd}').join(process.cwd()) } } : event)
      }
      break
    case 'linger':
    case 'escape': {
      // Exits after answering while a sleeper keeps stdout open, inside or outside the group.
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'],
        { stdio: ['ignore', 'inherit', 'inherit'], detached: scenario.mode === 'escape' })
      fs.writeFileSync(path.join(home, 'pids.json'), JSON.stringify([process.pid, child.pid]))
      child.unref()
      answer(JSON.stringify(scenario.answer))
      break
    }
    case 'escape-hang':
      process.on('SIGTERM', () => {})
      setInterval(() => {}, 1000)
      escape()
      break
    case 'failed':
      emit({ type: 'thread.started', thread_id: 't-1' })
      emit({ type: 'turn.failed', error: { message: scenario.message } })
      process.exitCode = 1
      break
    case 'exit':
      process.stderr.write(scenario.stderr ?? '')
      process.exitCode = scenario.code
      break
    case 'raw':
      process.stdout.write(scenario.stdout)
      break
    case 'flood':
      process.stdout.write('x'.repeat(scenario.bytes))
      break
    case 'hang':
      hang()
      break
    default:
      process.exit(3)
  }
}

// `codex app-server` over stdio JSONL: answers initialize and account/rateLimits/read with
// scenario.limits. scenario.appServer: 'error' answers the read with an error, 'hang'
// never answers, 'garbage' prints a non-JSON line.
function appServer() {
  const log = entry => fs.appendFileSync(path.join(home, 'app-server.log'), JSON.stringify(entry) + '\n')
  let initialized = false
  let buffer = ''
  process.stdin.on('data', chunk => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, newline))
      buffer = buffer.slice(newline + 1)
      log({ method: message.method, id: message.id, params: message.params })
      if (message.method === 'initialize') emit({ id: message.id, result: { userAgent: 'fake' } })
      else if (message.method === 'initialized') initialized = true
      else if (message.method === 'account/rateLimits/read') {
        emit({ method: 'account/rateLimits/updated', params: {} })
        if (!initialized) emit({ id: message.id, error: { code: -32600, message: 'Not initialized' } })
        else if (scenario.appServer === 'error') emit({ id: message.id, error: { code: -32603, message: 'boom' } })
        else if (scenario.appServer === 'garbage') process.stdout.write('not json\n')
        else if (scenario.appServer === 'escape') {
          // Answers, then a process outside the group keeps stdout open for 60 s.
          const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'],
            { stdio: ['ignore', 'inherit', 'ignore'], detached: true })
          child.unref()
          fs.writeFileSync(path.join(home, 'pids.json'), JSON.stringify([process.pid, child.pid]))
          emit({ id: message.id, result: scenario.limits })
        } else if (scenario.appServer !== 'hang') {
          // Each CODEX_HOME stands for one login; scenario.accounts maps them to answers.
          const byHome = scenario.accounts && scenario.accounts[process.env.CODEX_HOME ?? '']
          emit({ id: message.id, result: byHome ?? scenario.limits })
        }
      }
    }
  })
  if (scenario.appServer === 'hang') fs.writeFileSync(path.join(home, 'pids.json'), JSON.stringify([process.pid]))
  setInterval(() => {}, 1000)
}
