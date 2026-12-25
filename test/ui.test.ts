import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PROPOSAL_SCHEMA, type Kind, type Participant } from '../src/core/discussion.ts'
import { discuss, type Journal } from '../src/discuss.ts'
import { DiscussionLedger } from '../src/discussion-ledger.ts'
import { blindSheet, compare, readMarks } from '../src/experiment.ts'
import type { Launcher } from '../src/next.ts'
import { openDatabase, type Database } from '../src/store.ts'
import { createUi, Discussions } from '../src/ui.ts'

// Reviews get claims that do not name their author, as a valid blind sample needs.
function mock(id: string, stance: string, claim = id, calls = { n: 0 }): Participant {
  return {
    id, family: id, async check() {},
    async ask(prompt, schema) {
      calls.n++
      if (schema === PROPOSAL_SCHEMA) return { position: id + ' 的结论', claims: [{ text: claim + ' 的主张', basis: '依据' }], unknowns: [] }
      return { position: id + ' 的最终结论', changed: false,
        responses: [...prompt.matchAll(/"id": "([A-E]\d+)"/g)].map(match => ({ claim: match[1], stance, reason: '理由' })) }
    },
  }
}
const pair = (kind: Kind, calls = { n: 0 }) =>
  [mock('甲', 'disagree', kind === 'review' ? '一号' : '甲', calls), mock('乙', 'agree', kind === 'review' ? '二号' : '乙', calls)]

interface Options {
  readonly kind?: Kind
  readonly launcher?: Launcher
  // A record written before B13, in the folder only.
  readonly legacy?: boolean
  // No ledger: everything is only read.
  readonly bare?: boolean
}

async function setup(t: TestContext, { kind = 'question', launcher, legacy = false, bare = false }: Options = {}) {
  const base = await mkdtemp(join(tmpdir(), 'bridge-ui-test-'))
  const dir = join(base, 'discussions')
  const db = openDatabase(join(base, 'bridge.db'))
  const ledger = new DiscussionLedger(db)
  let id: string
  if (legacy || bare) {
    id = (await discuss({ question: '要不要加缓存？', kind, outputDir: dir, participants: pair(kind) })).discussion.id
  } else {
    const started = ledger.start('user:local', 'start-setup', { kind, question: '要不要加缓存？' })
    assert.ok(started.r === 'accepted')
    id = started.id
    await discuss({ question: '要不要加缓存？', kind, outputDir: dir, participants: pair(kind), journal: ledger.journal(id) })
  }
  const discussions = new Discussions({ dir, ...(bare ? {} : { ledger }), ...(launcher ? { launcher } : {}) })
  const { origin, close } = await serve(discussions)
  t.after(async () => {
    close()
    await discussions.idle()
    db.close()
    await rm(base, { recursive: true, force: true })
  })
  const helpers = client(origin)
  return { base, dir, db, ledger, discussions, directory: join(dir, id), id, origin, ...helpers }
}

async function serve(discussions: Discussions) {
  const server = createUi(discussions)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { origin: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, close: () => { server.closeAllConnections(); server.close() } }
}

function client(origin: string) {
  const get = async (path: string) => {
    const response = await fetch(origin + path)
    return { code: response.status, body: await response.json() as any }
  }
  const put = (id: string, body: string, from = origin, action = 'decision') =>
    fetch(origin + '/api/discussions/' + id + '/' + action, { method: 'PUT', headers: { origin: from }, body })
  // A decision made on the version the page shows now.
  const decide = async (id: string, choice: string, note = '', from = origin) =>
    put(id, JSON.stringify({ choice, note, revision: (await get('/api/discussions/' + id)).body.revision }), from)
  // A confirmation of what the page shows now.
  const confirm = async (id: string, extra: object = {}) =>
    put(id, JSON.stringify({ revision: (await get('/api/discussions/' + id)).body.revision, ...extra }), origin, 'run')
  return { get, put, decide, confirm }
}

// ---------- Records from before B13, read as they are ----------

test('lists a saved discussion and shows its claims by outcome', async t => {
  for (const legacy of [false, true]) {
    const { id, get } = await setup(t, { legacy })
    const { discussions, unreadable } = (await get('/api/discussions')).body
    assert.deepEqual(discussions.map((item: any) => [item.id, item.status, item.decided, item.source]), [[id, 'complete', false, legacy ? 'file' : 'ledger']])
    assert.deepEqual(unreadable, [])
    const { body } = await get('/api/discussions/' + id)
    assert.deepEqual(body.outcomes.map((item: any) => [item.id, item.status]), [['A1', 'agreed'], ['B1', 'disputed']])
    assert.equal(body.seats[0].critique.position, '甲 的最终结论')
    assert.match(body.revision, legacy ? /^[0-9a-f]{16}$/ : /^\d+$/)
  }
})

test('refuses other websites and foreign host names', async t => {
  const { id, origin, decide } = await setup(t)
  assert.equal((await decide(id, 'A', '', 'https://example.com')).status, 403)
  const code = await new Promise((done, fail) => {
    request(origin + '/api/discussions', { headers: { host: 'example.com:80' } }, response => { response.resume(); done(response.statusCode) })
      .on('error', fail).end()
  })
  assert.equal(code, 403)
})

test('reads nothing outside the discussion folder', async t => {
  const { base, dir, get } = await setup(t)
  for (const path of ['/api/discussions/..%2f..%2fetc', '/api/discussions/raw', '/../package.json', '/constructor']) {
    assert.equal((await get(path)).code, 404)
  }
  const outside = join(base, 'outside')
  await mkdir(outside)
  const link = '2026-01-01-00-00-00-00000000'
  await symlink(outside, join(dir, link))
  assert.equal((await get('/api/discussions/' + link)).code, 404)
})

