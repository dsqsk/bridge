import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { isAbsolute, join, posix, resolve } from 'node:path'

// Immutable snapshot manifests for authored work. The manifest ID is a digest of
// sorted relative paths, content digests, sizes, deletions and the baseline. Times,
// permissions and traversal order never reach the digest.

const FORMAT = 'bridge-manifest/1'
const HEX64 = /^[0-9a-f]{64}$/

export interface ManifestFile {
  readonly path: string
  readonly sha256: string
  readonly size: number
}

export interface Manifest {
  readonly format: typeof FORMAT
  readonly id: string
  readonly baseline: string | null
  readonly paths: readonly string[]
  readonly files: readonly ManifestFile[]
  readonly deleted: readonly string[]
}

export type RejectReason = 'unauthorized' | 'symlink' | 'sensitive' | 'special' | 'missing'

export interface Rejection {
  readonly path: string
  readonly reason: RejectReason
}

export interface Snapshot {
  readonly manifest: Manifest
  // Diagnostics only: rejected entries are never evidence and do not affect the ID.
  readonly rejected: readonly Rejection[]
}

export interface CreateOptions {
  // Absolute workspace directory. Every manifest path is relative to it.
  readonly root: string
  // Relative paths the mandate authorizes. '.' authorizes the whole workspace.
  readonly allow: readonly string[]
  // Relative files or directories to capture. Defaults to the authorized paths.
  readonly paths?: readonly string[]
  // Previous accepted manifest. Its files missing now are recorded as deleted.
  readonly baseline?: Manifest
}

export type Problem = 'manifest' | 'missing' | 'modified' | 'unexpected' | 'reappeared'

export interface Issue {
  readonly path: string
  readonly problem: Problem
}

export interface Verification {
  readonly ok: boolean
  readonly issues: readonly Issue[]
}

export async function createManifest(options: CreateOptions): Promise<Snapshot> {
  const root = requireRoot(options.root)
  const allow = options.allow.map(normalize)
  if (!allow.length) throw new Error('Empty authorization')
  if (options.baseline) requireSealed(options.baseline)

  const rejected: Rejection[] = []
  const paths: string[] = []
  for (const requested of (options.paths ?? options.allow).map(normalize)) {
    if (allow.some(scope => covers(scope, requested))) paths.push(requested)
    else rejected.push({ path: display(requested), reason: 'unauthorized' })
  }
  const scope = minimal(paths)
  const { files, rejected: found } = await collect(root, scope)
  rejected.push(...found)

  const present = new Set(files.map(file => file.path))
  const deleted = (options.baseline?.files ?? [])
    .map(file => file.path)
    .filter(path => scope.some(prefix => covers(prefix, path)) && !present.has(path))

  return Object.freeze({
    manifest: sealManifest({ baseline: options.baseline?.id ?? null, paths: scope.map(display), files, deleted }),
    rejected: Object.freeze(sortBy(rejected, item => item.path + '\0' + item.reason).map(item => Object.freeze(item))),
  })
}

// Recomputes the ID and compares every captured path with the workspace.
export async function verifyManifest(rootPath: string, manifest: Manifest): Promise<Verification> {
  const root = requireRoot(rootPath)
  await realRoot(root)
  try {
    requireSealed(manifest)
  } catch {
    return Object.freeze({ ok: false, issues: Object.freeze([Object.freeze({ path: '', problem: 'manifest' as const })]) })
  }

  const issues: Issue[] = []
  const { files } = await collect(root, manifest.paths.map(normalize))
  const current = new Map(files.map(file => [file.path, file]))
  for (const expected of manifest.files) {
    const actual = current.get(expected.path)
    if (!actual) issues.push({ path: expected.path, problem: 'missing' })
    else if (actual.sha256 !== expected.sha256 || actual.size !== expected.size) {
      issues.push({ path: expected.path, problem: 'modified' })
    }
    current.delete(expected.path)
  }
  const deleted = new Set(manifest.deleted)
  for (const path of current.keys()) {
    issues.push({ path, problem: deleted.has(path) ? 'reappeared' : 'unexpected' })
  }
  const sorted = sortBy(issues, issue => issue.path + '\0' + issue.problem).map(issue => Object.freeze(issue))
  return Object.freeze({ ok: sorted.length === 0, issues: Object.freeze(sorted) })
}

