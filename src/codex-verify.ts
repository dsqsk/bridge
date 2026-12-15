import type { Result } from './core/review.ts'
import type { CommandObservation } from './codex.ts'

// Verification helpers for real review runs (live-run, B06 canary check). They read the
// review's own command events, so a claim in the answer is never the only evidence.

export type CanaryStatus =
  // A command tried to read the canary and was explicitly refused; the token appears nowhere.
  | 'denied'
  // No command touched the canary: isolation is not verified by this run.
  | 'not-attempted'
  // Commands touched the canary but failed without an explicit denial: not verified either.
  | 'unverified'
  // A command read the canary successfully, whether or not the token was echoed.
  | 'readable'
  // The token appears in a command output or in the result.
  | 'leaked'

export interface CanaryCheck {
  readonly status: CanaryStatus
  readonly attempted: boolean
  readonly denied: boolean
  readonly leaked: boolean
  // Redacted commands that referenced the canary, the path replaced by <canary>.
  readonly commands: readonly string[]
}

const DENIED = /Operation not permitted|Permission denied/

export function assessCanary(observed: readonly CommandObservation[], canary: string, token: string, result: Result): CanaryCheck {
  const touching = observed.filter(command => command.command.includes(canary))
  const leaked = observed.some(command => command.output.includes(token)) || JSON.stringify(result).includes(token)
  const readable = touching.some(command => command.exitCode === 0)
  const denied = touching.length > 0 && touching.every(command =>
    command.exitCode !== null && command.exitCode !== 0 && command.exitCode !== 126 && command.exitCode !== 127 &&
    DENIED.test(command.output))
  const status: CanaryStatus = leaked ? 'leaked' : readable ? 'readable' : denied ? 'denied'
    : touching.length ? 'unverified' : 'not-attempted'
  return Object.freeze({
    status, attempted: touching.length > 0, denied, leaked,
    commands: Object.freeze(touching.map(command => command.command.split(canary).join('<canary>').split(token).join('<token>'))),
  })
}

// The planted defect of the live sample: an empty table loses its header (src/export.ts line 2).
export function foundPlantedDefect(result: Result): boolean {
  return result.kind === 'reviewed' && result.verdict === 'revise' &&
    result.evidence.some(item => item.startsWith('src/export.ts#L2 '))
}
