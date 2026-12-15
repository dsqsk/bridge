import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { sealManifest, type Manifest } from './artifacts.ts'
import type { CodexReviewer, CommandObservation } from './codex.ts'
import { confirmedReviewer } from './codex-billing.ts'

// B06.5: how the Runtime gets a real Codex reviewer. Offline stays the default: nothing in
// the Runtime, the demo or the tests creates a real client unless a caller asks for one here
// with allowLive: true and a stored billing confirmation exists. Every dispatch still runs
// all CodexReviewer checks (client, login, billing, isolation), so a stale or changed setup
// blocks the run and the Runtime moves the ticket to needs_human.

export interface LiveCodexOptions {
  // Explicit opt-in to calling the real client, which consumes the user's plan quota.
  readonly allowLive: true
  // The Runtime's state directory; manifests are read from it.
  readonly stateDir: string
  // Stored confirmation written by the user (see .bridge/b06/confirm.ts).
  readonly confirmationFile: string
  // The codex launcher, e.g. the result of `command -v codex`.
  readonly executable: string
  readonly id?: string
  readonly scratch?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly timeoutMs?: number
  readonly killGraceMs?: number
  readonly observe?: (command: CommandObservation) => void
}

export async function liveCodexReviewer(options: LiveCodexOptions): Promise<CodexReviewer> {
  if (options.allowLive !== true) throw new Error('Live Codex review needs allowLive: true')
  for (const path of [options.stateDir, options.confirmationFile, options.executable]) {
    if (!isAbsolute(path)) throw new Error('Live Codex paths must be absolute')
  }
  const stateDir = resolve(options.stateDir)
  const scratch = resolve(options.scratch ?? tmpdir())
  // Review copies must never land in, or contain, the engine's state.
  if (inside(stateDir, scratch) || inside(scratch, stateDir)) throw new Error('Scratch must lie outside the state directory')
  const reviewer = await confirmedReviewer({
    id: options.id ?? 'codex',
    executable: options.executable,
    confirmationFile: options.confirmationFile,
    manifest: stateManifestLoader(stateDir),
    scratch,
    ...(options.env ? { env: options.env } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
    ...(options.observe ? { observe: options.observe } : {}),
  })
  if (!reviewer) throw new Error('No valid billing confirmation: live Codex review stays off')
  return reviewer
}

const SNAPSHOT_ID = /^sha256:([0-9a-f]{64})$/

// Reads a manifest the Runtime stored (<stateDir>/manifests/<hex>.json) and accepts it only
// if resealing its body gives the snapshot ID that was asked for.
export function stateManifestLoader(stateDir: string): (snapshot: string) => Promise<Manifest> {
  return async snapshot => {
    const match = SNAPSHOT_ID.exec(snapshot)
    if (!match) throw new Error('Invalid snapshot ID')
    const body = JSON.parse(await readFile(join(stateDir, 'manifests', match[1] + '.json'), 'utf8')) as Manifest
    const sealed = sealManifest({ baseline: body.baseline, paths: body.paths, files: body.files, deleted: body.deleted })
    if (sealed.id !== snapshot || body.id !== snapshot) throw new Error('Manifest does not match snapshot')
    return sealed
  }
}

function inside(parent: string, child: string) {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path))
}
