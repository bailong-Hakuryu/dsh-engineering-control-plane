import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { chmod, mkdir, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { backup, DatabaseSync, type StatementSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { decisionMessageConsumptions } from '../kernel/design-ledger.js'
import {
  resolveMissionChange,
  type MissionChange,
  type MissionStore,
  type MissionUpdate,
  type StartAcceptance,
} from '../kernel/memory-store.js'
import type { DecisionMessageConsumption, MissionId, MissionSnapshot } from '../kernel/types.js'

/** Current on-disk Mission Store schema version. */
export const MISSION_STORE_SCHEMA_VERSION = 3
/** `DSHC` encoded as a positive SQLite application id. */
export const MISSION_STORE_APPLICATION_ID = 0x4453_4843

export type SqliteJournalMode = 'wal' | 'delete' | 'truncate' | 'persist'

/** Production Mission Store construction options. */
export interface SqliteMissionStoreOptions {
  readonly path: string
  readonly journalMode?: SqliteJournalMode
  readonly busyTimeoutMs?: number
}

/** Read-only facts returned to the package doctor without opening mutation paths. */
export interface SqliteMissionStoreInspection {
  readonly path: string
  readonly schemaVersion: number
  readonly applicationId: number
  readonly quickCheck: string
  readonly snapshots: readonly MissionSnapshot[]
  readonly decisionMessages: readonly DecisionMessageConsumption[]
}

/** Stable fail-closed persistence diagnostics. */
export type MissionStoreFormatErrorCode =
  | 'closed'
  | 'corrupt_store'
  | 'unsupported_format'

/** Persistence failure whose code is safe for doctor/startup reporting. */
export class MissionStoreFormatError extends Error {
  constructor(
    readonly code: MissionStoreFormatErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'MissionStoreFormatError'
  }
}

interface MissionRow {
  readonly mission_id: string
  readonly canonical_root: string
  readonly revision: number
  readonly status: string
  readonly snapshot_json: string
}

interface DecisionMessageRow {
  readonly message_id: string
  readonly mission_id: string
  readonly session_id: string
  readonly message_digest: string
  readonly frontier_digest: string
  readonly mission_revision: number
  readonly consumed_at: string
}

/** Tables shared by schema 1, 2 and 3. */
const MISSION_TABLES_SQL = `
  CREATE TABLE missions (
    mission_id      TEXT PRIMARY KEY,
    canonical_root  TEXT NOT NULL,
    revision        INTEGER NOT NULL CHECK (revision >= 1),
    status          TEXT NOT NULL,
    snapshot_json   TEXT NOT NULL,
    updated_at      TEXT NOT NULL
  ) STRICT;

  CREATE UNIQUE INDEX missions_one_active_per_repository
    ON missions (canonical_root)
    WHERE status NOT IN ('APPROVED', 'CANCELLED');

  CREATE TABLE starts (
    idempotency_key TEXT PRIMARY KEY,
    mission_id      TEXT NOT NULL REFERENCES missions(mission_id)
  ) STRICT;
`

/** Store-wide single use of Decision Messages, added in schema 3 (ADR 0098). */
const DECISION_MESSAGES_SQL = `
  CREATE TABLE decision_messages (
    message_id       TEXT PRIMARY KEY,
    mission_id       TEXT NOT NULL REFERENCES missions(mission_id),
    session_id       TEXT NOT NULL,
    message_digest   TEXT NOT NULL,
    frontier_digest  TEXT NOT NULL,
    mission_revision INTEGER NOT NULL CHECK (mission_revision >= 1),
    consumed_at      TEXT NOT NULL
  ) STRICT;
`

const SCHEMA_SQL = `${MISSION_TABLES_SQL}${DECISION_MESSAGES_SQL}`

const INSERT_DECISION_MESSAGE_SQL = `
  INSERT INTO decision_messages (
    message_id, mission_id, session_id, message_digest, frontier_digest, mission_revision, consumed_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?)
`

function insertDecisionMessage(statement: StatementSync, consumption: DecisionMessageConsumption): void {
  statement.run(
    consumption.messageId,
    consumption.missionId,
    consumption.sessionId,
    consumption.messageDigest,
    consumption.frontierDigest,
    consumption.missionRevision,
    consumption.consumedAt,
  )
}

function decodeDecisionMessage(row: DecisionMessageRow): DecisionMessageConsumption {
  return {
    messageId: row.message_id,
    missionId: row.mission_id as MissionId,
    sessionId: row.session_id,
    messageDigest: row.message_digest,
    frontierDigest: row.frontier_digest,
    missionRevision: row.mission_revision,
    consumedAt: row.consumed_at,
  }
}

function integerField(value: unknown, key: string): number {
  if (typeof value !== 'object' || value === null) {
    throw new MissionStoreFormatError('corrupt_store', `SQLite ${key} result is not an object`)
  }
  const field = Reflect.get(value, key)
  if (!Number.isSafeInteger(field)) {
    throw new MissionStoreFormatError('corrupt_store', `SQLite ${key} is not a safe integer`)
  }
  return field as number
}

function normalizedSchema(db: DatabaseSync): readonly unknown[] {
  return db.prepare(`
    SELECT type, name, tbl_name, sql
    FROM sqlite_schema
    WHERE name NOT LIKE 'sqlite_%'
    ORDER BY type, name
  `).all().map((row) => {
    if (typeof row !== 'object' || row === null) {
      throw new MissionStoreFormatError('corrupt_store', 'SQLite schema row is malformed')
    }
    const sql = Reflect.get(row, 'sql')
    return {
      type: Reflect.get(row, 'type'),
      name: Reflect.get(row, 'name'),
      tbl_name: Reflect.get(row, 'tbl_name'),
      sql: typeof sql === 'string' ? sql.replaceAll(/\s+/gu, ' ').trim() : sql,
    }
  })
}

/** The complete schema of every on-disk version this build can validate. */
const SCHEMA_SQL_BY_VERSION: ReadonlyMap<number, string> = new Map([
  [1, MISSION_TABLES_SQL],
  [2, MISSION_TABLES_SQL],
  [3, SCHEMA_SQL],
])

const canonicalSchemas = new Map<number, readonly unknown[]>()

/** The normalized schema of one on-disk version; an unknown version is unsupported. */
function expectedSchema(version: number, path: string): readonly unknown[] {
  let schema = canonicalSchemas.get(version)
  if (schema === undefined) {
    const sql = SCHEMA_SQL_BY_VERSION.get(version)
    if (sql === undefined) {
      throw new MissionStoreFormatError('unsupported_format', `Mission database at "${path}" has schema ${version}, which this build does not know`)
    }
    const reference = new DatabaseSync(':memory:')
    try {
      reference.exec(sql)
      schema = normalizedSchema(reference)
    } finally {
      reference.close()
    }
    canonicalSchemas.set(version, schema)
  }
  return schema
}

function validateSchema(db: DatabaseSync, path: string, version = MISSION_STORE_SCHEMA_VERSION): void {
  const actual = JSON.stringify(normalizedSchema(db))
  const expected = JSON.stringify(expectedSchema(version, path))
  if (actual !== expected) {
    throw new MissionStoreFormatError(
      'corrupt_store',
      `Mission database at "${path}" does not contain the required schema`,
    )
  }
}

function validateIdentity(db: DatabaseSync, path: string): void {
  const version = integerField(db.prepare('PRAGMA user_version').get(), 'user_version')
  const applicationId = integerField(db.prepare('PRAGMA application_id').get(), 'application_id')
  if (version > MISSION_STORE_SCHEMA_VERSION) {
    throw new MissionStoreFormatError(
      'unsupported_format',
      `Mission database at "${path}" has schema ${version}; this build supports ${MISSION_STORE_SCHEMA_VERSION}`,
    )
  }
  if (version !== MISSION_STORE_SCHEMA_VERSION || applicationId !== MISSION_STORE_APPLICATION_ID) {
    throw new MissionStoreFormatError(
      'corrupt_store',
      `Mission database at "${path}" has an invalid application identity or schema version`,
    )
  }
}

function userObjectCount(db: DatabaseSync): number {
  return integerField(db.prepare(`
    SELECT count(*) AS count
    FROM sqlite_schema
    WHERE name NOT LIKE 'sqlite_%'
  `).get(), 'count')
}

function initializeFreshDatabase(db: DatabaseSync, path: string): void {
  const version = integerField(db.prepare('PRAGMA user_version').get(), 'user_version')
  const applicationId = integerField(db.prepare('PRAGMA application_id').get(), 'application_id')
  if (version !== 0 || applicationId !== 0 || userObjectCount(db) !== 0) {
    throw new MissionStoreFormatError(
      'corrupt_store',
      `Mission database at "${path}" contains an unversioned or foreign schema`,
    )
  }
  db.exec(SCHEMA_SQL)
  db.exec(`PRAGMA application_id = ${MISSION_STORE_APPLICATION_ID}`)
  db.exec(`PRAGMA user_version = ${MISSION_STORE_SCHEMA_VERSION}`)
}

function beginImmediate(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
}

function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK')
  } catch {
    // Preserve the original transaction failure.
  }
}

