import type { Issue } from './artifacts.ts'
import type { QuestionRef } from './core/goal.ts'
import type { Examination, ReviewFault } from './ledger.ts'

// Whether a goal can be handed over. Only lists what is missing: it changes nothing and accepts nothing
// for the user. Design: docs/reviews/B14-claude-r3.md, section 5.

export type GapKind = 'goal_inactive' | 'no_candidate' | 'requirement' | 'hold' | 'work_unfinished' | 'result_pending' | 'run_unresolved'
  | 'write_unfinished' | 'review_missing' | 'review_not_passed' | 'review_not_current' | 'measurement_changed' | 'evidence_unverifiable'
  | 'evidence_invalid' | 'workspace_changed' | 'engine_busy' | 'state_changing'
export interface ReadinessGap {
  readonly kind: GapKind
  readonly text: string
  readonly question?: QuestionRef
  readonly runId?: number
}
export interface Readiness {
  readonly ready: boolean
  readonly gaps: readonly ReadinessGap[]
  // Does not stop the delivery, but the user has to see it.
  readonly unverified: readonly string[]
  // What this was judged for. Holds for that moment only.
  readonly basis: {
    readonly goalId: string, readonly goalVersion: number, readonly goalRevision: number, readonly candidate: string | null, readonly reviewRun?: number
  }
  // Writing that has not begun. The delivery should be taken before it does.
  readonly queuedWrites: readonly string[]
}

// What a checker finds when it looks at its own materials again.
export interface Audit {
  readonly faults: readonly string[]
  // What was never known about them.
  readonly notes: readonly string[]
}
export interface Facts {
  // For each proof of the examination; undefined if its checker cannot look again.
  readonly audits: readonly (Audit | undefined)[]
  readonly workspace: readonly Issue[]
  // Runs and assignments that may be writing now.
  readonly writing: readonly string[]
  readonly queuedWrites: readonly string[]
}

const FAULTS: Readonly<Record<ReviewFault, string>> = {
  outdated: '目标、问题、权限或取舍已改变', decision_added: '之后有新的取舍', blocked: '还有问题没有查清',
  not_independent: '审阅者参与过这份候选', lineage_unknown: '候选的来源不清楚',
}

export function unready(examination: Examination, kind: 'engine_busy' | 'state_changing'): Readiness {
  const text = kind === 'engine_busy' ? '引擎正忙，稍后再判断' : '状态正在变化，稍后再判断'
  return { ready: false, gaps: [{ kind, text }], unverified: [], basis: basisOf(examination), queuedWrites: [] }
}

export function assess(examination: Examination, { audits, workspace, writing, queuedWrites }: Facts): Readiness {
  const { goal, hold, review, evidence } = examination
  const candidate = goal.state.candidate.snapshotId
  const gaps: ReadinessGap[] = []
  const add = (kind: GapKind, text: string, more: Pick<ReadinessGap, 'question' | 'runId'> = {}) => { gaps.push({ kind, text, ...more }) }

  if (goal.status !== 'active') add('goal_inactive', '目标已取消')
  if (candidate === null) add('no_candidate', '还没有最终候选')
  for (const { question, missing, nextCheck } of examination.gaps) add('requirement', `${question.questionId} 缺少 ${missing}：${nextCheck}`, { question })
  if (hold) add('hold', `${hold.reason === 'stopped' ? '目标已停止' : '在等用户回答'}：${hold.questions.map(item => item.text).join('；')}`)
  for (const id of examination.unfinished) add('work_unfinished', `工作 ${id} 还没有结束`)
  for (const runId of examination.pending) add('result_pending', `运行 ${runId} 的结果还没有采用`, { runId })
  for (const runId of examination.unresolved) add('run_unresolved', `运行 ${runId} 是否结束还没有确认`, { runId })
  for (const id of writing) add('write_unfinished', `${id} 可能还在写工作区`)

  if (candidate !== null && !review) add('review_missing', '当前候选没有通过独立审阅')
  if (review) {
    const { runId, verdict, faults } = review
    if (verdict !== 'pass') add('review_not_passed', '最后一次独立审阅没有通过', { runId })
    if (faults.length > 0) add('review_not_current', `最后一次独立审阅不能作数：${faults.map(item => FAULTS[item]).join('；')}`, { runId })
  }

  const unverified = examination.optional.map(item => `可选准则没有通过：${item.text}`)
  evidence.forEach((proof, index) => {
    const audit = audits[index]
    const about = (text: string) => `${proof.question.questionId} 的证据（运行 ${proof.run.id}）${text}`
    const found: [GapKind, string][] = [
      ...(proof.currentMeasurement ? [] : [['measurement_changed', about('来自另一种测量条件')] as [GapKind, string]]),
      ...(audit ? audit.faults.map((fault): [GapKind, string] => ['evidence_invalid', about('不能采用：' + fault)])
        : [['evidence_unverifiable', about('无法复核')] as [GapKind, string]]),
    ]
    for (const [kind, text] of found) {
      if (proof.needed) add(kind, text, { question: proof.question, runId: proof.run.id })
      else unverified.push(text)
    }
    unverified.push(...(audit?.notes ?? []).map(note => about('：' + note)))
  })
  if (workspace.length > 0) {
    add('workspace_changed', `工作区与最终候选不同：${workspace.slice(0, 3).map(item => item.path || item.problem).join('、')}${workspace.length > 3 ? ` 等 ${workspace.length} 处` : ''}`)
  }
  return { ready: gaps.length === 0, gaps, unverified, basis: basisOf(examination), queuedWrites }
}

function basisOf({ goal, review }: Examination): Readiness['basis'] {
  return {
    goalId: goal.id, goalVersion: goal.version, goalRevision: goal.state.goal.goalRevision, candidate: goal.state.candidate.snapshotId,
    ...(review === undefined ? {} : { reviewRun: review.runId }),
  }
}

