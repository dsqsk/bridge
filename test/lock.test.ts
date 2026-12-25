import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { EngineLock, type TakeOver } from '../src/lock.ts'

const PROGRAM = fileURLToPath(new URL('./fixtures/lock-process.ts', import.meta.url))
const NODE = ['--experimental-strip-types', '--no-warnings', PROGRAM]
const basis = { process: '活动监视器里已没有它', ownership: '工作区改动由旧进程写入，不采用', effects: '没有联网或外部操作' }

function place(t: test.TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'bridge-b12-lock-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  for (const name of ['Ws', 'a', 'b', 'c']) mkdirSync(join(base, name))
  const held: EngineLock[] = []
  t.after(() => { for (const lock of held) lock.release(true) })
  return {
    base, workspace: join(base, 'Ws'), at: (name: string) => join(base, name),
    take(state: string, workspace = 'Ws', takeOver?: TakeOver) {
      const lock = EngineLock.acquire(join(base, state), join(base, workspace), takeOver)
      held.push(lock)
      return lock
    },
  }
}

// Runs a helper process and stops it when the test ends.
function helper(t: test.TestContext, ...args: string[]) {
  const child: ChildProcess = spawn(process.execPath, [...NODE, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout!.on('data', chunk => { output += chunk })
  child.stderr!.on('data', chunk => { output += 'STDERR ' + chunk })
  const ended = new Promise<string>(resolve => child.on('close', () => resolve(output)))
  t.after(async () => { child.kill('SIGKILL'); await ended })
  const says = async (text: string) => {
    for (let i = 0; i < 2000 && !output.includes(text) && child.exitCode === null; i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(output.includes(text), output)
  }
  return { child, ended, says }
}

const ownerIn = (message: string) => /\(([0-9a-f-]{36})\)/.exec(message)?.[1] ?? ''
function refusal(run: () => unknown): string {
  try { run() } catch (error) { return (error as Error).message }
  assert.fail('was not refused')
}
const records = (workspaceLock: string, table: string) => {
  const db = new DatabaseSync(workspaceLock, { readOnly: true })
  try {
    return db.prepare(`SELECT body FROM ${table}`).all().map(row => JSON.parse(String(row['body'])) as Record<string, unknown>)
  } finally {
    db.close()
  }
}

test('W2 one process cannot take a lock twice, and a refused attempt does not loosen it', t => {
  const { at, take, workspace } = place(t)
  symlinkSync(workspace, at('link'))
  const lock = take('a')
  assert.throws(() => take('a', 'b'), /Another engine is running on this state directory/)
  assert.throws(() => take('b'), /Another engine is running on this workspace/)
  assert.throws(() => take('b', 'link'), /Another engine is running on this workspace/)
  if (existsSync(at('ws'))) assert.throws(() => take('b', 'ws'), /Another engine is running on this workspace/, 'other letter case')
  assert.throws(() => take('b'), /Another engine is running on this workspace/, 'still held')
  const other = spawnSync(process.execPath, [...NODE, 'compete', at('b'), workspace, String(Date.now() - 2900)], { encoding: 'utf8' })
  assert.match(other.stdout, /DONE never/, 'also for another process')
  lock.release(true)
  take('b').release(true)
  assert.equal(existsSync(join(at('a'), 'engine.lock')), false, 'the file for older programs is gone after a clean end')
})

test('W2 the lock file of an older program counts by its process, one of our own by the lock', t => {
  const { at, take } = place(t)
  const old = join(at('a'), 'engine.lock')
  const alive = process.ppid
  const gone = spawnSync(process.execPath, ['-e', '']).pid

  writeFileSync(old, JSON.stringify({ pid: alive, token: 'x' }))
  assert.throws(() => take('a'), /Another engine is running on this state directory/)
  writeFileSync(old, JSON.stringify({ pid: gone, token: 'x' }))
  take('a').release(true)
  // Left by a new program that is gone; another process has its number today.
  writeFileSync(old, JSON.stringify({ pid: alive, token: 'x', os: true }))
  const lock = take('a')
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(old, 'utf8')) as object).sort(), ['os', 'pid', 'token'])
  lock.release(true)
  writeFileSync(old, '')
  assert.throws(() => take('a'), /Unreadable engine lock/)
  rmSync(old)
  take('b').release(true) // the refusals above left no owner
})

for (const mode of ['start', 'kill'] as const) {
  test(`W${mode === 'start' ? 1 : 2} processes that ${mode === 'start' ? 'start together' : 'take over from a killed one'} never hold a lock at once`, async t => {
    for (let round = 0; round < 3; round++) {
      const { at, workspace } = place(t)
      symlinkSync(workspace, at('link'))
      let holder: ReturnType<typeof helper> | undefined
      if (mode === 'kill') {
        holder = helper(t, 'hold', at('a'), workspace)
        await holder.says('HELD')
      } else {
        writeFileSync(join(at('a'), 'engine.lock'), JSON.stringify({ pid: spawnSync(process.execPath, ['-e', '']).pid, token: 'old' }))
      }
      const when = Date.now() + 400
      // Two on the same state directory. The third one uses another, and reaches the workspace through a link.
      const others = [['a', workspace], ['a', workspace], ['b', at('link')]] as const
      const running = others.map(([state, path]) => helper(t, 'compete', at(state), path, String(when)))
      if (holder) {
        await new Promise(resolve => setTimeout(resolve, when + 5 - Date.now()))
        holder.child.kill('SIGKILL')
      }
      const results = await Promise.all(running.map(item => item.ended))
      // After a kill the workspace stays with state directory a until that has ended cleanly.
      for (const result of results) assert.equal(result.trim(), 'DONE alone')
    }
  })
}

