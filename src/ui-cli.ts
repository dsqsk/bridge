import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { nativeLauncher } from './next.ts'
import { startLocalHost, startProjectHost, type Host, type LaunchWith, type ProjectHost } from './ui-host.ts'

// node --experimental-strip-types src/ui-cli.ts [--project module.ts] [--dir folder] [--port number] [--no-open]
//
// --project: a module whose default export is the project (ProjectHost), or a function that returns it. The
// engine starts once, here, without automatic rounds; the page and `npm run discuss -- --connect <address>`
// answer its questions and run discussions about its goals, in its bridge.db, with the project's own launcher
// only. A project without one runs no discussion here. See examples/desk.ts.
// Without it: the discussions of this folder, in .bridge/discussions.db, and the records from before B13.

const root = fileURLToPath(new URL('..', import.meta.url))
const home = resolve(root, '.bridge/discussions')

const { values } = parseArgs({ options: {
  project: { type: 'string' },
  dir: { type: 'string', default: home },
  port: { type: 'string', default: '4870' },
  'no-open': { type: 'boolean', default: false },
} })

// The discussions run with the clients of .bridge/discuss.json, after the free checks and a confirmation.
const native: LaunchWith = ({ outputDir, signal }) => nativeLauncher(root, { outputDir, signal })
const port = Number(values.port)
let host: Host
if (values.project !== undefined) {
  const loaded = (await import(pathToFileURL(resolve(values.project)).href) as { default: ProjectHost | (() => ProjectHost | Promise<ProjectHost>) }).default
  const project = typeof loaded === 'function' ? await loaded() : loaded
  // Only the launcher the project names. Without one, nothing runs from this host: it never falls back to the
  // clients of this machine.
  host = await startProjectHost(project, port)
} else {
  const dir = resolve(values.dir)
  // The discuss command writes to the project's own folder, so only that one is a ledger here.
  host = await startLocalHost(dir === home ? { dir, ledgerPath: resolve(root, '.bridge/discussions.db'), launcher: native } : { dir }, port)
}

console.log('Bridge 界面：' + host.url)
if (host.runtime) console.log('终端：npm run discuss -- --connect ' + host.url + ' --inbox')
if (!host.discussions.runnable) console.log('这里没有指定讨论的执行方式，只能查看和答复，不能发起或执行讨论。')
console.log('只有你在页面上确认执行，或在终端加 --live 时才会调用模型。关闭这个窗口或按 Ctrl+C 即可停止，进行中的讨论也会中断。')
if (!values['no-open'] && process.platform === 'darwin') spawn('open', [host.url], { stdio: 'ignore' }).on('error', () => {})
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void host.close().finally(() => process.exit(0)) })
}
