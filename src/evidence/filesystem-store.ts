import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { link, lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises'
import { posix, resolve, sep } from 'node:path'
import type { EvidenceRecord } from '../kernel/types.js'

export type { EvidenceRecord } from '../kernel/types.js'

/** JSON-only Evidence value accepted by the canonical codec. */
export type EvidenceJson =
  | null
  | boolean
  | number
  | string
  | readonly EvidenceJson[]
  | { readonly [key: string]: EvidenceJson }

/** Input to one publish-before-index Evidence operation. */
export interface PublishEvidenceInput {
  readonly missionId: string
  readonly attempt: number
  readonly kind: string
  readonly schemaVersion: number
  readonly payload: unknown
  /** One-based immutable human-view ordinal; currently valid only for repeatable Final Reports. */
  readonly viewOrdinal?: number
}

export interface CanonicalizeEvidenceOptions {
  /** Stop canonical traversal before constructing an over-budget JSON string. */
  readonly maxBytes?: number
}

export type EvidenceStoreErrorCode =
  | 'artifact_too_large'
  | 'corrupt_evidence'
  | 'invalid_evidence'
  | 'missing_evidence'
  | 'record_exists'

/** Stable Evidence medium failure. */
export class EvidenceStoreError extends Error {
  constructor(
    readonly code: EvidenceStoreErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'EvidenceStoreError'
  }
}

/** Filesystem Evidence Store options; root is normally `$DSH_HOME/control-plane/missions`. */
export interface FilesystemEvidenceStoreOptions {
  readonly root: string
  readonly maxRecordBytes?: number
  readonly nextRecordId?: () => string
  readonly now?: () => string
}

interface EvidenceEnvelope {
  readonly record: EvidenceRecord
  readonly payload: EvidenceJson
}

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
// This denylist is part of the original Evidence codec. Changing it would make
// already-published records unverifiable because redaction participates in the digest.
const SENSITIVE_KEY = /^(?:authorization|cookie|password|passwd|secret|token|api_key|api_token|access_token|refresh_token|client_secret)$/u
const DEFAULT_MAX_RECORD_BYTES = 16 * 1024 * 1024
const MAX_JSON_DEPTH = 64
const EVIDENCE_VIEW_NAMES: Readonly<Record<string, string>> = {
  context: 'context.md',
  plan: 'plan.md',
  implementation: 'implementation.diff',
  'test-report': 'test-report.md',
  'review-report': 'review-report.md',
  'final-report': 'final-report.md',
}
const EVIDENCE_VIEW_TITLES: Readonly<Record<string, string>> = {
  context: 'Mission Context',
  plan: 'Plan',
  'test-report': 'Test Report',
  'review-report': 'Review Report',
  'final-report': 'Final Report',
}

function invalid(message: string): EvidenceStoreError {
  return new EvidenceStoreError('invalid_evidence', message)
}

function assertSafeSegment(value: string, label: string): void {
  if (!SAFE_SEGMENT.test(value)) throw invalid(`${label} is not a safe filesystem identifier`)
}

function isSensitiveKey(key: string): boolean {
  const normalized = key
    .replaceAll(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replaceAll('-', '_')
    .toLowerCase()
  return SENSITIVE_KEY.test(normalized)
}

interface CanonicalByteBudget {
  readonly maxBytes?: number
  bytes: number
}

function charge(budget: CanonicalByteBudget, bytes: number): void {
  budget.bytes += bytes
  if (budget.maxBytes !== undefined && budget.bytes > budget.maxBytes) {
    throw new EvidenceStoreError(
      'artifact_too_large',
      `Canonical Evidence exceeds the ${budget.maxBytes} byte traversal budget`,
    )
  }
}

function jsonStringByteLength(value: string): number {
  let bytes = 2
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09
      || code === 0x0a || code === 0x0c || code === 0x0d) {
      bytes += 2
    } else if (code <= 0x1f) {
      bytes += 6
    } else if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index += 1
      } else {
        bytes += 6
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6
    } else {
      bytes += 3
    }
  }
  return bytes
}

