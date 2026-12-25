// Participant text is untrusted: it only ever enters the page through textContent.

const STATUS = {
  reserved: '等待开始', running: '进行中', complete: '已完成', partial: '有人缺席', failed: '未形成讨论', cancelled: '已取消', abandoned: '中断后已核对',
}
const STANCE = { agree: '同意', disagree: '反对', unsure: '不确定' }
const MARK = { agree: '✓', disagree: '✕', unsure: '?' }

const main = document.getElementById('main')
const list = document.getElementById('list')
const notice = document.getElementById('notice')

const drafts = new Map()   // id -> { choice, note }: unsaved input survives a refresh
const opened = new Set()   // keys of expanded parts, for the same reason
const checks = new Map()   // id + decision time -> result of the free check before a run
let shown                  // the view on screen
let seenList = ''
let seenView = ''

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value)
    else node.setAttribute(key, value === true ? '' : value)
  }
  node.append(...children.flat().filter(child => child !== undefined && child !== null && child !== false))
  return node
}

function more(key, label, ...children) {
  return el('details', {
    open: opened.has(key),
    ontoggle: event => event.target.open ? opened.add(key) : opened.delete(key),
  }, el('summary', {}, label), ...children)
}

// A question may carry its background first; the part after the last “问题：” is the title.
// A review starts with the task, and the pasted material follows.
function split({ question, kind }) {
  if (kind === 'review') {
    const end = question.indexOf('\n')
    return end < 0 ? { title: question, background: '' } : { title: question.slice(0, end), background: question.slice(end).trim() }
  }
  const at = question.lastIndexOf('问题：')
  if (at <= 0) return { title: question.replace(/^问题：/, ''), background: '' }
  return { title: question.slice(at + 3).trim(), background: question.slice(0, at).replace(/^背景：/, '').trim() }
}

// Opening words, verbatim: up to the first stop that leaves a meaningful phrase.
function lead(text) {
  const stop = text.slice(12).search(/[。；：\n]/)
  const end = stop < 0 ? text.length : stop + 12
  return end > 120 ? text.slice(0, 120) + '…' : text.slice(0, end)
}

const time = value => new Date(value).toLocaleString('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' })

async function api(path, options) {
  const response = await fetch(path, options)
  const text = await response.text()
  if (!response.ok) throw new Error(JSON.parse(text).error)
  return text
}

const current = () => location.hash.slice(1)

function todo(item) {
  const [open, done] = item.kind === 'review' ? ['等你打分', '已打分'] : ['等你决定', '已决定']
  if (item.kind === 'review' && item.status === 'partial') return STATUS.partial
  return el('b', { class: item.decided ? '' : 'todo' }, item.decided ? done : open)
}

function renderList({ discussions, unreadable }) {
  list.replaceChildren(
    ...discussions.map(item => el('a', { href: '#' + item.id, 'aria-current': item.id === current() ? 'page' : undefined },
      el('span', { class: 'item-title' }, split(item).title),
      el('span', { class: 'item-meta' }, time(item.startedAt) + '，',
        item.status === 'complete' || item.status === 'partial'
          ? todo(item) : STATUS[item.status]))),
    ...unreadable.map(id => el('p', { class: 'item-meta broken' }, '记录损坏，无法显示：' + id)),
  )
}