test('names a damaged record and still lists the others', async t => {
  const { dir, id, get } = await setup(t)
  const broken = '2026-01-01-00-00-00-aaaaaaaa'
  await mkdir(join(dir, broken))
  await writeFile(join(dir, broken, 'discussion.json'), '{"id":')
  const { body } = await get('/api/discussions')
  assert.deepEqual(body.discussions.map((item: any) => item.id), [id])
  assert.deepEqual(body.unreadable, [broken])
  assert.equal((await get('/api/discussions/' + broken)).code, 422)
})

test('serves the page with a policy that blocks outside code', async t => {
  const { origin } = await setup(t)
  for (const path of ['/', '/app.js', '/style.css']) {
    const response = await fetch(origin + path)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-security-policy')!, /default-src 'none'/)
    await response.text()
  }
})

test('an empty or missing folder lists only the ledger', async t => {
  const { dir, id, get } = await setup(t)
  await rm(dir, { recursive: true })
  assert.deepEqual((await get('/api/discussions')).body.discussions.map((item: any) => item.id), [id], 'the ledger does not need the export')
  const bare = await setup(t, { bare: true })
  await rm(bare.dir, { recursive: true })
  assert.deepEqual((await bare.get('/api/discussions')).body, { discussions: [], unreadable: [], runnable: false })
})

test('an unscored review never sends authors, stances or conclusions', async t => {
  const { id, directory, get, decide } = await setup(t, { kind: 'review', legacy: true })
  const { body } = await get('/api/discussions/' + id)
  assert.equal(body.blind, true)
  assert.deepEqual(body.findings.map((item: any) => item.text).sort(), ['一号 的主张', '二号 的主张'])
  assert.equal(body.unscorable, undefined)
  assert.deepEqual(body.seats[0], { name: 'A', proposed: true, critiqued: true })
  assert.ok(!/"participant"|"stance"|的结论|最终结论|理由/.test(JSON.stringify(body)))
  assert.equal((await decide(id, 'A')).status, 409)
  // The same holds while it runs.
  const file = join(directory, 'discussion.json')
  await writeFile(file, (await readFile(file, 'utf8')).replace('"complete"', '"running"'))
  const running = (await get('/api/discussions/' + id)).body
  assert.equal(running.findings, undefined)
  assert.ok(!/的主张|"participant"/.test(JSON.stringify(running)))
})

test('a partial, failed or cancelled review keeps authors and conclusions back, but shows its state and reasons', async t => {
  const { id, directory, get } = await setup(t, { kind: 'review', legacy: true })
  const file = join(directory, 'discussion.json')
  const complete = JSON.parse(await readFile(file, 'utf8'))
  for (const status of ['partial', 'failed', 'cancelled']) {
    const saved = structuredClone(complete)
    saved.status = status
    delete saved.seats[1].critique
    saved.failures = [{ name: 'B', phase: 'critique', reason: '客户端输出无法解析' }]
    await writeFile(file, JSON.stringify(saved))
    const { code, body } = await get('/api/discussions/' + id)
    assert.equal(code, 200, status)
    assert.equal(body.status, status)
    assert.equal(body.blind, true, status)
    assert.deepEqual(body.failures, [{ name: 'B', phase: 'critique', reason: '客户端输出无法解析' }])
    assert.deepEqual(body.seats, [{ name: 'A', proposed: true, critiqued: true }, { name: 'B', proposed: true, critiqued: false }])
    assert.equal(body.findings, undefined)
    assert.deepEqual(body.outcomes, [])
    assert.ok(!/"participant"|"stance"|甲|乙|的主张|的结论|理由/.test(JSON.stringify(body)), status)
  }
  // An ordinary discussion that ended partial still shows everything.
  const question = await setup(t, { legacy: true })
  const plain = join(question.directory, 'discussion.json')
  await writeFile(plain, (await readFile(plain, 'utf8')).replace('"complete"', '"partial"'))
  const { body } = await question.get('/api/discussions/' + question.id)
  assert.equal(body.blind, false)
  assert.equal(body.seats[0].participant, '甲')
  assert.equal(body.seats[0].proposal.position, '甲 的结论')
})

test('a review whose findings name their author stays hidden, gets no sheet and cannot be scored', async t => {
  const { id, directory, get, put } = await setup(t, { kind: 'review', legacy: true })
  const file = join(directory, 'discussion.json')
  const saved = JSON.parse(await readFile(file, 'utf8'))
  saved.seats[0].proposal.claims[0].basis = '我是 甲，看过调用方'
  const before = JSON.stringify(saved)
  await writeFile(file, before)
  const { body } = await get('/api/discussions/' + id)
  assert.equal(body.blind, true)
  assert.equal(body.unscorable, true)
  assert.equal(body.findings, undefined)
  assert.ok(!/"participant"|"stance"|的主张|的结论|理由|我是/.test(JSON.stringify(body)))
  const refused = await put(id, JSON.stringify({ marks: {}, judgeMinutes: 1, fixMinutes: 1 }), undefined, 'score')
  assert.equal(refused.status, 409)
  assert.match((await refused.json() as any).error, /身份线索/)
  assert.throws(() => blindSheet(saved), /blind sample/)
  await assert.rejects(stat(join(directory, 'sheet.md')))
  assert.equal(await readFile(file, 'utf8'), before, 'the record is not rewritten')
})

