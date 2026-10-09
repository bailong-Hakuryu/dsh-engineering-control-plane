import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openSqliteMissionStore } from '../src/adapters/sqlite-mission-store.ts'
import { sealAssuranceSubmissionV1 } from '../src/assurance-provider.ts'
import { inspectControlPlane } from '../src/doctor.ts'
import { createFilesystemEvidenceStore } from '../src/evidence/filesystem-store.ts'
import {
  createControlPlaneKernel,
  type EffectivePolicy,
  type MissionAuthority,
  type MissionId,
  type RepositoryIdentity,
} from '../src/kernel/index.ts'
import {
  DECIDED_AT,
  decideAll,
  designPolicy,
  missionIds,
  repositoryAt,
  startBlockedOnDecision,
} from './fixtures/design-decision.ts'

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function temporaryHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-control-plane-doctor-'))
  temporaryRoots.push(home)
  return home
}

function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

const repository: RepositoryIdentity = {
  canonicalRoot: 'D:/doctor-fixture',
  branch: 'main',
  head: '9999999999999999999999999999999999999999',
  workspaceFingerprint: `sha256:${'9'.repeat(64)}`,
}

const authority: MissionAuthority = {
  principalId: 'host:doctor-fixture',
  repository,
  actions: ['start', 'read', 'orchestrate'],
  leaseHolderId: 'doctor-fixture-host',
  writeLease: { holderId: 'doctor-fixture-host', fencingToken: 1 },
}

const policy: EffectivePolicy = {
  schemaVersion: 1,
  digest: `sha256:${'8'.repeat(64)}`,
  verificationProfile: 'fixture',
}