test('W7 a workspace whose owner is gone needs a complete confirmation that names it', t => {
  const { at, take } = place(t)
  take('a').release(false)
  const refused = refusal(() => take('b'))
  assert.match(refused, /still belongs to the state directory .*\/a /)
  const from = ownerIn(refused)
  const good = { from, by: 'user:kun', basis }

  assert.throws(() => take('b', 'Ws', good), /still exists, reconcile it there/)
  rmSync(at('a'), { recursive: true })
  mkdirSync(at('a'))
  assert.throws(() => take('a'), /still belongs/, 'a new directory at the old path is not the old owner')
  assert.throws(() => take('b', 'Ws', { ...good, from: 'x' }), /names another owner/)
  assert.throws(() => take('b', 'Ws', { ...good, by: ' ' }), /needs a user and a basis/)
  for (const key of ['process', 'ownership', 'effects']) {
    assert.throws(() => take('b', 'Ws', { ...good, basis: { ...basis, [key]: ' ' } }), /needs a user and a basis/, key)
    assert.throws(() => take('b', 'Ws', { ...good, basis: { ...basis, [key]: undefined } as unknown as typeof basis }), /needs a user and a basis/, key)
  }
  assert.throws(() => take('b', 'Ws', { from, by: 'user:kun' } as unknown as TakeOver), /needs a user and a basis/)

  take('b', 'Ws', good).release(true)
  const [entry, ...rest] = records(at('.Ws.bridge.lock'), 'takeovers')
  assert.deepEqual(rest, [])
  assert.deepEqual([entry?.['from'], entry?.['by'], entry?.['basis']], [from, 'user:kun', basis])
  assert.match(String(entry?.['state']), /\/a$/)
  assert.throws(() => take('b', 'Ws', good), /Nothing to take over/, 'the confirmation does not stay valid')
})

test('W7 a new directory at the old path can take over as well', t => {
  const { at, take } = place(t)
  take('a').release(false)
  const from = ownerIn(refusal(() => take('b')))
  rmSync(at('a'), { recursive: true })
  mkdirSync(at('a'))
  const lock = take('a', 'Ws', { from, by: 'user:kun', basis })
  assert.throws(() => take('b'), /Another engine is running on this workspace/)
  lock.release(true)
})

test('W7 an owner that runs or cannot be read counts as still there', async t => {
  const { at, take, workspace } = place(t)
  take('a').release(false)
  const from = ownerIn(refusal(() => take('b')))
  const good = { from, by: 'user:kun', basis }
  // It runs, but on another workspace.
  const elsewhere = helper(t, 'hold', at('a'), at('c'))
  await elsewhere.says('HELD')
  assert.throws(() => EngineLock.acquire(at('b'), workspace, good), /still running/)
  elsewhere.child.kill('SIGKILL')
  await elsewhere.ended
  writeFileSync(join(at('a'), 'engine.lock.db'), 'not a database, but long enough to be looked at as one')
  assert.throws(() => take('b', 'Ws', good), /cannot be read/)
  // Moved aside by the user, it no longer is where the owner was.
  renameSync(at('a'), at('aside'))
  take('b', 'Ws', good).release(true)
})

test('W8 a moved state directory stays the owner, a copy beside it does not', t => {
  const { at, take } = place(t)
  take('a').release(false)
  cpSync(at('a'), at('copy'), { recursive: true })
  assert.throws(() => take('copy'), /still belongs/)
  rmSync(at('copy'), { recursive: true })
  renameSync(at('a'), at('moved'))
  take('moved').release(false)
  // Reached through a link at its old path it is still the same directory.
  renameSync(at('moved'), at('again'))
  symlinkSync(at('again'), at('moved'))
  take('again').release(true)
  take('b').release(true)
})

test('W9 only a start that found no owner leaves none behind when it fails', t => {
  const { take } = place(t)
  take('a').abandon()
  take('b').release(false)
  take('b').abandon()
  assert.throws(() => take('a'), /still belongs/)
  take('b').release(true)
  take('a').release(true)
})

// On a first start the ownership is the second record and the fourth commit.
for (const [role, sql, nth, owned] of [
  ['die-after', 'CREATE TABLE IF NOT EXISTS record', '1', false],
  ['die-before', '^INSERT INTO record', '1', false],
  ['die-before', '^COMMIT$', '4', false],
  ['die-after', '^COMMIT$', '4', true],
] as const) {
  test(`W9 killed ${role === 'die-before' ? 'before' : 'after'} "${sql}" number ${nth}: the same state directory starts again`, t => {
    const { at, take, workspace } = place(t)
    const { signal, stdout } = spawnSync(process.execPath, [...NODE, role, at('a'), workspace, sql, nth], { encoding: 'utf8' })
    assert.equal(signal, 'SIGKILL', stdout)
    if (owned) assert.throws(() => take('b'), /still belongs/)
    else take('b').release(true)
    take('a').release(true)
    take('b').release(true)
  })
}

test('a place where no lock can be written is refused with the reason', t => {
  const { at, take } = place(t)
  mkdirSync(at('outer/ws'), { recursive: true })
  chmodSync(at('outer'), 0o555)
  try {
    assert.throws(() => take('a', 'outer/ws'), /Cannot use the lock file .*outer\/\.ws\.bridge\.lock/)
  } finally {
    chmodSync(at('outer'), 0o755)
  }
  take('a').release(true)
})