test('a sheet scored before the screen still reveals, marked as not blind', async t => {
  const { id, directory, get } = await setup(t, { kind: 'review', legacy: true })
  const file = join(directory, 'discussion.json')
  const saved = JSON.parse(await readFile(file, 'utf8'))
  const sheet = blindSheet(saved).replace(/判定：$/gm, '判定：x')
  await writeFile(join(directory, 'sheet.md'), sheet)
  saved.seats[1].proposal.claims[0].text = '作为 Claude 我发现：二号 的主张'
  await writeFile(file, JSON.stringify(saved))
  const { body } = await get('/api/discussions/' + id)
  assert.equal(body.blind, false)
  assert.equal(body.comparison.blind, false)
  assert.equal(await readFile(join(directory, 'sheet.md'), 'utf8'), sheet)
})

test('a complete score is readable by the experiment command, reveals the review and is final', async t => {
  for (const legacy of [true, false]) {
    const { id, directory, get, put, ledger } = await setup(t, { kind: 'review', legacy })
    const findings = (await get('/api/discussions/' + id)).body.findings
    const marks = Object.fromEntries(findings.map((item: any) => [item.key, item.text.startsWith('一号') ? 'P1' : 'x']))
    const send = (value: object) => put(id, JSON.stringify(value), undefined, 'score')
    const good = { marks, judgeMinutes: 5, fixMinutes: 12 }
    for (const bad of [{}, { ...good, marks: {} }, { ...good, judgeMinutes: -1 }, { ...good, marks: { ...marks, ffffff: 'x' } },
      { ...good, marks: { ...marks, [findings[0].key]: 'P1\n- [' } }]) assert.equal((await send(bad)).status, 400)
    await assert.rejects(stat(join(directory, 'sheet.md')))
    assert.equal((await send(good)).status, 200)
    const sheet = await readFile(join(directory, 'sheet.md'), 'utf8')
    assert.match(sheet, /判断意见用时：5 分钟/)
    const saved = legacy ? JSON.parse(await readFile(join(directory, 'discussion.json'), 'utf8')) : ledger.discussion(id)!
    const { body } = await get('/api/discussions/' + id)
    assert.deepEqual(body.comparison, compare(saved, readMarks(sheet)))
    assert.equal(body.comparison.single['甲'].problems.length, 1)
    assert.equal(body.blind, false)
    assert.equal(body.seats[0].participant, '甲')
    assert.equal((await send(good)).status, 409)
  }
})

test('a half-filled sheet stays blind and is kept when the page saves', async t => {
  const { id, directory, get, put } = await setup(t, { kind: 'review', legacy: true })
  const file = join(directory, 'sheet.md')
  await writeFile(file, blindSheet(JSON.parse(await readFile(join(directory, 'discussion.json'), 'utf8'))).replace('判定：\n', '判定：P1\n'))
  const { body } = await get('/api/discussions/' + id)
  assert.equal(body.blind, true)
  const marks = Object.fromEntries(body.findings.map((item: any) => [item.key, '-']))
  assert.equal((await put(id, JSON.stringify({ marks, judgeMinutes: 1, fixMinutes: 0 }), undefined, 'score')).status, 200)
  assert.equal((await readdir(directory)).filter(name => /^sheet-/.test(name)).length, 1)
})

test('B13-09 two scores sent at once, to one page or to two of the same folder: only the first counts', async t => {
  for (const [legacy, two] of [[false, false], [false, true], [true, true]] as const) {
    const { base, dir, id, directory, get, put, origin, ledger } = await setup(t, { kind: 'review', legacy })
    // A second host of the same folder and database, as another window would be.
    let other = origin
    if (two) {
      const db = openDatabase(join(base, 'bridge.db'))
      const second = await serve(new Discussions({ dir, ledger: new DiscussionLedger(db) }))
      t.after(() => { second.close(); db.close() })
      other = second.origin
    }
    // A draft begun by hand is kept, once.
    const draft = blindSheet(legacy ? JSON.parse(await readFile(join(directory, 'discussion.json'), 'utf8')) : ledger.discussion(id)!).replace('判定：\n', '判定：P1\n')
    await writeFile(join(directory, 'sheet.md'), draft)
    const findings = (await get('/api/discussions/' + id)).body.findings
    const all = (mark: string) => JSON.stringify({ marks: Object.fromEntries(findings.map((item: any) => [item.key, mark])), judgeMinutes: 1, fixMinutes: 0 })
    const sent = await Promise.all([put(id, all('x'), origin, 'score'), fetch(other + '/api/discussions/' + id + '/score', { method: 'PUT', headers: { origin: other }, body: all('-') })])
    assert.deepEqual(sent.map(item => item.status).sort(), [200, 409])
    const won = sent[0]!.status === 200 ? 'x' : '-'
    const sheet = await readFile(join(directory, 'sheet.md'), 'utf8')
    assert.equal(sheet, await readFile(join(directory, 'scored.md'), 'utf8'))
    assert.deepEqual([...new Set(readMarks(sheet).values())], [won])
    const { body } = await get('/api/discussions/' + id)
    assert.equal(body.blind, false)
    // A later score, from either page, changes nothing that was revealed.
    for (const from of [origin, other]) {
      const late = await fetch(from + '/api/discussions/' + id + '/score', { method: 'PUT', headers: { origin: from }, body: all(won === 'x' ? '-' : 'x') })
      assert.equal(late.status, 409)
    }
    assert.equal(await readFile(join(directory, 'sheet.md'), 'utf8'), sheet)
    assert.deepEqual((await get('/api/discussions/' + id)).body.comparison, body.comparison)
    const names = await readdir(directory)
    const kept = await Promise.all(names.filter(name => /^sheet-/.test(name)).map(name => readFile(join(directory, name), 'utf8')))
    assert.equal(kept.filter(item => item === draft).length, 1)
    assert.equal(names.filter(name => name.endsWith('.tmp')).length, 0)
  }
})

