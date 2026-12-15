import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, unlink, utimes, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createManifest, sealManifest, verifyManifest, type Manifest } from '../src/artifacts.ts'

async function workspace(files: Record<string, string>, t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'bridge-b02-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [path, content] of Object.entries(files)) await put(root, path, content)
  return root
}

async function put(root: string, path: string, content: string) {
  const absolute = join(root, path)
  await mkdir(join(absolute, '..'), { recursive: true })
  await writeFile(absolute, content)
}

const paths = (manifest: Manifest) => manifest.files.map(file => file.path)
const sample = {
  'src/app.ts': 'export const a = 1\n',
  'src/ui/button.ts': 'export const b = 2\n',
  'reports/test.log': 'ok 1 空表导出含表头\n',
  'reports/320px.png': 'PNG-bytes',
}

test('creates a sorted manifest in a temp dir and verifies it unchanged', async t => {
  const root = await workspace(sample, t)
  const { manifest, rejected } = await createManifest({ root, allow: ['src', 'reports'] })

  assert.match(manifest.id, /^sha256:[0-9a-f]{64}$/)
  assert.deepEqual(paths(manifest), ['reports/320px.png', 'reports/test.log', 'src/app.ts', 'src/ui/button.ts'])
  assert.deepEqual(manifest.paths, ['reports', 'src'])
  assert.equal(manifest.baseline, null)
  assert.deepEqual(manifest.deleted, [])
  assert.deepEqual(rejected, [])
  assert.ok(Object.isFrozen(manifest) && Object.isFrozen(manifest.files))
  assert.deepEqual(await verifyManifest(root, manifest), { ok: true, issues: [] })
  // A manifest that went through JSON (storage, another process) still verifies.
  assert.equal((await verifyManifest(root, JSON.parse(JSON.stringify(manifest)))).ok, true)
})

test('traversal and creation order do not change the digest; metadata is excluded', async t => {
  const forward = await workspace(sample, t)
  const reversed = await workspace(Object.fromEntries(Object.entries(sample).reverse()), t)
  const a = await createManifest({ root: forward, allow: ['src', 'reports'] })
  const b = await createManifest({ root: reversed, allow: ['reports', 'src/', './src/ui'] })
  assert.equal(a.manifest.id, b.manifest.id)

  // Times and permissions are volatile metadata.
  await utimes(join(forward, 'src/app.ts'), new Date(0), new Date(0))
  await chmod(join(forward, 'src/app.ts'), 0o600)
  assert.equal((await createManifest({ root: forward, allow: ['src', 'reports'] })).manifest.id, a.manifest.id)

  // The pure sealing step ignores input order as well.
  const shuffled = sealManifest({
    baseline: null, paths: ['src', 'reports'],
    files: [...a.manifest.files].reverse(), deleted: [],
  })
  assert.equal(shuffled.id, a.manifest.id)
})

test('content, added files and deletions change the digest and are reported', async t => {
  const root = await workspace(sample, t)
  const allow = ['src', 'reports']
  const base = (await createManifest({ root, allow })).manifest

  // Same size, different bytes.
  await writeFile(join(root, 'src/app.ts'), 'export const a = 2\n')
  const edited = (await createManifest({ root, allow })).manifest
  assert.notEqual(edited.id, base.id)
  assert.deepEqual(await verifyManifest(root, base), { ok: false, issues: [{ path: 'src/app.ts', problem: 'modified' }] })

  await unlink(join(root, 'src/ui/button.ts'))
  const removed = (await createManifest({ root, allow, baseline: base })).manifest
  assert.deepEqual(removed.deleted, ['src/ui/button.ts'])
  assert.equal(removed.baseline, base.id)
  // Without the deletion record the digest would differ: deletions are part of the snapshot.
  const unrecorded = (await createManifest({ root, allow })).manifest
  assert.notEqual(removed.id, sealManifest({ baseline: base.id, paths: allow, files: unrecorded.files, deleted: [] }).id)
  assert.notEqual(removed.id, unrecorded.id)

  await put(root, 'src/new.ts', 'x')
  assert.deepEqual((await verifyManifest(root, removed)).issues, [{ path: 'src/new.ts', problem: 'unexpected' }])
  await unlink(join(root, 'src/new.ts'))
  await put(root, 'src/ui/button.ts', sample['src/ui/button.ts'])
  assert.deepEqual((await verifyManifest(root, removed)).issues, [{ path: 'src/ui/button.ts', problem: 'reappeared' }])
  await unlink(join(root, 'reports/test.log'))
  assert.deepEqual((await verifyManifest(root, removed)).issues, [
    { path: 'reports/test.log', problem: 'missing' },
    { path: 'src/ui/button.ts', problem: 'reappeared' },
  ])
})

