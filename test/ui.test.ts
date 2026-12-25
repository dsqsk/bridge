import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROPOSAL_SCHEMA, type Kind, type Participant } from '../src/core/discussion.ts'
import { discuss } from '../src/discuss.ts'
import { blindSheet, compare, readMarks } from '../src/experiment.ts'
import type { Launcher } from '../src/next.ts'
import { createUi } from '../src/ui.ts'

// Reviews get claims that do not name their author, as a valid blind sample needs.
function mock(id: string, stance: string, claim = id): Participant {
  return {
    id, family: id, async check() {},
    async ask(prompt, schema) {
      if (schema === PROPOSAL_SCHEMA) return { position: id + ' 的结论', claims: [{ text: claim + ' 的主张', basis: '依据' }], unknowns: [] }
      return { position: id + ' 的最终结论', changed: false,
        responses: [...prompt.matchAll(/"id": "([A-E]\d+)"/g)].map(match => ({ claim: match[1], stance, reason: '理由' })) }
    },
  }
}

async function setup(t: TestContext, kind: Kind = 'question', launcher?: Launcher) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-ui-test-'))
  const { discussion, directory } = await discuss({ question: '要不要加缓存？', kind, outputDir: dir, participants: [mock('甲', 'disagree', kind === 'review' ? '一号' : '甲'), mock('乙', 'agree', kind === 'review' ? '二号' : '乙')] })
  const server = createUi(dir, launcher)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  t.after(async () => { server.closeAllConnections(); server.close(); await rm(dir, { recursive: true, force: true }) })
  const get = async (path: string) => {
    const response = await fetch(origin + path)
    return { code: response.status, body: await response.json() as any }
  }
  const put = (id: string, body: string, from = origin, action = 'decision') =>
    fetch(origin + '/api/discussions/' + id + '/' + action, { method: 'PUT', headers: { origin: from }, body })
  // A decision made on the version the page shows now.
  const decide = async (id: string, choice: string, note = '', from = origin) =>
    put(id, JSON.stringify({ choice, note, revision: (await get('/api/discussions/' + id)).body.revision }), from)
  return { dir, directory, id: discussion.id, origin, get, put, decide }
}

test('lists a saved discussion and shows its claims by outcome', async t => {
  const { id, get } = await setup(t)
  const { discussions, unreadable } = (await get('/api/discussions')).body
  assert.deepEqual(discussions.map((item: any) => [item.id, item.status, item.decided]), [[id, 'complete', false]])
  assert.deepEqual(unreadable, [])
  const { body } = await get('/api/discussions/' + id)
  assert.deepEqual(body.outcomes.map((item: any) => [item.id, item.status]), [['A1', 'agreed'], ['B1', 'disputed']])
  assert.equal(body.seats[0].critique.position, '甲 的最终结论')
})

test('stores the decision beside the record, without touching the record', async t => {
  const { id, directory, get, decide } = await setup(t)
  const before = await readFile(join(directory, 'discussion.json'), 'utf8')
  assert.equal((await decide(id, 'B', ' 先测量 ')).status, 200)
  assert.equal((await decide(id, 'none', '再想想')).status, 200)
  const { body } = await get('/api/discussions/' + id)
  assert.equal(body.decision.choice, 'none')
  assert.equal(body.decision.note, '再想想')
  assert.equal(body.decided, true)
  assert.equal(await readFile(join(directory, 'discussion.json'), 'utf8'), before)
  assert.equal((await stat(join(directory, 'decision.json'))).mode & 0o777, 0o600)
})

test('refuses invalid decisions and saves nothing', async t => {
  const { id, directory, put } = await setup(t)
  const bad = [['{', 400], ['null', 400], [JSON.stringify({ choice: 'C', note: '' }), 400], [JSON.stringify({ choice: 'A' }), 400],
    [JSON.stringify({ choice: 'A', note: 'x'.repeat(4001) }), 400], ['x'.repeat(40_000), 413]] as const
  for (const [body, code] of bad) assert.equal((await put(id, body)).status, code)
  await assert.rejects(stat(join(directory, 'decision.json')))
})

