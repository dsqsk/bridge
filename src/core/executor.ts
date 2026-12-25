import type { Artifact, Result, Ruling } from './review.ts'

// A dispatch contains only the context allowed for the selected role.
export type Work = {
  readonly assignmentId: string
  readonly goal: string
  readonly criteria: readonly string[]
  readonly workspace: string
  // What the user decided about this goal. Binding for authors and reviewers alike.
  readonly decisions?: readonly { readonly id: string, readonly question: string, readonly choice: string }[]
  // What the user said when this ticket had stopped, since its last submission or review.
  readonly rulings?: readonly { readonly from: 'user', readonly act: Ruling['act'], readonly note?: string }[]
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

// Thrown by an executor that cannot tell whether its process has ended. The run is then neither
// failed nor repeated: it keeps the workspace until a user confirms the end.
export class Unconfirmed extends Error {
  constructor(message = 'End of the process not confirmed') {
    super(message)
    this.name = 'Unconfirmed'
  }
}