test('deletions outside the captured paths are not recorded', async t => {
  const root = await workspace(sample, t)
  const base = (await createManifest({ root, allow: ['.'] })).manifest
  await unlink(join(root, 'reports/test.log'))
  const { manifest } = await createManifest({ root, allow: ['.'], paths: ['src'], baseline: base })
  assert.deepEqual(manifest.deleted, [])
  assert.deepEqual(manifest.paths, ['src'])
})

test('escaping or malformed paths are refused before touching the disk', async t => {
  const root = await workspace(sample, t)
  for (const bad of ['../outside', 'src/../../outside', '/etc/passwd', '', 'src\\app.ts', 'a\0b']) {
    await assert.rejects(createManifest({ root, allow: [bad] }), /path|escapes/i, bad)
    await assert.rejects(createManifest({ root, allow: ['src'], paths: [bad] }), /path|escapes/i, bad)
  }
  await assert.rejects(createManifest({ root: 'relative/dir', allow: ['src'] }), /absolute/)
  await assert.rejects(createManifest({ root, allow: [] }), /Empty authorization/)
})

test('symlinks never enter evidence, whether file, directory or parent', async t => {
  const outside = await workspace({ 'secret.txt': 'outside data' }, t)
  const root = await workspace(sample, t)
  await symlink(join(outside, 'secret.txt'), join(root, 'src/leak.ts'))
  await symlink(join(root, 'src/app.ts'), join(root, 'src/inner-link.ts'))
  await symlink(outside, join(root, 'src/linked-dir'))
  await symlink(outside, join(root, 'escape'))

  const { manifest, rejected } = await createManifest({ root, allow: ['src', 'escape/secret.txt'] })
  assert.deepEqual(paths(manifest), ['src/app.ts', 'src/ui/button.ts'])
  assert.deepEqual(rejected, [
    { path: 'escape', reason: 'symlink' },
    { path: 'src/inner-link.ts', reason: 'symlink' },
    { path: 'src/leak.ts', reason: 'symlink' },
    { path: 'src/linked-dir', reason: 'symlink' },
  ])
  assert.ok(!JSON.stringify(manifest).includes('outside data'))

  // A link added after the snapshot is not evidence either, so the snapshot still verifies.
  await symlink(outside, join(root, 'src/later'))
  assert.equal((await verifyManifest(root, manifest)).ok, true)
})

test('unauthorized and sensitive files stay out of the manifest', async t => {
  const root = await workspace({
    ...sample,
    'private/notes.md': 'not in mandate',
    'src/.env': 'TOKEN=1', 'src/.env.local': 'TOKEN=2', 'src/.env.example': 'TOKEN=',
    'src/certs/server.pem': 'key', 'src/.npmrc': '//registry/:_authToken=x',
    'src/.git/config': '[core]', '.ssh/id_ed25519': 'key',
  }, t)

  const { manifest, rejected } = await createManifest({
    root, allow: ['src', 'reports', '.ssh'], paths: ['src', 'reports/test.log', 'private', '.ssh'],
  })
  assert.deepEqual(paths(manifest), ['reports/test.log', 'src/.env.example', 'src/app.ts', 'src/ui/button.ts'])
  assert.deepEqual(manifest.paths, ['.ssh', 'reports/test.log', 'src'])
  assert.deepEqual(rejected, [
    { path: '.ssh', reason: 'sensitive' },
    { path: 'private', reason: 'unauthorized' },
    { path: 'src/.env', reason: 'sensitive' },
    { path: 'src/.env.local', reason: 'sensitive' },
    { path: 'src/.git', reason: 'sensitive' },
    { path: 'src/.npmrc', reason: 'sensitive' },
    { path: 'src/certs/server.pem', reason: 'sensitive' },
  ])
  // Unauthorized files elsewhere in the workspace do not make verification fail.
  await put(root, 'private/more.md', 'x')
  await put(root, 'src/.env', 'TOKEN=changed')
  assert.equal((await verifyManifest(root, manifest)).ok, true)
})

test('missing requested paths are reported, not silently captured', async t => {
  const root = await workspace(sample, t)
  const { manifest, rejected } = await createManifest({ root, allow: ['src', 'docs'], paths: ['src/app.ts', 'docs/x.md'] })
  assert.deepEqual(paths(manifest), ['src/app.ts'])
  assert.deepEqual(rejected, [{ path: 'docs/x.md', reason: 'missing' }])
})