const EXPERIMENT = join(import.meta.dirname, '..', 'src', 'experiment-cli.ts')
const experiment = (...args: string[]) => new Promise<{ code: number, stdout: string, stderr: string }>(done => {
  execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', EXPERIMENT, ...args], { env: { PATH: dirname(process.execPath) + ':/usr/bin:/bin' } },
    (error, stdout, stderr) => done({ code: error ? Number(error.code) : 0, stdout, stderr }))
})

test('B13-10 the experiment command reads the score the page revealed, also when sheet.md is lost or filled again', async t => {
  for (const legacy of [true, false]) {
    const { base, dir, id, directory, get, put } = await setup(t, { kind: 'review', legacy })
    const record = join(directory, 'discussion.json')
    const before = await readFile(record, 'utf8')
    const findings = (await get('/api/discussions/' + id)).body.findings
    const all = (mark: string) => Object.fromEntries(findings.map((item: any) => [item.key, mark]))
    assert.equal((await put(id, JSON.stringify({ marks: all('x'), judgeMinutes: 3, fixMinutes: 4 }), undefined, 'score')).status, 200)
    const revealed = (await get('/api/discussions/' + id)).body.comparison
    const read = await experiment('score', directory)
    assert.equal(read.code, 0, read.stderr)
    assert.deepEqual(JSON.parse(read.stdout), revealed)
    // scored.md was made but sheet.md was not, and the page is opened again by a new host.
    await rm(join(directory, 'sheet.md'))
    const db = openDatabase(join(base, 'bridge.db'))
    const restarted = await serve(new Discussions({ dir, ledger: new DiscussionLedger(db) }))
    t.after(() => { restarted.close(); db.close() })
    assert.deepEqual((await client(restarted.origin).get('/api/discussions/' + id)).body.comparison, revealed)
    const lost = await experiment('score', directory)
    assert.equal(lost.code, 0, lost.stderr)
    assert.deepEqual(JSON.parse(lost.stdout), revealed)
    // No new blind sheet for a review that is revealed.
    const sheet = await experiment('sheet', directory)
    assert.equal(sheet.code, 1)
    assert.match(sheet.stderr, /已在网页打分并揭晓/)
    await assert.rejects(stat(join(directory, 'sheet.md')))
    // A sheet filled again by hand, complete and different, does not change the result.
    const other = blindSheet(JSON.parse(before)).replace(/判定：$/gm, '判定：-')
    await writeFile(join(directory, 'sheet.md'), other)
    const conflict = await experiment('score', directory)
    assert.equal(conflict.code, 0, conflict.stderr)
    assert.deepEqual(JSON.parse(conflict.stdout), revealed)
    assert.notDeepEqual(compare(JSON.parse(before), readMarks(other)), revealed)
    assert.equal(await readFile(join(directory, 'sheet.md'), 'utf8'), other, 'the hand-filled sheet is left as it is')
    assert.equal(await readFile(record, 'utf8'), before, 'the record is not rewritten')
  }
})

test('B13-10 a review never scored on the page uses sheet.md as before, and identity clues still get no sheet', async t => {
  const { directory } = await setup(t, { kind: 'review', legacy: true })
  const record = join(directory, 'discussion.json')
  const saved = JSON.parse(await readFile(record, 'utf8'))
  assert.notEqual((await experiment('score', directory)).code, 0, 'no sheet yet')
  const made = await experiment('sheet', directory)
  assert.equal(made.code, 0, made.stderr)
  assert.equal((await experiment('sheet', directory)).code !== 0, true, 'never overwrites the sheet')
  const filled = (await readFile(join(directory, 'sheet.md'), 'utf8')).replace(/判定：$/gm, '判定：x')
  await writeFile(join(directory, 'sheet.md'), filled)
  const read = await experiment('score', directory)
  assert.equal(read.code, 0, read.stderr)
  assert.deepEqual(JSON.parse(read.stdout), JSON.parse(JSON.stringify(compare(saved, readMarks(filled)))))
  await assert.rejects(stat(join(directory, 'scored.md')))
  // Identity clues: still no sheet.
  const { directory: exposedDirectory } = await setup(t, { kind: 'review', legacy: true })
  const exposedRecord = join(exposedDirectory, 'discussion.json')
  const named = JSON.parse(await readFile(exposedRecord, 'utf8'))
  named.seats[0].proposal.claims[0].basis = '我是 甲，看过调用方'
  await writeFile(exposedRecord, JSON.stringify(named))
  const refused = await experiment('sheet', exposedDirectory)
  assert.equal(refused.code, 1)
  assert.match(refused.stderr, /身份线索/)
  await assert.rejects(stat(join(exposedDirectory, 'sheet.md')))
})

test('a record from before reviews existed is read as a question', async t => {
  const { id, directory, get } = await setup(t, { legacy: true })
  const file = join(directory, 'discussion.json')
  const { kind, ...old } = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(kind, 'question')
  await writeFile(file, JSON.stringify(old))
  assert.equal((await get('/api/discussions/' + id)).body.kind, 'question')
})