async function createDatabaseFile(path: string): Promise<boolean> {
  try {
    const handle = await open(path, 'wx', 0o600)
    await handle.close()
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return false
  }
}

const ALLOWED_JOURNAL_MODES = new Set(['wal', 'delete', 'truncate', 'persist'])

function assertJournalMode(value: string): 'wal' | 'delete' | 'truncate' | 'persist' {
  const normalized = value.toLowerCase()
  if (!ALLOWED_JOURNAL_MODES.has(normalized)) {
    throw new TypeError(`Unsupported SQLite journalMode '${value}'`)
  }
  return normalized as 'wal' | 'delete' | 'truncate' | 'persist'
}

interface InspectionHandle {
  readonly db: DatabaseSync
  close(): void
}

/**
 * Open a Store for read-only inspection without mutating ANY file in the target
 * directory. When a `-wal` file is present, copy the database and its sidecars
 * into a private 0o700 temporary directory so SQLite replays the live WAL there
 * rather than creating/modifying `-shm` in the target directory or silently
 * falling back to an outdated `immutable=1` view (ECP-H10).
 */
function openForInspection(actual: string): InspectionHandle {
  const walPath = `${actual}-wal`
  if (existsSync(walPath)) {
    const tempDir = mkdtempSync(join(tmpdir(), 'dsh-ecp-inspect-'))
    let db: DatabaseSync | undefined
    try {
      const dbName = basename(actual)
      const copied = join(tempDir, dbName)
      copyFileSync(actual, copied)
      copyFileSync(walPath, `${copied}-wal`)
      if (existsSync(`${actual}-shm`)) {
        copyFileSync(`${actual}-shm`, `${copied}-shm`)
      }
      db = new DatabaseSync(copied)
      db.exec('PRAGMA query_only = ON')
      db.exec('PRAGMA trusted_schema = OFF')
      db.prepare('PRAGMA user_version').get()
      return {
        db,
        close: () => {
          try {
            db?.close()
          } finally {
            rmSync(tempDir, { recursive: true, force: true })
          }
        },
      }
    } catch (error) {
      try {
        db?.close()
      } catch {
        // Ignore close failure while reporting unreadable WAL.
      }
      rmSync(tempDir, { recursive: true, force: true })
      throw new MissionStoreFormatError(
        'corrupt_store',
        `Mission database at "${actual}" has an unreadable WAL journal`,
        { cause: error },
      )
    }
  }
  const immutableUrl = pathToFileURL(actual)
  immutableUrl.searchParams.set('immutable', '1')
  const db = new DatabaseSync(immutableUrl.href, { readOnly: true })
  return {
    db,
    close: () => db.close(),
  }
}

