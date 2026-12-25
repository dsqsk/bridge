// An engine in a process of its own that is killed at a chosen moment. Offline, temporary directories only.
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import promises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Runtime } from '../../src/runtime.ts'
import { answer, goal, mock, page, probe, project, type Turn } from './project.ts'

const [, , role = '', base = '', name = 'A'] = process.argv
const workspace = join(base, 'workspace')
const say = (line: string) => process.stdout.write(line + '\n')
const die = () => { process.kill(process.pid, 'SIGKILL') }

// Starts a process that goes on writing after this one has been killed.
const writer: Turn = () => new Promise(() => {
  const file = join(workspace, 'out.txt')
  const child = spawn(process.execPath, ['-e', `setInterval(() => require('node:fs').appendFileSync(${JSON.stringify(file)}, 'x'), 5)`],
    { stdio: 'ignore', detached: true })
  child.unref()
  say('CHILD ' + child.pid)
  setTimeout(started, 150)
})
let started = die

const check = probe()
const open = (turns: Turn[]) => Runtime.start({
  stateDir: join(base, name), workspace, allow: ['.'], executors: [mock('author', turns), mock('reviewer')], project: project([check]),
})
// Dies right before or right after the next commit.
const dieAtCommit = (when: 'before' | 'after') => {
  const { exec } = DatabaseSync.prototype
  DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
    if (sql === 'COMMIT' && when === 'before') die()
    exec.call(this, sql)
    if (sql === 'COMMIT') die()
  }
}

switch (role) {
  case 'idle':
    await open([])
    die()
    break
  case 'ticket': {
    const runtime = await open([writer])
    await runtime.submit({ id: 't', goal: '写入', criteria: ['x'], author: 'author', reviewer: 'reviewer', maxRevisions: 1 })
    await runtime.step()
    break
  }
  // The user cancels while the author works. The engine dies when it is about to tell the author.
  case 'cancel': {
    const runtime = await open([writer])
    await runtime.createGoal('kun', 'c1', goal())
    AbortController.prototype.abort = die
    started = () => { runtime.command('kun', 'x1', { kind: 'cancel', goalId: 'g', reason: '不需要了' }) }
    await runtime.step()
    break
  }
  case 'create-before': {
    const runtime = await open([])
    dieAtCommit('before')
    await runtime.createGoal('kun', 'c1', goal())
    break
  }
  // Dies while it writes a manifest, with half of it on disk.
  case 'save-torn': {
    const runtime = await open([])
    promises.writeFile = async (path, body) => {
      writeFileSync(String(path), String(body).slice(0, 40))
      die()
    }
    syncBuiltinESMExports()
    await runtime.createGoal('kun', 'c1', goal())
    break
  }
  case 'answer-before':
  case 'answer-after': {
    const runtime = await open([() => { throw new Error('crash') }])
    await runtime.createGoal('kun', 'c1', goal())
    await runtime.step()
    dieAtCommit(role === 'answer-before' ? 'before' : 'after')
    runtime.command('kun', 'a1', answer('ask:1.0', 'retry'))
    break
  }
  // Dies around the commit that records the author's report.
  case 'report-before':
  case 'report-after': {
    const runtime = await open([() => {
      writeFileSync(page(workspace), 'header\n')
      setImmediate(() => dieAtCommit(role === 'report-before' ? 'before' : 'after'))
      return { kind: 'submitted', artifact: { kind: 'code', snapshot: '自称', evidence: ['src/export.ts'] } }
    }])
    await runtime.createGoal('kun', 'c1', goal())
    await runtime.step()
    break
  }
}
setTimeout(() => { say('STILL ALIVE'); process.exit(3) }, 10_000)