test('a decision saved before B13 is shown; deciding takes the record into the ledger and leaves the files as they were', async t => {
  const { id, directory, get, put, ledger } = await setup(t, { legacy: true })
  await writeFile(join(directory, 'decision.json'), JSON.stringify({ choice: 'A', note: '', decidedAt: '2026-12-22T00:00:00.000Z' }))
  const files = async () => Promise.all((await readdir(directory)).sort().map(async name => [name, await readFile(join(directory, name), 'utf8')]))
  const before = await files()
  const { body } = await get('/api/discussions/' + id)
  assert.deepEqual(body.decision, { choice: 'A', note: '', decidedAt: '2026-12-22T00:00:00.000Z' })
  assert.equal(body.source, 'file')
  assert.equal(body.next.runnable, false, 'a decision of the file does not run')
  assert.equal((await put(id, JSON.stringify({ revision: body.revision }), undefined, 'run')).status, 409)
  // On what the page showed.
  const decided = await put(id, JSON.stringify({ choice: 'B', note: '', revision: body.revision }))
  assert.equal(decided.status, 200)
  assert.equal((await decided.json() as any).repeated, false)
  const after = (await get('/api/discussions/' + id)).body
  assert.deepEqual([after.source, after.decision.choice, after.revision], ['ledger', 'B', '2'])
  assert.equal(ledger.read(id)!.origin, 'file')
  // The same request again counts once; another choice on the old page is refused.
  assert.equal((await (await put(id, JSON.stringify({ choice: 'B', note: '', revision: body.revision }))).json() as any).repeated, true)
  assert.equal((await put(id, JSON.stringify({ choice: 'A', note: '', revision: body.revision }))).status, 409)
  assert.deepEqual(await files(), before, 'neither the record nor the old decision was written')
})

test('a changed file is not taken over on what the page showed before', async t => {
  const { id, directory, get, put, ledger } = await setup(t, { legacy: true })
  const { revision } = (await get('/api/discussions/' + id)).body
  await writeFile(join(directory, 'decision.json'), JSON.stringify({ choice: 'A', note: '', decidedAt: '2026-12-22T00:00:00.000Z' }))
  assert.equal((await put(id, JSON.stringify({ choice: 'B', note: '', revision }))).status, 409)
  assert.equal(ledger.has(id), false)
})

test('without a ledger everything but the blind score is only read', async t => {
  const { id, decide, put, get } = await setup(t, { bare: true })
  assert.equal((await decide(id, 'A')).status, 409)
  assert.equal((await get('/api/discussions/' + id)).body.decision, undefined)
  assert.equal((await put(id, JSON.stringify({ revision: '1' }), undefined, 'run')).status, 409)
})

// ---------- The ledger: one version for page and terminal, once per answer ----------

test('a decision is stored in the ledger, never beside the record, and the export stays as written', async t => {
  const { id, directory, get, decide, ledger } = await setup(t)
  const before = await readFile(join(directory, 'discussion.json'), 'utf8')
  assert.equal((await decide(id, 'B', ' 先测量 ')).status, 200)
  assert.equal((await decide(id, 'none', '再想想')).status, 200)
  const { body } = await get('/api/discussions/' + id)
  assert.deepEqual([body.decision.choice, body.decision.note, body.decided], ['none', '再想想', true])
  assert.equal(await readFile(join(directory, 'discussion.json'), 'utf8'), before)
  assert.deepEqual((await readdir(directory)).filter(name => /decision|next/.test(name)), [])
  assert.deepEqual(ledger.read(id)!.decisions.map(item => item.choice), ['B', 'none'])
})

test('refuses invalid decisions and records nothing', async t => {
  const { id, put, ledger } = await setup(t)
  const version = String(ledger.read(id)!.version)
  const bad = [['{', 400], ['null', 400], [JSON.stringify({ choice: 'C', note: '', revision: version }), 400], [JSON.stringify({ choice: 'A' }), 400],
    [JSON.stringify({ choice: 'A', note: '' }), 400], [JSON.stringify({ choice: 'A', note: 'x'.repeat(4001), revision: version }), 400],
    ['x'.repeat(200_000), 413]] as const
  for (const [body, code] of bad) assert.equal((await put(id, body)).status, code, body.slice(0, 40))
  assert.equal(ledger.read(id)!.decision, undefined)
})

test('a discussion that is reserved or running shows its progress but takes no decision', async t => {
  const { ledger, get, put } = await setup(t)
  // Another one is reserved by somebody and begins: it sent two questions and got one answer.
  const started = ledger.start('user:local', 'start-0002', { kind: 'question', question: '另一个问题' })
  assert.ok(started.r === 'accepted')
  const journal = ledger.journal(started.id)
  journal.begin({ kind: 'question', question: '另一个问题', startedAt: new Date().toISOString(), seats: [{ name: 'A', participant: '甲' }, { name: 'B', participant: '乙' }] })
  journal.asking('A', 'propose')
  journal.asking('B', 'propose')
  journal.answered('A', 'propose', { position: '甲 的结论', claims: [{ text: '甲 的主张', basis: '依据' }], unknowns: [] })
  const { body } = await get('/api/discussions/' + started.id)
  assert.deepEqual([body.status, body.asked, body.answered], ['running', 2, 1])
  assert.equal(body.seats[0].proposal.position, '甲 的结论')
  assert.equal((await put(started.id, JSON.stringify({ choice: 'A', note: '', revision: body.revision }))).status, 409)
  // A user states that it was interrupted, with a number that fits what was recorded.
  for (const [calls, code] of [[0, 409], [3, 409], ['unknown', 409], [2, 200]] as const) {
    const sent = await put(started.id, JSON.stringify({ calls, process: '进程已经不在', effects: '没有' }), undefined, 'reconcile')
    assert.equal(sent.status, code, String(calls))
  }
  assert.equal((await get('/api/discussions/' + started.id)).body.status, 'abandoned')
})