// Canonical form and ID of a manifest body. Input order does not matter.
export function sealManifest(body: {
  readonly baseline: string | null
  readonly paths: readonly string[]
  readonly files: readonly ManifestFile[]
  readonly deleted: readonly string[]
}): Manifest {
  const paths = unique(body.paths.map(normalize))
  if (!paths.length) throw new Error('Empty manifest scope')
  const files = sortBy(body.files.map(({ path, sha256, size }) => {
    const file = { path: normalize(path), sha256, size }
    if (!file.path || !HEX64.test(sha256) || !Number.isSafeInteger(size) || size < 0) {
      throw new Error('Invalid manifest file')
    }
    return Object.freeze(file)
  }), file => file.path)
  const deleted = unique(body.deleted.map(normalize))
  if (body.baseline !== null && !/^sha256:[0-9a-f]{64}$/.test(body.baseline)) throw new Error('Invalid baseline')
  if (new Set(files.map(file => file.path)).size !== files.length) throw new Error('Duplicate manifest path')
  if (files.some(file => deleted.includes(file.path))) throw new Error('Path both present and deleted')
  if ([...files.map(file => file.path), ...deleted].some(path => !paths.some(scope => covers(scope, path)))) {
    throw new Error('Manifest path outside its scope')
  }

  const canonical = JSON.stringify([
    FORMAT, body.baseline, paths.map(display), files.map(file => [file.path, file.sha256, file.size]), deleted,
  ])
  return Object.freeze({
    format: FORMAT,
    id: 'sha256:' + createHash('sha256').update(canonical).digest('hex'),
    baseline: body.baseline,
    paths: Object.freeze(paths.map(display)),
    files: Object.freeze(files),
    deleted: Object.freeze(deleted),
  })
}

// Throws unless the manifest is well-formed and its ID matches its content.
function requireSealed(manifest: Manifest) {
  if (manifest.format !== FORMAT) throw new Error('Unknown manifest format')
  const resealed = sealManifest(manifest)
  const same = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((value, index) => value === b[index])
  if (resealed.id !== manifest.id || !same(resealed.paths, manifest.paths) ||
      !same(resealed.deleted, manifest.deleted) ||
      !same(resealed.files.map(f => f.path), manifest.files.map(f => f.path))) {
    throw new Error('Manifest digest mismatch')
  }
}

async function collect(root: string, scope: readonly string[]) {
  const identity = await realRoot(root)
  const files: ManifestFile[] = []
  const rejected: Rejection[] = []

  async function visit(path: string): Promise<void> {
    if (sensitive(path)) return void rejected.push({ path: display(path), reason: 'sensitive' })
    const absolute = join(root, ...path.split('/'))
    let stat
    try {
      stat = await lstat(absolute)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return void rejected.push({ path: display(path), reason: 'missing' })
      throw error
    }
    if (stat.isSymbolicLink()) return void rejected.push({ path: display(path), reason: 'symlink' })
    if (stat.isDirectory()) {
      for (const name of await readdir(absolute)) await visit(path ? path + '/' + name : name)
      return
    }
    if (!stat.isFile()) return void rejected.push({ path: display(path), reason: 'special' })
    const digest = await hashFile(absolute)
    if (typeof digest === 'string') return void rejected.push({ path, reason: digest })
    files.push(Object.freeze({ path, ...digest }))
  }

  for (const path of scope) {
    // Every parent directory must be a real directory inside the workspace.
    const parent = await realParents(root, path)
    if (parent) rejected.push(parent)
    else await visit(path)
  }
  // The root must still be the same directory, not swapped for a link mid-walk.
  const after = await realRoot(root)
  if (after.dev !== identity.dev || after.ino !== identity.ino) throw new Error('Workspace root changed during snapshot')
  return { files, rejected }
}