function renderView(view) {
  shown = view
  const { title, background } = split(view)
  const review = view.kind === 'review'
  const count = status => view.outcomes.filter(item => item.status === status)
  const live = view.status === 'running' || view.status === 'reserved'
  const settled = !live
  const voices = view.seats.filter(seat => seat.proposal)
  main.replaceChildren(...[
    el('header', {},
      el('h1', {}, title),
      background && more('background', review ? '查看审阅材料' : '题目背景', el(review ? 'pre' : 'p', { class: 'text' }, background)),
      el('p', { class: 'quiet' }, time(view.startedAt) + ' 开始，' + STATUS[view.status] + '。版本 ' + view.revision
        + (view.goal ? '，关于目标 ' + view.goal.goalId + '@' + view.goal.goalRevision : '') + '。')),
    view.source === 'file' && el('p', { class: 'quiet' }, '这是 B13 之前的记录，按原样只读。重新记录决定后，它转入账本，之后才能执行下一步。'),
    live && view.source === 'ledger' && interrupted(view),
    view.failures.length > 0 && el('ul', { class: 'warn' }, view.failures.map(item =>
      el('li', {}, '参与者 ' + item.name + ' 在' + (item.phase === 'propose' ? '独立回答' : '互相质疑') + '阶段停止：' + item.reason))),
    !settled && progress(view),
    view.findings && score(view),
    view.unscorable && el('p', { class: 'warn' }, '有参与者在意见里透露了身份，这场审阅不能作为盲样打分，所以不生成打分表，页面也不显示作者和互评。确实要看时，打开记录目录里的 report.md。'),
    view.comparison && compared(view),
    review && settled && view.status !== 'complete' && el('p', { class: 'warn' }, '这次审阅没有完整结束，不能计入对照实验，页面也不显示作者、意见和互评。是否补做由你决定。'),
    !review && settled && voices.length > 0 && decide(view, voices),
    view.decision && nextStep(view),
    !review && settled && !voices.length && el('p', { class: 'quiet' }, '没有收到任何回答，所以没有需要你决定的内容。'),
    settled && view.outcomes.length > 0 && map(view, voices),
    settled && group('disputed', '分歧', '至少有一方明确反对。', count('disputed'), view, true),
    settled && group('open', '尚无定论', '没人反对，但有人不确定或没有回应。', count('open'), view),
    settled && group('agreed', '共识', '其他参与者都同意。意见一致不等于已经验证。', count('agreed'), view),
    voices.length > 0 && el('section', {}, el('h2', {}, '各方独立回答'),
      el('p', { class: 'quiet' }, '第一轮的原话，作答时彼此看不到。'),
      voices.map(seat => more('seat-' + seat.name, '参与者 ' + seat.name + '：' + lead(seat.proposal.position),
        el('p', { class: 'text' }, seat.proposal.position),
        seat.proposal.claims.length > 0 && el('h3', {}, '主张'),
        el('ol', { class: 'claims' }, seat.proposal.claims.map(claim => el('li', {}, claim.text, el('p', { class: 'quiet' }, '依据：' + claim.basis)))),
        seat.proposal.unknowns.length > 0 && el('h3', {}, '可能改变结论的未知信息'),
        seat.proposal.unknowns.length > 0 && el('ul', {}, seat.proposal.unknowns.map(item => el('li', {}, item)))))),
    !view.blind && el('section', { class: 'config' }, el('h2', {}, '本场配置'),
      el('p', { class: 'quiet' }, view.seats.map(seat => '参与者 ' + seat.name + ' 由 ' + seat.participant + ' 担任').join('，') + '。')),
  ].filter(Boolean))
}

function progress(view) {
  const state = (seat, phase, done) => {
    if (done) return ['done', '已完成']
    if (view.failures.some(item => item.name === seat.name)) return ['failed', '已停止']
    if (phase === 'critique' && !seat.proposed) return ['waiting', '未开始']
    return phase === 'propose' || view.seats.every(other => other.proposed || view.failures.some(item => item.name === other.name))
      ? ['active', '进行中'] : ['waiting', '等待其他人']
  }
  const cell = ([kind, label]) => el('td', { class: 'step ' + kind }, label)
  return el('section', {}, el('h2', {}, '讨论进展'),
    el('table', { class: 'progress' },
      el('thead', {}, el('tr', {}, el('th', {}, '参与者'), el('th', {}, '独立回答'), el('th', {}, '互相质疑'))),
      el('tbody', {}, view.seats.map(seat => el('tr', {}, el('th', { scope: 'row' }, seat.name),
        cell(state(seat, 'propose', seat.proposed)), cell(state(seat, 'critique', seat.critiqued)))))),
    el('p', { class: 'quiet' }, '有新进展时，这里会自动更新。'))
}