test('a decision sent twice is recorded once; one made on an older version is refused and changes nothing', async t => {
  const { id, get, put, ledger } = await setup(t)
  const { revision } = (await get('/api/discussions/' + id)).body
  const send = (choice: string, note: string, seen = revision) => put(id, JSON.stringify({ choice, note, revision: seen }))
  // A double click: both requests carry the same version and content.
  const codes = await Promise.all([send('B', '先测量'), send('B', '先测量')])
  assert.deepEqual(codes.map(item => item.status), [200, 200])
  assert.deepEqual((await Promise.all(codes.map(async item => (await item.json() as any).repeated))).sort(), [false, true])
  const first = (await get('/api/discussions/' + id)).body
  assert.equal(first.revision, String(Number(revision) + 1))
  assert.equal((await send('B', '先测量')).status, 200, 'the same answer again')
  const again = (await get('/api/discussions/' + id)).body
  assert.equal(again.decision.decidedAt, first.decision.decidedAt, 'not decided a second time')
  assert.equal(again.revision, first.revision)
  // An old page, or another window, chose differently on what it saw before.
  const stale = await send('A', '')
  assert.equal(stale.status, 409)
  assert.match((await stale.json() as any).error, /有了变化/)
  assert.equal((await get('/api/discussions/' + id)).body.decision.choice, 'B')
  // Changing the mind on what is shown now works, and keeps the earlier decision in the history.
  assert.equal((await send('A', '', first.revision)).status, 200)
  assert.deepEqual(ledger.read(id)!.decisions.map(item => [item.choice, String(item.basis)]), [['B', revision], ['A', first.revision]])
})

// A launcher that runs a mock discussion through the journal it is given, and counts its runs.
function follow(dir: () => string) {
  const calls = { n: 0 }
  const state = { runs: 0, checks: 0, crash: false, gate: Promise.resolve() as Promise<unknown>, last: Promise.resolve() as Promise<unknown>, calls }
  const launcher: Launcher = {
    async check() { state.checks++; return [{ id: '甲', ready: true, reason: '' }, { id: '乙', ready: false, reason: '未登录' }] },
    run(question, journal) {
      state.runs++
      const work = async () => {
        await state.gate
        if (state.crash) throw new Error('config missing')
        await discuss({ question, outputDir: dir(), participants: [mock('甲', 'agree', '甲', calls), mock('乙', 'agree', '乙', calls)], journal })
      }
      const running = work()
      state.last = running.catch(() => {})
      return running
    },
  }
  return { state, launcher }
}

test('a decision becomes a task, and only a confirmation runs it, once', async t => {
  let folder = ''
  const { state, launcher } = follow(() => folder)
  const { dir, id, get, put, decide, confirm, discussions } = await setup(t, { launcher })
  folder = dir
  assert.equal((await put(id, JSON.stringify({ revision: '1' }), undefined, 'run')).status, 409, 'no decision yet')
  await decide(id, 'B', '先做小的')
  const { body } = await get('/api/discussions/' + id)
  assert.match(body.next.question, /乙 的最终结论/)
  assert.match(body.next.question, /先做小的/)
  assert.equal(body.next.run, undefined)
  const checked = await (await put(id, '{}', undefined, 'check')).json() as any
  assert.equal(checked.participants[1].reason, '未登录')
  assert.equal(state.runs, 0)

  const send = (revision: string, from?: string) => put(id, JSON.stringify({ revision }), from, 'run')
  assert.equal((await send('1')).status, 409, 'an older version')
  assert.equal((await send(body.revision, 'https://example.com')).status, 403)
  assert.equal(state.runs, 0)
  let open = () => {}
  state.gate = new Promise<void>(done => { open = done })
  // The double click: one confirmation, one run.
  const both = await Promise.all([send(body.revision), send(body.revision)])
  assert.deepEqual(both.map(item => item.status), [200, 200])
  assert.deepEqual((await Promise.all(both.map(async item => (await item.json() as any).started.repeated))).sort(), [false, true])
  assert.equal((await get('/api/discussions/' + id)).body.next.run.status, 'starting')
  open()
  await discussions.idle()
  const shown = (await get('/api/discussions/' + id)).body
  assert.equal(shown.next.run.status, 'complete')
  assert.equal((await get('/api/discussions/' + shown.next.run.discussion)).body.question, body.next.question)
  assert.deepEqual((await get('/api/discussions/' + shown.next.run.discussion)).body.parent, { id, attempt: 1 })
  assert.equal((await confirm(id)).status, 409, 'done once')
  assert.equal((await send(body.revision)).status, 200, 'the old click again is the same confirmation')
  assert.equal(state.runs, 1)
  assert.equal(state.calls.n, 4)
  // A new decision is a new task that has not run.
  await decide(id, 'A')
  assert.equal((await get('/api/discussions/' + id)).body.next.run, undefined)
})

