import { createHash, randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, openSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { accept, escalate, pending, resume, type Report, type Ruling, type Ticket } from './core/review.ts'
import { completeRunBasis, type RunBasis } from './lock.ts'

// Durable tickets and assignments on one SQLite file. Every write runs in a single
// IMMEDIATE transaction and compares the expected ticket version, so a stale writer,
// a repeated report or a failed transition never leaves a partial state behind.
//
// Assignment lifecycle:
//   queued -> claimed -> reported
//                     -> failed   (executor error or cancellation; reason kept, never re-queued)
//                     -> unknown  (claimed before a restart; needs a human, never re-queued)
//   unknown           -> failed   (a user confirmed that the process has ended)
//   queued | claimed  -> void     (the ticket moved on, e.g. user cancel; late reports refused)
// An assignment ID is enqueued at most once, so nothing is ever re-dispatched automatically.
// Separately from its status, a claimed assignment holds the workspace until its end is recorded.

export type AssignmentStatus = 'queued' | 'claimed' | 'reported' | 'failed' | 'unknown' | 'void'

export interface Assignment {
  readonly id: string
  readonly taskId: string
  readonly executor: string
  readonly status: AssignmentStatus
  readonly owner: string | null
  readonly claimedAt: number | null
  readonly reason: string | null
}

export interface Stored {
  readonly ticket: Ticket
  readonly version: number
}

export interface Conflict {
  readonly assignmentId: string
  readonly report: string
  readonly reason: string
  readonly at: number
}

export type ReportOutcome = Stored & { readonly outcome: 'accepted' | 'duplicate' }

// Something that may still be at work in the workspace.
export interface Occupant {
  readonly id: string
  readonly access: 'read' | 'write'
  // False when nobody can tell whether it is still running.
  readonly watched: boolean
}
export interface OccupantDetails extends Occupant {
  // The ticket or goal it belongs to.
  readonly of: string
  readonly executor: string
  readonly since: number
}

// A user's decision about a ticket. The same command number with the same content counts once.
interface UserCommand {
  readonly commandId: string
  readonly principal: string
}
export interface ResumeCommand extends UserCommand {
  readonly taskId: string
  // The version the user saw.
  readonly version: number
  readonly ruling: Ruling
}
export interface ReconcileCommand extends UserCommand {
  readonly assignmentId: string
  readonly basis: RunBasis
}
type Done = Stored & { readonly outcome: 'accepted' | 'duplicate' }
type ResumeRefusal =
  | Stored & { readonly outcome: 'stale_version' }
  | Stored & { readonly outcome: 'not_allowed', readonly reason: string }
  // These runs of the ticket have to be confirmed as ended first.
  | Stored & { readonly outcome: 'needs_reconcile', readonly unended: readonly string[] }
  | { readonly outcome: 'unknown_ticket' }
type ReconcileRefusal = { readonly outcome: 'unknown_assignment' | 'basis_required' | 'still_running' | 'not_open' }
export type ResumeResult = Done | ResumeRefusal | { readonly outcome: 'conflict' }
export type ReconcileResult = Done | ReconcileRefusal | { readonly outcome: 'conflict' }
export interface RulingRecord {
  readonly commandId: string
  readonly kind: 'resume' | 'reconcile'
  readonly principal: string
  readonly ticketVersion: number
  readonly body: unknown
  readonly at: number
}

export class VersionConflict extends Error {
  constructor(taskId: string) {
    super('Version conflict for ' + taskId)
    this.name = 'VersionConflict'
  }
}

export class ReportConflict extends Error {
  constructor(assignmentId: string) {
    super('Conflicting report for ' + assignmentId)
    this.name = 'ReportConflict'
  }
}

export interface StoreOptions {
  readonly now?: () => number
  readonly busyTimeoutMs?: number
  // Pure transition applied to a report; defaults to the review policy.
  readonly transition?: (ticket: Ticket, report: Report) => Ticket
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL CHECK (version > 0),
  state TEXT NOT NULL,
  body TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  task_id TEXT NOT NULL REFERENCES tickets(id),
  executor TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','claimed','reported','failed','unknown','void')),
  owner TEXT,
  claimed_at INTEGER,
  reason TEXT,
  report TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS assignments_status ON assignments(status, seq);
CREATE TABLE IF NOT EXISTS conflicts (
  id INTEGER PRIMARY KEY,
  assignment_id TEXT NOT NULL,
  report TEXT NOT NULL,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
`

// Tables of the project ledger, written only by ledger.ts. They live in the same file so one
// transaction sees both the old tickets and the goals. Format 1 is created as a whole:
// it is migrated once, so parts that later work uses are already here.
const LEDGER_SCHEMA = `
CREATE TABLE project (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  id TEXT NOT NULL, workspace TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE dispatch_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  command_id TEXT NOT NULL UNIQUE,
  digest TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('legacy','ledger')),
  principal TEXT NOT NULL,
  body TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
CREATE VIEW dispatch AS
  SELECT COALESCE((SELECT mode FROM dispatch_log ORDER BY seq DESC LIMIT 1), 'legacy') AS mode;
CREATE TABLE goals (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL CHECK (version > 0),
  status TEXT NOT NULL CHECK (status IN ('active','cancelled')),
  statement TEXT NOT NULL,
  measurement TEXT NOT NULL,
  limits TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  body TEXT NOT NULL
) STRICT;
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  event_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  kind TEXT NOT NULL,
  principal TEXT NOT NULL,
  body TEXT NOT NULL,
  outcome TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE (goal_id, event_id)
) STRICT;
CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  event_seq INTEGER NOT NULL REFERENCES events(seq),
  kind TEXT NOT NULL CHECK (kind IN ('create','answer','goal','authority','rules','question','measurement','limits',
    'branch','bind','intent','wait','retry','reopen','review','reconcile','retract','discard','cancel')),
  goal_revision INTEGER NOT NULL,
  question_id TEXT, question_version INTEGER,
  principal TEXT NOT NULL,
  body TEXT NOT NULL,
  supersedes TEXT REFERENCES decisions(id)
) STRICT;
CREATE INDEX decisions_count ON decisions(goal_id, kind, question_id);
CREATE TABLE branches (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  question_id TEXT NOT NULL,
  parents TEXT NOT NULL,
  decision_id TEXT NOT NULL REFERENCES decisions(id),
  status TEXT NOT NULL CHECK (status IN ('open','closed'))
) STRICT;
CREATE TABLE branch_bindings (
  branch_id TEXT NOT NULL REFERENCES branches(id),
  goal_revision INTEGER NOT NULL,
  question_version INTEGER NOT NULL,
  source_snapshot TEXT NOT NULL,
  decision_id TEXT NOT NULL REFERENCES decisions(id),
  PRIMARY KEY (branch_id, goal_revision, question_version)
) STRICT;
CREATE TABLE intents (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  branch_id TEXT NOT NULL REFERENCES branches(id),
  decision_id TEXT NOT NULL REFERENCES decisions(id),
  dedupe_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','claimed','done','stale','void')),
  purpose TEXT NOT NULL CHECK (purpose IN ('work','check','review','acceptance')),
  mode TEXT CHECK (mode IN ('exploration','co_design','adversarial_review','synthesis')),
  executor TEXT NOT NULL,
  access TEXT NOT NULL CHECK (access IN ('none','read','write')),
  body TEXT NOT NULL,
  definition TEXT NOT NULL,
  context TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  retry_of INTEGER REFERENCES runs(id),
  ticket_id TEXT REFERENCES tickets(id),
  reason TEXT,
  CHECK (purpose <> 'review' OR mode IS 'adversarial_review'),
  CHECK (access <> 'write' OR (purpose = 'work' AND mode IS NOT 'adversarial_review'))
) STRICT;
CREATE INDEX intents_open ON intents(status, seq);
CREATE UNIQUE INDEX intents_once ON intents(goal_id, dedupe_key) WHERE status IN ('open','claimed','done');
CREATE UNIQUE INDEX intents_one_retry ON intents(retry_of) WHERE status IN ('open','claimed','done');
CREATE TABLE runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  intent_id TEXT NOT NULL UNIQUE REFERENCES intents(id),
  goal_id TEXT NOT NULL REFERENCES goals(id),
  executor TEXT NOT NULL,
  principal TEXT NOT NULL,
  model TEXT,
  access TEXT NOT NULL CHECK (access IN ('none','read','write')),
  status TEXT NOT NULL CHECK (status IN ('claimed','reported','failed','unknown','void')),
  applied TEXT CHECK (applied IN ('none','applied','pending','discarded','rejected')),
  owner TEXT NOT NULL,
  authority_version INTEGER NOT NULL,
  input_snapshot TEXT,
  claimed_at INTEGER NOT NULL,
  lost_at INTEGER,
  ended_at INTEGER,
  report TEXT, usage TEXT, reason TEXT,
  CHECK (CASE status WHEN 'claimed' THEN ended_at IS NULL AND lost_at IS NULL
                     WHEN 'unknown' THEN ended_at IS NULL AND lost_at IS NOT NULL
                     WHEN 'void' THEN 1 ELSE ended_at IS NOT NULL END),
  CHECK ((status = 'reported') = (applied IS NOT NULL)),
  CHECK (ended_at IS NOT NULL OR (report IS NULL AND usage IS NULL))
) STRICT;
CREATE UNIQUE INDEX runs_one_slot ON runs(executor) WHERE ended_at IS NULL AND lost_at IS NULL;
CREATE INDEX runs_goal ON runs(goal_id, applied);
CREATE TABLE snapshots (
  goal_id TEXT NOT NULL REFERENCES goals(id),
  id TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('baseline','run','external')),
  lineage_complete INTEGER NOT NULL CHECK (lineage_complete IN (0,1)),
  PRIMARY KEY (goal_id, id)
) STRICT;
CREATE TABLE snapshot_sources (
  goal_id TEXT NOT NULL, snapshot_id TEXT NOT NULL, source_id TEXT NOT NULL,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  PRIMARY KEY (goal_id, snapshot_id, source_id, run_id),
  FOREIGN KEY (goal_id, snapshot_id) REFERENCES snapshots(goal_id, id),
  FOREIGN KEY (goal_id, source_id) REFERENCES snapshots(goal_id, id)
) STRICT;
CREATE TABLE contributions (
  goal_id TEXT NOT NULL, snapshot_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  PRIMARY KEY (goal_id, snapshot_id, principal),
  FOREIGN KEY (goal_id, snapshot_id) REFERENCES snapshots(goal_id, id)
) STRICT;
CREATE TABLE observations (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  question_id TEXT NOT NULL, question_version INTEGER NOT NULL,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
  check_name TEXT NOT NULL,
  spec TEXT NOT NULL,
  snapshot_id TEXT,
  measurement TEXT NOT NULL, measurement_digest TEXT NOT NULL,
  material TEXT NOT NULL, material_digest TEXT NOT NULL,
  visibility TEXT NOT NULL,
  retracted_seq INTEGER REFERENCES events(seq),
  UNIQUE (run_id, ordinal),
  UNIQUE (id, question_id)
) STRICT;
CREATE TABLE carried_versions (
  goal_id TEXT NOT NULL REFERENCES goals(id),
  question_id TEXT NOT NULL, version INTEGER NOT NULL,
  event_seq INTEGER NOT NULL REFERENCES events(seq),
  PRIMARY KEY (goal_id, question_id, version)
) STRICT;
CREATE TABLE citations (
  ref TEXT PRIMARY KEY,
  observation_id TEXT NOT NULL,
  question_id TEXT NOT NULL, question_version INTEGER NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('pass','fail')),
  adapter TEXT NOT NULL,
  event_seq INTEGER NOT NULL REFERENCES events(seq),
  UNIQUE (observation_id, question_version),
  FOREIGN KEY (observation_id, question_id) REFERENCES observations(id, question_id)
) STRICT;
CREATE TABLE quarantine (
  id INTEGER PRIMARY KEY,
  goal_id TEXT NOT NULL, event_id TEXT NOT NULL,
  digest TEXT NOT NULL, body TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL,
  UNIQUE (goal_id, event_id, digest)
) STRICT;