// Blind scoring. Marks stay in this browser until submitted, because a complete sheet
// reveals the authors.
function score(view) {
  const key = 'score-' + view.id
  let saved = {}
  try { saved = JSON.parse(localStorage.getItem(key)) ?? {} } catch {}
  const state = { marks: {}, judge: '', fix: '', ...saved }
  const keep = () => { localStorage.setItem(key, JSON.stringify(state)); update() }
  const isRoot = item => state.marks[item.key]?.verdict === 'real' && !target(item)
  // “Same as” points only to an earlier separate problem; if that one changes, the link lapses.
  function target(item) {
    const same = view.findings.find(other => other.key === state.marks[item.key]?.same)
    return same && isRoot(same) ? same : undefined
  }
  const marks = () => {
    const roots = view.findings.filter(isRoot)
    return Object.fromEntries(view.findings.map(item => {
      const verdict = state.marks[item.key]?.verdict
      return [item.key, verdict === 'real' ? 'P' + (roots.indexOf(target(item) ?? item) + 1) : { minor: '-', wrong: 'x' }[verdict]]
    }))
  }

  const rows = view.findings.map((item, i) => {
    const same = el('select', { onchange: event => { state.marks[item.key].same = event.target.value; keep() } })
    const sameLabel = el('label', { class: 'same' }, '是否重复：', same)
    const option = (verdict, label) => el('label', {},
      el('input', { type: 'radio', name: 'mark-' + item.key, checked: state.marks[item.key]?.verdict === verdict,
        onchange: () => { state.marks[item.key] = { verdict }; keep() } }), label)
    const node = el('li', {}, el('p', { class: 'finding' }, item.text), el('p', { class: 'quiet' }, '依据：' + item.basis),
      el('div', { class: 'marks', role: 'radiogroup', 'aria-label': '判定' },
        option('real', '值得改'), option('minor', '成立，但不值得改'), option('wrong', '不成立')), sameLabel)
    return () => {
      const earlier = view.findings.slice(0, i).filter(isRoot)
      sameLabel.hidden = state.marks[item.key]?.verdict !== 'real' || !earlier.length
      same.replaceChildren(el('option', { value: '' }, '不重复，是新问题'), ...earlier.map(other =>
        el('option', { value: other.key }, '和第 ' + (view.findings.indexOf(other) + 1) + ' 条是同一个问题')))
      same.value = target(item)?.key ?? ''
      return node
    }
  })
  const minutes = (name, label) => {
    const input = el('input', { type: 'number', min: '0', max: '6000', step: '1', required: true, oninput: event => { state[name] = event.target.value; keep() } })
    input.value = state[name]
    return el('label', {}, label, input, '分钟')
  }
  const left = el('span', { class: 'quiet' })
  const button = el('button', { type: 'submit' }, '完成打分并揭晓')
  function update() {
    rows.forEach(draw => draw())
    const open = view.findings.filter(item => !state.marks[item.key]).length
    button.disabled = open > 0 || state.judge === '' || state.fix === ''
    left.textContent = open ? '还有 ' + open + ' 条没有判定。' : button.disabled ? '还差两个用时。' : '揭晓后不能再改。'
  }
  const submit = async event => {
    event.preventDefault()
    button.disabled = true
    try {
      await api('/api/discussions/' + view.id + '/score', {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ marks: marks(), judgeMinutes: Number(state.judge), fixMinutes: Number(state.fix) }),
      })
      localStorage.removeItem(key)
      say('打分已保存')
      await refresh()
    } catch (error) {
      say('没有保存：' + error.message)
      button.disabled = false
    }
  }
  const items = rows.map(draw => draw())
  update()
  return el('section', { class: 'decide' }, el('h2', {}, '等你打分：这些意见对不对？'),
    el('p', { class: 'quiet' }, '顺序已打乱。打完分之前，不显示是谁提的、别人怎么看。中途关掉页面，已填的内容还在。'),
    el('form', { onsubmit: submit },
      items.length ? el('ol', { class: 'findings' }, items) : el('p', {}, '这次审阅没有提出任何问题。填完用时即可揭晓。'),
      el('div', { class: 'minutes' }, minutes('judge', '判断这些意见用了'), minutes('fix', '把值得改的改完，估计要')),
      el('div', { class: 'actions' }, button, left)))
}

function compared(view) {
  const { single, bridge, agreed } = view.comparison
  const row = (label, item) => el('tr', {}, el('th', { scope: 'row' }, label),
    [item.problems.length, item.wrong, item.minor, item.shown].map(value => el('td', {}, String(value))))
  return el('section', { class: 'decide' }, el('h2', {}, '打分结果'),
    el('p', { class: 'quiet' }, '重复的问题只算一次。单个任务说明不了结论，要等全部任务打完再判断。'),
    !view.comparison.blind && el('p', { class: 'warn' }, '意见里有身份线索，这次打分不算有效盲样，不要计入对照实验。'),
    el('table', { class: 'scores' },
      el('thead', {}, el('tr', {}, ['', '真实问题', '不成立', '不值得改', '要读的条数'].map(text => el('th', {}, text)))),
      el('tbody', {}, Object.entries(single).map(([name, item]) => row('单独 ' + name, item)), row('多方合计', bridge), row('只看共识', agreed))))
}