test('a run that never began is released and may be confirmed again, never by itself', async t => {
  let folder = ''
  const { state, launcher } = follow(() => folder)
  const { dir, id, get, confirm, decide, discussions } = await setup(t, { launcher })
  folder = dir
  state.crash = true
  await decide(id, 'A')
  assert.equal((await confirm(id)).status, 200)
  await discussions.idle()
  const { run } = (await get('/api/discussions/' + id)).body.next
  assert.deepEqual([run.status, run.calls, run.asked], ['abandoned', 0, 0])
  assert.equal(state.runs, 1)
  state.crash = false
  assert.equal((await confirm(id)).status, 200)
  await discussions.idle()
  assert.equal((await get('/api/discussions/' + id)).body.next.run.status, 'complete')
  assert.equal(state.runs, 2)
  assert.equal(state.calls.n, 4)
})

test('refuses to run beside another live discussion, or without a launcher', async t => {
  let folder = ''
  const { state, launcher } = follow(() => folder)
  const { dir, id, decide, confirm, ledger } = await setup(t, { launcher })
  folder = dir
  await decide(id, 'A')
  assert.equal(ledger.start('user:local', 'start-other', { kind: 'question', question: '别的问题' }).r, 'accepted')
  const refused = await confirm(id)
  assert.equal(refused.status, 409)
  assert.match((await refused.json() as any).error, /另一场讨论/)
  assert.equal(state.runs, 0)
  const plain = await setup(t)
  await plain.decide(plain.id, 'A')
  const { body } = await plain.get('/api/discussions/' + plain.id)
  assert.equal(body.next.runnable, false)
  assert.equal((await plain.confirm(plain.id)).status, 409)
})

test('B13-02 two pages of one project: the second neither shows the attempt as not started nor starts another', async t => {
  let folder = ''
  const first = follow(() => folder)
  const { dir, base, id, put, decide, confirm, discussions } = await setup(t, { launcher: first.launcher })
  folder = dir
  await decide(id, 'B')
  // The second page is another process on the same database, with its own launcher.
  const second = follow(() => folder)
  const db: Database = openDatabase(join(base, 'bridge.db'))
  const other = new Discussions({ dir, ledger: new DiscussionLedger(db), launcher: second.launcher })
  const served = await serve(other)
  t.after(async () => { served.close(); await other.idle(); db.close() })
  const page = client(served.origin)
  // The first launcher has the attempt but has not written anything yet.
  let open = () => {}
  first.state.gate = new Promise<void>(done => { open = done })
  const before = (await page.get('/api/discussions/' + id)).body.revision
  assert.equal((await confirm(id)).status, 200)
  const seen = (await page.get('/api/discussions/' + id)).body
  assert.equal(seen.next.run.status, 'unconfirmed', 'not "not started"')
  assert.equal((await page.confirm(id)).status, 409)
  // The page that loaded before the confirmation sends what it saw: it is the same confirmation.
  const replay = await page.put(id, JSON.stringify({ revision: before }), undefined, 'run')
  assert.equal(replay.status, 200)
  assert.equal((await replay.json() as any).started.repeated, true)
  // Saying how far it got is refused where it runs.
  const attempt = seen.next.run.discussion
  assert.equal((await put(attempt, JSON.stringify({ calls: 0, process: '不在了', effects: '没有' }), undefined, 'reconcile')).status, 409)
  open()
  await discussions.idle()
  assert.equal((await page.get('/api/discussions/' + id)).body.next.run.status, 'complete')
  assert.deepEqual([first.state.runs, second.state.runs, first.state.calls.n + second.state.calls.n], [1, 0, 4])
})

test('B13-02 after a restart, a follow-up interrupted after its first answer runs again only on a stated number of calls', async t => {
  let folder = ''
  // The first process dies after the first answer: its launcher does not settle while the test looks.
  const calls = { n: 0 }
  let gone = () => {}
  t.after(() => gone())
  // Explicit signals instead of a fixed wait: the first answer is in the ledger, and the second question
  // was recorded and sent. After both, the dying process writes nothing more: its second ask never returns.
  let answered = () => {}
  let hung = () => {}
  const signals = Promise.all([new Promise<void>(done => { answered = done }), new Promise<void>(done => { hung = done })])
  let dead: Promise<unknown> = Promise.resolve()
  let fault: unknown
  const dying: Launcher = {
    async check() { return [] },
    run(question, journal) {
      const watched: Journal = {
        id: journal.id,
        begin: start => journal.begin(start),
        asking: (seat, phase) => journal.asking(seat, phase),
        answered: (seat, phase, value) => { journal.answered(seat, phase, value); answered() },
        failed: failure => journal.failed(failure),
        ended: status => journal.ended(status),
      }
      const silent: Participant = { ...mock('乙', 'agree'), ask: () => { hung(); return new Promise(() => {}) } }
      // Kept, so that a failure of the dying process fails the test instead of going unseen.
      dead = discuss({ question, outputDir: folder, participants: [mock('甲', 'agree', '甲', calls), silent], journal: watched })
      dead.catch(error => { fault = error })
      return new Promise<void>(done => { gone = done })
    },
  }
  const { dir, base, id, decide, confirm, ledger } = await setup(t, { launcher: dying })
  folder = dir
  await decide(id, 'A')
  assert.equal((await confirm(id)).status, 200)
  // Fails rather than hangs, should the dying process stop or fail before its first answer.
  await Promise.race([signals, dead.then(() => { throw new Error('the dying process ended') })])
  const attempt = ledger.read(id)!.attempts[0]!
  assert.deepEqual([attempt.status, attempt.asked, attempt.answered], ['running', 2, 1])
  // A new process on the same database knows nothing of it but what the ledger holds.
  const restarted = follow(() => folder)
  const db = openDatabase(join(base, 'bridge.db'))
  const other = new Discussions({ dir, ledger: new DiscussionLedger(db), launcher: restarted.launcher })
  const served = await serve(other)
  t.after(async () => { served.close(); await other.idle(); db.close() })
  const page = client(served.origin)
  const { body } = await page.get('/api/discussions/' + id)
  assert.deepEqual([body.next.run.status, body.next.run.asked, body.next.run.answered], ['unconfirmed', 2, 1])
  const statement = { discussion: attempt.id, process: '活动监视器里已没有它', effects: '没有其他影响' }
  for (const reconciled of [undefined, { ...statement, calls: 'unknown' }, { ...statement, calls: 0 }, { ...statement, calls: 3 },
    { ...statement, calls: 1, process: '' }, { ...statement, discussion: 'other', calls: 1 }]) {
    const refused = await page.confirm(id, reconciled ? { reconciled } : {})
    assert.equal(refused.status, 409, JSON.stringify(reconciled))
  }
  assert.equal(restarted.state.runs, 0, '"run again", unknown, a timeout: nothing starts')
  assert.equal((await page.confirm(id, { reconciled: { ...statement, calls: 2 } })).status, 200)
  await other.idle()
  assert.equal(restarted.state.runs, 1)
  const after = (await page.get('/api/discussions/' + id)).body.next.run
  assert.deepEqual([after.attempt, after.status], [2, 'complete'])
  assert.deepEqual(ledger.read(id)!.attempts.map(item => [item.status, item.calls]), [['abandoned', 2], ['complete', undefined]])
  assert.equal(fault, undefined, 'the dying process did not fail')
  gone()
})

