import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROPOSAL_SCHEMA, type Participant, type Stance } from '../src/core/discussion.ts'
import { discuss } from '../src/discuss.ts'

// Offline: three scripted participants discuss one question. All opinions are test data.
function scripted(id: string, position: string, claim: string, basis: string, stances: Record<string, [Stance, string]>): Participant {
  return {
    id, family: id,
    async check() {},
    async ask(_prompt, schema) {
      if (schema === PROPOSAL_SCHEMA) return { position, claims: [{ text: claim, basis }], unknowns: [] }
      return { position, changed: false, responses: Object.entries(stances).map(([id, [stance, reason]]) => ({ claim: id, stance, reason })) }
    },
  }
}

const outputDir = await mkdtemp(join(tmpdir(), 'bridge-discuss-demo-'))
try {
  const { discussion, directory } = await discuss({
    question: '会员列表页加载慢，要不要引入 Redis 缓存？',
    outputDir,
    participants: [
      scripted('模拟甲', '引入 Redis。', '缓存能减少重复查询', '列表读多写少',
        { B1: ['agree', '先看查询计划成本低'], C1: ['agree', '没有数据就无法判断收益'] }),
      scripted('模拟乙', '先优化查询。', '应先检查索引', '当前数据量不大',
        { A1: ['disagree', '数据量小，新增部署成本不划算'], C1: ['agree', '同意先测量'] }),
      scripted('模拟丙', '先测量再决定。', '需要先记录慢查询', '目前没有耗时数据',
        { A1: ['unsure', '缺少访问频率'], B1: ['agree', '索引问题最常见'] }),
    ],
  })
  if (discussion.status !== 'complete') throw new Error('Demo did not complete')
  console.log(await readFile(join(directory, 'report.md'), 'utf8'))
} finally {
  await rm(outputDir, { recursive: true, force: true })
}