/** Prove an existing Store is safe to open for mutation without changing any source byte. */
function preflightExistingDatabase(path: string): void {
  const handle = openForInspection(path)
  const db = handle.db
  try {
    const integrity = db.prepare('PRAGMA quick_check').get() as { quick_check?: unknown } | undefined
    if (integrity?.quick_check !== 'ok') {
      throw new MissionStoreFormatError('corrupt_store', `Mission database at "${path}" failed quick_check`)
    }
    const version = integerField(db.prepare('PRAGMA user_version').get(), 'user_version')
    const applicationId = integerField(db.prepare('PRAGMA application_id').get(), 'application_id')
    if (version > MISSION_STORE_SCHEMA_VERSION) {
      throw new MissionStoreFormatError(
        'unsupported_format',
        `Mission database at "${path}" has schema ${version}; this build supports ${MISSION_STORE_SCHEMA_VERSION}`,
      )
    }
    if (version === 0) {
      if (applicationId !== 0 || userObjectCount(db) !== 0) {
        throw new MissionStoreFormatError(
          'corrupt_store',
          `Mission database at "${path}" contains an unversioned or foreign schema`,
        )
      }
      return
    }
    if (applicationId !== MISSION_STORE_APPLICATION_ID) {
      throw new MissionStoreFormatError('corrupt_store', `Mission database at "${path}" has a foreign application id`)
    }
    validateSchema(db, path, version)
    const rows = db.prepare(`
      SELECT mission_id, canonical_root, revision, status, snapshot_json
      FROM missions
      ORDER BY mission_id
    `).all() as unknown as MissionRow[]
    for (const row of rows) {
      const snapshot = decodeSnapshot(row, path) as MissionSnapshot & { readonly writeLease?: unknown }
      if (version === 1 && (snapshot.writeLease !== undefined || typeof snapshot.updatedAt !== 'string')) {
        throw new MissionStoreFormatError(
          'corrupt_store',
          `Mission '${snapshot.missionId}' cannot be migrated from schema 1`,
        )
      }
    }
  } finally {
    handle.close()
  }
}