test('B13-03 two decisions in the same millisecond: the page that showed the first one confirms nothing', async t => {
  let folder = ''
  const { state, launcher } = follow(() => folder)
  const base = await mkdtemp(join(tmpdir(), 'bridge-ui-ms-'))
  folder = join(base, 'discussions')
  const db = openDatabase(join(base, 'bridge.db'))
  const ledger = new DiscussionLedger(db, { now: () => 1_766_620_800_000 })
  const started = ledger.start('user:local', 'start-0001', { kind: 'question', question: '要不要加缓存？' })
  assert.ok(started.r === 'accepted')
  await discuss({ question: '要不要加缓存？', outputDir: folder, participants: pair('question'), journal: ledger.journal(started.id) })
  const discussions = new Discussions({ dir: folder, ledger, launcher })
  const served = await serve(discussions)
  t.after(async () => { served.close(); await discussions.idle(); db.close(); await rm(base, { recursive: true, force: true }) })
  const page = client(served.origin)
  const id = started.id
  await page.decide(id, 'A')
  const showingA = (await page.get('/api/discussions/' + id)).body
  await page.decide(id, 'B')
  const showingB = (await page.get('/api/discussions/' + id)).body
  assert.equal(showingA.decision.decidedAt, showingB.decision.decidedAt, 'same millisecond')
  const refused = await page.put(id, JSON.stringify({ revision: showingA.revision }), undefined, 'run')
  assert.equal(refused.status, 409)
  assert.equal(state.runs, 0)
  assert.equal((await page.put(id, JSON.stringify({ revision: showingB.revision }), undefined, 'run')).status, 200)
  await discussions.idle()
  assert.equal(state.runs, 1)
  assert.match(ledger.read(ledger.read(id)!.attempts[0]!.id)!.question, /乙 的最终结论/)
})

test('a new discussion is started only with a launcher and a request number, once per number', async t => {
  let folder = ''
  const { state, launcher } = follow(() => folder)
  const { dir, origin, discussions, ledger } = await setup(t, { launcher })
  folder = dir
  const start = (body: object, from = origin) => fetch(origin + '/api/discussions', { method: 'PUT', headers: { origin: from }, body: JSON.stringify(body) })
  assert.equal((await start({ question: '再问一次' })).status, 400, 'no request number')
  assert.equal((await start({ question: '再问一次', requestId: 'request-0001' }, 'https://example.com')).status, 403)
  const goal = await start({ question: '再问一次', requestId: 'request-0002', goal: { goalId: 'g', goalRevision: 1 } })
  assert.equal(goal.status, 409, 'no such goal in this database')
  assert.match((await goal.json() as any).error, /没有这个目标/)
  const sent = await Promise.all([start({ question: '再问一次', requestId: 'request-0003' }), start({ question: '再问一次', requestId: 'request-0003' })])
  assert.deepEqual(sent.map(item => item.status), [200, 200])
  await discussions.idle()
  assert.equal(state.runs, 1)
  assert.equal(ledger.list().length, 2)
})

test('the report is rebuilt from the ledger, with the decision; an unscored review is not exported', async t => {
  const { id, directory, decide, discussions, origin } = await setup(t)
  const written = await readFile(join(directory, 'report.md'), 'utf8')
  assert.equal(await discussions.report(id), written)
  await rm(directory, { recursive: true })
  await decide(id, 'B', '先测量')
  const rebuilt = await (await fetch(origin + '/api/discussions/' + id + '/report')).text()
  assert.ok(rebuilt.startsWith(written))
  assert.match(rebuilt, /## 你的决定\n\n采纳 B 的结论。记录于 .*\n\n备注：先测量/)
  const review = await setup(t, { kind: 'review' })
  await assert.rejects(review.discussions.report(review.id), /还没有打分/)
  assert.equal((await fetch(review.origin + '/api/discussions/' + review.id + '/report')).status, 409)
})
