// A hand-over host in a process of its own, killed while the author's client holds its work and has begun to
// write. Offline, temporary directories only.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { config, FILE, goal, where } from '../../examples/handoff.ts'
import { openHandoff } from '../../src/handoff.ts'

const [, , base = ''] = process.argv
const place = where(base)
const opened = await openHandoff(config(place))
await opened.runtime.createGoal('kun', 'create', goal())
const pulled = await opened.handoff.pull('client-a', opened.keys['client-a']!, 'model:a')
if (pulled.r !== 'work') throw new Error('no work: ' + JSON.stringify(pulled))
writeFileSync(join(place.workspace, FILE), 'half\n')
process.stdout.write('PULLED ' + pulled.packet.token + '\n', () => { process.kill(process.pid, 'SIGKILL') })
setTimeout(() => { process.stdout.write('STILL ALIVE\n'); process.exit(3) }, 10_000)