function decide(view, voices) {
  const saved = view.decision
  // The version the user began from goes with the decision. If the record or the decision changes
  // meanwhile, elsewhere or in another window, the server refuses it instead of overwriting.
  const draft = drafts.get(view.id) ?? { choice: saved?.choice ?? '', note: saved?.note ?? '' }
  draft.revision ??= view.revision
  const change = part => { Object.assign(draft, part); drafts.set(view.id, draft); button.disabled = !draft.choice }
  const radio = (value, ...label) => el('label', { class: 'choice' },
    el('input', { type: 'radio', name: 'choice', value, checked: draft.choice === value, onchange: () => change({ choice: value }) }), ...label)
  const button = el('button', { type: 'submit', disabled: !draft.choice }, saved ? '更新决定' : '记录决定')
  const note = el('textarea', { id: 'note', rows: '2', maxlength: '4000', oninput: event => change({ note: event.target.value }) })
  note.value = draft.note
  const submit = async event => {
    event.preventDefault()
    button.disabled = true
    try {
      await api('/api/discussions/' + view.id + '/decision', {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(draft),
      })
      drafts.delete(view.id)
      say('决定已记录')
      await refresh()
      document.getElementById('next')?.scrollIntoView({ block: 'center' })
    } catch (error) {
      say('没有保存：' + error.message)
      // Refused, perhaps as out of date: the choice stays, and the version is taken again from the
      // next page shown, so a save is only ever made on what the user has seen.
      delete draft.revision
      seenView = ''
      await refresh()
      button.disabled = false
    }
  }
  return el('section', { class: 'decide' },
    el('h2', {}, saved ? '你的决定' : '等你决定：采纳谁的结论？'),
    saved && el('p', { class: 'quiet' }, time(saved.decidedAt) + ' 记录。可以随时修改。'),
    el('form', { onsubmit: submit },
      el('div', { class: 'choices', role: 'radiogroup', 'aria-label': '采纳谁的结论' }, voices.map(seat => {
        const final = seat.critique?.position ?? seat.proposal.position
        return el('div', { class: 'position' },
          radio(seat.name, el('span', { class: 'letter' }, seat.name), el('span', { class: 'lead' }, lead(final))),
          el('p', { class: 'quiet' }, !seat.critique ? '只有第一轮回答' : seat.critique.changed ? '看过其他意见后改变了结论' : '看过其他意见后维持结论'),
          more('final-' + seat.name, '读全文', el('p', { class: 'text' }, final)))
      })),
      radio('none', el('span', {}, '都不采纳，我有别的想法')),
      el('label', { for: 'note', class: 'note-label' }, '备注（可不填）'), note,
      el('div', { class: 'actions' }, button, el('span', { class: 'quiet' }, '保存后会生成下一步，不会直接执行。'))))
}

const RUN = {
  starting: '正在启动，先检查各个客户端。', running: '讨论正在进行。', complete: '讨论已完成，等你看结果。', partial: '讨论已结束，但有人缺席。',
  failed: '没有形成讨论。', cancelled: '讨论被取消。', abandoned: '上一次执行中断了，已经核对过。',
  unconfirmed: '上一次执行没有在这个页面里进行：可能还在别处进行，也可能已经中断。核对之前不会再执行。',
}