function chargeJsonScalar(budget: CanonicalByteBudget, value: null | boolean | number | string): void {
  if (typeof value === 'string') {
    charge(budget, jsonStringByteLength(value))
    return
  }
  charge(budget, Buffer.byteLength(JSON.stringify(value), 'utf8'))
}

function redactedValue(budget: CanonicalByteBudget): { readonly value: EvidenceJson; readonly redacted: true } {
  chargeJsonScalar(budget, '[REDACTED]')
  return { value: '[REDACTED]', redacted: true }
}

function normalizeEvidence(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
  mode: 'publish' | 'verify',
  budget: CanonicalByteBudget,
  key?: string,
): { readonly value: EvidenceJson; readonly redacted: boolean } {
  if (depth > MAX_JSON_DEPTH) throw invalid(`Evidence JSON exceeds depth ${MAX_JSON_DEPTH}`)
  if (key !== undefined && isSensitiveKey(key)) {
    if (mode === 'verify' && value !== '[REDACTED]') {
      throw invalid(`Sensitive Evidence field '${key}' was not redacted before persistence`)
    }
    return redactedValue(budget)
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    chargeJsonScalar(budget, value)
    return { value, redacted: false }
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalid('Evidence JSON numbers must be finite')
    const normalized = Object.is(value, -0) ? 0 : value
    chargeJsonScalar(budget, normalized)
    return { value: normalized, redacted: false }
  }
  if (typeof value !== 'object') throw invalid(`Evidence JSON cannot contain ${typeof value}`)
  if (seen.has(value)) throw invalid('Evidence JSON cannot contain cycles')
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const keys = Object.keys(value)
      if (
        keys.length !== value.length
        || keys.some((property, index) => property !== String(index))
      ) throw invalid('Evidence JSON arrays must be dense and contain only indexed values')
      charge(budget, 2)
      let redacted = false
      const normalized: EvidenceJson[] = []
      for (let index = 0; index < value.length; index += 1) {
        if (index > 0) charge(budget, 1)
        const result = normalizeEvidence(value[index], seen, depth + 1, mode, budget)
        redacted ||= result.redacted
        normalized.push(result.value)
      }
      return { value: normalized, redacted }
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      throw invalid('Evidence JSON objects must be plain records')
    }
    charge(budget, 2)
    let redacted = false
    const normalized: Record<string, EvidenceJson> = Object.create(null) as Record<string, EvidenceJson>
    for (const [index, property] of Object.keys(value).sort().entries()) {
      if (index > 0) charge(budget, 1)
      charge(budget, jsonStringByteLength(property) + 1)
      const result = normalizeEvidence(
        Reflect.get(value, property),
        seen,
        depth + 1,
        mode,
        budget,
        property,
      )
      normalized[property] = result.value
      redacted ||= result.redacted
    }
    return { value: normalized, redacted }
  } finally {
    seen.delete(value)
  }
}

/** Deterministically encode JSON after validation, key ordering and secret-key redaction. */
export function canonicalizeEvidence(
  value: unknown,
  options: CanonicalizeEvidenceOptions = {},
): { readonly json: string; readonly value: EvidenceJson; readonly redacted: boolean } {
  if (
    options.maxBytes !== undefined
    && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0)
  ) throw new RangeError('maxBytes must be a positive safe integer')
  const budget: CanonicalByteBudget = {
    bytes: 0,
    ...options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes },
  }
  const normalized = normalizeEvidence(value, new WeakSet(), 0, 'publish', budget)
  const json = JSON.stringify(normalized.value)
  if (Buffer.byteLength(json, 'utf8') !== budget.bytes) {
    throw new Error('Canonical Evidence byte accounting invariant failed')
  }
  return {
    json,
    value: normalized.value,
    redacted: normalized.redacted,
  }
}

function canonicalizeStoredEvidence(value: unknown): ReturnType<typeof canonicalizeEvidence> {
  const budget: CanonicalByteBudget = { bytes: 0 }
  const normalized = normalizeEvidence(value, new WeakSet(), 0, 'verify', budget)
  return {
    json: JSON.stringify(normalized.value),
    value: normalized.value,
    redacted: normalized.redacted,
  }
}

function digest(json: string): string {
  return `sha256:${createHash('sha256').update(json, 'utf8').digest('hex')}`
}