-- Append-only records.
CREATE TRIGGER dispatch_log_no_update BEFORE UPDATE ON dispatch_log BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER dispatch_log_no_delete BEFORE DELETE ON dispatch_log BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER decisions_no_update BEFORE UPDATE ON decisions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER decisions_no_delete BEFORE DELETE ON decisions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER citations_no_update BEFORE UPDATE ON citations BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER citations_no_delete BEFORE DELETE ON citations BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER contributions_no_update BEFORE UPDATE ON contributions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER contributions_no_delete BEFORE DELETE ON contributions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER carried_versions_no_update BEFORE UPDATE ON carried_versions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER carried_versions_no_delete BEFORE DELETE ON carried_versions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER observations_no_delete BEFORE DELETE ON observations BEGIN SELECT RAISE(ABORT, 'append only'); END;
-- An observation has one mutable column: the retraction mark, set at most once.
CREATE TRIGGER observations_fixed BEFORE UPDATE ON observations
WHEN OLD.retracted_seq IS NOT NULL OR NEW.retracted_seq IS NULL
  OR (NEW.id, NEW.goal_id, NEW.question_id, NEW.question_version, NEW.run_id, NEW.ordinal, NEW.check_name, NEW.spec, NEW.snapshot_id,
      NEW.measurement, NEW.measurement_digest, NEW.material, NEW.material_digest, NEW.visibility)
  IS NOT (OLD.id, OLD.goal_id, OLD.question_id, OLD.question_version, OLD.run_id, OLD.ordinal, OLD.check_name, OLD.spec, OLD.snapshot_id,
      OLD.measurement, OLD.measurement_digest, OLD.material, OLD.material_digest, OLD.visibility)
