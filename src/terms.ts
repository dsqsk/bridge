import { covers, normalize } from './artifacts.ts'

// The limits a user sets for checks, as written in `terms` of an authorization. Whatever cannot be read
// exactly allows nothing. Design: docs/reviews/B14-claude-r3.md, section 6.1.

// What a check is going to read: paths of the candidate and registered samples.
export interface Inputs {
  readonly read: readonly string[]
  readonly samples: readonly string[]
}
interface Terms extends Inputs { readonly until: number }

const MOMENT = /^(\d{4}-\d{2}-\d{2})T(\d{2}):\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/

// A complete ISO 8601 time with its zone, in milliseconds. JavaScript alone also takes 30 February.
export function momentOf(text: unknown): number | undefined {
  const [, day, hour] = (typeof text === 'string' && MOMENT.exec(text)) || []
  if (day === undefined || hour === '24') return undefined
  const date = Date.parse(day + 'T00:00:00Z')
  if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== day) return undefined
  const moment = Date.parse(text as string)
  return Number.isFinite(moment) ? moment : undefined
}

function parseTerms(text: string): Terms | undefined {
  try {
    const value = JSON.parse(text) as Record<string, unknown> | null
    if (typeof value !== 'object' || value === null || Object.keys(value).sort().join() !== 'read,samples,until') return undefined
    const { read, samples } = value
    const until = momentOf(value['until'])
    const isList = (list: unknown): list is string[] => Array.isArray(list) && list.every(item => typeof item === 'string' && item.trim() !== '')
    return until !== undefined && isList(read) && isList(samples) ? { read: read.map(normalize), samples, until } : undefined
  } catch {
    return undefined
  }
}

// Why these inputs may not be read now, if so. Without terms the user has set no further limits.
export function termsFault(text: string | undefined, inputs: Inputs | undefined, now: number): string | undefined {
  if (text === undefined) return undefined
  const terms = parseTerms(text)
  if (!terms) return '授权条款无法识别'
  if (now >= terms.until) return '授权已过期'
  if (!inputs) return '检查器没有说明要读什么'
  const allowed = (item: string) => {
    try {
      const path = normalize(item)
      return terms.read.some(scope => covers(scope, path))
    } catch {
      return false
    }
  }
  const path = inputs.read.find(item => !allowed(item))
  if (path !== undefined) return '授权不包括文件 ' + path
  const sample = inputs.samples.find(item => !terms.samples.includes(item))
  return sample === undefined ? undefined : '授权不包括样例 ' + sample
}