function sameRecord(left: EvidenceRecord, right: EvidenceRecord): boolean {
  return left.recordId === right.recordId
    && left.missionId === right.missionId
    && left.attempt === right.attempt
    && left.kind === right.kind
    && left.schemaVersion === right.schemaVersion
    && left.digest === right.digest
    && left.byteLength === right.byteLength
    && left.relativePath === right.relativePath
    && left.redacted === right.redacted
    && left.createdAt === right.createdAt
}

function objectValue(value: EvidenceJson): Readonly<Record<string, EvidenceJson>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Readonly<Record<string, EvidenceJson>>
}

function evidenceView(record: EvidenceRecord, payload: EvidenceJson): string | undefined {
  const viewName = EVIDENCE_VIEW_NAMES[record.kind]
  if (viewName === undefined) return undefined
  const notice = [
    'Non-authoritative Evidence View',
    `Evidence Record: ${record.recordId}`,
    `Digest: ${record.digest}`,
  ]
  if (viewName === 'implementation.diff') {
    const capture = objectValue(objectValue(payload)?.capture ?? null)
    const trackedDiff = capture?.trackedDiff
    const untracked = capture?.untracked
    return [
      ...notice.map(line => `# ${line}`),
      '',
      typeof trackedDiff === 'string' && trackedDiff.length > 0
        ? trackedDiff.trimEnd()
        : '# No tracked diff was captured.',
      '',
      '# Untracked Evidence',
      ...JSON.stringify(untracked ?? [], null, 2).split('\n').map(line => `# ${line}`),
      '',
    ].join('\n')
  }
  return [
    `# ${EVIDENCE_VIEW_TITLES[record.kind] ?? record.kind}`,
    '',
    `> ${notice.join(' · ')}`,
    '',
    '```json',
    JSON.stringify(payload, null, 2),
    '```',
    '',
  ].join('\n')
}

async function publishImmutableFile(
  finalPath: string,
  bytes: Uint8Array,
  identifier: string,
  collisionMessage: string,
): Promise<void> {
  const directory = resolve(finalPath, '..')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporaryPath = resolve(directory, `.${identifier}.${randomUUID()}.tmp`)
  const handle = await open(temporaryPath, 'wx', 0o600)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await link(temporaryPath, finalPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST') {
      throw new EvidenceStoreError('record_exists', collisionMessage, { cause: error })
    }
    if (code === 'EPERM' || code === 'EXDEV' || code === 'ENOTSUP') {
      // Fall back to atomic exclusive creation on filesystems or sandboxes
      // that disallow hardlinks while preserving strict no-overwrite semantics.
      let directHandle
      try {
        directHandle = await open(finalPath, 'wx', 0o600)
        await directHandle.writeFile(bytes)
        await directHandle.sync()
        return
      } catch (fallbackError) {
        if ((fallbackError as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new EvidenceStoreError('record_exists', collisionMessage, { cause: fallbackError })
        }
        throw fallbackError
      } finally {
        await directHandle?.close()
      }
    }
    throw error
  } finally {
    await unlink(temporaryPath).catch(() => {})
  }
}

/** Publish a non-authoritative Markdown/diff view atomically via temp file + rename. */
async function publishViewFile(
  finalPath: string,
  bytes: Uint8Array,
  identifier: string,
): Promise<void> {
  const directory = resolve(finalPath, '..')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporaryPath = resolve(directory, `.${identifier}.${randomUUID()}.tmp`)
  const handle = await open(temporaryPath, 'wx', 0o600)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(temporaryPath, finalPath)
  } catch (error) {
    await unlink(temporaryPath).catch(() => {})
    throw error
  }
}

/** Canonical filesystem Evidence implementation with publish-before-index semantics. */
export class FilesystemEvidenceStore {
  private readonly root: string
  private readonly maxRecordBytes: number
  private readonly nextRecordId: () => string
  private readonly now: () => string

  constructor(options: FilesystemEvidenceStoreOptions) {
    this.root = resolve(options.root)
    this.maxRecordBytes = options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES
    this.nextRecordId = options.nextRecordId ?? randomUUID
    this.now = options.now ?? (() => new Date().toISOString())
    if (!Number.isSafeInteger(this.maxRecordBytes) || this.maxRecordBytes <= 0) {
      throw new RangeError('maxRecordBytes must be a positive safe integer')
    }
  }