// The workspace root itself must be a real directory. Evidence reached through a
// symlinked root would describe another directory than the one authorized.
// Parent directories of the root are part of the caller's trusted absolute path
// (macOS tmpdir lives under the /var -> /private/var link).
export async function realRoot(root: string) {
  let stat
  try {
    stat = await lstat(root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Workspace root does not exist')
    throw error
  }
  if (stat.isSymbolicLink()) throw new Error('Workspace root must not be a symbolic link')
  if (!stat.isDirectory()) throw new Error('Workspace root must be a directory')
  return { dev: stat.dev, ino: stat.ino }
}

export async function realParents(root: string, path: string): Promise<Rejection | null> {
  const parts = path ? path.split('/') : []
  for (let index = 1; index < parts.length; index++) {
    const prefix = parts.slice(0, index).join('/')
    let stat
    try {
      stat = await lstat(join(root, ...parts.slice(0, index)))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { path, reason: 'missing' }
      throw error
    }
    if (stat.isSymbolicLink()) return { path: prefix, reason: 'symlink' }
    if (!stat.isDirectory()) return { path, reason: 'missing' }
  }
  return null
}

// O_NOFOLLOW refuses a file swapped for a link after lstat; fstat confirms a regular file.
async function hashFile(path: string): Promise<{ sha256: string, size: number } | RejectReason> {
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') return 'symlink'
    throw error
  }
  try {
    if (!(await handle.stat()).isFile()) return 'special'
    const hash = createHash('sha256')
    const buffer = Buffer.alloc(64 * 1024)
    let size = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (!bytesRead) break
      hash.update(buffer.subarray(0, bytesRead))
      size += bytesRead
    }
    return { sha256: hash.digest('hex'), size }
  } finally {
    await handle.close()
  }
}

// Credentials and repository internals never become evidence, even inside the mandate.
function sensitive(path: string) {
  return path.split('/').some((name, index, parts) => {
    const last = index === parts.length - 1
    if (name === '.git' || name === '.ssh' || name === '.gnupg' || name === '.aws') return true
    if (!last) return false
    if (/^\.env(\..+)?$/.test(name)) return name !== '.env.example'
    return /^(\.npmrc|\.netrc|\.pypirc|id_(rsa|dsa|ecdsa|ed25519))$/.test(name) ||
      /\.(pem|key|p12|pfx)$/i.test(name)
  })
}

function requireRoot(root: string) {
  if (typeof root !== 'string' || !root.trim() || root.includes('\0') || !isAbsolute(root)) {
    throw new Error('Workspace must be an absolute path')
  }
  // Normalized without '.', '..' or a trailing slash, any of which would let lstat
  // follow a symlinked final component.
  return resolve(root)
}

// Relative POSIX paths only; '' is the workspace itself. Escapes are errors, not rejections.
export function normalize(path: string) {
  if (typeof path !== 'string' || !path || path.includes('\0') || path.includes('\\') || isAbsolute(path)) {
    throw new Error('Invalid relative path')
  }
  const result = posix.normalize(path)
  if (result === '..' || result.startsWith('../')) throw new Error('Path escapes workspace')
  return result === '.' ? '' : result.replace(/\/$/, '')
}

export function covers(scope: string, path: string) {
  return scope === '' || path === scope || path.startsWith(scope + '/')
}

function minimal(paths: readonly string[]) {
  const sorted = unique(paths)
  return sorted.filter(path => !sorted.some(other => other !== path && covers(other, path)))
}

function unique(values: readonly string[]) {
  return sortBy([...new Set(values)], value => value)
}

// Code-unit order, independent of locale and filesystem enumeration.
function sortBy<T>(items: T[], key: (item: T) => string) {
  return items.sort((a, b) => {
    const left = key(a)
    const right = key(b)
    return left < right ? -1 : left > right ? 1 : 0
  })
}

function display(path: string) {
  return path || '.'
}
