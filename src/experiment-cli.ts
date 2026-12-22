import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Discussion } from './discuss.ts'
import { blindSheet, compare, readMarks } from './experiment.ts'

// npm run experiment -- sheet <discussion directory>    writes sheet.md, never overwrites it
// npm run experiment -- score <discussion directory>    reads the filled sheet.md

const [command, directory] = process.argv.slice(2)
if (!directory || (command !== 'sheet' && command !== 'score')) {
  console.error('用法：npm run experiment -- sheet|score <讨论目录>')
  process.exit(2)
}
const sheet = join(resolve(directory), 'sheet.md')
const discussion = JSON.parse(await readFile(join(resolve(directory), 'discussion.json'), 'utf8')) as Discussion
if (command === 'sheet') {
  await writeFile(sheet, blindSheet(discussion), { flag: 'wx', mode: 0o600 })
  console.log(sheet)
} else {
  console.log(JSON.stringify(compare(discussion, readMarks(await readFile(sheet, 'utf8'))), null, 2))
}
