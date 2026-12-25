import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Discussion } from './discuss.ts'
import { blindSheet, compare, exposed, readMarks } from './experiment.ts'

// npm run experiment -- sheet <discussion directory>    writes sheet.md, never overwrites it
// npm run experiment -- score <discussion directory>    reads the filled sheet.md
//
// A review scored on the page has scored.md: the first score, which the page revealed and never replaces.
// It counts here as well, before sheet.md, so both read the same score even when sheet.md was lost or
// filled again by hand. Such a review gets no new sheet. A review without scored.md is read as before.

const [command, directory] = process.argv.slice(2)
if (!directory || (command !== 'sheet' && command !== 'score')) {
  console.error('用法：npm run experiment -- sheet|score <讨论目录>')
  process.exit(2)
}
const sheet = join(resolve(directory), 'sheet.md')
const scored = await readFile(join(resolve(directory), 'scored.md'), 'utf8').catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return undefined
  throw error
})
const discussion = JSON.parse(await readFile(join(resolve(directory), 'discussion.json'), 'utf8')) as Discussion
if (command === 'sheet') {
  if (scored !== undefined) {
    console.error('这场审阅已在网页打分并揭晓，不再生成打分表。')
    process.exit(1)
  }
  if (exposed(discussion).length) {
    console.error('意见里有身份线索，这场审阅不能作为盲样打分，不生成打分表。')
    process.exit(1)
  }
  await writeFile(sheet, blindSheet(discussion), { flag: 'wx', mode: 0o600 })
  console.log(sheet)
} else {
  console.log(JSON.stringify(compare(discussion, readMarks(scored ?? await readFile(sheet, 'utf8'))), null, 2))
}
