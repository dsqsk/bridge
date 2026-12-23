import { spawn } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { commandLauncher } from './next.ts'
import { createUi } from './ui.ts'

// node --experimental-strip-types src/ui-cli.ts [--dir folder] [--port number] [--no-open]

const root = fileURLToPath(new URL('..', import.meta.url))
const home = resolve(root, '.bridge/discussions')

const { values } = parseArgs({ options: {
  dir: { type: 'string', default: home },
  port: { type: 'string', default: '4870' },
  'no-open': { type: 'boolean', default: false },
} })

// The discuss command always writes to the project's own folder, so only that one can run.
const dir = resolve(values.dir)
const server = createUi(dir, dir === home ? commandLauncher(root) : undefined)
server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EADDRINUSE') throw error
  // Port taken, perhaps by another window of this page: any free port will do.
  server.listen(0, '127.0.0.1')
})
server.on('listening', () => {
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  console.log('Bridge 界面：' + url)
  console.log('只有你在页面上确认执行时才会调用模型。关闭这个窗口或按 Ctrl+C 即可停止，进行中的讨论也会中断。')
  if (!values['no-open'] && process.platform === 'darwin') spawn('open', [url], { stdio: 'ignore' }).on('error', () => {})
})
server.listen(Number(values.port), '127.0.0.1')