test('tampering with a manifest or its baseline is detected', async t => {
  const root = await workspace(sample, t)
  const { manifest } = await createManifest({ root, allow: ['src', 'reports'] })
  const copy = () => JSON.parse(JSON.stringify(manifest)) as { -readonly [K in keyof Manifest]: any }

  const forgedHash = copy()
  forgedHash.files[0].sha256 = 'f'.repeat(64)
  const forgedDeleted = copy()
  forgedDeleted.deleted = ['src/gone.ts']
  const forgedScope = copy()
  forgedScope.paths = ['.']
  const forgedId = copy()
  forgedId.id = 'sha256:' + '0'.repeat(64)
  const escaping = copy()
  escaping.files[0].path = '../outside'
  const dropped = copy()
  dropped.files = dropped.files.slice(1)
  for (const forged of [forgedHash, forgedDeleted, forgedScope, forgedId, escaping, dropped]) {
    assert.deepEqual(await verifyManifest(root, forged), { ok: false, issues: [{ path: '', problem: 'manifest' }] })
    await assert.rejects(createManifest({ root, allow: ['src'], baseline: forged }))
  }

  // A forger who reseals must change the ID, which no longer matches the reviewed snapshot.
  const resealed = sealManifest({ ...manifest, files: manifest.files.slice(1) })
  assert.notEqual(resealed.id, manifest.id)
  assert.deepEqual((await verifyManifest(root, resealed)).issues, [{ path: 'reports/320px.png', problem: 'unexpected' }])
})

test('seal rejects inconsistent bodies', () => {
  const file = { path: 'src/a.ts', sha256: 'a'.repeat(64), size: 1 }
  assert.throws(() => sealManifest({ baseline: null, paths: [], files: [], deleted: [] }), /Empty/)
  assert.throws(() => sealManifest({ baseline: null, paths: ['src'], files: [file, file], deleted: [] }), /Duplicate/)
  assert.throws(() => sealManifest({ baseline: null, paths: ['src'], files: [file], deleted: ['src/a.ts'] }), /both/)
  assert.throws(() => sealManifest({ baseline: null, paths: ['docs'], files: [file], deleted: [] }), /outside/)
  assert.throws(() => sealManifest({ baseline: 'v1', paths: ['src'], files: [file], deleted: [] }), /baseline/)
  assert.throws(() => sealManifest({ baseline: null, paths: ['src'], files: [{ ...file, size: -1 }], deleted: [] }), /Invalid/)
  assert.throws(() => sealManifest({ baseline: null, paths: ['src'], files: [{ ...file, sha256: 'xyz' }], deleted: [] }), /Invalid/)
})

test('a symlinked workspace root is refused by both create and verify (B02 复验)', async t => {
  const parent = await workspace({ 'folder/sample.txt': 'sample\n' }, t)
  const real = join(parent, 'folder')
  const alias = join(parent, 'alias')
  await symlink(real, alias)

  // Reviewer reproduction: '.' and a single file through the alias root.
  for (const allow of [['.'], ['sample.txt']]) {
    await assert.rejects(createManifest({ root: alias, allow }), /symbolic link/, allow.join())
  }
  // Spellings that would make the kernel follow the final link are normalized first.
  for (const spelled of [alias + '/', alias + '/.', alias + '//', join(real, '..', 'alias') + '/.']) {
    await assert.rejects(createManifest({ root: spelled, allow: ['sample.txt'] }), /symbolic link/, spelled)
  }

  // The same case on the real directory passes, and verification through the alias is refused.
  const { manifest, rejected } = await createManifest({ root: real, allow: ['sample.txt'] })
  assert.deepEqual(paths(manifest), ['sample.txt'])
  assert.deepEqual(rejected, [])
  assert.deepEqual(await verifyManifest(real, manifest), { ok: true, issues: [] })
  assert.deepEqual(await verifyManifest(real + '/', manifest), { ok: true, issues: [] })
  for (const spelled of [alias, alias + '/', alias + '/.']) {
    await assert.rejects(verifyManifest(spelled, manifest), /symbolic link/, spelled)
  }
  // Even a tampered manifest does not mask a bad root.
  await assert.rejects(verifyManifest(alias, { ...manifest, id: 'sha256:' + '0'.repeat(64) }), /symbolic link/)
})

test('root must exist and be a directory; links above the root belong to the trusted path', async t => {
  const parent = await workspace({ 'real/ws/a.txt': 'a', 'file.txt': 'x' }, t)
  await assert.rejects(createManifest({ root: join(parent, 'nope'), allow: ['.'] }), /does not exist/)
  await assert.rejects(verifyManifest(join(parent, 'nope'), sealManifest({ baseline: null, paths: ['.'], files: [], deleted: [] })), /does not exist/)
  await assert.rejects(createManifest({ root: join(parent, 'file.txt'), allow: ['.'] }), /must be a directory/)
  await assert.rejects(createManifest({ root: join(parent, 'real/ws') + '\0', allow: ['.'] }), /absolute/)

  // Like macOS tmpdir (/var -> /private/var): an ancestor link is allowed, the root itself is real.
  await symlink(join(parent, 'real'), join(parent, 'up'))
  const via = await createManifest({ root: join(parent, 'up/ws'), allow: ['.'] })
  const direct = await createManifest({ root: join(parent, 'real/ws'), allow: ['.'] })
  assert.equal(via.manifest.id, direct.manifest.id)
  assert.equal((await verifyManifest(join(parent, 'up/ws'), direct.manifest)).ok, true)
})