BEGIN SELECT RAISE(ABORT, 'observation is immutable'); END;
-- A citation needs an observation that is not retracted, a run that took effect, and a version
-- chain that allows carrying from the observed version to the cited one.
-- Whether the cited version is the current one is checked by the Ledger, not here.
CREATE TRIGGER citations_allowed BEFORE INSERT ON citations BEGIN
  SELECT RAISE(ABORT, 'observation retracted') FROM observations
    WHERE id = NEW.observation_id AND retracted_seq IS NOT NULL;
  SELECT RAISE(ABORT, 'run not applied') FROM observations o JOIN runs r ON r.id = o.run_id
    WHERE o.id = NEW.observation_id AND r.applied IS NOT 'applied';
  SELECT RAISE(ABORT, 'evidence must be collected again') FROM observations o
    WHERE o.id = NEW.observation_id AND NEW.question_version - o.question_version <> (
      SELECT count(*) FROM carried_versions c WHERE c.goal_id = o.goal_id AND c.question_id = o.question_id
        AND c.version > o.question_version AND c.version <= NEW.question_version);
END;
-- The identity of a run is fixed, a revoked run stays revoked, a lost or ended run stays so,
-- and a result is settled at most once.
CREATE TRIGGER runs_no_delete BEFORE DELETE ON runs BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER runs_fixed BEFORE UPDATE ON runs
WHEN (NEW.id, NEW.intent_id, NEW.goal_id, NEW.executor, NEW.principal, NEW.access, NEW.owner, NEW.authority_version, NEW.input_snapshot, NEW.claimed_at)
    IS NOT (OLD.id, OLD.intent_id, OLD.goal_id, OLD.executor, OLD.principal, OLD.access, OLD.owner, OLD.authority_version, OLD.input_snapshot, OLD.claimed_at)
  OR (OLD.model IS NOT NULL AND NEW.model IS NOT OLD.model)
  OR (OLD.status = 'void' AND NEW.status <> 'void')
  OR (OLD.lost_at IS NOT NULL AND NEW.lost_at IS NOT OLD.lost_at)
  OR (OLD.ended_at IS NOT NULL AND (NEW.status, NEW.ended_at, NEW.lost_at, NEW.report, NEW.usage, NEW.model)
    IS NOT (OLD.status, OLD.ended_at, OLD.lost_at, OLD.report, OLD.usage, OLD.model))
  OR (OLD.ended_at IS NOT NULL AND OLD.applied IS NOT 'pending' AND (NEW.applied, NEW.reason) IS NOT (OLD.applied, OLD.reason))
BEGIN SELECT RAISE(ABORT, 'run is immutable'); END;
-- After registration only status and reason of an intent change, and status never goes back.
CREATE TRIGGER intents_no_delete BEFORE DELETE ON intents BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER intents_fixed BEFORE UPDATE ON intents
WHEN (NEW.seq, NEW.id, NEW.goal_id, NEW.branch_id, NEW.decision_id, NEW.dedupe_key, NEW.purpose, NEW.mode, NEW.executor, NEW.access,
      NEW.body, NEW.definition, NEW.context, NEW.policy_version, NEW.retry_of, NEW.ticket_id)
  IS NOT (OLD.seq, OLD.id, OLD.goal_id, OLD.branch_id, OLD.decision_id, OLD.dedupe_key, OLD.purpose, OLD.mode, OLD.executor, OLD.access,
      OLD.body, OLD.definition, OLD.context, OLD.policy_version, OLD.retry_of, OLD.ticket_id)
  OR (OLD.status IN ('stale','void') AND NEW.status <> OLD.status)
  OR (OLD.status <> 'open' AND NEW.status = 'open')
  OR (OLD.status = 'done' AND NEW.status = 'claimed')
BEGIN SELECT RAISE(ABORT, 'intent is immutable'); END;
-- A snapshot can only lose its claim to a complete lineage.
CREATE TRIGGER snapshots_no_delete BEFORE DELETE ON snapshots BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER snapshots_fixed BEFORE UPDATE ON snapshots
WHEN (NEW.goal_id, NEW.id, NEW.origin) IS NOT (OLD.goal_id, OLD.id, OLD.origin) OR NEW.lineage_complete > OLD.lineage_complete
BEGIN SELECT RAISE(ABORT, 'snapshot is immutable'); END;
-- Either the old or the new dispatch is active. Old Store code is bound by this as well.
CREATE TRIGGER dispatch_switch BEFORE INSERT ON dispatch_log BEGIN
  SELECT RAISE(ABORT, 'already in this mode') FROM dispatch WHERE mode = NEW.mode;
  SELECT RAISE(ABORT, 'legacy assignments unresolved') WHERE NEW.mode = 'ledger' AND EXISTS (
    SELECT 1 FROM assignments WHERE status IN ('queued','claimed','unknown'));
  SELECT RAISE(ABORT, 'runs unresolved') WHERE NEW.mode = 'legacy' AND EXISTS (
    SELECT 1 FROM runs WHERE ended_at IS NULL);
