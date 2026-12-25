// A separate process that uses the engine lock, for lock.test.ts and runtime tests.
import { existsSync, mkdirSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { EngineLock } from '../../src/lock.ts'

const [, , role = '', state = '', workspace = '', extra = '', nth = '1'] = process.argv
const say = (line: string) => process.stdout.write(line + '\n')
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

switch (role) {
  // Keeps both locks until it is killed.
  case 'hold': {
    const lock = EngineLock.acquire(state, workspace)
    say('HELD')
    setInterval(() => lock, 1000)
    break
  }
  // Starts trying at a given moment. The marker directory shows whether somebody else is inside.
  case 'compete': {
    const marker = join(workspace, '..', 'inside')
    while (Date.now() < Number(extra)) await sleep(1)
    const end = Date.now() + 3000
    let result = 'never'
    while (result === 'never' && Date.now() < end) {
      try {
        const lock = EngineLock.acquire(state, workspace)
        try {
          mkdirSync(marker)
          await sleep(8)
          rmdirSync(marker)
          result = 'alone'
        } catch {
          result = 'overlap'
        }
        lock.release(true)
      } catch (error) {
        const { message } = error as Error
        if (!/Another engine|still belongs/.test(message)) result = 'error ' + message
        else await sleep(1)
      }
    }
    say('DONE ' + result)
    process.exit(0)
  }
  // Dies right before or right after the n-th SQL statement that matches.
  case 'die-before':
  case 'die-after': {
    const match = new RegExp(extra)
    let left = Number(nth)
    const die = () => process.kill(process.pid, 'SIGKILL')
    const { exec, prepare } = DatabaseSync.prototype
    const around = <T>(sql: string, run: () => T): T => {
      if (!match.test(sql) || --left !== 0) return run()
      if (role === 'die-before') die()
      const result = run()
      die()
      return result
    }
    DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) { around(sql, () => exec.call(this, sql)) }
    DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) { return around(sql, () => prepare.call(this, sql)) }
    EngineLock.acquire(state, workspace)
    say('NOT REACHED ' + existsSync(state))
    process.exit(1)
  }
}