test('a running discussion shows partial answers but takes no decision', async t => {
  const { id, directory, get, decide } = await setup(t)
  const file = join(directory, 'discussion.json')
  const saved = JSON.parse(await readFile(file, 'utf8'))
  saved.status = 'running'
  delete saved.seats[0].critique
  delete saved.seats[1].critique
  delete saved.seats[1].proposal
  await writeFile(file, JSON.stringify(saved))
  const { body } = await get('/api/discussions/' + id)
  assert.equal(body.status, 'running')
  assert.equal(body.seats[0].proposal.position, '甲 的结论')
  assert.deepEqual(body.outcomes, [])
  assert.equal((await decide(id, 'A')).status, 409)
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
  const { dir, get } = await setup(t)
  for (const path of ['/api/discussions/..%2f..%2fetc', '/api/discussions/raw', '/../package.json', '/constructor']) {
    assert.equal((await get(path)).code, 404)
  }
  const outside = await mkdtemp(join(tmpdir(), 'bridge-ui-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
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

test('an empty or missing folder lists nothing', async t => {
  const { dir, get } = await setup(t)
  await rm(dir, { recursive: true })
  assert.deepEqual((await get('/api/discussions')).body, { discussions: [], unreadable: [] })
})

test('an unscored review never sends authors, stances or conclusions', async t => {
  const { id, directory, get, decide } = await setup(t, 'review')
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
  const { id, directory, get } = await setup(t, 'review')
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
  const question = await setup(t)
  const plain = join(question.directory, 'discussion.json')
  await writeFile(plain, (await readFile(plain, 'utf8')).replace('"complete"', '"partial"'))
  const { body } = await question.get('/api/discussions/' + question.id)
  assert.equal(body.blind, false)
  assert.equal(body.seats[0].participant, '甲')
  assert.equal(body.seats[0].proposal.position, '甲 的结论')
})

test('a review whose findings name their author stays hidden, gets no sheet and cannot be scored', async t => {
  const { id, directory, get, put } = await setup(t, 'review')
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
  const { id, directory, get } = await setup(t, 'review')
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
  const { id, directory, get, put } = await setup(t, 'review')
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
  const saved = JSON.parse(await readFile(join(directory, 'discussion.json'), 'utf8'))
  const { body } = await get('/api/discussions/' + id)
  assert.deepEqual(body.comparison, compare(saved, readMarks(sheet)))
  assert.equal(body.comparison.single['甲'].problems.length, 1)
  assert.equal(body.blind, false)
  assert.equal(body.seats[0].participant, '甲')
  assert.equal((await send(good)).status, 409)
})

test('a half-filled sheet stays blind and is kept when the page saves', async t => {
  const { id, directory, get, put } = await setup(t, 'review')
  const file = join(directory, 'sheet.md')
  await writeFile(file, blindSheet(JSON.parse(await readFile(join(directory, 'discussion.json'), 'utf8'))).replace('判定：\n', '判定：P1\n'))
  const { body } = await get('/api/discussions/' + id)
  assert.equal(body.blind, true)
  const marks = Object.fromEntries(body.findings.map((item: any) => [item.key, '-']))
  assert.equal((await put(id, JSON.stringify({ marks, judgeMinutes: 1, fixMinutes: 0 }), undefined, 'score')).status, 200)
  assert.equal((await readdir(directory)).filter(name => /^sheet-/.test(name)).length, 1)
})

test('a record from before reviews existed is read as a question', async t => {
  const { id, directory, get } = await setup(t)
  const file = join(directory, 'discussion.json')
  const { kind, ...old } = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(kind, 'question')
  await writeFile(file, JSON.stringify(old))
  assert.equal((await get('/api/discussions/' + id)).body.kind, 'question')
})

// A launcher that runs a mock discussion into the same folder, and counts its runs.
function follow() {
  const state = { dir: '', runs: 0, checks: 0, last: Promise.resolve() as Promise<unknown>, crash: false, gate: Promise.resolve() }
  const launcher: Launcher = {
    async check() { state.checks++; return [{ id: '甲', ready: true, reason: '' }, { id: '乙', ready: false, reason: '未登录' }] },
    run(question) {
      state.runs++
      const work = async () => {
        await state.gate
        if (state.crash) throw new Error('x')
        await discuss({ question, outputDir: state.dir, participants: [mock('甲', 'agree'), mock('乙', 'agree')] })
      }
      const running = work()
      state.last = running.catch(() => {})
      return running
    },
  }
  return { state, launcher }
}

test('a decision becomes a task, and only a confirmation runs it, once', async t => {
  const { state, launcher } = follow()
  const { dir, id, get, put, decide } = await setup(t, 'question', launcher)
  state.dir = dir
  assert.equal((await put(id, '{"decidedAt":"x"}', undefined, 'run')).status, 409)
  await decide(id, 'B', '先做小的')
  const { body } = await get('/api/discussions/' + id)
  assert.match(body.next.question, /乙 的最终结论/)
  assert.match(body.next.question, /先做小的/)
  assert.equal(body.next.run, undefined)
  const checked = await (await put(id, '{}', undefined, 'check')).json() as any
  assert.equal(checked.participants[1].reason, '未登录')
  assert.equal(state.runs, 0)

  const confirm = (decidedAt = body.decision.decidedAt, from?: string) => put(id, JSON.stringify({ decidedAt, after: null }), from, 'run')
  assert.equal((await confirm('2020-01-01T00:00:00.000Z')).status, 409)
  assert.equal((await confirm(undefined, 'https://example.com')).status, 403)
  assert.equal(state.runs, 0)
  let open = () => {}
  state.gate = new Promise(done => { open = done })
  const codes = (await Promise.all([confirm(), confirm()])).map(item => item.status).sort()
  assert.deepEqual(codes, [200, 409])
  assert.equal((await get('/api/discussions/' + id)).body.next.run.status, 'starting')
  open()
  await state.last
  const { run } = (await get('/api/discussions/' + id)).body.next
  assert.equal(run.status, 'complete')
  assert.equal((await get('/api/discussions/' + run.discussion)).body.question, body.next.question)
  assert.equal((await confirm()).status, 409)
  assert.equal((await put(id, JSON.stringify({ decidedAt: body.decision.decidedAt, after: run.confirmedAt }), undefined, 'run')).status, 409, 'done once')
  assert.equal(state.runs, 1)
  // A new decision is a new task that has not run.
  await decide(id, 'A')
  assert.equal((await get('/api/discussions/' + id)).body.next.run, undefined)
})

test('a run that never started is reported and may be confirmed again, never by itself', async t => {
  const { state, launcher } = follow()
  const { dir, id, get, put, decide } = await setup(t, 'question', launcher)
  Object.assign(state, { dir, crash: true })
  await decide(id, 'A')
  const { decidedAt } = (await get('/api/discussions/' + id)).body.decision
  assert.equal((await put(id, JSON.stringify({ decidedAt, after: null }), undefined, 'run')).status, 200)
  await state.last
  const { run } = (await get('/api/discussions/' + id)).body.next
  assert.equal(run.status, 'not-started')
  assert.equal(state.runs, 1)
  state.crash = false
  // The same click sent again has not seen the attempt that failed: it starts nothing.
  assert.equal((await put(id, JSON.stringify({ decidedAt, after: null }), undefined, 'run')).status, 409)
  assert.equal((await put(id, JSON.stringify({ decidedAt }), undefined, 'run')).status, 409)
  assert.equal(state.runs, 1)
  assert.equal((await put(id, JSON.stringify({ decidedAt, after: run.confirmedAt }), undefined, 'run')).status, 200)
  await state.last
  assert.equal((await get('/api/discussions/' + id)).body.next.run.status, 'complete')
  assert.equal(state.runs, 2)
})

test('refuses to run beside another live discussion, or without a launcher', async t => {
  const { state, launcher } = follow()
  const { dir, id, get, put, decide } = await setup(t, 'question', launcher)
  await decide(id, 'A')
  const { decidedAt } = (await get('/api/discussions/' + id)).body.decision
  const other = '2026-01-01-00-00-00-bbbbbbbb'
  await mkdir(join(dir, other))
  await writeFile(join(dir, other, 'discussion.json'), JSON.stringify({ id: other, kind: 'question', question: 'q', startedAt: '2026-01-01T00:00:00.000Z', status: 'running', seats: [], failures: [] }))
  assert.equal((await put(id, JSON.stringify({ decidedAt, after: null }), undefined, 'run')).status, 409)
  assert.equal(state.runs, 0)
  const plain = await setup(t)
  await plain.decide(plain.id, 'A')
  const { body } = await plain.get('/api/discussions/' + plain.id)
  assert.equal(body.next.runnable, false)
  assert.equal((await plain.put(plain.id, JSON.stringify({ decidedAt: body.decision.decidedAt, after: null }), undefined, 'run')).status, 409)
})

// ---------- B13: one version for page and terminal, once per answer ----------

test('a decision sent twice is recorded once; one made on an older version is refused and changes nothing', async t => {
  const { id, directory, get, put } = await setup(t)
  const { revision } = (await get('/api/discussions/' + id)).body
  const send = (choice: string, note: string, seen = revision) => put(id, JSON.stringify({ choice, note, revision: seen }))
  // A double click: both requests carry the same version and content.
  const codes = (await Promise.all([send('B', '先测量'), send('B', '先测量')])).map(item => item.status)
  assert.deepEqual(codes, [200, 200])
  const first = (await get('/api/discussions/' + id)).body
  assert.notEqual(first.revision, revision)
  assert.equal((await send('B', '先测量')).status, 200, 'the same answer again')
  const again = (await get('/api/discussions/' + id)).body
  assert.equal(again.decision.decidedAt, first.decision.decidedAt, 'not decided a second time')
  assert.equal(again.revision, first.revision)
  // An old page, or another window, chose differently on what it saw before.
  const stale = await send('A', '')
  assert.equal(stale.status, 409)
  assert.match((await stale.json() as any).error, /有了变化/)
  assert.equal((await get('/api/discussions/' + id)).body.decision.choice, 'B')
  // Without a version nothing is saved either.
  assert.equal((await put(id, JSON.stringify({ choice: 'A', note: '' }))).status, 400)
  // Changing the mind on what is shown now works, and keeps the earlier decision in the history.
  assert.equal((await send('A', '', first.revision)).status, 200)
  const history = (await readFile(join(directory, 'decisions.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(history.map(item => [item.choice, item.basis]), [['B', revision], ['A', first.revision]])
  assert.equal((await readdir(directory)).includes('decision.lock'), false)
})

test('a decision saved before B13 is still read, and replaced only on the version that shows it', async t => {
  const { id, directory, get, put } = await setup(t)
  await writeFile(join(directory, 'decision.json'), JSON.stringify({ choice: 'A', note: '', decidedAt: '2026-12-22T00:00:00.000Z' }))
  const { body } = await get('/api/discussions/' + id)
  assert.deepEqual(body.decision, { choice: 'A', note: '', decidedAt: '2026-12-22T00:00:00.000Z' })
  assert.equal((await put(id, JSON.stringify({ choice: 'B', note: '', revision: body.revision }))).status, 200)
  assert.equal((await get('/api/discussions/' + id)).body.decision.choice, 'B')
})

test('a lock left by a writer that is still there refuses; one left long ago is taken over', async t => {
  const { id, directory, get, decide } = await setup(t)
  const lock = join(directory, 'decision.lock')
  await writeFile(lock, '')
  assert.equal((await decide(id, 'A')).status, 409)
  assert.equal((await get('/api/discussions/' + id)).body.decision, undefined)
  const { utimes } = await import('node:fs/promises')
  await utimes(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
  assert.equal((await decide(id, 'A')).status, 200)
  assert.equal((await get('/api/discussions/' + id)).body.decision.choice, 'A')
})

test('an interrupted follow-up runs again only after its calls are reconciled', async t => {
  const { state, launcher } = follow()
  const { dir, id, directory, get, put, decide } = await setup(t, 'question', launcher)
  state.dir = dir
  await decide(id, 'A')
  const { decidedAt } = (await get('/api/discussions/' + id)).body.decision
  const confirm = (body: object) => put(id, JSON.stringify({ decidedAt, ...body }), undefined, 'run')
  assert.equal((await confirm({ after: null })).status, 200)
  await state.last
  // The follow-up died while running: its record says running and nothing has changed for long.
  const { run } = (await get('/api/discussions/' + id)).body.next
  const file = join(dir, run.discussion, 'discussion.json')
  await writeFile(file, (await readFile(file, 'utf8')).replace('"complete"', '"running"'))
  const { utimes } = await import('node:fs/promises')
  await utimes(file, new Date(Date.now() - 20 * 60_000), new Date(Date.now() - 20 * 60_000))
  const interrupted = (await get('/api/discussions/' + id)).body.next.run
  assert.equal(interrupted.status, 'interrupted')
  const after = interrupted.confirmedAt
  for (const reconciled of [undefined, { discussion: run.discussion }, { discussion: run.discussion, calls: -1 }, { discussion: run.discussion, calls: '0' },
    { discussion: run.discussion, calls: 1.5 }, { discussion: 'other', calls: 2 }]) {
    const refused = await confirm({ after, ...(reconciled ? { reconciled } : {}) })
    assert.equal(refused.status, 409, JSON.stringify(reconciled))
  }
  assert.match((await (await confirm({ after })).json() as any).error, /核对/)
  assert.equal(state.runs, 1, '"run again" alone starts nothing')
  assert.equal((await confirm({ after, reconciled: { discussion: run.discussion, calls: 'unknown' } })).status, 200)
  await state.last
  assert.equal(state.runs, 2)
  const saved = JSON.parse(await readFile(join(directory, 'next.json'), 'utf8'))
  assert.deepEqual(saved.reconciled.map((item: any) => [item.discussion, item.calls]), [[run.discussion, 'unknown']])
})

test('the report is rebuilt from the record, with the decision, and an unscored review is not exported', async t => {
  const { dir, id, directory, decide } = await setup(t)
  const { rebuildReport } = await import('../src/ui.ts')
  const written = await readFile(join(directory, 'report.md'), 'utf8')
  assert.equal(await rebuildReport(dir, id), written)
  await rm(join(directory, 'report.md'))
  await decide(id, 'B', '先测量')
  const rebuilt = await rebuildReport(dir, id)
  assert.ok(rebuilt.startsWith(written))
  assert.match(rebuilt, /## 你的决定\n\n采纳 B 的结论。记录于 .*\n\n备注：先测量/)
  const review = await setup(t, 'review')
  await assert.rejects(rebuildReport(review.dir, review.id), /还没有打分/)
})