END;
CREATE TRIGGER assignments_gate BEFORE UPDATE OF status ON assignments
WHEN NEW.status = 'claimed' AND OLD.status <> 'claimed' AND (SELECT mode FROM dispatch) = 'ledger'
BEGIN SELECT RAISE(IGNORE); END;
-- A writer excludes other readers and writers. A lost reader does not block a writer;
-- an unreconciled writer blocks both.
CREATE TRIGGER runs_gate BEFORE INSERT ON runs BEGIN
  SELECT RAISE(ABORT, 'legacy dispatch active') FROM dispatch WHERE mode <> 'ledger';
  SELECT RAISE(ABORT, 'workspace busy') WHERE EXISTS (
    SELECT 1 FROM runs WHERE ended_at IS NULL AND (
      (NEW.access <> 'none' AND access = 'write')
      OR (NEW.access = 'write' AND access = 'read' AND lost_at IS NULL)));
END;
`

// Format 2: old tickets and goals share one rule for who may touch the workspace, instead of taking
// turns. dispatch_log stays as history and is no longer written.
const FORMAT2 = `
DROP TRIGGER dispatch_switch; DROP TRIGGER assignments_gate; DROP TRIGGER runs_gate; DROP VIEW dispatch;
ALTER TABLE assignments ADD COLUMN access TEXT CHECK (access IN ('read','write'));
ALTER TABLE assignments ADD COLUMN ended_at INTEGER;
ALTER TABLE tickets ADD COLUMN baseline TEXT;
-- Everything that may still be at work in the workspace, whoever started it. Without a recorded access
-- it counts as writing. Not watched: nobody can tell whether it is still running.
CREATE VIEW occupancy AS
  SELECT 'run' AS source, CAST(id AS TEXT) AS id, access, lost_at IS NULL AS watched
    FROM runs WHERE ended_at IS NULL AND access <> 'none'
  UNION ALL
  SELECT 'assignment', id, COALESCE(access, 'write'), status = 'claimed' FROM assignments
    WHERE claimed_at IS NOT NULL AND ended_at IS NULL AND status IN ('claimed','unknown','void');
-- A writer excludes everybody, also when nobody watches it. A reader nobody watches cannot change
-- anything and does not block a writer.
CREATE TRIGGER runs_gate BEFORE INSERT ON runs WHEN NEW.access <> 'none' BEGIN
  SELECT RAISE(ABORT, 'workspace busy') WHERE EXISTS (SELECT 1 FROM occupancy
    WHERE access = 'write' OR (NEW.access = 'write' AND watched));
END;
CREATE TRIGGER assignments_gate BEFORE UPDATE OF status ON assignments
WHEN NEW.status = 'claimed' AND OLD.status <> 'claimed' AND EXISTS (SELECT 1 FROM occupancy
  WHERE access = 'write' OR (COALESCE(NEW.access, 'write') = 'write' AND watched))
BEGIN SELECT RAISE(IGNORE); END;
-- What users decided about stopped tickets, and which runs they confirmed as ended.
CREATE TABLE rulings (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, digest TEXT NOT NULL,
  ticket_id TEXT NOT NULL REFERENCES tickets(id), ticket_version INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('resume','reconcile')), principal TEXT NOT NULL,
  body TEXT NOT NULL, outcome TEXT NOT NULL, at INTEGER NOT NULL
) STRICT;
CREATE TRIGGER rulings_no_update BEFORE UPDATE ON rulings BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER rulings_no_delete BEFORE DELETE ON rulings BEGIN SELECT RAISE(ABORT, 'append only'); END;
`

// Format 3: discussions in the same file as the goals, written only by discussion-ledger.ts. A discussion is
// reserved before anything may ask a participant, and only reserved -> running lets one start, so the same
// attempt can never be asked twice. Every step is an event with the version it made; the row keeps the
// current status and version for the checks. Nothing here refers to goals except as a fixed binding.
const FORMAT3 = `
CREATE TABLE discussions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('question','review')),
  question TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('ledger','file')),
  principal TEXT NOT NULL,
  parent_id TEXT REFERENCES discussions(id),
  attempt INTEGER CHECK (attempt > 0),
  decision_seq INTEGER,
  goal_id TEXT REFERENCES goals(id),
  goal_revision INTEGER,
  status TEXT NOT NULL CHECK (status IN ('reserved','running','complete','partial','failed','cancelled','abandoned')),
  version INTEGER NOT NULL CHECK (version > 0),
  created_at INTEGER NOT NULL,
  CHECK ((parent_id IS NULL) = (attempt IS NULL) AND (parent_id IS NULL) = (decision_seq IS NULL)),
  CHECK ((goal_id IS NULL) = (goal_revision IS NULL)),
  UNIQUE (parent_id, attempt)
) STRICT;
CREATE TABLE discussion_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  discussion_id TEXT NOT NULL REFERENCES discussions(id),
  event_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('reserved','imported','began','asking','answered','failed','ended',
    'decided','confirmed','followed','reconciled','released')),
  principal TEXT NOT NULL,
  version INTEGER NOT NULL,
  body TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE (discussion_id, event_id),
  UNIQUE (discussion_id, version)
) STRICT;
-- A request to start a discussion is recorded once, whichever discussion it made.
CREATE UNIQUE INDEX discussion_requests ON discussion_events(event_id) WHERE kind IN ('reserved','imported');
CREATE TABLE discussion_quarantine (
  id INTEGER PRIMARY KEY,
  discussion_id TEXT NOT NULL, event_id TEXT NOT NULL,
  digest TEXT NOT NULL, body TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL,
  UNIQUE (discussion_id, event_id, digest)
) STRICT;
CREATE TRIGGER discussion_events_no_update BEFORE UPDATE ON discussion_events BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER discussion_events_no_delete BEFORE DELETE ON discussion_events BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER discussion_quarantine_no_update BEFORE UPDATE ON discussion_quarantine BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER discussion_quarantine_no_delete BEFORE DELETE ON discussion_quarantine BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER discussions_no_delete BEFORE DELETE ON discussions BEGIN SELECT RAISE(ABORT, 'append only'); END;
-- What a discussion is never changes. Its version only grows, and its status only moves forward:
-- reserved -> running -> ended, or to abandoned once somebody has confirmed how far an interrupted one got.
CREATE TRIGGER discussions_fixed BEFORE UPDATE ON discussions
WHEN (NEW.id, NEW.kind, NEW.question, NEW.origin, NEW.principal, NEW.parent_id, NEW.attempt, NEW.decision_seq, NEW.goal_id, NEW.goal_revision, NEW.created_at)
    IS NOT (OLD.id, OLD.kind, OLD.question, OLD.origin, OLD.principal, OLD.parent_id, OLD.attempt, OLD.decision_seq, OLD.goal_id, OLD.goal_revision, OLD.created_at)
  OR NEW.version <= OLD.version
  OR (NEW.status <> OLD.status AND NOT (
       (OLD.status = 'reserved' AND NEW.status IN ('running','abandoned'))
    OR (OLD.status = 'running' AND NEW.status IN ('complete','partial','failed','cancelled','abandoned'))))
