import { stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import {
  inspectLegacySqliteMissionStore,
  inspectSqliteMissionStore,
  MissionStoreFormatError,
  type LegacySqliteMissionStoreInspection,
} from './adapters/sqlite-mission-store.js'
import {
  createFilesystemEvidenceStore,
  EvidenceStoreError,
} from './evidence/filesystem-store.js'
import { validateAssuranceSubmissionV1 } from './assurance-provider/submission.js'
import {
  inspectLedgerDecisionMessages,
  sameDecisionMessageConsumption,
  type LedgerDecisionMessages,
} from './kernel/design-ledger.js'
import type { DecisionMessageConsumption, MissionSnapshot } from './kernel/types.js'

export interface DoctorIssue {
  readonly code: string
  readonly detail: string
  readonly missionId?: string
  /** The other Mission involved when a Decision Message is bound to two. */
  readonly relatedMissionId?: string
  readonly recordId?: string
  readonly messageId?: string
}

export interface ControlPlaneDoctorReport {
  readonly ok: boolean
  readonly home: string
  readonly database: {
    readonly path: string
    readonly exists: boolean
    readonly schemaVersion?: number
    readonly applicationId?: number
    readonly quickCheck?: string
  }
  readonly missions: {
    readonly total: number
    readonly nonTerminal: number
    readonly activeWriteLeases: number
  }
  readonly evidence: {
    readonly indexed: number
    readonly valid: number
    readonly missing: number
    readonly corrupt: number
  }
  readonly decisionMessages: {
    readonly consumed: number
  }
  readonly issues: readonly DoctorIssue[]
}

export interface InspectControlPlaneOptions {
  readonly dshHome?: string
}

function terminal(snapshot: MissionSnapshot): boolean {
  return snapshot.status === 'APPROVED' || snapshot.status === 'CANCELLED'
}

function databaseIssue(error: unknown): DoctorIssue {
  if (error instanceof MissionStoreFormatError) {
    return {
      code: error.code === 'unsupported_format'
        ? 'unsupported_database_format'
        : 'corrupt_database',
      detail: error.message,
    }
  }
  return {
    code: 'unreadable_database',
    detail: error instanceof Error ? error.message : String(error),
  }
}

interface LedgerWalk {
  readonly expected: ReadonlyMap<string, DecisionMessageConsumption>
  /** Messages no single record could match: conflicting within a Ledger or resolved by two Missions. */
  readonly unverifiable: ReadonlySet<string>
  readonly unreadableMissions: ReadonlySet<string>
  readonly issues: readonly DoctorIssue[]
}

/** Derive the consumption every Ledger expects, reporting each message no record could satisfy once. */
function walkLedgers(snapshots: readonly MissionSnapshot[], code: string, prefix: string): LedgerWalk {
  const issues: DoctorIssue[] = []
  const expected = new Map<string, DecisionMessageConsumption>()
  const unverifiable = new Set<string>()
  const unreadableMissions = new Set<string>()
  // The first Mission whose Ledger resolves each message, consistently or not.
  const owners = new Map<string, string>()
  const reportReuse = (messageId: string, missionId: string): boolean => {
    const owner = owners.get(messageId)
    if (owner === undefined) owners.set(messageId, missionId)
    if (owner === undefined || owner === missionId) return false
    issues.push({
      code,
      detail: `${prefix}One Decision Message resolves questions in more than one Mission.`,
      missionId,
      relatedMissionId: owner,
      messageId,
    })
    unverifiable.add(messageId)
    return true
  }
  for (const snapshot of snapshots) {
    let ledger: LedgerDecisionMessages
    try {
      ledger = inspectLedgerDecisionMessages(snapshot)
    } catch {
      issues.push({
        code,
        detail: `${prefix}The Mission Ledger resolutions cannot be read.`,
        missionId: snapshot.missionId,
      })
      unreadableMissions.add(snapshot.missionId)
      continue
    }
    for (const messageId of ledger.conflictingMessageIds) {
      issues.push({
        code,
        detail: `${prefix}Resolutions of one Decision Message disagree within the Mission Ledger.`,
        missionId: snapshot.missionId,
        messageId,
      })
      unverifiable.add(messageId)
      reportReuse(messageId, snapshot.missionId)
    }
    for (const consumption of ledger.consumptions) {
      if (!reportReuse(consumption.messageId, consumption.missionId)) {
        expected.set(consumption.messageId, consumption)
      }
    }
  }
  return { expected, unverifiable, unreadableMissions, issues }
}

/** Compare consumption records with every Design Ledger in both directions (ADR 0098). */
function decisionMessageIssues(
  snapshots: readonly MissionSnapshot[],
  recorded: readonly DecisionMessageConsumption[],
): DoctorIssue[] {
  const walk = walkLedgers(snapshots, 'decision_message_consumption_mismatch', '')
  const issues = [...walk.issues]
  const byMessage = new Map(recorded.map(record => [record.messageId, record]))
  for (const consumption of walk.expected.values()) {
    if (walk.unverifiable.has(consumption.messageId)) continue
    const record = byMessage.get(consumption.messageId)
    if (record === undefined) {
      issues.push({
        code: 'decision_message_consumption_missing',
        detail: 'A Decision Resolution has no consumption record.',
        missionId: consumption.missionId,
        messageId: consumption.messageId,
      })
    } else if (!sameDecisionMessageConsumption(record, consumption)) {
      issues.push({
        code: 'decision_message_consumption_mismatch',
        detail: 'A consumption record disagrees with its Mission Ledger.',
        missionId: consumption.missionId,
        ...record.missionId === consumption.missionId ? {} : { relatedMissionId: record.missionId },
        messageId: consumption.messageId,
      })
    }
  }
  for (const record of recorded) {
    if (
      walk.expected.has(record.messageId)
      || walk.unverifiable.has(record.messageId)
      || walk.unreadableMissions.has(record.missionId)
    ) continue
    issues.push({
      code: 'orphan_decision_message_consumption',
      detail: 'No Decision Resolution explains a consumption record.',
      missionId: record.missionId,
      messageId: record.messageId,
    })
  }
  return issues
}

const MIGRATION_REFUSAL = 'Migration will refuse this Store: '

/**
 * Diagnose a Store that still awaits migration: name every conflict or
 * corruption that would make migration refuse it. A Store that is not
 * schema 1 or 2 adds nothing beyond the original issue.
 */
function legacyDiagnosis(path: string): { readonly schemaVersion?: number; readonly issues: readonly DoctorIssue[] } {
  let legacy: LegacySqliteMissionStoreInspection
  try {
    legacy = inspectLegacySqliteMissionStore(path)
  } catch (error) {
    if (error instanceof MissionStoreFormatError && error.code === 'corrupt_store') {
      return { issues: [{ code: 'corrupt_database', detail: `${MIGRATION_REFUSAL}${error.message}` }] }
    }
    return { issues: [] }
  }
  return {
    schemaVersion: legacy.schemaVersion,
    issues: walkLedgers(legacy.snapshots, 'decision_message_migration_conflict', MIGRATION_REFUSAL).issues,
  }
}

/** Inspect durable Mission and Evidence integrity without creating, migrating, or repairing anything. */
export async function inspectControlPlane(
  options: InspectControlPlaneOptions = {},
): Promise<ControlPlaneDoctorReport> {
  const home = resolve(resolveDshHome(options.dshHome))
  const databasePath = join(home, 'control-plane', 'control-plane.sqlite')
  try {
    const metadata = await stat(databasePath)
    if (!metadata.isFile()) throw new Error('Mission database path is not a regular file')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        ok: false,
        home,
        database: { path: databasePath, exists: false },
        missions: { total: 0, nonTerminal: 0, activeWriteLeases: 0 },
        evidence: { indexed: 0, valid: 0, missing: 0, corrupt: 0 },
        decisionMessages: { consumed: 0 },
        issues: [{ code: 'missing_database', detail: `No Mission database exists at "${databasePath}"` }],
      }
    }
    return {
      ok: false,
      home,
      database: { path: databasePath, exists: true },
      missions: { total: 0, nonTerminal: 0, activeWriteLeases: 0 },
      evidence: { indexed: 0, valid: 0, missing: 0, corrupt: 0 },
      decisionMessages: { consumed: 0 },
      issues: [databaseIssue(error)],
    }
  }

  let inspection: ReturnType<typeof inspectSqliteMissionStore>
  try {
    inspection = inspectSqliteMissionStore(databasePath)
  } catch (error) {
    const legacy = error instanceof MissionStoreFormatError && error.code === 'unsupported_format'
      ? legacyDiagnosis(databasePath)
      : { issues: [] }
    return {
      ok: false,
      home,
      database: {
        path: databasePath,
        exists: true,
        ...legacy.schemaVersion === undefined ? {} : { schemaVersion: legacy.schemaVersion },
      },
      missions: { total: 0, nonTerminal: 0, activeWriteLeases: 0 },
      evidence: { indexed: 0, valid: 0, missing: 0, corrupt: 0 },
      decisionMessages: { consumed: 0 },
      issues: [databaseIssue(error), ...legacy.issues],
    }
  }

  const issues: DoctorIssue[] = []
  let activeWriteLeases = 0
  let indexed = 0
  let valid = 0
  let missing = 0
  let corrupt = 0
  const evidenceStore = createFilesystemEvidenceStore({
    root: join(home, 'control-plane', 'missions'),
  })

  for (const snapshot of inspection.snapshots) {
    if (snapshot.effectivePolicy.digest !== snapshot.effectivePolicyDigest) {
      issues.push({
        code: 'effective_policy_digest_mismatch',
        detail: 'Effective Policy digest fields disagree.',
        missionId: snapshot.missionId,
      })
    }
    if (
      !Number.isSafeInteger(snapshot.writeLease.fencingToken)
      || snapshot.writeLease.fencingToken < 0
    ) {
      issues.push({
        code: 'invalid_fencing_token',
        detail: 'Write Lease fencing token is not a non-negative safe integer.',
        missionId: snapshot.missionId,
      })
    }
    if (snapshot.writeLease.holderId !== undefined) {
      activeWriteLeases += 1
      if (terminal(snapshot) || snapshot.status === 'BLOCKED' || snapshot.status === 'REWORK_REQUIRED') {
        issues.push({
          code: 'lease_held_outside_active_phase',
          detail: `Write Lease remains held while Mission status is ${snapshot.status}.`,
          missionId: snapshot.missionId,
        })
      }
    }
    if (
      snapshot.cancellation !== undefined
      && !snapshot.evidence.records.some(
        record => record.recordId === snapshot.cancellation?.repositoryEvidenceRecordId,
      )
    ) {
      issues.push({
        code: 'missing_cancellation_evidence_reference',
        detail: 'Cancellation metadata points to no indexed Evidence Record.',
        missionId: snapshot.missionId,
      })
    }
    for (const invocation of snapshot.assuranceProviderInvocations ?? []) {
      if (invocation.state !== 'settled') continue
      const referenced = snapshot.evidence.records.find(record => (
        record.recordId === invocation.outcome.evidenceRecordId
      ))
      if (referenced === undefined) {
        issues.push({
          code: 'missing_assurance_submission_evidence_reference',
          detail: 'A settled Assurance Provider Invocation points to no indexed Evidence Record.',
          missionId: snapshot.missionId,
          recordId: invocation.outcome.evidenceRecordId,
        })
      } else if (
        referenced.missionId !== snapshot.missionId
        || referenced.attempt !== invocation.attempt
        || referenced.kind !== 'assurance-provider-submission'
        || referenced.redacted
      ) {
        issues.push({
          code: 'invalid_assurance_submission_evidence_reference',
          detail: 'A settled Assurance Provider Invocation points to ineligible Submission Evidence.',
          missionId: snapshot.missionId,
          recordId: referenced.recordId,
        })
      } else {
        try {
          const attemptSubject = snapshot.assuranceSubjects?.find(item => item.attempt === invocation.attempt)?.subject
          if (attemptSubject === undefined) {
            throw new TypeError('Invocation has no frozen Attempt Subject')
          }
          const payload = await evidenceStore.read(referenced)
          const validated = validateAssuranceSubmissionV1(payload, {
            invocationId: invocation.invocationId,
            missionId: snapshot.missionId,
            attempt: invocation.attempt,
            provider: invocation.descriptor,
            subject: attemptSubject,
            effectivePolicyDigest: snapshot.effectivePolicyDigest,
          }, snapshot.effectivePolicy.artifactBudgets?.maxRecordBytes)
          if (
            validated.submissionDigest !== invocation.outcome.submissionDigest
            || validated.claimedOutcome !== invocation.outcome.claimedOutcome
          ) throw new TypeError('Invocation outcome disagrees with imported Submission')
        } catch (error) {
          if (!(error instanceof EvidenceStoreError)) {
            issues.push({
              code: 'invalid_assurance_submission_evidence_payload',
              detail: 'Imported Submission Evidence disagrees with its settled Provider Invocation.',
              missionId: snapshot.missionId,
              recordId: referenced.recordId,
            })
          }
        }
      }
    }

    const recordIds = new Set<string>()
    for (const record of snapshot.evidence.records) {
      indexed += 1
      if (recordIds.has(record.recordId)) {
        issues.push({
          code: 'duplicate_evidence_record',
          detail: 'Evidence Record id appears more than once in the Mission manifest.',
          missionId: snapshot.missionId,
          recordId: record.recordId,
        })
      }
      recordIds.add(record.recordId)
      const integrity = await evidenceStore.inspect(record)
      if (integrity.state === 'valid') {
        valid += 1
      } else if (integrity.state === 'missing') {
        missing += 1
        issues.push({
          code: 'missing_evidence',
          detail: 'Indexed Evidence envelope is absent.',
          missionId: snapshot.missionId,
          recordId: record.recordId,
        })
      } else {
        corrupt += 1
        issues.push({
          code: 'corrupt_evidence',
          detail: 'Indexed Evidence envelope failed identity or digest validation.',
          missionId: snapshot.missionId,
          recordId: record.recordId,
        })
      }
    }
  }

  issues.push(...decisionMessageIssues(inspection.snapshots, inspection.decisionMessages))

  return {
    ok: issues.length === 0,
    home,
    database: {
      path: inspection.path,
      exists: true,
      schemaVersion: inspection.schemaVersion,
      applicationId: inspection.applicationId,
      quickCheck: inspection.quickCheck,
    },
    missions: {
      total: inspection.snapshots.length,
      nonTerminal: inspection.snapshots.filter(snapshot => !terminal(snapshot)).length,
      activeWriteLeases,
    },
    evidence: { indexed, valid, missing, corrupt },
    decisionMessages: { consumed: inspection.decisionMessages.length },
    issues,
  }
}