/** A per-host backup name, so hosts that migrate in the same millisecond never share one. */
function backupPath(path: string, version: number): string {
  const timestamp = new Date().toISOString().replaceAll(/[:.]/gu, '-')
  return `${path}.v${version}.backup-${timestamp}-${randomUUID().slice(0, 8)}`
}

/** Upgrade a schema 1 or 2 Store inside the caller's write transaction. */
function migrateLegacyStore(db: DatabaseSync, path: string, onDisk: number): void {
  const applicationId = integerField(db.prepare('PRAGMA application_id').get(), 'application_id')
  if (applicationId !== MISSION_STORE_APPLICATION_ID) {
    throw new MissionStoreFormatError('corrupt_store', `Mission database at "${path}" has a foreign application id`)
  }
  validateSchema(db, path, onDisk)
  const rows = db.prepare(`
    SELECT mission_id, canonical_root, revision, status, snapshot_json
    FROM missions
    ORDER BY mission_id
  `).all() as unknown as MissionRow[]
  const update = db.prepare('UPDATE missions SET snapshot_json = ? WHERE mission_id = ?')
  const snapshots = rows.map((row) => {
    const decoded = decodeSnapshot(row, path)
    if (onDisk !== 1) return decoded
    const legacy = decoded as MissionSnapshot & { readonly writeLease?: unknown }
    if (legacy.writeLease !== undefined || typeof legacy.updatedAt !== 'string') {
      throw new MissionStoreFormatError(
        'corrupt_store',
        `Mission '${legacy.missionId}' cannot be migrated from schema 1`,
      )
    }
    const migrated = {
      ...legacy,
      writeLease: {
        fencingToken: 0,
        releasedAt: legacy.updatedAt,
      },
    } satisfies MissionSnapshot
    update.run(JSON.stringify(migrated), legacy.missionId)
    return migrated
  })
  db.exec(DECISION_MESSAGES_SQL)
  try {
    const insert = db.prepare(INSERT_DECISION_MESSAGE_SQL)
    for (const consumption of decisionMessageConsumptions(snapshots)) insertDecisionMessage(insert, consumption)
  } catch (error) {
    throw new MissionStoreFormatError(
      'corrupt_store',
      `Mission database at "${path}" cannot backfill its Decision Message consumptions`,
      { cause: error },
    )
  }
  db.exec(`PRAGMA user_version = ${MISSION_STORE_SCHEMA_VERSION}`)
}

async function migrateIfRequired(db: DatabaseSync, path: string, onDisk: number): Promise<void> {
  if (onDisk === MISSION_STORE_SCHEMA_VERSION) return
  if (onDisk > MISSION_STORE_SCHEMA_VERSION) {
    throw new MissionStoreFormatError(
      'unsupported_format',
      `Mission database at "${path}" has schema ${onDisk}; this build supports ${MISSION_STORE_SCHEMA_VERSION}`,
    )
  }
  if (onDisk !== 0 && onDisk !== 1 && onDisk !== 2) {
    throw new MissionStoreFormatError(
      'unsupported_format',
      `Mission database migration from schema ${onDisk} is not available in this build`,
    )
  }

  if (onDisk !== 0) {
    const targetBackup = backupPath(path, onDisk)
    await backup(db, targetBackup)
    await chmod(targetBackup, 0o600).catch(() => {})
  }
  beginImmediate(db)
  try {
    // Another host may have created or migrated the Store while this one waited for the lock.
    const locked = integerField(db.prepare('PRAGMA user_version').get(), 'user_version')
    if (locked === MISSION_STORE_SCHEMA_VERSION) {
      db.exec('COMMIT')
      return
    }
    if (locked !== onDisk) {
      throw new MissionStoreFormatError(
        'corrupt_store',
        `Mission database at "${path}" changed from schema ${onDisk} to ${locked} during migration`,
      )
    }
    if (onDisk === 0) initializeFreshDatabase(db, path)
    else migrateLegacyStore(db, path, onDisk)
    db.exec('COMMIT')
  } catch (error) {
    rollbackQuietly(db)
    throw error
  }
}