BEGIN SELECT RAISE(ABORT, 'discussion is immutable'); END;
-- At most one discussion is about to ask or asking, whichever process holds it.
CREATE TRIGGER discussions_one_live BEFORE INSERT ON discussions WHEN NEW.status IN ('reserved','running') BEGIN
  SELECT RAISE(ABORT, 'another discussion is live') WHERE EXISTS (SELECT 1 FROM discussions WHERE status IN ('reserved','running'));
END;
`

const FORMAT = 3
const MIGRATION_ATTEMPTS = 3
const LEGACY_TABLES = ['tickets', 'assignments', 'conflicts'] as const
const LEDGER_TABLES = ['goals', 'events', 'decisions', 'intents', 'runs'] as const

export interface Database {
  readonly path: string
  readonly sql: DatabaseSync
  // BEGIN IMMEDIATE; rolls back when the body throws; refuses to nest.
  tx<T>(body: () => T): T
  // One transaction around several of them: inside, each tx is a savepoint.
  atomic<T>(body: () => T): T
  close(): void
}

// Open the project database, creating or migrating it to the current format.
export function openDatabase(path: string, options: { readonly busyTimeoutMs?: number } = {}): Database {
  const sql = new DatabaseSync(path)
  let atomic = false
  let names = 0
  const outermost = <T>(body: () => T): T => {
    sql.exec('BEGIN IMMEDIATE')
    try {
      const result = body()
      sql.exec('COMMIT')
      return result
    } catch (error) {
      if (sql.isTransaction) sql.exec('ROLLBACK')
      throw error
    }
  }
  const savepoint = <T>(body: () => T): T => {
    const name = 'nested_' + ++names
    sql.exec('SAVEPOINT ' + name)
    try {
      const result = body()
      sql.exec('RELEASE ' + name)
      return result
    } catch (error) {
      if (sql.isTransaction) sql.exec(`ROLLBACK TO ${name}; RELEASE ${name}`)
      throw error
    }
  }
  const database: Database = {
    path, sql,
    tx(body) {
      if (atomic) {
        // After a serious error SQLite may have ended the transaction on its own.
        if (!sql.isTransaction) throw new Error('Transaction lost')
        return savepoint(body)
      }
      if (sql.isTransaction) throw new Error('Nested transaction')
      return outermost(body)
    },
    atomic(body) {
      if (sql.isTransaction) throw new Error('Nested transaction')
      return outermost(() => {
        atomic = true
        try {
          return body()
        } finally {
          atomic = false
        }
      })
    },
    close: () => sql.close(),
  }
  try {
    sql.exec(`PRAGMA busy_timeout = ${Math.trunc(options.busyTimeoutMs ?? 5000)}`)
    // Before anything that writes: a newer format must be left exactly as it is.
    format(sql)
    sql.exec('PRAGMA journal_mode = WAL')
    sql.exec('PRAGMA foreign_keys = ON')
    sql.exec('PRAGMA synchronous = FULL')
    migrate(database)
    return database
  } catch (error) {
    sql.close()
    throw error
  }
}

function format(sql: DatabaseSync): number {
  const version = pragma(sql, 'user_version')
  if (version > FORMAT) throw new Error(`Database format ${version} is newer than this program`)
  return version
}

function pragma(sql: DatabaseSync, name: 'user_version' | 'data_version'): number {
  return num(sql.prepare('PRAGMA ' + name).get()?.[name])
}

function hasLegacyTables(sql: DatabaseSync): boolean {
  return sql.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'tickets'`).get() !== undefined
}

// An old database is backed up first. data_version is only comparable on one connection, so the
// backup, the lock and both readings happen on this one: an unchanged value under the write lock
// proves that the backup holds every commit made before it.
function migrate(database: Database): void {
  const { sql, tx } = database
  for (let attempt = 0; attempt < MIGRATION_ATTEMPTS; attempt++) {
    if (format(sql) === FORMAT) return
    const seen = pragma(sql, 'data_version')
    const backup = hasLegacyTables(sql) ? backUp(database) : undefined
    let done = false
    try {
      done = tx(() => {
        if (format(sql) === FORMAT) return false
        if (pragma(sql, 'data_version') !== seen) return false
        if (backup !== undefined) verifyBackup(sql, backup)
        const from = format(sql)
        if (from === 0) {
          sql.exec(SCHEMA)
          sql.exec(LEDGER_SCHEMA)
        }
        if (from < 2) sql.exec(FORMAT2)
        sql.exec(FORMAT3)
        sql.exec('PRAGMA user_version = ' + FORMAT)
        return true
      })
    } finally {
      // Kept only when this connection migrated: otherwise it is outdated or unnecessary.
      if (!done && backup !== undefined) rmSync(backup, { force: true })
    }
    if (done) return
  }
  if (format(sql) !== FORMAT) throw new Error('Database kept changing during migration; the old format is kept')
}

