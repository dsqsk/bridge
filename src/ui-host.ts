import { once } from 'node:events'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DiscussionLedger } from './discussion-ledger.ts'
import type { Launcher } from './next.ts'
import { Runtime, type RuntimeOptions } from './runtime.ts'
import { openDatabase, type Database } from './store.ts'
import { createUi, Discussions } from './ui.ts'

// One local process that holds everything the page and the terminal work on. With a project it starts the
// engine once and opens the discussions in the same bridge.db, so a goal's questions, the discussions about
// it and the decisions on both are in one database and one version. The terminal reaches it over the
// loopback address it prints (npm run discuss -- --connect <address> ...); it never opens the database itself.
//
// The host runs no work of a goal by itself: the engine is started without automatic rounds. A discussion
// runs only on an explicit confirmation or an explicit --live of the terminal, after the free checks.
// Requests cannot say who they are: every answer and decision is the configured user's.

// How discussions run here. Given the folder of the exports and a signal that stops them when the host closes.
export type LaunchWith = (context: { readonly outputDir: string, readonly signal: AbortSignal }) => Launcher

export interface ProjectHost {
  // The engine of the project, with its project. Started once, here.
  readonly runtime: RuntimeOptions
  // The one person at this machine, one of the project's users.
  readonly user: string
  // Without it, nothing runs from the page or the terminal.
  readonly launcher?: LaunchWith
  // Exports of the discussions. Default: discussions/ in the state directory.
  readonly dir?: string
  // Runs once the engine has started, before the page and the terminal are served. For examples and tests.
  readonly prepare?: (runtime: Runtime) => Promise<void>
}

export interface LocalHost {
  // Exports, and records from before B13.
  readonly dir: string
  // The ledger of discussions outside any project. Without it, everything is only read.
  readonly ledgerPath?: string
  readonly launcher?: LaunchWith
  readonly user?: string
}

export interface Host {
  readonly url: string
  readonly discussions: Discussions
  readonly runtime?: Runtime
  // Stops running discussions, waits for them, then closes the database and the engine.
  close(): Promise<void>
}

export async function startProjectHost(project: ProjectHost, port = 0): Promise<Host> {
  const { runtime: options, user } = project
  if (!options.project) throw new Error('A project host needs a project')
  if (!options.project.users.includes(user)) throw new Error('Not a user of the project: ' + user)
  const runtime = await Runtime.start({ ...options, project: { ...options.project, auto: false } })
  let database: Database | undefined
  try {
    await project.prepare?.(runtime)
    // A second connection of this process to the database the engine opened, for the discussion tables only.
    database = openDatabase(join(options.stateDir, 'bridge.db'))
    const opened = database
    return await serve({
      dir: project.dir ?? join(options.stateDir, 'discussions'), ledger: new DiscussionLedger(opened), user,
      ...(project.launcher ? { launcher: project.launcher } : {}),
    }, port, runtime, async () => {
      opened.close()
      await runtime.close()
    })
  } catch (error) {
    database?.close()
    await runtime.close()
    throw error
  }
}

export async function startLocalHost(local: LocalHost, port = 0): Promise<Host> {
  // The first run in a folder that has no .bridge yet makes it.
  if (local.ledgerPath !== undefined) await mkdir(dirname(local.ledgerPath), { recursive: true, mode: 0o700 })
  const database = local.ledgerPath === undefined ? undefined : openDatabase(local.ledgerPath)
  try {
    return await serve({
      dir: local.dir, ...(database ? { ledger: new DiscussionLedger(database) } : {}), user: local.user ?? 'local',
      ...(local.launcher ? { launcher: local.launcher } : {}),
    }, port, undefined, async () => database?.close())
  } catch (error) {
    database?.close()
    throw error
  }
}

async function serve({ dir, ledger, user, launcher }: { dir: string, ledger?: DiscussionLedger, user: string, launcher?: LaunchWith },
  port: number, runtime: Runtime | undefined, release: () => Promise<void>): Promise<Host> {
  const stop = new AbortController()
  const discussions = new Discussions({
    dir, user, ...(ledger ? { ledger } : {}), ...(launcher ? { launcher: launcher({ outputDir: dir, signal: stop.signal }) } : {}),
  })
  const server = createUi(discussions, runtime ? { desk: runtime, user } : undefined)
  await listen(server, port)
  let closing: Promise<void> | undefined
  return {
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, discussions, ...(runtime ? { runtime } : {}),
    close: () => closing ??= (async () => {
      server.closeAllConnections()
      server.close()
      stop.abort(new Error('Host closed'))
      await discussions.idle()
      await release()
    })(),
  }
}

// On the loopback address only. A port in use, perhaps by another window of this page: any free port will do.
async function listen(server: Server, port: number): Promise<void> {
  for (const attempt of port === 0 ? [0] : [port, 0]) {
    server.listen(attempt, '127.0.0.1')
    const [event] = await Promise.race([once(server, 'listening').then(() => ['listening']), once(server, 'error')]) as [unknown]
    if (event === 'listening') return
    if ((event as NodeJS.ErrnoException).code !== 'EADDRINUSE' || attempt === 0) throw event
  }
}