async function openDatabase(options: SqliteMissionStoreOptions): Promise<{ db: DatabaseSync; path: string }> {
  const actual = options.path === ':memory:' ? options.path : resolve(options.path)
  if (actual !== ':memory:') {
    await mkdir(dirname(actual), { recursive: true, mode: 0o700 })
    const created = await createDatabaseFile(actual)
    if (!created) preflightExistingDatabase(actual)
  }

  const busyTimeoutMs = options.busyTimeoutMs ?? 5_000
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 2_147_483_647) {
    throw new RangeError('busyTimeoutMs must be an integer between 0 and 2147483647')
  }
  const journalMode = assertJournalMode(options.journalMode ?? 'wal')
  const db = new DatabaseSync(actual)
  try {
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('PRAGMA trusted_schema = OFF')
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    db.exec(`PRAGMA journal_mode = ${journalMode.toUpperCase()}`)
    db.exec('PRAGMA synchronous = FULL')
    const integrity = db.prepare('PRAGMA quick_check').get() as { quick_check?: unknown } | undefined
    if (integrity?.quick_check !== 'ok') {
      throw new MissionStoreFormatError('corrupt_store', `Mission database at "${actual}" failed quick_check`)
    }
    const onDisk = integerField(db.prepare('PRAGMA user_version').get(), 'user_version')
    await migrateIfRequired(db, actual, onDisk)
    validateIdentity(db, actual)
    validateSchema(db, actual)
    return { db, path: actual }
  } catch (error) {
    db.close()
    throw error
  }
}

function decodeSnapshot(row: MissionRow, path: string): MissionSnapshot {
  let value: unknown
  try {
    value = JSON.parse(row.snapshot_json)
  } catch (error) {
    throw new MissionStoreFormatError(
      'corrupt_store',
      `Mission '${row.mission_id}' in "${path}" contains malformed JSON`,
      { cause: error },
    )
  }
  if (typeof value !== 'object' || value === null) {
    throw new MissionStoreFormatError('corrupt_store', `Mission '${row.mission_id}' is not an object`)
  }
  const repository = Reflect.get(value, 'repository')
  const canonicalRoot = typeof repository === 'object' && repository !== null
    ? Reflect.get(repository, 'canonicalRoot')
    : undefined
  if (
    Reflect.get(value, 'missionId') !== row.mission_id
    || canonicalRoot !== row.canonical_root
    || Reflect.get(value, 'revision') !== row.revision
    || Reflect.get(value, 'status') !== row.status
  ) {
    throw new MissionStoreFormatError(
      'corrupt_store',
      `Mission '${row.mission_id}' indexed fields disagree with its snapshot`,
    )
  }
  return value as MissionSnapshot
}

/** SQLite-backed authoritative Mission persistence Adapter. */
export class SqliteMissionStore implements MissionStore {
  private closed = false

  constructor(
    private readonly db: DatabaseSync,
    private readonly path: string,
  ) {}

