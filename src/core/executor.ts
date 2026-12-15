import type { Artifact, Result } from './review.ts'

// A dispatch contains only the context allowed for the selected role.
export type Work = {
  readonly assignmentId: string
  readonly goal: string
  readonly criteria: readonly string[]
  readonly workspace: string
} & (
  | { readonly role: 'author', readonly feedback: readonly string[], readonly previous?: Artifact }
  | { readonly role: 'reviewer', readonly artifact: Artifact }
)

export interface Executor {
  readonly id: string
  readonly capabilities: {
    readonly readOnly: boolean
    readonly images: boolean
  }
  run(work: Work, signal: AbortSignal): Promise<Result>
}