function backUp({ path, sql }: Database): string {
  const stamp = new Date().toISOString().replace(/[-:.]/g, '')
  const backup = `${path}.${stamp}-${randomBytes(3).toString('hex')}.bak`
  try {
    sql.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`)
    for (const target of [backup, dirname(backup)]) flush(target)
    return backup
  } catch (error) {
    rmSync(backup, { force: true })
    throw error
  }
}

function flush(path: string): void {
  const file = openSync(path, 'r')
  try {
    fsyncSync(file)
  } finally {
    closeSync(file)
  }
}

function verifyBackup(sql: DatabaseSync, backup: string): void {
  const copy = new DatabaseSync(backup, { readOnly: true })
  try {
    if (copy.prepare('PRAGMA integrity_check').get()?.['integrity_check'] !== 'ok') throw new Error('Backup is damaged')
    // From format 1 on, the goals are there to lose as well.
    const ledger = sql.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'goals'`).get() !== undefined
    for (const table of [...LEGACY_TABLES, ...ledger ? LEDGER_TABLES : []]) {
      const [rows, copied] = [sql, copy].map(db => num(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.['n']))
      if (rows !== copied) throw new Error('Backup does not match the database: ' + table)
    }
  } finally {
    copy.close()
  }
}

// Leaves out what the trigger would refuse, so a writer at the head of the queue does not hide a
// review that may run now. The trigger still has the last word.
const CLAIMABLE = `
  SELECT a.id FROM assignments a WHERE a.status = 'queued'
    AND NOT EXISTS (SELECT 1 FROM assignments b WHERE b.executor = a.executor AND b.status = 'claimed')
    AND NOT EXISTS (SELECT 1 FROM occupancy o
      WHERE o.access = 'write' OR (COALESCE(a.access, 'write') = 'write' AND o.watched))`

export class Store {
  readonly #database: Database
  readonly #owned: boolean
  readonly #db: DatabaseSync
  readonly #now: () => number
  readonly #transition: (ticket: Ticket, report: Report) => Ticket

