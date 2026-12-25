import { questionStatus, startCheck, type Question, type QuestionRef } from './core/goal.ts'
import { DISPUTED, type Ask, type Ended, type Intent, type Proposal, type Run, type View } from './ledger.ts'

// The first policy: one author, one reviewer and some checkers per goal. Pure functions; they only
// propose. Whether work may be registered, claimed or counted is decided by the ledger.

export interface Policy {
  next(view: View): readonly Proposal[]
  ask(ended: Ended): readonly Ask[]
  // The executors it proposes for independent review. Lets a hand-over check, before an author starts, that one of
  // them is still able to take the review. A policy without it names nobody.
  readonly reviewers?: readonly string[]
}
export interface Seats {
  readonly author: string
  readonly reviewer: string
  readonly checkers: readonly { readonly id: string, readonly checks: readonly string[], readonly detached?: readonly string[] }[]
}

export function createPolicy(seats: Seats): Policy {
  return { next: view => next(seats, view), ask, reviewers: Object.freeze([seats.reviewer]) }
}

const FAILURES = {
  error: ['这次运行出错了，要再试一次吗？', '再试一次'],
  invalid: ['这次运行没有得到可用的结果，要再试一次吗？', '再试一次'],
  quota: ['执行者的额度不足。恢复之后要再试吗？', '额度已恢复，再试一次'],
  permission: ['执行者缺少权限。这里的回答不会增加权限。处理好之后要再试吗？', '已处理，再试一次'],
} as const

function ask({ run, intent, verdict }: Ended): readonly Ask[] {
  if (verdict === 'dispute') return [DISPUTED]
  const unclear = intent.purpose === 'check' || intent.purpose === 'acceptance' ? inconclusive(run) : undefined
  if (unclear) return [unclear]
  const { cause, asks } = run.stop ?? { cause: 'invalid' }
  if (cause === 'tradeoff' && asks) {
    // The prefix keeps the executor from offering an option that means stop or retry to the engine.
    return asks.map(({ text, options }) => ({
      text: '执行者提出：' + text,
      options: { ...Object.fromEntries(options.map(item => ['x:' + item.id, item.text])), stop: '都不选，停止' },
    }))
  }
  const [text, retry] = FAILURES[cause === 'tradeoff' ? 'error' : cause]
  return [{ text, options: { retry, stop: '停止' } }]
}

// Checkers are trusted programs, so the user sees in their words what is missing.
function inconclusive({ applied, reason, report, stop }: Run): Ask | undefined {
  const [, said] = /^blocked: (.+)$/.exec(reason ?? '') ?? []
  if (said && stop?.cause === 'permission') {
    return { text: `检查没有获准读取需要的内容：${said}。这里的回答不会增加权限。处理好之后再查一次吗？`, options: { retry: '已处理，再查一次', stop: '停止' } }
  }
  if (said) return { text: `检查得不出结论：${said}。处理好之后再查一次吗？`, options: { retry: '已补齐，再查一次', stop: '停止' } }
  if (applied !== 'rejected' || reason !== 'unresolved_conflict' || !report?.record) return undefined
  const { observations } = report.record
  const mixed = [...new Set(observations.map(item => item.check))].flatMap(check => {
    const own = observations.filter(item => item.check === check)
    const failed = own.filter(item => item.result === 'fail')
    return failed.length > 0 && failed.length < own.length ? [`${check} 有 ${own.length - failed.length} 条通过、${failed.length} 条不通过，记录：${failed[0]!.material}`] : []
  })
  return mixed.length === 0 ? undefined
    : { text: `检查结果不一致：${mixed.join('；')}。处理好之后再查一次吗？`, options: { retry: '已处理，再查一次', stop: '停止' } }
}

