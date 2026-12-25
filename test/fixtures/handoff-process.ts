// A hand-over host in a process of its own, killed with SIGKILL at a chosen point. Offline, temporary directories only.
//
//   pulled     the author's client holds its work and has begun to write
//   submitted  the answer is in the journal, its report not yet in the ledger
//   reported   the report is committed in the ledger, the answer not yet returned to the client
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { config, FILE, goal, RIGHT, where } from '../../examples/handoff.ts'
import { Journal, openHandoff, type Entry } from '../../src/handoff.ts'

const [, , base = '', at = 'pulled'] = process.argv
const place = where(base)
const die = (line: string) => {
  writeFileSync(1, line + '\n')
  process.kill(process.pid, 'SIGKILL')
}
// The journal is written through before the call returns, so whatever it holds is on disk when the process dies.
const add = Journal.prototype.add
Journal.prototype.add = function (this: Journal, entry: Omit<Entry, 'format' | 'seq' | 'at'>): Entry {
  const full = add.call(this, entry)
  if (at === 'submitted' && full.kind === 'submitted') die('KILLED submitted')
  if (at === 'reported' && full.kind === 'step' && full.step === 'run_reported') die('KILLED reported')
  return full
}
const opened = await openHandoff(config(place))
await opened.runtime.createGoal('kun', 'create', goal())
const pulled = await opened.handoff.pull('client-a', opened.keys['client-a']!, 'model:a')
if (pulled.r !== 'work') throw new Error('no work: ' + JSON.stringify(pulled))
writeFileSync(1, 'PULLED ' + pulled.packet.token + '\n')
if (at === 'pulled') {
  writeFileSync(join(place.workspace, FILE), 'half\n')
  die('KILLED pulled')
}
writeFileSync(join(place.workspace, FILE), RIGHT)
await opened.handoff.submit(pulled.packet.token, opened.keys['client-a']!, [FILE + ' 已导出'])
writeFileSync(1, 'STILL ALIVE\n')
process.exit(3)
