import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { quotaBilling, readConfirmation } from './codex-billing.ts'
import { discuss } from './discuss.ts'
import { NativeParticipant, statedBilling, type Family } from './participants.ts'

// npm run discuss -- [--config file] [--live] [--review material.txt] "question"
// --review appends the file to the question and asks for defects in it.
// Without --live it only checks clients, login and billing and shows what would be called.

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { config: { type: 'string', default: '.bridge/discuss.json' }, live: { type: 'boolean', default: false }, review: { type: 'string' } },
})
const task = positionals.join(' ').trim()
if (!task) {
  console.error('用法：npm run discuss -- [--config 文件] [--live] "问题"')
  process.exit(2)
}

const question = values.review ? task + '\n\n' + await readFile(resolve(values.review), 'utf8') : task

interface Entry {
  readonly id: string
  readonly client: Family
  readonly executable: string
  readonly model?: string
  // Codex: the record written by its confirmation script, checked against live usage.
  readonly confirmationFile?: string
  // Other clients: the version and time the user checked the account settings.
  readonly billing?: { readonly version: string, readonly confirmedAt: string }
}

const file = resolve(values.config)
const config = JSON.parse(await readFile(file, 'utf8')) as { participants: Entry[] }
const rawDir = resolve('.bridge/raw')
const participants = config.participants.map(({ id, client, executable, model, confirmationFile, billing }) => {
  if (client !== 'codex' && client !== 'claude' && client !== 'antigravity') throw new Error('Unknown client: ' + client)
  return new NativeParticipant(client, {
    id, executable,
    observe: async run => {
      await mkdir(rawDir, { recursive: true, mode: 0o700 })
      await writeFile(join(rawDir, Date.now() + '-' + client + '.json'), JSON.stringify(run, null, 2), { mode: 0o600 })
    },
    ...(model ? { model } : {}),
    billing: client === 'codex'
      ? quotaBilling({ confirmation: async () => confirmationFile ? readConfirmation(resolve(confirmationFile)) : undefined })
      : statedBilling(billing),
  })
})

const stop = new AbortController()
process.once('SIGINT', () => stop.abort())

if (!values.live) {
  console.log('预检：不调用模型，不消耗额度。')
  await Promise.all(participants.map(async item => {
    const state = await item.check(stop.signal).then(() => '可用', (error: Error) => '不可用，' + error.message)
    console.log('- ' + item.id + '：' + state)
  }))
  console.log('加上 --live 后，每个可用的参与者最多被调用 2 次，合计最多 ' + participants.length * 2 + ' 次。')
} else {
  const { discussion, directory } = await discuss({
    question, kind: values.review ? 'review' : 'question', participants, outputDir: resolve('.bridge/discussions'), signal: stop.signal,
  })
  console.log(await readFile(join(directory, 'report.md'), 'utf8'))
  console.log('记录：' + directory)
  if (discussion.status !== 'complete') process.exitCode = 1
}