function next(seats: Seats, view: View): readonly Proposal[] {
  const { state, intents, runs, branches, baseline } = view
  const candidate = state.candidate.snapshotId
  const active = state.questions.filter(item => item.lifecycle === 'active')
  const isCurrent = (target: QuestionRef) =>
    active.some(item => item.ref.questionId === target.questionId && item.ref.version === target.version)
  const intentOf = (run: Run) => intents.find(item => item.id === run.intentId)!

  const optionOf = (question: Question): string | undefined => {
    const value = questionStatus(state, question.ref) === 'closed' ? question.finding?.value : undefined
    return value && 'optionId' in value ? value.optionId : undefined
  }
  // The answer to a question the engine asked about this run.
  const answerAbout = (run: Run, ...options: readonly string[]) => active.find(item =>
    item.ref.questionId.startsWith(`ask:${run.id}.`) && options.includes(optionOf(item) ?? ''))

  const branch = ({ questionId, version }: QuestionRef): Proposal['branch'] => {
    // Encoded, so that two different pairs never share a name.
    const id = encodeURIComponent(state.goal.goalId) + '/' + encodeURIComponent(questionId)
    const bound = branches.find(item => item.id === id)?.bindings
      .some(item => item.goalRevision === state.goal.goalRevision && item.questionVersion === version)
    return bound ? { id } : { id, sourceSnapshotId: candidate ?? baseline }
  }
  // All work rests on every choice the user made. Allowing a retry or stopping decides nothing about the
  // work: with that answer the same work would look like new work and be registered next to the retry.
  const requires = active.filter(item => item.origin.from === 'registered' && item.origin.spec.kind === 'tradeoff'
    && !(item.ref.questionId.startsWith('ask:') ? [undefined, 'retry', 'stop'] : [undefined]).includes(optionOf(item))).map(item => item.ref)
  // Checks that read no files do not wait for the workspace.
  const accessOf = (checker: Seats['checkers'][number] | undefined, checks: readonly string[]) =>
    (checks.every(name => checker?.detached?.includes(name)) ? 'none' : 'read')
  const checkerFor = (checks: readonly string[]) => seats.checkers.find(item => checks.every(name => item.checks.includes(name)))

  const retries = runs.flatMap((run): Proposal[] => {
    if (run.status !== 'failed' && run.applied !== 'rejected') return []
    const permit = answerAbout(run, 'retry')
    const intent = intentOf(run)
    const repeated = intents.some(item => item.retryOf === run.id && !isGone(item))
    // Writing or reviewing under a new choice of the user is other work, which needs no retry. A check
    // stays the same check whatever was decided, so only a retry can repeat it.
    const checking = intent.purpose === 'check' || intent.purpose === 'acceptance'
    const decided = checking || requires.every(item => intent.work.requires.some(other => other.questionId === item.questionId && other.version === item.version))
    return permit && !repeated && decided && isCurrent(intent.work.root) ? [{
      ...repeat(intent, run, permit.ref, branch(intent.work.root), checking ? requires : intent.work.requires),
      ...(checking ? { access: accessOf(seats.checkers.find(item => item.id === intent.executor), intent.definition.checks!) } : {}),
    }] : []
  })

  // Facts come first and do not wait for other work, because other work may be waiting for them.
  const checks = retries.filter(item => item.purpose === 'check')
  if (checks.length > 0) return checks
  for (const { ref, origin } of active) {
    if (origin.from !== 'registered' || !['fact', 'hypothesis'].includes(origin.spec.kind) || questionStatus(state, ref) !== 'open') continue
    if (origin.spec.expectedChecks.length === 0 || (origin.spec.usesSnapshot && candidate === null)) continue
    const tried = intents.some(({ work: { root }, ...item }) => !isGone(item) && root.questionId === ref.questionId && root.version === ref.version)
    const checker = checkerFor(origin.spec.expectedChecks)
    if (tried || !checker) continue
    return [{ purpose: 'check', executor: checker.id, access: accessOf(checker, origin.spec.expectedChecks), root: ref, branch: branch(ref), checks: origin.spec.expectedChecks, requires,
      decided: true }]
  }
  if (intents.some(item => item.status === 'open' || item.status === 'claimed') || runs.some(item => item.applied === 'pending')) return []

  const required = state.criteria.filter(item => item.required).flatMap(criterion => {
    const question = active.find(item => item.origin.from === 'criterion' && item.origin.criterionId === criterion.criterionId)
    return question ? [{ criterion, question }] : []
  })
  // Goals of older programs may have none. The user has to add one.
  if (!required[0]) return []
  // Writing and reviewing always belong to the first one, so that revisions are counted in one place.
  const root = required[0].question.ref

  // The ledger takes the retry if nothing has changed, and the plain proposal if something has.
  const write = (reports: readonly number[] = []): readonly Proposal[] => [...retries, {
    purpose: 'work', executor: seats.author, access: 'write', root, branch: branch(root), produces: 'candidate', operation: '实现目标',
    requires, reports, decided: true,
  }]
  const review = (): readonly Proposal[] => [...retries, {
    purpose: 'review', mode: 'adversarial_review', executor: seats.reviewer, access: 'read', root, branch: branch(root), candidate: candidate!,
    operation: '独立审阅', requires, decided: true,
  }]
  if (candidate === null) return write()

  for (const { criterion, question } of required) {
    const missing = criterion.requiredChecks.filter(name => !question.evidence.some(item => item.check === name))
    const checker = missing.length > 0 ? checkerFor(missing) : undefined
    if (checker) {
      return [...retries, {
        purpose: 'acceptance', executor: checker.id, access: accessOf(checker, missing), root: question.ref, branch: branch(question.ref), checks: missing, requires,
        decided: true,
      }]
    }
  }
  // Only what was judged for the present goal and measurement, not just for the same files.
  const onCandidate = (purpose: Intent['purpose']) => runs.filter(run => (run.applied === 'applied' || run.applied === 'none') && !run.retracted
    && intentOf(run).purpose === purpose && intentOf(run).definition.candidate === candidate && isCurrent(intentOf(run).work.root))
  const rejected = onCandidate('acceptance').filter(run => run.report?.record?.observations.some(item => item.result === 'fail'))
  if (rejected.length > 0) return write(rejected.map(run => run.id))

  // Only the last review of these files can count, and only while its basis does and for the choices it was made
  // under. The answer about its own objection is not one of them.
  const last = runs.findLast(run => (run.applied === 'applied' || run.applied === 'none') && !run.retracted
    && intentOf(run).purpose === 'review' && intentOf(run).definition.candidate === candidate)
  const counts = last && startCheck(state, intentOf(last).work).r !== 'stale_intent' && requires.every(item => item.questionId.startsWith(`ask:${last.id}.`)
    || intentOf(last).work.requires.some(other => other.questionId === item.questionId && other.version === item.version))
  // A choice that is still to be made would call for yet another review.
  const undecided = active.some(({ ref, origin }) => origin.from === 'registered' && origin.spec.kind === 'tradeoff' && origin.spec.impact === 'delivery'
    && questionStatus(state, ref) !== 'closed')
  if (last && !counts && undecided) return retries
  if (!last || !counts) return review()
  if (last.report?.verdict === 'revise') return write([last.id])
  if (last.report?.verdict !== 'dispute') return []
  if (answerAbout(last, 'revise')) return write([last.id])
  return answerAbout(last, 'review_again') ? review() : []
}

// The same work once more, as it was registered.
function repeat({ purpose, executor, access, work, definition, context }: Intent, run: Run, permit: QuestionRef, branch: Proposal['branch'],
  requires: readonly QuestionRef[]): Proposal {
  const { checks, operation, seat, produces, candidate } = definition
  return {
    purpose, executor, access, root: work.root, requires, branch, retryOf: run.id, permit,
    ...(checks === undefined ? { operation: operation! } : { checks }),
    ...(work.mode === undefined ? {} : { mode: work.mode }), ...(seat === undefined ? {} : { seat }),
    ...(produces === undefined ? {} : { produces }), ...(checks !== undefined || candidate === null ? {} : { candidate }),
    materials: context.materials, reports: context.reports, reentry: context.reentry, decided: true,
  }
}

function isGone({ status }: Pick<Intent, 'status'>): boolean {
  return status === 'stale' || status === 'void'
}