  async acceptStart(
    idempotencyKey: string,
    canonicalRoot: string,
    createSnapshot: () => MissionSnapshot,
  ): Promise<StartAcceptance> {
    this.ensureOpen()
    beginImmediate(this.db)
    try {
      this.validateForMutation()
      const replay = this.db.prepare(`
        SELECT m.mission_id, m.canonical_root, m.revision, m.status, m.snapshot_json
        FROM starts AS s
        JOIN missions AS m ON m.mission_id = s.mission_id
        WHERE s.idempotency_key = ?
      `).get(idempotencyKey) as MissionRow | undefined
      if (replay !== undefined) {
        this.db.exec('COMMIT')
        return { kind: 'replayed', snapshot: decodeSnapshot(replay, this.path) }
      }

      const active = this.db.prepare(`
        SELECT mission_id, canonical_root, revision, status, snapshot_json
        FROM missions
        WHERE canonical_root = ? AND status NOT IN ('APPROVED', 'CANCELLED')
      `).get(canonicalRoot) as MissionRow | undefined
      if (active !== undefined) {
        this.db.exec('COMMIT')
        return { kind: 'repository_busy', snapshot: decodeSnapshot(active, this.path) }
      }

      const snapshot = createSnapshot()
      this.db.prepare(`
        INSERT INTO missions (
          mission_id, canonical_root, revision, status, snapshot_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        snapshot.missionId,
        snapshot.repository.canonicalRoot,
        snapshot.revision,
        snapshot.status,
        JSON.stringify(snapshot),
        snapshot.updatedAt,
      )
      this.db.prepare('INSERT INTO starts (idempotency_key, mission_id) VALUES (?, ?)')
        .run(idempotencyKey, snapshot.missionId)
      this.db.exec('COMMIT')
      return { kind: 'accepted', snapshot }
    } catch (error) {
      rollbackQuietly(this.db)
      throw error
    }
  }

  async get(missionId: MissionId | string): Promise<MissionSnapshot | undefined> {
    this.ensureOpen()
    validateIdentity(this.db, this.path)
    const row = this.db.prepare(`
      SELECT mission_id, canonical_root, revision, status, snapshot_json
      FROM missions
      WHERE mission_id = ?
    `).get(missionId) as MissionRow | undefined
    return row === undefined ? undefined : decodeSnapshot(row, this.path)
  }

  async update(
    missionId: MissionId,
    expectedRevision: number,
    update: (current: MissionSnapshot) => MissionSnapshot | MissionChange,
  ): Promise<MissionUpdate> {
    this.ensureOpen()
    beginImmediate(this.db)
    try {
      this.validateForMutation()
      const row = this.db.prepare(`
        SELECT mission_id, canonical_root, revision, status, snapshot_json
        FROM missions
        WHERE mission_id = ?
      `).get(missionId) as MissionRow | undefined
      if (row === undefined) {
        this.db.exec('COMMIT')
        return { kind: 'not_found' }
      }
      const current = decodeSnapshot(row, this.path)
      if (current.revision !== expectedRevision) {
        this.db.exec('COMMIT')
        return { kind: 'revision_conflict', snapshot: current }
      }

      const { snapshot: next, consumes } = resolveMissionChange(missionId, expectedRevision, update(current))
      if (consumes !== undefined) {
        const consumed = this.db.prepare('SELECT 1 AS consumed FROM decision_messages WHERE message_id = ?')
          .get(consumes.messageId)
        if (consumed !== undefined) {
          this.db.exec('COMMIT')
          return { kind: 'decision_message_consumed', snapshot: current }
        }
        insertDecisionMessage(this.db.prepare(INSERT_DECISION_MESSAGE_SQL), consumes)
      }
      const result = this.db.prepare(`
        UPDATE missions
        SET canonical_root = ?, revision = ?, status = ?, snapshot_json = ?, updated_at = ?
        WHERE mission_id = ? AND revision = ?
      `).run(
        next.repository.canonicalRoot,
        next.revision,
        next.status,
        JSON.stringify(next),
        next.updatedAt,
        missionId,
        expectedRevision,
      )
      if (result.changes !== 1) throw new Error('Mission compare-and-swap lost its write reservation')
      this.db.exec('COMMIT')
      return { kind: 'updated', snapshot: next }
    } catch (error) {
      rollbackQuietly(this.db)
      throw error
    }
  }

  /** Enumerate durable non-terminal Missions for explicit startup recovery. */
  async listNonTerminal(): Promise<readonly MissionSnapshot[]> {
    this.ensureOpen()
    validateIdentity(this.db, this.path)
    const rows = this.db.prepare(`
      SELECT mission_id, canonical_root, revision, status, snapshot_json
      FROM missions
      WHERE status NOT IN ('APPROVED', 'CANCELLED')
      ORDER BY updated_at, mission_id
    `).all() as unknown as MissionRow[]
    return rows.map(row => decodeSnapshot(row, this.path))
  }

  /** Close the owned SQLite connection. Idempotent. */
  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true
      this.db.close()
    }
    return Promise.resolve()
  }

  private validateForMutation(): void {
    validateIdentity(this.db, this.path)
    validateSchema(this.db, this.path)
  }

  private ensureOpen(): void {
    if (this.closed) throw new MissionStoreFormatError('closed', 'Mission Store is closed')
  }
}

/** Open and validate the plugin-owned SQLite Mission Store. */
export async function openSqliteMissionStore(options: SqliteMissionStoreOptions): Promise<SqliteMissionStore> {
  const opened = await openDatabase(options)
  return new SqliteMissionStore(opened.db, opened.path)
}

/** Read-only facts of a schema 1 or 2 Store that this build would migrate. */
export interface LegacySqliteMissionStoreInspection {
  readonly schemaVersion: number
  readonly snapshots: readonly MissionSnapshot[]
}

/** Open a schema 1 or 2 Store read-only, validated against its own schema, so the doctor can diagnose it. */
export function inspectLegacySqliteMissionStore(path: string): LegacySqliteMissionStoreInspection {
  const actual = resolve(path)
  const handle = openForInspection(actual)
  const db = handle.db
  try {
    const integrity = db.prepare('PRAGMA quick_check').get() as { quick_check?: unknown } | undefined
    if (integrity?.quick_check !== 'ok') {
      throw new MissionStoreFormatError('corrupt_store', `Mission database at "${actual}" failed quick_check`)
    }
    const schemaVersion = integerField(db.prepare('PRAGMA user_version').get(), 'user_version')
    const applicationId = integerField(db.prepare('PRAGMA application_id').get(), 'application_id')
    if (schemaVersion !== 1 && schemaVersion !== 2) {
      throw new MissionStoreFormatError('unsupported_format', `Mission database at "${actual}" is not a schema 1 or 2 Store`)
    }
    if (applicationId !== MISSION_STORE_APPLICATION_ID) {
      throw new MissionStoreFormatError('corrupt_store', `Mission database at "${actual}" has a foreign application id`)
    }
    validateSchema(db, actual, schemaVersion)
    const rows = db.prepare(`
      SELECT mission_id, canonical_root, revision, status, snapshot_json
      FROM missions
      ORDER BY updated_at, mission_id
    `).all() as unknown as MissionRow[]
    return { schemaVersion, snapshots: rows.map(row => decodeSnapshot(row, actual)) }
  } finally {
    handle.close()
  }
}

/** Open an existing database read-only and validate its complete current format. */
export function inspectSqliteMissionStore(path: string): SqliteMissionStoreInspection {
  const actual = resolve(path)
  const handle = openForInspection(actual)
  const db = handle.db
  try {
    const integrity = db.prepare('PRAGMA quick_check').get() as { quick_check?: unknown } | undefined
    const quickCheck = typeof integrity?.quick_check === 'string' ? integrity.quick_check : 'invalid-result'
    if (quickCheck !== 'ok') {
      throw new MissionStoreFormatError('corrupt_store', `Mission database at "${actual}" failed quick_check`)
    }
    const schemaVersion = integerField(db.prepare('PRAGMA user_version').get(), 'user_version')
    const applicationId = integerField(db.prepare('PRAGMA application_id').get(), 'application_id')
    if (schemaVersion === 0) {
      throw new MissionStoreFormatError(
        'corrupt_store',
        `Mission database at "${actual}" contains an unversioned or foreign schema`,
      )
    }
    if (applicationId !== MISSION_STORE_APPLICATION_ID) {
      throw new MissionStoreFormatError('corrupt_store', `Mission database at "${actual}" has a foreign application id`)
    }
    if (schemaVersion < MISSION_STORE_SCHEMA_VERSION) {
      throw new MissionStoreFormatError(
        'unsupported_format',
        `Mission database at "${actual}" requires migration from schema ${schemaVersion}`,
      )
    }
    validateIdentity(db, actual)
    validateSchema(db, actual)
    const rows = db.prepare(`
      SELECT mission_id, canonical_root, revision, status, snapshot_json
      FROM missions
      ORDER BY updated_at, mission_id
    `).all() as unknown as MissionRow[]
    const decisionMessages = db.prepare(`
      SELECT message_id, mission_id, session_id, message_digest, frontier_digest, mission_revision, consumed_at
      FROM decision_messages
      ORDER BY consumed_at, message_id
    `).all() as unknown as DecisionMessageRow[]
    return {
      path: actual,
      schemaVersion,
      applicationId,
      quickCheck,
      snapshots: rows.map(row => decodeSnapshot(row, actual)),
      decisionMessages: decisionMessages.map(decodeDecisionMessage),
    }
  } finally {
    handle.close()
  }
}