// What the user states about a discussion that may have been interrupted. Only a number of calls counts,
// between the answers received and the questions sent; “unknown” lets nothing run again.
function statement(view, counts) {
  const calls = el('input', { type: 'number', min: String(counts.answered), max: String(counts.asked), step: '1', size: '6', 'aria-label': '实际调用了几次' })
  const process = el('input', { type: 'text', size: '30', placeholder: '例如：活动监视器里已没有这个进程', 'aria-label': '怎样确认已经结束' })
  const effects = el('input', { type: 'text', size: '30', placeholder: '例如：没有其他影响', 'aria-label': '有没有其他影响' })
  const read = () => ({ calls: calls.value.trim() === '' ? undefined : Number(calls.value), process: process.value, effects: effects.value })
  return {
    read,
    form: el('div', { class: 'statement' },
      el('p', { class: 'warn' }, '已发出 ' + counts.asked + ' 次提问，收到 ' + counts.answered + ' 次回答。先在客户端或用量页面核对实际调用了几次，确认进程已经结束。查不清就不要继续，不要填 0。'),
      el('label', {}, '实际调用了 ', calls, ' 次'), el('label', {}, '怎样确认已结束：', process), el('label', {}, '其他影响：', effects)),
  }
}

// A discussion that is reserved or running, perhaps somewhere that has stopped.
function interrupted(view) {
  const { read, form } = statement(view, { asked: view.asked ?? 0, answered: view.answered ?? 0 })
  const send = async event => {
    event.target.disabled = true
    try {
      await api('/api/discussions/' + view.id + '/reconcile', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(read()) })
      say('已记录核对结果')
      seenView = ''
      await refresh()
    } catch (error) {
      say('没有记录：' + error.message)
      event.target.disabled = false
    }
  }
  return more('reconcile-' + view.id, '这场讨论已经中断了？', form,
    el('div', { class: 'actions' }, el('button', { type: 'button', class: 'second', onclick: send }, '记录核对结果')))
}

// What follows from the saved decision, split by what Bridge can really do today.
function nextStep(view) {
  const { next } = view
  if (next === undefined) return el('p', { class: 'warn' }, '界面已更新。关掉 Bridge 的终端窗口，重新双击 open-bridge.command，就能看到下一步。')
  if (next === null) return el('section', { id: 'next' }, el('h2', {}, '下一步'),
    el('p', {}, '你没有采纳任何结论。在备注里写下你想要的方向并更新决定，就会生成下一步。'))
  const copy = async () => {
    try { await navigator.clipboard.writeText(next.brief); say('任务说明已复制') } catch { say('没有复制成功，请展开后手动选择文字') }
  }
  return el('section', { id: 'next' }, el('h2', {}, '下一步'),
    el('p', { class: 'quiet' }, '按你的决定自动生成，没有调用模型。改了决定，这里会跟着变。'),
    el('div', { class: 'steps' },
      el('div', {}, el('h3', {}, '再讨论一轮，定出具体的第一步'),
        el('p', { class: 'can' }, '可以在这里执行'),
        el('p', {}, '几位参与者按你选的方向，讨论改动范围和验收标准。'),
        more('follow-up', '查看要发出的问题', el('p', { class: 'text' }, next.question)),
        launch(view)),
      el('div', {}, el('h3', {}, '交给 Agent 动手做'),
        el('p', { class: 'cannot' }, '还不能自动执行'),
        el('p', {}, 'Bridge 还没有做好自动改代码的权限隔离。你可以复制任务说明，自己交给一个 Agent。'),
        more('brief', '查看任务说明', el('p', { class: 'text' }, next.brief)),
        el('div', { class: 'actions' }, el('button', { type: 'button', class: 'second', onclick: copy }, '复制任务说明')))))
}