  /** Publish a complete immutable envelope before a Mission may index it. */
  async publish(input: PublishEvidenceInput): Promise<EvidenceRecord> {
    assertSafeSegment(input.missionId, 'missionId')
    assertSafeSegment(input.kind, 'kind')
    if (!Number.isSafeInteger(input.attempt) || input.attempt < 1) throw invalid('attempt must be a positive integer')
    if (!Number.isSafeInteger(input.schemaVersion) || input.schemaVersion < 1) {
      throw invalid('schemaVersion must be a positive integer')
    }
    if (
      input.viewOrdinal !== undefined
      && (
        input.kind !== 'final-report'
        || !Number.isSafeInteger(input.viewOrdinal)
        || input.viewOrdinal < 1
      )
    ) throw invalid('viewOrdinal is invalid')

    const recordId = this.nextRecordId()
    assertSafeSegment(recordId, 'recordId')
    const canonical = canonicalizeEvidence(input.payload, { maxBytes: this.maxRecordBytes })
    const relativePath = posix.join(
      input.missionId,
      `attempt-${String(input.attempt).padStart(4, '0')}`,
      'records',
      `${recordId}.json`,
    )
    const record: EvidenceRecord = {
      recordId,
      missionId: input.missionId,
      attempt: input.attempt,
      kind: input.kind,
      schemaVersion: input.schemaVersion,
      digest: digest(canonical.json),
      byteLength: Buffer.byteLength(canonical.json, 'utf8'),
      relativePath,
      redacted: canonical.redacted,
      createdAt: this.now(),
    }
    const envelopeJson = JSON.stringify({ record, payload: canonical.value } satisfies EvidenceEnvelope)
    const envelopeBytes = Buffer.from(envelopeJson, 'utf8')
    if (envelopeBytes.byteLength > this.maxRecordBytes) {
      throw new EvidenceStoreError(
        'artifact_too_large',
        `Evidence envelope is ${envelopeBytes.byteLength} bytes; limit is ${this.maxRecordBytes}`,
      )
    }

    const view = evidenceView(record, canonical.value)
    const viewBytes = view === undefined ? undefined : Buffer.from(view, 'utf8')
    if (viewBytes !== undefined && viewBytes.byteLength > this.maxRecordBytes) {
      throw new EvidenceStoreError(
        'artifact_too_large',
        `Evidence View is ${viewBytes.byteLength} bytes; limit is ${this.maxRecordBytes}`,
      )
    }

    const finalPath = this.resolveRecordPath(relativePath)
    await publishImmutableFile(
      finalPath,
      envelopeBytes,
      recordId,
      `Evidence Record '${recordId}' already exists`,
    )
    const defaultViewName = EVIDENCE_VIEW_NAMES[input.kind]
    const viewName = input.kind === 'final-report' && input.viewOrdinal !== undefined && input.viewOrdinal > 1
      ? `final-report-${String(input.viewOrdinal).padStart(4, '0')}.md`
      : defaultViewName
    if (viewBytes !== undefined && viewName !== undefined) {
      const viewRelativePath = posix.join(
        input.missionId,
        `attempt-${String(input.attempt).padStart(4, '0')}`,
        viewName,
      )
      await publishViewFile(
        this.resolveRecordPath(viewRelativePath),
        viewBytes,
        `${recordId}-view`,
      )
    }
    return record
  }

  /** Read payload only after envelope identity and digest validation. */
  async read(record: EvidenceRecord): Promise<EvidenceJson> {
    return (await this.loadEnvelope(record)).payload
  }

  /** Inspect a manifest reference without throwing for expected absence or corruption. */
  async inspect(record: EvidenceRecord): Promise<{ readonly state: 'valid' | 'missing' | 'corrupt' }> {
    try {
      await this.loadEnvelope(record)
      return { state: 'valid' }
    } catch (error) {
      if (error instanceof EvidenceStoreError && error.code === 'missing_evidence') return { state: 'missing' }
      return { state: 'corrupt' }
    }
  }

