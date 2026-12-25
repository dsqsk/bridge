import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { NativeParticipant, recordedBilling, statedBilling, type Family, type Statement } from './participants.ts'

// The clients a discussion asks, as configured in .bridge/discuss.json. The command and the page build them
// here, so both run the same checks. Building them calls nobody.

interface Entry {
  readonly id: string
  readonly client: Family
  readonly executable: string
  readonly model?: string
  // Codex: the record written by its confirmation script, checked against live usage. It
  // must name the real path the check finds.
  readonly confirmationFile?: string
  // Other clients: what the user checked in the account settings. Real path, version and
  // account digest as the check prints them, and when.
  readonly billing?: Statement
}

// Paths in the file are taken relative to base, the folder the command runs in.
export async function loadParticipants(file: string, rawDir: string, base = process.cwd()): Promise<NativeParticipant[]> {
  const config = JSON.parse(await readFile(file, 'utf8')) as { participants: Entry[] }
  return config.participants.map(({ id, client, executable, model, confirmationFile, billing }) => {
    if (client !== 'codex' && client !== 'claude' && client !== 'antigravity') throw new Error('Unknown client: ' + client)
    return new NativeParticipant(client, {
      id, executable,
      observe: async run => {
        await mkdir(rawDir, { recursive: true, mode: 0o700 })
        await writeFile(join(rawDir, Date.now() + '-' + client + '.json'), JSON.stringify(run, null, 2), { mode: 0o600 })
      },
      ...(model ? { model } : {}),
      billing: client === 'codex'
        ? confirmationFile ? recordedBilling(resolve(base, confirmationFile)) : async () => ({ kind: 'unknown' })
        : statedBilling(billing),
    })
  })
}
