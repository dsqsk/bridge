import { spawn } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createUi } from './ui.ts'

// node --experimental-strip-types src/ui-cli.ts [--dir folder] [--port number] [--no-open]

const { values } = parseArgs({ options: {
  dir: { type: 'string', default: fileURLToPath(new URL('../.bridge/discussions', import.meta.url)) },
  port: { type: 'string', default: '4870' },
  'no-open': { type: 'boolean', default: false },
} })

const server = createUi(resolve(values.dir))
server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EADDRINUSE') throw error
  // Port taken, perhaps by another window of this page: any free port will do.
  server.listen(0, '127.0.0.1')
})
server.on('listening', () => {
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  console.log('Bridge 界面：' + url)
  console.log('只读取本机记录，不调用模型。关闭这个窗口或按 Ctrl+C 即可停止。')
  if (!values['no-open'] && process.platform === 'darwin') spawn('open', [url], { stdio: 'ignore' }).on('error', () => {})
})
server.listen(Number(values.port), '127.0.0.1')