  private async loadEnvelope(record: EvidenceRecord): Promise<EvidenceEnvelope> {
    assertSafeSegment(record.missionId, 'missionId')
    assertSafeSegment(record.recordId, 'recordId')
    const expectedRelativePath = posix.join(
      record.missionId,
      `attempt-${String(record.attempt).padStart(4, '0')}`,
      'records',
      `${record.recordId}.json`,
    )
    if (record.relativePath !== expectedRelativePath) {
      throw new EvidenceStoreError('corrupt_evidence', `Evidence Record '${record.recordId}' relativePath does not match canonical layout`)
    }
    const targetPath = this.resolveRecordPath(record.relativePath)
    let text: string
    let handle
    try {
      const canonicalRoot = await realpath(this.root)
      const targetInfo = await lstat(targetPath)
      if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) {
        throw new EvidenceStoreError('corrupt_evidence', `Evidence Record '${record.recordId}' is not a regular file`)
      }
      const canonicalTarget = await realpath(targetPath)
      if (canonicalTarget !== canonicalRoot && !canonicalTarget.startsWith(`${canonicalRoot}${sep}`)) {
        throw new EvidenceStoreError('corrupt_evidence', 'Evidence path escapes the canonical root')
      }
      const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)
      handle = await open(targetPath, openFlags)
      const metadata = await handle.stat()
      if (!metadata.isFile()) {
        throw new EvidenceStoreError('corrupt_evidence', `Evidence Record '${record.recordId}' is not a regular file`)
      }
      if (metadata.size > this.maxRecordBytes) {
        throw new EvidenceStoreError('corrupt_evidence', `Evidence Record '${record.recordId}' exceeds maximum record size`)
      }
      text = await handle.readFile({ encoding: 'utf8' })
    } catch (error) {
      if (error instanceof EvidenceStoreError) throw error
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new EvidenceStoreError('missing_evidence', `Evidence Record '${record.recordId}' is missing`, { cause: error })
      }
      throw new EvidenceStoreError('corrupt_evidence', `Evidence Record '${record.recordId}' cannot be read`, { cause: error })
    } finally {
      await handle?.close()
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new EvidenceStoreError('corrupt_evidence', `Evidence Record '${record.recordId}' is not JSON`, { cause: error })
    }
    if (typeof parsed !== 'object' || parsed === null) {
      throw new EvidenceStoreError('corrupt_evidence', `Evidence Record '${record.recordId}' has no envelope`)
    }
    const storedRecord = Reflect.get(parsed, 'record') as EvidenceRecord | undefined
    const payload = Reflect.get(parsed, 'payload')
    if (typeof storedRecord !== 'object' || storedRecord === null || !sameRecord(storedRecord, record)) {
      throw new EvidenceStoreError('corrupt_evidence', `Evidence Record '${record.recordId}' metadata changed`)
    }
    let canonical: ReturnType<typeof canonicalizeEvidence>
    try {
      canonical = canonicalizeStoredEvidence(payload)
    } catch (error) {
      throw new EvidenceStoreError('corrupt_evidence', `Evidence Record '${record.recordId}' payload is invalid`, { cause: error })
    }
    if (
      canonical.redacted !== record.redacted
      || digest(canonical.json) !== record.digest
      || Buffer.byteLength(canonical.json) !== record.byteLength
    ) {
      throw new EvidenceStoreError('corrupt_evidence', `Evidence Record '${record.recordId}' digest changed`)
    }
    return { record, payload: canonical.value }
  }

  private resolveRecordPath(relativePath: string): string {
    if (relativePath.includes('\\')) throw new EvidenceStoreError('corrupt_evidence', 'Evidence path uses a foreign separator')
    const absolute = resolve(this.root, ...relativePath.split('/'))
    if (absolute !== this.root && !absolute.startsWith(`${this.root}${sep}`)) {
      throw new EvidenceStoreError('corrupt_evidence', 'Evidence path escapes the configured root')
    }
    return absolute
  }
}

/** Create a filesystem Evidence Store over one plugin-owned root. */
export function createFilesystemEvidenceStore(options: FilesystemEvidenceStoreOptions): FilesystemEvidenceStore {
  return new FilesystemEvidenceStore(options)
}