function launch(view) {
  const { run, runnable } = view.next
  const state = run && el('p', { class: 'run' }, '第 ' + run.attempt + ' 次：' + RUN[run.status], ' ', el('a', { href: '#' + run.discussion }, '打开这场讨论'))
  if (run && ['starting', 'running', 'complete', 'partial'].includes(run.status)) return state
  if (!runnable) return el('p', { class: 'quiet' }, view.source === 'file' ? '这是 B13 之前的记录，先在上面重新记录决定，才能从这里执行。' : '这个目录的记录不能从网页执行。')
  const key = view.id + view.revision
  const known = checks.get(key)
  const call = (action, body, done) => async event => {
    if (action === 'run' && drafts.has(view.id)) return say('你改了选择还没保存，请先更新决定')
    const button = event.target
    const label = button.textContent
    button.disabled = true
    if (action === 'check') button.textContent = '正在检查…'
    try {
      done(JSON.parse(await api('/api/discussions/' + view.id + '/' + action, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(typeof body === 'function' ? body() : body),
      })))
    } catch (error) {
      say('没有执行：' + error.message)
      button.disabled = false
      button.textContent = label
    }
  }
  const check = el('button', { type: 'button', class: 'second', onclick: call('check', {}, result => {
    checks.set(key, result.participants)
    if (shown?.id === view.id) renderView(shown)
  }) }, known ? '重新检查' : '检查能否执行')
  const ready = known?.filter(item => item.ready).length ?? 0
  // An attempt that may still run elsewhere, or was interrupted, may have spent quota: running again needs
  // the user to say how much. The confirmation carries the version shown, so it is bound to this decision
  // and to this state of the attempts.
  const open = run?.status === 'unconfirmed'
  const stated = open && statement(view, run)
  const body = () => ({ revision: view.revision, ...(stated ? { reconciled: { discussion: run.discussion, ...stated.read() } } : {}) })
  return el('div', {}, state,
    stated && stated.form,
    known && el('ul', { class: 'checks' }, known.map(item => el('li', {}, item.id + (item.ready ? '：可用' : '：不可用，' + item.reason)))),
    known && ready < 2 && el('p', {}, '至少要有 2 家可用才能讨论，现在不能执行。'),
    el('div', { class: 'actions' },
      ready >= 2 && el('button', { type: 'button', class: 'go', onclick: call('run', body, () => {
        checks.delete(key)
        say('已开始执行')
        refresh()
      }) }, '确认执行，最多调用 ' + known.length * 2 + ' 次'), check),
    el('p', { class: 'quiet' }, ready >= 2 ? '确认后会消耗订阅额度，失败不会自动重试。' : '检查不调用模型，不消耗额度。'))
}

// Every claim against every participant: where the objections cluster shows before reading.
function map(view, voices) {
  const cell = (item, seat) => {
    if (item.id[0] === seat.name) return el('td', { class: 'own' }, el('span', { title: '提出者' }, '提出'))
    const found = item.responses.find(response => response.name === seat.name)
    if (!found) return el('td', { class: 'none' }, '未回应')
    return el('td', { class: found.stance }, el('span', { 'aria-hidden': 'true' }, MARK[found.stance] + ' '), STANCE[found.stance])
  }
  return el('section', {}, el('h2', {}, '谁反对了什么'),
    el('p', { class: 'quiet' }, '每行是一条主张，点开可看双方依据。'),
    el('table', { class: 'map' },
      el('thead', {}, el('tr', {}, el('th', {}, '主张'), voices.map(seat => el('th', { class: 'col' }, seat.name)))),
      el('tbody', {}, ['disputed', 'open', 'agreed'].flatMap(status => view.outcomes.filter(item => item.status === status)).map(item =>
        el('tr', {}, el('th', { scope: 'row' },
          el('button', { type: 'button', class: 'jump', onclick: () => jump(item) }, el('b', {}, item.id), el('span', {}, item.claim.text))),
        voices.map(seat => cell(item, seat)))))))
}

function jump(item) {
  const target = document.getElementById('claim-' + item.id)
  // The claim itself, and the group around it when that is folded.
  for (let node = target.querySelector('details'); node; node = node.parentElement) if (node.tagName === 'DETAILS') node.open = true
  target.scrollIntoView({ block: 'center' })
  target.querySelector('summary').focus({ preventScroll: true })
}

function group(status, title, hint, items, view, plain) {
  if (!items.length) return undefined
  const claims = items.map(item => el('article', { id: 'claim-' + item.id }, more('claim-' + item.id,
    el('span', { class: 'claim' }, el('b', {}, item.id), el('span', {}, item.claim.text)),
    el('dl', {},
      el('div', { class: 'own' }, el('dt', {}, item.id[0] + ' 提出'), el('dd', {}, item.claim.basis)),
      item.responses.map(response => el('div', { class: response.stance },
        el('dt', {}, response.name + ' ' + STANCE[response.stance]), el('dd', {}, response.reason)))))))
  const heading = title + '（' + items.length + '）'
  return plain ? el('section', {}, el('h2', {}, heading), el('p', { class: 'quiet' }, hint), claims)
    : el('section', { class: 'folded' }, more('group-' + status, heading, el('p', { class: 'quiet' }, hint), claims))
}

let hide
function say(text) {
  notice.textContent = text
  clearTimeout(hide)
  hide = setTimeout(() => { notice.textContent = '' }, 5000)
}

