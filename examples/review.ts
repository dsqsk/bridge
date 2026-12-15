import { accept, open, pending, type Result } from '../src/core/review.ts'

let ticket = open({
  id: 'demo', goal: '改版会员首页', criteria: ['窄屏下主按钮完整可见'],
  author: 'mock-author', reviewer: 'mock-reviewer', maxRevisions: 2,
})

const script: Result[] = [
  { kind: 'submitted', artifact: { kind: 'design', snapshot: 'v1', evidence: ['mobile-v1.png'] } },
  { kind: 'reviewed', snapshot: 'v1', verdict: 'revise', evidence: ['320px 宽度下按钮文字被截断'] },
  { kind: 'submitted', artifact: { kind: 'design', snapshot: 'v2', evidence: ['mobile-v2.png'] } },
  { kind: 'reviewed', snapshot: 'v2', verdict: 'pass', evidence: ['320px 下文字完整，按钮可见'] },
]

console.log('离线演示 · 以下结果和截图名称均为模拟数据')
for (const result of script) {
  const assignment = pending(ticket)
  if (!assignment) throw new Error('Unexpected end')
  ticket = accept(ticket, { ...assignment, result })
  const notes = result.kind === 'submitted' ? result.artifact.evidence :
    result.kind === 'reviewed' ? result.evidence : [result.reason]
  console.log(assignment.assignmentId, assignment.executor, notes.join(', '), '→', ticket.state)
}
if (ticket.state !== 'ready') throw new Error('Review did not pass')
console.log('待用户验收', ticket.artifact.snapshot)