  // Given a path, the store opens and owns the database. A shared one stays open on close().
  constructor(source: string | Database, options: StoreOptions = {}) {
    this.#now = options.now ?? Date.now
    this.#transition = options.transition ?? accept
    this.#owned = typeof source === 'string'
    this.#database = typeof source !== 'string' ? source
      : openDatabase(source, options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs })
    this.#db = this.#database.sql
  }

  close() {
    if (this.#owned) this.#database.close()
  }

  // Save a new ticket and enqueue its first assignment in one transaction. The baseline is the
  // workspace snapshot it starts from; saved here, two submissions cannot mix theirs up.
  create(ticket: Ticket, baseline?: string): Stored {
    return this.#tx(() => {
      this.#db.prepare('INSERT INTO tickets (id, version, state, body, baseline) VALUES (?, 1, ?, ?, ?)')
        .run(ticket.task.id, ticket.state, JSON.stringify(ticket), baseline ?? null)
      this.#enqueue(ticket)
      return this.#read(ticket.task.id)!
    })
  }

  read(taskId: string): Stored | undefined {
    return this.#read(taskId)
  }

  // Undefined for tickets of older programs, which kept it in a file.
  baseline(taskId: string): string | undefined {
    const row = this.#db.prepare('SELECT baseline FROM tickets WHERE id = ?').get(taskId)
    return nullable(row?.['baseline'], str) ?? undefined
  }

  assignment(id: string): Assignment | undefined {
    const row = this.#db.prepare('SELECT * FROM assignments WHERE id = ?').get(id)
    return row && toAssignment(row)
  }

  assignments(taskId: string): Assignment[] {
    return this.#db.prepare('SELECT * FROM assignments WHERE task_id = ? ORDER BY seq').all(taskId)
      .map(toAssignment)
  }

  conflicts(assignmentId: string): Conflict[] {
    return this.#db.prepare('SELECT * FROM conflicts WHERE assignment_id = ? ORDER BY id').all(assignmentId)
      .map(row => ({
        assignmentId: str(row['assignment_id']), report: str(row['report']),
        reason: str(row['reason']), at: num(row['at']),
      }))
  }

  // Atomically take the oldest queued assignment that the workspace has room for. An executor holds
  // at most one claimed assignment at a time. Returns undefined when nothing can be claimed.
  claim(owner: string, executor?: string): Assignment | undefined {
    if (!owner.trim()) throw new Error('Empty owner')
    return this.#tx(() => {
      const row = this.#db.prepare(`
        UPDATE assignments SET status = 'claimed', owner = ?, claimed_at = ?
        WHERE id = (${CLAIMABLE} AND (? IS NULL OR a.executor = ?) ORDER BY a.seq LIMIT 1) AND status = 'queued'
        RETURNING *`).get(owner, this.#now(), executor ?? null, executor ?? null)
      return row && toAssignment(row)
    })
  }

  // Record an executor report, apply the transition and enqueue the next assignment
  // in one transaction. A byte-identical repeat returns the stored result unchanged;
  // a different report for the same assignment is quarantined and refused.
  report(report: Report): ReportOutcome {
    const result = this.receive(report)
    if (result.outcome === 'conflict') throw new ReportConflict(report.assignmentId)
    return result
  }

  // report() with the refusal as a value. Within a larger transaction this is the one to use: an error
  // that leaves the transaction would take the record of the refusal with it.
  receive(report: Report): ReportOutcome | { readonly outcome: 'conflict' } {
    const body = canonical(report)
    return this.#tx(() => {
      const refuse = (reason: string) => {
        this.#conflict(report.assignmentId, body, reason)
        return { outcome: 'conflict' } as const
      }
      const current = this.assignment(report.assignmentId)
      if (!current) throw new Error('Unknown assignment')
      if (current.status === 'reported') {
        const prior = this.#db.prepare('SELECT report FROM assignments WHERE id = ?').get(current.id)?.['report']
        if (prior === body) return { ...this.#read(current.taskId)!, outcome: 'duplicate' }
        return refuse('different report for a reported assignment')
      }
      if (report.executor !== current.executor) return refuse('executor does not match assignment')
      // Once the outcome is unknown, nobody can say whose content the workspace holds.
      if (current.status === 'unknown') throw new Error('Unexpected assignment: outcome unknown, its end has to be confirmed')
      if (current.status !== 'claimed') throw new Error('Assignment not active: ' + current.status)

      // Mark the report first: if the transition or a later write fails,
      // the rollback has to undo this row too.
      this.#db.prepare(`UPDATE assignments SET status = 'reported', report = ?, ended_at = ? WHERE id = ?`)
        .run(body, this.#now(), current.id)
      const stored = this.#read(current.taskId)!
      const next = this.#transition(stored.ticket, report)
      this.#write(current.taskId, stored.version, next)
      return { ...this.#read(current.taskId)!, outcome: 'accepted' }
    })
  }

  // Conditional update for engine-made transitions such as a user cancel.
  // Active assignments that no longer match the ticket are voided and returned,
  // so the caller can abort their executors.
  update(taskId: string, expectedVersion: number, next: Ticket): Stored & { readonly revoked: string[] } {
    return this.#tx(() => {
      const revoked = this.#write(taskId, expectedVersion, next)
      return { ...this.#read(taskId)!, revoked }
    })
  }

  // Close a claimed assignment without a report (executor error, abort, quota).
  // The caller passes a redacted reason. The assignment is never re-queued.
  fail(assignmentId: string, reason: string): Assignment {
    if (!reason.trim()) throw new Error('Empty reason')
    return this.#tx(() => {
      const row = this.#db.prepare(`
        UPDATE assignments SET status = 'failed', reason = ?, ended_at = ?
        WHERE id = ? AND status = 'claimed' RETURNING *`).get(reason, this.#now(), assignmentId)
      if (!row) throw new Error('Assignment not active')
      return toAssignment(row)
    })
  }

  // The executor of this assignment has returned. Being told to stop is not enough. No effect on an
  // assignment that is still claimed or unknown.
  ended(assignmentId: string): void {
    this.#tx(() => {
      this.#db.prepare(`UPDATE assignments SET ended_at = ? WHERE id = ? AND ended_at IS NULL AND claimed_at IS NOT NULL
        AND status IN ('void', 'reported', 'failed')`).run(this.#now(), assignmentId)
    })
  }

  // Everything that may still be at work in the workspace: assignments by their id, runs of goals as run:<id>.
  unended(): Occupant[] {
    return this.#db.prepare(`SELECT CASE source WHEN 'run' THEN 'run:' || id ELSE id END AS name, access, watched
      FROM occupancy ORDER BY source, id`).all()
      .map(row => ({ id: str(row['name']), access: str(row['access']) as Occupant['access'], watched: num(row['watched']) === 1 }))
  }

  // The same with what a user needs to know to find out whether it has ended.
  occupants(): OccupantDetails[] {
    const about = this.#db.prepare(`SELECT 'run:' || id AS name, goal_id AS owner, executor, claimed_at FROM runs
      UNION ALL SELECT id, task_id, executor, claimed_at FROM assignments`).all()
    return this.unended().map(item => {
      const row = about.find(other => other['name'] === item.id)!
      return { ...item, of: str(row['owner']), executor: str(row['executor']), since: num(row['claimed_at']) }
    })
  }

  // Writing that has not ended or not even begun, of tickets and goals alike. New work next to it may
  // find the workspace changed.
  unfinishedWrites(): string[] {
    const waiting = this.#db.prepare(`SELECT id FROM assignments WHERE status = 'queued' AND COALESCE(access, 'write') = 'write'
      UNION ALL SELECT id FROM intents WHERE status = 'open' AND access = 'write'`).all().map(row => str(row['id']))
    return [...waiting, ...this.unended().filter(item => item.access === 'write').map(item => item.id)]
  }

  // Every assignment that ever began to write, oldest first.
  writes(): Assignment[] {
    return this.#db.prepare(`SELECT * FROM assignments WHERE claimed_at IS NOT NULL AND COALESCE(access, 'write') = 'write'
      ORDER BY claimed_at, seq`).all().map(toAssignment)
  }

  // Tickets that wait for a user.
  stopped(): Stored[] {
    return this.#db.prepare(`SELECT id FROM tickets WHERE state = 'needs_human' ORDER BY rowid`).all().map(row => this.#read(str(row['id']))!)
  }

  // Continues a stopped ticket as the user decided. Only an accepted ruling is recorded, so a refused
  // command can be sent again under the same number.
  resume(command: ResumeCommand): ResumeResult {
    const { taskId, version, ruling } = command
    return this.#command<ResumeRefusal>('resume', command, { taskId, version, ruling }, () => {
      const stored = this.#read(taskId)
      if (!stored) return { outcome: 'unknown_ticket' }
      if (stored.version !== version) return { ...stored, outcome: 'stale_version' }
      const unended = this.#db.prepare(`SELECT o.id FROM occupancy o JOIN assignments a ON o.source = 'assignment' AND a.id = o.id
        WHERE a.task_id = ? ORDER BY a.seq`).all(taskId).map(row => str(row['id']))
      if (unended.length > 0) return { outcome: 'needs_reconcile', unended, ...stored }
      let next: Ticket
      try {
        next = resume(stored.ticket, ruling)
      } catch (error) {
        return { outcome: 'not_allowed', reason: (error as Error).message, ...stored }
      }
      this.#write(taskId, version, next)
      return { taskId, body: ruling }
    })
  }

  // A user confirms that the process of an assignment has ended. It proves nothing about the work and
  // permits nothing: the ticket stays where it is.
  reconcile(command: ReconcileCommand): ReconcileResult {
    const { assignmentId, basis } = command
    return this.#command<ReconcileRefusal>('reconcile', command, { assignmentId, basis }, () => {
      if (!completeRunBasis(basis)) return { outcome: 'basis_required' }
      const current = this.assignment(assignmentId)
      if (!current) return { outcome: 'unknown_assignment' }
      if (current.status === 'claimed') return { outcome: 'still_running' }
      const open = this.#db.prepare(`SELECT 1 FROM occupancy WHERE source = 'assignment' AND id = ?`).get(assignmentId)
      if (!open) return { outcome: 'not_open' }
      this.#db.prepare(`UPDATE assignments SET status = CASE status WHEN 'unknown' THEN 'failed' ELSE status END, ended_at = ? WHERE id = ?`)
        .run(this.#now(), assignmentId)
      const { process, ownership, effects, calls } = basis
      return { taskId: current.taskId, body: { assignmentId, basis: { process, ownership, effects, calls } } }
    })
  }

  rulings(taskId: string): RulingRecord[] {
    return this.#db.prepare('SELECT * FROM rulings WHERE ticket_id = ? ORDER BY seq').all(taskId).map(row => ({
      commandId: str(row['command_id']), kind: str(row['kind']) as RulingRecord['kind'], principal: str(row['principal']),
      ticketVersion: num(row['ticket_version']), body: JSON.parse(str(row['body'])) as unknown, at: num(row['at']),
    }))
  }

  // Runs a user command once. The body changes the ticket and names it, or returns why it refuses.
  #command<Refused extends { readonly outcome: string }>(
    kind: RulingRecord['kind'], { commandId, principal }: UserCommand, content: object,
    body: () => Refused | { readonly taskId: string, readonly body: unknown },
  ): Refused | Done | { readonly outcome: 'conflict' } {
    if (!commandId.trim() || !principal.trim()) throw new Error('Empty command number or user')
    const text = canonical({ kind, principal, ...content })
    const digest = createHash('sha256').update(text).digest('hex')
    return this.#tx(() => {
      const prior = this.#db.prepare('SELECT digest, outcome FROM rulings WHERE command_id = ?').get(commandId)
      if (prior) {
        if (prior['digest'] === digest) return { ...JSON.parse(str(prior['outcome'])) as Stored, outcome: 'duplicate' as const }
        this.#conflict('command:' + commandId, text, 'different content for a recorded command')
        return { outcome: 'conflict' as const }
      }
      const result = body()
      if ('outcome' in result) return result
      const stored = this.#read(result.taskId)!
      this.#db.prepare(`INSERT INTO rulings (command_id, digest, ticket_id, ticket_version, kind, principal, body, outcome, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(commandId, digest, result.taskId, stored.version, kind, principal, JSON.stringify(result.body), JSON.stringify(stored), this.#now())
      return { ...stored, outcome: 'accepted' as const }
    })
  }

  #conflict(assignmentId: string, report: string, reason: string) {
    this.#db.prepare('INSERT INTO conflicts (assignment_id, report, reason, at) VALUES (?, ?, ?, ?)')
      .run(assignmentId, report, reason, this.#now())
  }

  // Call once at engine start-up, before any claim. Assignments that were claimed
  // when the previous process stopped have an unknown outcome: mark them for human
  // review instead of running them again.
  recover(): Assignment[] {
    return this.#tx(() => this.#markUnknown())
  }

  // Engine start-up: recover() and escalation in one transaction, safe to repeat.
  // Claimed assignments are marked unknown as in recover(); then every unknown
  // assignment that is still its ticket's pending run, including one stranded by an
  // earlier start-up that stopped before escalating, moves the ticket to needs_human.
  // Unknown rows keep their status and reason. Returns only the newly marked ones.
  recoverAndEscalate(): Assignment[] {
    return this.#tx(() => {
      const recovered = this.#markUnknown()
      // Only unknown runs of active tickets can still be pending; the check below decides.
      const unknown = this.#db.prepare(`
        SELECT a.* FROM assignments a JOIN tickets t ON t.id = a.task_id
        WHERE a.status = 'unknown' AND t.state IN ('authoring', 'reviewing') ORDER BY a.seq`)
        .all().map(toAssignment)
      for (const assignment of unknown) {
        const stored = this.#read(assignment.taskId)
        if (!stored || pending(stored.ticket)?.assignmentId !== assignment.id) continue
        this.#write(assignment.taskId, stored.version, escalate(stored.ticket, 'outcome unknown after restart'))
      }
      return recovered
    })
  }

  // Marks every claimed assignment unknown. Opens no transaction: callers run it inside #tx.
  #markUnknown(): Assignment[] {
    return this.#db.prepare(`
      UPDATE assignments SET status = 'unknown', reason = 'outcome unknown after restart'
      WHERE status = 'claimed' RETURNING *`).all().map(toAssignment)
      .sort((a, b) => a.id.localeCompare(b.id))
  }

  #read(taskId: string): Stored | undefined {
    const row = this.#db.prepare('SELECT version, body FROM tickets WHERE id = ?').get(taskId)
    return row && { ticket: JSON.parse(str(row['body'])) as Ticket, version: num(row['version']) }
  }

  #write(taskId: string, expectedVersion: number, next: Ticket): string[] {
    if (next.task.id !== taskId) throw new Error('Task ID mismatch')
    const changed = this.#db.prepare(
      'UPDATE tickets SET version = version + 1, state = ?, body = ? WHERE id = ? AND version = ?',
    ).run(next.state, JSON.stringify(next), taskId, expectedVersion).changes
    if (Number(changed) !== 1) throw new VersionConflict(taskId)

    const keep = pending(next)?.assignmentId ?? null
    const revoked = this.#db.prepare(`
      UPDATE assignments SET status = 'void'
      WHERE task_id = ? AND status IN ('queued', 'claimed') AND (? IS NULL OR id <> ?)
      RETURNING id`).all(taskId, keep, keep).map(row => str(row['id'])).sort()
    this.#enqueue(next)
    return revoked
  }

  #enqueue(ticket: Ticket) {
    const next = pending(ticket)
    if (!next) return
    // INSERT OR IGNORE: an assignment that already exists in any status is never re-queued.
    this.#db.prepare(`
      INSERT OR IGNORE INTO assignments (id, seq, task_id, executor, status, access)
      VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM assignments), ?, ?, 'queued', ?)`)
      .run(next.assignmentId, ticket.task.id, next.executor, ticket.state === 'authoring' ? 'write' : 'read')
  }

  #tx<T>(body: () => T): T {
    return this.#database.tx(body)
  }
}

function toAssignment(row: Record<string, SQLOutputValue>): Assignment {
  const status = str(row['status']) as AssignmentStatus
  return Object.freeze({
    id: str(row['id']), taskId: str(row['task_id']), executor: str(row['executor']), status,
    owner: nullable(row['owner'], str), claimedAt: nullable(row['claimed_at'], num),
    reason: nullable(row['reason'], str),
  })
}

function nullable<T>(value: SQLOutputValue | undefined, read: (value: SQLOutputValue | undefined) => T) {
  return value === null || value === undefined ? null : read(value)
}

function str(value: SQLOutputValue | undefined): string {
  if (typeof value !== 'string') throw new Error('Corrupt store row')
  return value
}

function num(value: SQLOutputValue | undefined): number {
  if (typeof value !== 'number' && typeof value !== 'bigint') throw new Error('Corrupt store row')
  return Number(value)
}

// Stable JSON with sorted keys, so field order does not turn a repeat into a conflict.
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  })
}