function empty() {
  main.replaceChildren(el('h1', {}, '还没有讨论记录'),
    el('p', {}, '在 Bridge 文件夹的终端里运行下面的命令，会先做预检，不消耗额度：'),
    el('pre', {}, 'npm run discuss -- "你的问题"'),
    el('p', { class: 'quiet' }, '加上 --live 才会真实调用模型。讨论开始后，这里会自动出现进展。'))
}

// Questions of the engine's goals. One answer number per question version, kept until it is
// recorded: a second click, or the same click sent again, is the same answer and counts once.
const inbox = document.getElementById('inbox')
const answerIds = new Map()
let seenInbox = ''

function renderInbox({ available, questions }) {
  inbox.hidden = !available || !questions.length
  if (inbox.hidden) return inbox.replaceChildren()
  const choose = (item, option) => async event => {
    for (const button of event.target.parentElement.querySelectorAll('button')) button.disabled = true
    if (!answerIds.has(item.key)) answerIds.set(item.key, crypto.randomUUID())
    try {
      const response = await fetch('/api/inbox/answer', {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ goalId: item.goalId, goalRevision: item.goalRevision, questionId: item.questionId, version: item.version,
          choice: option.id, answerId: answerIds.get(item.key) }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error)
      answerIds.delete(item.key)
      say(result.r === 'duplicate' ? '这个答复已经登记过，没有重复登记' : '答复已登记')
    } catch (error) {
      // Refused: the next choice is a new answer. Lost on the way: sent again it stays the same one.
      if (!(error instanceof TypeError)) answerIds.delete(item.key)
      say(error instanceof TypeError ? '不确定是否已登记，可以再点一次，不会重复登记' : '没有登记：' + error.message)
    }
    seenInbox = ''
    refresh()
  }
  inbox.replaceChildren(el('h2', {}, '等你回答'), ...questions.map(item => el('article', { class: 'ask' },
    el('p', { class: 'item-meta' }, item.statement + (item.holds ? '，目标在等这个答复' : '')),
    el('p', {}, item.text),
    el('p', { class: 'quiet' }, '版本 ' + item.key),
    el('div', { class: 'actions' }, item.options.map(option => el('button', { type: 'button', class: 'second', onclick: choose(item, option) }, option.text))))))
}

let turn = 0
async function refresh() {
  const mine = ++turn
  try {
    const asked = await api('/api/inbox')
    if (mine !== turn) return
    if (asked !== seenInbox) { seenInbox = asked; renderInbox(JSON.parse(asked)) }
    const listed = await api('/api/discussions')
    if (mine !== turn) return
    const { discussions, unreadable } = JSON.parse(listed)
    if (!current() && discussions.length) {
      // Whatever waits for the user comes first, otherwise the newest.
      const first = discussions.find(item => !item.decided && (item.status === 'complete' || (item.kind === 'question' && item.status === 'partial'))) ?? discussions[0]
      history.replaceState(null, '', '#' + first.id)
    }
    const key = listed + current()
    if (key !== seenList) { seenList = key; renderList({ discussions, unreadable }) }
    if (!current()) { if (seenView !== 'empty') { seenView = 'empty'; empty() } return }
    const text = await api('/api/discussions/' + encodeURIComponent(current()))
    if (mine !== turn || text === seenView) return
    // A refresh must not take the caret away while the user is typing a note.
    const caret = document.activeElement?.id === 'note' ? document.activeElement.selectionStart : undefined
    seenView = text
    renderView(JSON.parse(text))
    if (caret !== undefined) { const note = document.getElementById('note'); note?.focus({ preventScroll: true }); note?.setSelectionRange(caret, caret) }
  } catch (error) {
    if (mine !== turn) return
    const message = error instanceof TypeError ? '连不上本机服务。重新双击 open-bridge.command 后刷新页面。' : error.message
    if (seenView && !(error instanceof TypeError)) { seenView = ''; main.replaceChildren(el('p', { class: 'warn' }, message)) }
    else if (!seenView) main.replaceChildren(el('p', { class: 'warn' }, message))
    else say(message)
  }
}

addEventListener('hashchange', () => { opened.clear(); seenView = ''; scrollTo(0, 0); refresh() })
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh() })
setInterval(() => { if (!document.hidden) refresh() }, 3000)
refresh()
