import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// One engine per state directory and per workspace, and a note of who last had the workspace.
// Design: docs/reviews/B12-claude-r3.md, 6.4 and 6.6.

const SQLITE_BUSY = 5

// A lock the operating system releases when its process ends, however it ends, so nobody has to judge
// whether an old file is stale. The file is never deleted. Never open it any other way: closing
// another handle of the same file in this process could drop the lock. Keep a reference as long as
// the lock is needed: collecting the object would close it.
class OsLock {
  readonly #db: DatabaseSync

  private constructor(db: DatabaseSync) {
    this.#db = db
  }

  static acquire(path: string, busy: string): OsLock {
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(path)
      // In exclusive mode the lock outlives the commit, so the file can hold records as well.
      db.exec('PRAGMA busy_timeout = 0')
      db.exec('PRAGMA locking_mode = EXCLUSIVE')
      db.exec('BEGIN EXCLUSIVE')
      db.exec('CREATE TABLE IF NOT EXISTS record (one INTEGER PRIMARY KEY CHECK (one = 1), body TEXT NOT NULL)')
      db.exec('CREATE TABLE IF NOT EXISTS takeovers (seq INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)')
      db.exec('COMMIT')
      return new OsLock(db)
    } catch (error) {
      db?.close()
      const { errcode, message } = error as { readonly errcode?: number, readonly message: string }
      if (errcode !== undefined && (errcode & 0xff) === SQLITE_BUSY) throw new Error(busy)
      throw new Error(`Cannot use the lock file ${path}: ${message}`)
    }
  }

  read(): Record<string, unknown> | undefined {
    const row = this.#db.prepare('SELECT body FROM record').get()
    return row && JSON.parse(String(row['body'])) as Record<string, unknown>
  }

  // Replaces the record; a take-over is noted in the same transaction.
  write(record: object, takeOver?: object): void {
    this.#db.exec('BEGIN')
    try {
      if (takeOver) this.#db.prepare('INSERT INTO takeovers (body) VALUES (?)').run(JSON.stringify(takeOver))
      this.#db.prepare('INSERT INTO record (one, body) VALUES (1, ?) ON CONFLICT (one) DO UPDATE SET body = excluded.body').run(JSON.stringify(record))
      this.#db.exec('COMMIT')
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
      throw error
    }
  }

  clear(): void {
    this.#db.exec('DELETE FROM record')
  }

  release(): void {
    if (this.#db.isOpen) this.#db.close()
  }
}

// What a user has to state before a workspace changes hands.
export interface Basis {
  // How they know that the process has ended.
  readonly process: string
  // Who wrote what is in the workspace now, and what happens to it.
  readonly ownership: string
  // What it may have done outside of the workspace.
  readonly effects: string
}

export function completeBasis(basis: Basis | undefined): basis is Basis {
  return [basis?.process, basis?.ownership, basis?.effects].every(filled)
}

// What a user has to state before a run counts as ended.
export interface RunBasis extends Basis {
  // How many calls it made, or that nobody can tell, which is not zero. Only a record: the run itself
  // was counted when it was claimed, and stays counted whatever is stated here.
  readonly calls: number | 'unknown'
}

export function completeRunBasis(basis: RunBasis | undefined): basis is RunBasis {
  if (!completeBasis(basis)) return false
  const { calls } = basis
  return calls === 'unknown' || (Number.isSafeInteger(calls) && calls >= 0)
}

function filled(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== ''
}

// Gives this state directory a workspace whose last owner no longer exists.
export interface TakeOver {
  // The id of that owner, as given in the refusal.
  readonly from: string
  readonly by: string
  readonly basis: Basis
}

interface Owner {
  readonly id: string
  // Real path of its state directory.
  readonly state: string
  readonly since: number
}

const OWN_LOCK = 'engine.lock.db'

export class EngineLock {
  readonly #own: OsLock
  readonly #workspace: OsLock
  readonly #legacy: LegacyLock
  // Nobody had the workspace before.
  readonly #fresh: boolean
  #released = false

  private constructor(own: OsLock, workspace: OsLock, legacy: LegacyLock, fresh: boolean) {
    this.#own = own
    this.#workspace = workspace
    this.#legacy = legacy
    this.#fresh = fresh
  }