describe('read-only control-plane doctor', () => {
  it('reports a missing store without creating the control-plane directory', async () => {
    const home = await temporaryHome()
    const report = await inspectControlPlane({ dshHome: home })

    expect(report).toMatchObject({
      ok: false,
      database: { exists: false },
      decisionMessages: { consumed: 0 },
      issues: [{ code: 'missing_database' }],
    })
    await expect(stat(join(home, 'control-plane'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('validates a current store without changing bytes or directory entries', async () => {
    const home = await temporaryHome()
    const path = join(home, 'control-plane', 'control-plane.sqlite')
    const store = await openSqliteMissionStore({ path })
    const kernel = createControlPlaneKernel({
      store,
      nextMissionId: () => 'mission-doctor-healthy',
      now: () => '2026-08-22T21:00:00.000Z',
      resolveEffectivePolicy: () => policy,
    })
    const started = await kernel.dispatch({
      kind: 'start',
      idempotencyKey: 'doctor-healthy-start',
      input: { objective: 'Remain inspectable without repair' },
    }, authority)
    const analyzing = await kernel.dispatch({
      kind: 'advance',
      missionId: started.missionId,
      expectedRevision: started.revision,
      to: 'ANALYZING',
    }, authority)
    await kernel.dispatch({
      kind: 'block',
      missionId: started.missionId,
      expectedRevision: analyzing.revision,
      reason: { code: 'needs_input' },
    }, authority)
    await store.close()

    const beforeBytes = await readFile(path)
    const beforeEntries = await readdir(join(home, 'control-plane'))
    const report = await inspectControlPlane({ dshHome: home })
    const afterBytes = await readFile(path)
    const afterEntries = await readdir(join(home, 'control-plane'))

    expect(report).toMatchObject({
      ok: true,
      database: { exists: true, schemaVersion: 3, quickCheck: 'ok' },
      decisionMessages: { consumed: 0 },
      missions: { total: 1, nonTerminal: 1, activeWriteLeases: 0 },
      evidence: { indexed: 0, valid: 0, missing: 0, corrupt: 0 },
      issues: [],
    })
    expect(digest(afterBytes)).toBe(digest(beforeBytes))
    expect(afterEntries.sort()).toEqual(beforeEntries.sort())
  })

  it('reports a settled Provider outcome whose imported Evidence reference is missing', async () => {
    const home = await temporaryHome()
    const path = join(home, 'control-plane', 'control-plane.sqlite')
    const descriptor = {
      schemaVersion: 1 as const,
      providerId: 'fixture/doctor-provider',
      providerVersion: '1.0.0-fixture.1',
    }
    const attemptSubject = {
      kind: 'git_worktree' as const,
      branch: repository.branch,
      head: repository.head,
      workspaceFingerprint: `sha256:${'6'.repeat(64)}`,
      producedChangeFingerprint: `sha256:${'7'.repeat(64)}`,
    }
    const assurancePolicy: EffectivePolicy = {
      ...policy,
      assuranceProviderActivations: [{
        schemaVersion: 1,
        descriptor,
        activation: 'required',
      }],
      selectedAssuranceProviders: [{
        schemaVersion: 1,
        descriptor,
        activation: 'required',
      }],
    }
    const store = await openSqliteMissionStore({ path })
    const kernel = createControlPlaneKernel({
      store,
      nextMissionId: () => 'mission-doctor-assurance-reference',
      now: () => '2026-08-22T21:30:00.000Z',
      resolveEffectivePolicy: () => assurancePolicy,
    })
    const started = await kernel.dispatch({
      kind: 'start',
      idempotencyKey: 'doctor-assurance-reference-start',
      input: { objective: 'Detect a corrupt imported Submission reference' },
    }, authority)
    const evidenceStore = createFilesystemEvidenceStore({
      root: join(home, 'control-plane', 'missions'),
      nextRecordId: (() => {
        let sequence = 0
        return () => `doctor-assurance-record-${++sequence}`
      })(),
      now: () => '2026-08-22T21:30:00.000Z',
    })
    let revision = started.revision
    for (const to of ['ANALYZING', 'PLANNING', 'IMPLEMENTING'] as const) {
      revision = (await kernel.dispatch({
        kind: 'advance',
        missionId: started.missionId,
        expectedRevision: revision,
        to,
      }, authority)).revision
    }
    const implementationEvidence = await evidenceStore.publish({
      missionId: started.missionId,
      attempt: 1,
      kind: 'implementation',
      schemaVersion: 1,
      payload: { schemaVersion: 1, fixture: 'doctor-assurance-subject' },
    })
    revision = (await kernel.dispatch({
      kind: 'record_evidence',
      missionId: started.missionId,
      expectedRevision: revision,
      record: implementationEvidence,
    }, authority)).revision
    revision = (await kernel.dispatch({
      kind: 'freeze_assurance_subject',
      missionId: started.missionId,
      expectedRevision: revision,
      implementationEvidenceRecordId: implementationEvidence.recordId,
      subject: attemptSubject,
    }, authority)).revision
    const prepared = await kernel.snapshot(started.missionId, authority)
    const invocationId = prepared.assuranceProviderInvocations?.[0]?.invocationId
    if (invocationId === undefined) throw new Error('Fixture Provider invocation is missing')
    const begun = await kernel.dispatch({
      kind: 'begin_assurance_provider_invocation',
      missionId: started.missionId,
      expectedRevision: prepared.revision,
      invocationId,
    }, authority)
    const submission = sealAssuranceSubmissionV1({
      schemaVersion: 1,
      binding: {
        invocationId,
        missionId: started.missionId,
        attempt: 1,
        provider: descriptor,
        subject: attemptSubject,
        effectivePolicyDigest: assurancePolicy.digest,
      },
      externalAssessment: {
        state: 'sealed',
        assessmentId: 'doctor-assessment-1',
        claimedOutcome: 'satisfied',
      },
      providerComposition: {
        artifactId: 'doctor-composition-1',
        schemaId: 'fixture/provider-composition',
        schemaVersion: 1,
        value: { engine: 'doctor-fixture' },
      },
      providerPolicy: {
        artifactId: 'doctor-policy-1',
        schemaId: 'fixture/provider-policy',
        schemaVersion: 1,
        value: { profile: 'doctor-fixture' },
      },
      coverage: {
        artifactId: 'doctor-coverage-1',
        schemaId: 'fixture/provider-coverage',
        schemaVersion: 1,
        value: { checks: ['doctor/check'] },
      },
      sourceSeal: {
        artifactId: 'doctor-source-seal-1',
        schemaId: 'fixture/provider-source-seal',
        schemaVersion: 1,
        value: { root: `sha256:${'7'.repeat(64)}` },
      },
      provenance: {
        artifactId: 'doctor-provenance-1',
        schemaId: 'fixture/provider-provenance',
        schemaVersion: 1,
        value: { assessor: 'doctor-fixture' },
      },
      evidence: [{
        artifactId: 'doctor-evidence-1',
        schemaId: 'fixture/provider-evidence',
        schemaVersion: 1,
        value: { outcome: 'passed' },
      }],
    })
    const evidenceRecord = await evidenceStore.publish({
      missionId: started.missionId,
      attempt: 1,
      kind: 'assurance-provider-submission',
      schemaVersion: 1,
      payload: submission,
    })
    const settled = await kernel.dispatch({
      kind: 'settle_assurance_provider_invocation',
      missionId: started.missionId,
      expectedRevision: begun.revision,
      invocationId,
      outcome: {
        kind: 'sealed_submission',
        binding: {
          invocationId,
          missionId: started.missionId,
          attempt: 1,
          provider: descriptor,
          subject: attemptSubject,
          effectivePolicyDigest: assurancePolicy.digest,
        },
        submissionDigest: submission.digest.value,
        claimedOutcome: 'satisfied',
        evidenceRecord,
      },
    }, authority)
    await store.close()

    const healthySubmissionReport = await inspectControlPlane({ dshHome: home })
    expect(healthySubmissionReport).toMatchObject({
      ok: true,
      evidence: { indexed: 2, valid: 2, missing: 0, corrupt: 0 },
      issues: [],
    })

    const tamperStore = await openSqliteMissionStore({ path })
    await tamperStore.update(settled.missionId, settled.revision, current => ({
      ...current,
      revision: current.revision + 1,
      assuranceProviderInvocations: current.assuranceProviderInvocations!.map(invocation => (
        invocation.state === 'settled'
          ? {
              ...invocation,
              outcome: {
                ...invocation.outcome,
                submissionDigest: `sha256:${'b'.repeat(64)}`,
              },
            }
          : invocation
      )),
    }))
    await tamperStore.close()

    const invalidPayloadReport = await inspectControlPlane({ dshHome: home })
    expect(invalidPayloadReport).toMatchObject({
      ok: false,
      evidence: { indexed: 2, valid: 2, missing: 0, corrupt: 0 },
      issues: [expect.objectContaining({
        code: 'invalid_assurance_submission_evidence_payload',
        missionId: started.missionId,
        recordId: evidenceRecord.recordId,
      })],
    })

    const reopenedStore = await openSqliteMissionStore({ path })
    await reopenedStore.update(settled.missionId, settled.revision + 1, current => ({
      ...current,
      revision: current.revision + 1,
      assuranceProviderInvocations: current.assuranceProviderInvocations!.map(invocation => (
        invocation.state === 'settled'
          ? {
              ...invocation,
              outcome: {
                ...invocation.outcome,
                evidenceRecordId: 'missing-assurance-submission-record',
              },
            }
          : invocation
      )),
    }))
    await reopenedStore.close()

    const report = await inspectControlPlane({ dshHome: home })

    expect(report).toMatchObject({
      ok: false,
      evidence: { indexed: 2, valid: 2, missing: 0, corrupt: 0 },
      issues: [expect.objectContaining({
        code: 'missing_assurance_submission_evidence_reference',
        missionId: started.missionId,
        recordId: 'missing-assurance-submission-record',
      })],
    })
  })

  it('reads a live store whose newest commits are still in its WAL', async () => {
    const home = await temporaryHome()
    const path = join(home, 'control-plane', 'control-plane.sqlite')
    const store = await openSqliteMissionStore({ path })
    try {
      const kernel = createControlPlaneKernel({
        store,
        nextMissionId: () => 'mission-doctor-live',
        now: () => DECIDED_AT,
        resolveEffectivePolicy: () => policy,
      })
      await kernel.dispatch({
        kind: 'start',
        idempotencyKey: 'doctor-live-start',
        input: { objective: 'Stay visible to the doctor while the host runs' },
      }, authority)
      const entries = (await readdir(join(home, 'control-plane'))).sort()
      expect(entries).toContain('control-plane.sqlite-wal')
      const before = await readFile(path)

      await expect(inspectControlPlane({ dshHome: home })).resolves.toMatchObject({
        ok: true,
        database: { schemaVersion: 3 },
        missions: { total: 1 },
        issues: [],
      })
      expect((await readdir(join(home, 'control-plane'))).sort()).toEqual(entries)
      expect(digest(await readFile(path))).toBe(digest(before))
    } finally {
      await store.close()
    }
  })

  async function decidedHome(): Promise<{ readonly home: string; readonly path: string; readonly missionId: MissionId }> {
    const home = await temporaryHome()
    const path = join(home, 'control-plane', 'control-plane.sqlite')
    const store = await openSqliteMissionStore({ path })
    const kernel = createControlPlaneKernel({
      store,
      nextMissionId: () => 'mission-doctor-decided',
      now: () => DECIDED_AT,
      resolveEffectivePolicy: () => designPolicy,
    })
    const evidenceStore = createFilesystemEvidenceStore({
      root: join(home, 'control-plane', 'missions'),
      nextRecordId: () => 'doctor-design-round',
      now: () => DECIDED_AT,
    })
    const missionId = await startBlockedOnDecision(kernel, repository, {
      idempotencyKey: 'doctor-decided-start',
      designEvidence: id => evidenceStore.publish({
        missionId: id,
        attempt: 1,
        kind: 'design-round',
        schemaVersion: 1,
        payload: { schemaVersion: 1, fixture: 'doctor-design-round' },
      }),
    })
    await decideAll(kernel, repository, missionId, 'message-doctor')
    await store.close()
    return { home, path, missionId }
  }

  it('accepts consumption records that match every Design Ledger', async () => {
    const { home } = await decidedHome()
    await expect(inspectControlPlane({ dshHome: home })).resolves.toMatchObject({
      ok: true,
      decisionMessages: { consumed: 1 },
      evidence: { indexed: 1, valid: 1, missing: 0, corrupt: 0 },
      issues: [],
    })
  })

  it.each([
    ['missing', 'DELETE FROM decision_messages', 'decision_message_consumption_missing', 'message-doctor', 0],
    [
      'mismatched',
      `UPDATE decision_messages SET frontier_digest = 'sha256:${'0'.repeat(64)}'`,
      'decision_message_consumption_mismatch',
      'message-doctor',
      1,
    ],
    [
      'orphan',
      `INSERT INTO decision_messages VALUES ('message-orphan', 'mission-doctor-decided', 'session-root',
        'sha256:${'9'.repeat(64)}', 'sha256:${'8'.repeat(64)}', 1, '${DECIDED_AT}')`,
      'orphan_decision_message_consumption',
      'message-orphan',
      2,
    ],
  ])('reports a %s consumption record without repairing it', async (_case, tamperSql, code, messageId, consumed) => {
    const { home, path, missionId } = await decidedHome()
    const tamper = new DatabaseSync(path)
    tamper.exec(tamperSql)
    tamper.close()
    const before = await readFile(path)

    const report = await inspectControlPlane({ dshHome: home })

    expect(report).toMatchObject({
      ok: false,
      decisionMessages: { consumed },
      issues: [expect.objectContaining({ code, missionId, messageId })],
    })
    expect(digest(await readFile(path))).toBe(digest(before))
  })

  async function twoDecidedMissionsHome() {
    const home = await temporaryHome()
    const path = join(home, 'control-plane', 'control-plane.sqlite')
    const store = await openSqliteMissionStore({ path })
    const kernel = createControlPlaneKernel({
      store,
      nextMissionId: missionIds('mission-doctor-a', 'mission-doctor-b'),
      now: () => DECIDED_AT,
      resolveEffectivePolicy: () => designPolicy,
    })
    let sequence = 0
    const evidenceStore = createFilesystemEvidenceStore({
      root: join(home, 'control-plane', 'missions'),
      nextRecordId: () => `doctor-design-round-${++sequence}`,
      now: () => DECIDED_AT,
    })
    const designEvidence = (id: MissionId) => evidenceStore.publish({
      missionId: id,
      attempt: 1,
      kind: 'design-round',
      schemaVersion: 1,
      payload: { schemaVersion: 1, fixture: 'doctor-design-round' },
    })
    const repositoryB = repositoryAt('D:/doctor-fixture-b')
    const missionA = await startBlockedOnDecision(kernel, repository, { idempotencyKey: 'doctor-a', designEvidence })
    const missionB = await startBlockedOnDecision(kernel, repositoryB, { idempotencyKey: 'doctor-b', designEvidence })
    await decideAll(kernel, repository, missionA, 'message-doctor-a')
    await decideAll(kernel, repositoryB, missionB, 'message-doctor-b')
    await store.close()
    return { home, path, missionA, missionB }
  }

  type LedgerResolution = { authority: { sessionId: string } }

  function rewriteResolutions(
    path: string,
    missionId: MissionId,
    rewrite: (resolutions: LedgerResolution[], snapshots: Map<string, { designLedger: { resolutions: LedgerResolution[] } }>) => LedgerResolution[],
  ): void {
    const db = new DatabaseSync(path)
    const rows = db.prepare('SELECT mission_id, snapshot_json FROM missions').all() as {
      readonly mission_id: string
      readonly snapshot_json: string
    }[]
    const snapshots = new Map(rows.map(row => [row.mission_id, JSON.parse(row.snapshot_json) as {
      designLedger: { resolutions: LedgerResolution[] }
    }]))
    const snapshot = snapshots.get(missionId)!
    snapshot.designLedger.resolutions = rewrite(snapshot.designLedger.resolutions, snapshots)
    db.prepare('UPDATE missions SET snapshot_json = ? WHERE mission_id = ?').run(JSON.stringify(snapshot), missionId)
    db.close()
  }

  it('reports one Decision Message resolved in two Missions', async () => {
    const { home, path, missionA, missionB } = await twoDecidedMissionsHome()
    rewriteResolutions(path, missionB, (resolutions, snapshots) => [
      ...resolutions,
      ...snapshots.get(missionA)!.designLedger.resolutions,
    ])

    await expect(inspectControlPlane({ dshHome: home })).resolves.toMatchObject({
      ok: false,
      issues: [{
        code: 'decision_message_consumption_mismatch',
        detail: 'One Decision Message resolves questions in more than one Mission.',
        missionId: missionB,
        relatedMissionId: missionA,
        messageId: 'message-doctor-a',
      }],
    })
  })

  it('reports resolutions of one Decision Message that disagree within a Ledger, once', async () => {
    const { home, path, missionA } = await twoDecidedMissionsHome()
    rewriteResolutions(path, missionA, resolutions => [
      ...resolutions,
      ...resolutions.map(resolution => ({
        ...resolution,
        authority: { ...resolution.authority, sessionId: 'session-other' },
      })),
    ])

    await expect(inspectControlPlane({ dshHome: home })).resolves.toMatchObject({
      ok: false,
      issues: [{
        code: 'decision_message_consumption_mismatch',
        detail: 'Resolutions of one Decision Message disagree within the Mission Ledger.',
        missionId: missionA,
        messageId: 'message-doctor-a',
      }],
    })
  })

  it('reports a consumption record bound to another Mission', async () => {
    const { home, path, missionA, missionB } = await twoDecidedMissionsHome()
    const tamper = new DatabaseSync(path)
    tamper.prepare("UPDATE decision_messages SET mission_id = ? WHERE message_id = 'message-doctor-a'").run(missionB)
    tamper.close()

    await expect(inspectControlPlane({ dshHome: home })).resolves.toMatchObject({
      ok: false,
      decisionMessages: { consumed: 2 },
      issues: [{
        code: 'decision_message_consumption_mismatch',
        missionId: missionA,
        relatedMissionId: missionB,
        messageId: 'message-doctor-a',
      }],
    })
  })

  it('reports reuse by another Mission even when the first Ledger conflicts on the message', async () => {
    const { home, path, missionA, missionB } = await twoDecidedMissionsHome()
    rewriteResolutions(path, missionB, (resolutions, snapshots) => [
      ...resolutions,
      ...snapshots.get(missionA)!.designLedger.resolutions,
    ])
    rewriteResolutions(path, missionA, resolutions => [
      ...resolutions,
      ...resolutions.map(resolution => ({
        ...resolution,
        authority: { ...resolution.authority, sessionId: 'session-other' },
      })),
    ])

    await expect(inspectControlPlane({ dshHome: home })).resolves.toMatchObject({
      ok: false,
      issues: [
        {
          code: 'decision_message_consumption_mismatch',
          detail: 'Resolutions of one Decision Message disagree within the Mission Ledger.',
          missionId: missionA,
          messageId: 'message-doctor-a',
        },
        {
          code: 'decision_message_consumption_mismatch',
          detail: 'One Decision Message resolves questions in more than one Mission.',
          missionId: missionB,
          relatedMissionId: missionA,
          messageId: 'message-doctor-a',
        },
      ],
    })
  })

  it('reports a duplicated message once even when its record names the second Mission', async () => {
    const { home, path, missionA, missionB } = await twoDecidedMissionsHome()
    rewriteResolutions(path, missionB, (resolutions, snapshots) => [
      ...resolutions,
      ...snapshots.get(missionA)!.designLedger.resolutions,
    ])
    const tamper = new DatabaseSync(path)
    tamper.prepare("UPDATE decision_messages SET mission_id = ? WHERE message_id = 'message-doctor-a'").run(missionB)
    tamper.close()

    await expect(inspectControlPlane({ dshHome: home })).resolves.toMatchObject({
      ok: false,
      issues: [{
        code: 'decision_message_consumption_mismatch',
        detail: 'One Decision Message resolves questions in more than one Mission.',
        missionId: missionB,
        relatedMissionId: missionA,
        messageId: 'message-doctor-a',
      }],
    })
  })

  it('reports an unreadable Ledger once without calling its records orphans', async () => {
    const { home, path, missionA } = await twoDecidedMissionsHome()
    rewriteResolutions(path, missionA, () => [{} as LedgerResolution])

    await expect(inspectControlPlane({ dshHome: home })).resolves.toMatchObject({
      ok: false,
      issues: [{
        code: 'decision_message_consumption_mismatch',
        detail: 'The Mission Ledger resolutions cannot be read.',
        missionId: missionA,
      }],
    })
  })

  it.each([
    ['a malformed Mission row', `UPDATE missions SET snapshot_json = '{"objective": TOPSECRET}' WHERE mission_id = 'mission-doctor-decided'`],
    ['an unexpected table', 'CREATE TABLE unexpected (id INTEGER)'],
  ])('reports that migration will refuse a schema 2 store with %s', async (_case, tamperSql) => {
    const { home, path } = await decidedHome()
    const downgrade = new DatabaseSync(path)
    downgrade.exec('DROP TABLE decision_messages')
    downgrade.exec('PRAGMA user_version = 2')
    downgrade.exec(tamperSql)
    downgrade.close()
    const before = await readFile(path)

    const report = await inspectControlPlane({ dshHome: home })

    expect(report).toMatchObject({
      ok: false,
      issues: [
        { code: 'unsupported_database_format' },
        { code: 'corrupt_database', detail: expect.stringMatching(/^Migration will refuse this Store: /) },
      ],
    })
    expect(JSON.stringify(report)).not.toContain('TOPSECRET')
    expect(digest(await readFile(path))).toBe(digest(before))
  })

  it('names the Decision Message conflict that will stop a schema 2 store from migrating', async () => {
    const { home, path, missionA, missionB } = await twoDecidedMissionsHome()
    rewriteResolutions(path, missionB, (resolutions, snapshots) => [
      ...resolutions,
      ...snapshots.get(missionA)!.designLedger.resolutions,
    ])
    const downgrade = new DatabaseSync(path)
    downgrade.exec('DROP TABLE decision_messages')
    downgrade.exec('PRAGMA user_version = 2')
    downgrade.close()
    const before = await readFile(path)
    const entries = (await readdir(join(home, 'control-plane'))).sort()

    await expect(inspectControlPlane({ dshHome: home })).resolves.toMatchObject({
      ok: false,
      database: { exists: true, schemaVersion: 2 },
      issues: [
        { code: 'unsupported_database_format' },
        {
          code: 'decision_message_migration_conflict',
          missionId: missionB,
          relatedMissionId: missionA,
          messageId: 'message-doctor-a',
        },
      ],
    })
    expect(digest(await readFile(path))).toBe(digest(before))
    expect((await readdir(join(home, 'control-plane'))).sort()).toEqual(entries)
  })

  it('reports a schema 2 store as requiring migration without migrating it', async () => {
    const { home, path } = await decidedHome()
    const downgrade = new DatabaseSync(path)
    downgrade.exec('DROP TABLE decision_messages')
    downgrade.exec('PRAGMA user_version = 2')
    downgrade.close()
    const before = await readFile(path)
    const entries = (await readdir(join(home, 'control-plane'))).sort()

    await expect(inspectControlPlane({ dshHome: home })).resolves.toMatchObject({
      ok: false,
      issues: [{ code: 'unsupported_database_format' }],
    })
    expect(digest(await readFile(path))).toBe(digest(before))
    expect((await readdir(join(home, 'control-plane'))).sort()).toEqual(entries)
  })
})