  // Never waits. If anything here fails, the locks are free again and the owner is unchanged. When it
  // returns, the new owner is on disk, so that no writer can start before that.
  static acquire(state: string, workspace: string, takeOver?: TakeOver): EngineLock {
    const home = realpathSync.native(state)
    const place = realpathSync.native(workspace)
    const own = OsLock.acquire(join(home, OWN_LOCK), 'Another engine is running on this state directory')
    let shared: OsLock | undefined
    let legacy: LegacyLock | undefined
    try {
      shared = OsLock.acquire(join(dirname(place), `.${basename(place)}.bridge.lock`), 'Another engine is running on this workspace')
      const id = identify(own)
      const last = shared.read() as Owner | undefined
      const foreign = last !== undefined && !isOwner(last, id, home)
      if (foreign) requireTakeOver(last, home, takeOver)
      else if (takeOver) throw new Error('Nothing to take over')
      legacy = LegacyLock.acquire(join(home, 'engine.lock'))
      const owner: Owner = { id, state: home, since: Date.now() }
      shared.write(owner, foreign ? { ...pick(takeOver!), state: last.state, to: id, at: owner.since } : undefined)
      return new EngineLock(own, shared, legacy, last === undefined)
    } catch (error) {
      legacy?.release()
      shared?.release()
      own.release()
      throw error
    }
  }

  // The engine did not start and so left no writer. An owner that was there before stays.
  abandon(): void {
    this.release(this.#fresh)
  }

  // Settled: no writer is left whose end is unconfirmed, so any other state directory may have the workspace.
  release(settled: boolean): void {
    if (this.#released) return
    this.#released = true
    try {
      if (settled) this.#workspace.clear()
      this.#legacy.release()
    } finally {
      this.#workspace.release()
      this.#own.release()
    }
  }
}

function identify(own: OsLock): string {
  const known = own.read()?.['id']
  if (typeof known === 'string') return known
  const id = randomUUID()
  own.write({ id })
  return id
}

// A state directory that was moved is still the owner. A copy is not while the original exists,
// because the original may have newer records.
function isOwner(last: Owner, id: string, home: string): boolean {
  return last.id === id && (last.state === home || realPath(last.state) === home || idAt(last.state) !== id)
}

function requireTakeOver(last: Owner, home: string, takeOver: TakeOver | undefined): void {
  const where = `${last.state} (${last.id})`
  if (!takeOver) throw new Error('Workspace still belongs to the state directory ' + where)
  if (takeOver.from !== last.id) throw new Error('Take-over names another owner than ' + where)
  if (!filled(takeOver.by) || !completeBasis(takeOver.basis)) {
    throw new Error('Take-over needs a user and a basis for process, ownership and effects')
  }
  // Only its own records say which run is unconfirmed, so nobody may go around them.
  if (realPath(last.state) !== home && idAt(last.state) === last.id) {
    throw new Error('The owner still exists, reconcile it there: ' + where)
  }
}

function pick({ from, by, basis: { process, ownership, effects } }: TakeOver): TakeOver {
  return { from, by, basis: { process, ownership, effects } }
}

function missing(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
}

function realPath(path: string): string | undefined {
  try {
    return realpathSync.native(path)
  } catch (error) {
    if (missing(error)) return undefined
    throw new Error('The owner cannot be read: ' + path)
  }
}

// The id of a state directory that is not ours. One that runs or cannot be read counts as still there.
function idAt(state: string): string | undefined {
  const path = join(state, OWN_LOCK)
  try {
    statSync(path)
  } catch (error) {
    if (missing(error)) return undefined
    throw new Error('The owner cannot be read: ' + state)
  }
  const running = 'The owner is still running: ' + state
  let lock: OsLock | undefined
  try {
    lock = OsLock.acquire(path, running)
    const id = lock.read()?.['id']
    return typeof id === 'string' ? id : undefined
  } catch (error) {
    if ((error as Error).message === running) throw error
    throw new Error('The owner cannot be read: ' + state)
  } finally {
    lock?.release()
  }
}

// The file by which older programs recognize a running engine. Handled only while holding the locks
// above, so new programs never compete for it.
class LegacyLock {
  readonly #path: string
  readonly #token: string

  private constructor(path: string, token: string) {
    this.#path = path
    this.#token = token
  }

  static acquire(path: string): LegacyLock {
    const old = holder(path)
    // Marked `os`: written under the lock we now hold, so its process is gone, whoever has that number today.
    if (old && !old.os && alive(old.pid)) throw new Error('Another engine is running on this state directory')
    if (old) rmSync(path)
    const token = randomUUID()
    writeFileSync(path, JSON.stringify({ pid: process.pid, token, os: true }), { flag: 'wx' })
    return new LegacyLock(path, token)
  }

  release(): void {
    let current: ReturnType<typeof holder>
    // Whatever stands there instead of ours is not ours to judge or to remove.
    try { current = holder(this.#path) } catch { return }
    if (current?.token === this.#token) rmSync(this.#path)
  }
}

function holder(path: string): { readonly pid: number, readonly os: boolean, readonly token: unknown } | undefined {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (missing(error)) return undefined
    throw error
  }
  try {
    const { pid, os, token } = JSON.parse(text) as { pid?: unknown, os?: unknown, token?: unknown }
    if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) return { pid, os: os === true, token }
  } catch { /* reported below */ }
  // It may be one that an older program is writing right now: leave it to a human.
  throw new Error('Unreadable engine lock: ' + path)
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}
