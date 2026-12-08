import { describe, expect, it } from 'vitest'
import {
  createControlPlaneKernel,
  createInMemoryMissionStore,
  designFrontier,
  frontierDigest,
  type ControlPlaneKernel,
  type DecisionAuthority,
  type DesignDecisionDraft,
  type EffectivePolicy,
  type EvidenceRecord,
  type MissionAuthority,
  type MissionId,
  type RepositoryIdentity,
} from '../src/kernel/index.ts'

const repository: RepositoryIdentity = {
  canonicalRoot: 'D:/design-ledger-fixture',
  branch: 'main',
  head: '7777777777777777777777777777777777777777',
  workspaceFingerprint: `sha256:${'1'.repeat(64)}`,
}

const designPolicy: EffectivePolicy = {
  schemaVersion: 1,
  digest: 'sha256:design-policy',
  verificationProfile: 'fixture',
  design: {
    schemaVersion: 1,
    budgets: { maxRounds: 2, maxQuestionsPerRound: 2, maxQuestions: 3 },
  },
}

const legacyPolicy: EffectivePolicy = {
  schemaVersion: 1,
  digest: 'sha256:legacy-policy',
  verificationProfile: 'fixture',
}

function hostAuthority(fencingToken = 1): MissionAuthority {
  return {
    principalId: 'agent:root',
    repository,
    actions: ['start', 'read', 'orchestrate', 'resume', 'cancel'],
    leaseHolderId: 'design-host',
    writeLease: { holderId: 'design-host', fencingToken },
  }
}

const decider: MissionAuthority = {
  principalId: 'agent:root',
  repository,
  actions: ['read', 'decide'],
  leaseHolderId: 'design-host',
}

const postinstall: DesignDecisionDraft = {
  subjectKey: 'scope.postinstall',
  category: 'scope',
  question: 'The fix needs package.json postinstall removed, which is outside the stated scope. Remove it?',
  options: [
    { optionId: 'A', label: 'Remove postinstall in this Mission' },
    { optionId: 'B', label: 'Keep postinstall and fix parsePort only', consequence: 'install stays broken' },
  ],
  recommendedOptionId: 'A',
  recommendationRationale: 'The script runs a removed file and breaks every install.',
}

const portRange: DesignDecisionDraft = {
  subjectKey: 'behavior.port-range',
  category: 'behavior',
  question: 'Should parsePort reject port 0?',
  options: [
    { optionId: 'A', label: 'Reject 0' },
    { optionId: 'B', label: 'Accept 0 as an ephemeral port' },
  ],
  recommendedOptionId: 'A',
  recommendationRationale: 'The CLI documents 1-65535.',
}

function fixture(policy: EffectivePolicy = designPolicy) {
  let evidenceSequence = 0
  const kernel = createControlPlaneKernel({
    store: createInMemoryMissionStore(),
    nextMissionId: () => 'mission-design',
    now: () => '2026-09-29T08:00:00.000Z',
    resolveEffectivePolicy: () => policy,
  })
  async function start(): Promise<MissionId> {
    const started = await kernel.dispatch({
      kind: 'start',
      idempotencyKey: 'design-start',
      input: { objective: 'Fix parsePort so the CLI rejects invalid ports' },
    }, hostAuthority())
    await kernel.dispatch({
      kind: 'advance',
      missionId: started.missionId,
      expectedRevision: started.revision,
      to: 'ANALYZING',
    }, hostAuthority())
    return started.missionId
  }
  async function evidence(missionId: MissionId, kind: string, fencingToken = 1): Promise<EvidenceRecord> {
    const current = await kernel.snapshot(missionId, hostAuthority(fencingToken))
    const record: EvidenceRecord = {
      recordId: `record-${++evidenceSequence}`,
      missionId,
      attempt: current.attempt,
      kind,
      schemaVersion: 1,
      digest: `sha256:${String(evidenceSequence).padStart(64, '0')}`,
      byteLength: 10,
      relativePath: `${missionId}/${evidenceSequence}.json`,
      redacted: false,
      createdAt: '2026-09-29T08:00:00.000Z',
    }
    await kernel.dispatch({
      kind: 'record_evidence',
      missionId,
      expectedRevision: current.revision,
      record,
    }, hostAuthority(fencingToken))
    return record
  }
  async function round(
    missionId: MissionId,
    decisions: readonly DesignDecisionDraft[],
    options: { readonly source?: 'planner' | 'design-reviewer'; readonly fencingToken?: number } = {},
  ) {
    const source = options.source ?? 'planner'
    const record = await evidence(missionId, source === 'planner' ? 'design-round' : 'design-review', options.fencingToken)
    const current = await kernel.snapshot(missionId, hostAuthority(options.fencingToken))
    return kernel.dispatch({
      kind: 'record_design_round',
      missionId,
      expectedRevision: current.revision,
      source,
      evidenceRecordId: record.recordId,
      decisions,
      plannerChoices: [],
      workspaceFingerprint: repository.workspaceFingerprint,
    }, hostAuthority(options.fencingToken))
  }
  async function close(missionId: MissionId, fencingToken = 1) {
    const review = await evidence(missionId, 'design-review', fencingToken)
    const current = await kernel.snapshot(missionId, hostAuthority(fencingToken))
    return kernel.dispatch({
      kind: 'close_design',
      missionId,
      expectedRevision: current.revision,
      reviewEvidenceRecordId: review.recordId,
      workspaceFingerprint: repository.workspaceFingerprint,
    }, hostAuthority(fencingToken))
  }
  return { kernel, start, evidence, round, close }
}

async function authorityFor(
  kernel: ControlPlaneKernel,
  missionId: MissionId,
  messageId: string,
  grammar: DecisionAuthority['grammar'] = 'mapping',
): Promise<DecisionAuthority> {
  const current = await kernel.snapshot(missionId, decider)
  return {
    principalId: 'human:session-root',
    sessionId: 'session-root',
    turn: 3,
    messageId,
    messageDigest: `sha256:${'9'.repeat(64)}`,
    grammar,
    missionRevision: current.revision,
    frontierDigest: frontierDigest(designFrontier(current)),
  }
}

describe('ControlPlaneKernel Design Ledger', () => {
  it('stamps Protocol Version 2 only when the frozen Effective Policy carries the Design Protocol', async () => {
    const v2 = fixture()
    const v2Mission = await v2.start()
    await expect(v2.kernel.snapshot(v2Mission, decider)).resolves.toMatchObject({
      protocolVersion: 2,
      designLedger: { schemaVersion: 1, rounds: [], decisions: [], plannerChoices: [], resolutions: [], closures: [] },
    })

    const v1 = fixture(legacyPolicy)
    const v1Mission = await v1.start()
    const legacy = await v1.kernel.snapshot(v1Mission, decider)
    expect(legacy.protocolVersion).toBe(1)
    expect(legacy.designLedger).toBeUndefined()
    const record = await v1.evidence(v1Mission, 'design-round')
    await expect(v1.kernel.dispatch({
      kind: 'record_design_round',
      missionId: v1Mission,
      expectedRevision: (await v1.kernel.snapshot(v1Mission, decider)).revision,
      source: 'planner',
      evidenceRecordId: record.recordId,
      decisions: [postinstall],
      plannerChoices: [],
    }, hostAuthority())).rejects.toMatchObject({ code: 'illegal_transition' })
  })

  it('blocks on a decision round, releases the Write Lease, and refuses to plan before closure', async () => {
    const { kernel, start, round } = fixture()
    const missionId = await start()

    await round(missionId, [postinstall, portRange])

    const blocked = await kernel.snapshot(missionId, decider)
    expect(blocked).toMatchObject({
      status: 'BLOCKED',
      blocked: {
        reason: { code: 'design_decision_required' },
        resumeStatus: 'ANALYZING',
        workspaceFingerprint: repository.workspaceFingerprint,
      },
      writeLease: { fencingToken: 1 },
      designLedger: {
        rounds: [{ round: 1, attempt: 1, source: 'planner', phase: 'ANALYZING', decisionIds: ['D1', 'D2'] }],
        decisions: [
          { decisionId: 'D1', kind: 'user_decision', subjectKey: 'scope.postinstall', recommendedOptionId: 'A' },
          { decisionId: 'D2', kind: 'user_decision', subjectKey: 'behavior.port-range' },
        ],
      },
    })
    expect(blocked.writeLease.holderId).toBeUndefined()
    expect(blocked.designLedger?.rounds[0]?.frontierDigest).toBe(frontierDigest(designFrontier(blocked)))
    expect(designFrontier(blocked).map(decision => decision.decisionId)).toEqual(['D1', 'D2'])

    await expect(kernel.dispatch({
      kind: 'resume',
      missionId,
      expectedRevision: blocked.revision,
      supplementalContext: 'D1=A',
    }, { ...hostAuthority(2), actions: ['read', 'resume'] }))
      .rejects.toMatchObject({ code: 'illegal_transition' })
  })

  it('records partial and complete resolutions and reacquires a fresh lease when the Frontier empties', async () => {
    const { kernel, start, round } = fixture()
    const missionId = await start()
    await round(missionId, [postinstall, portRange])

    const firstAuthority = await authorityFor(kernel, missionId, 'message-1')
    const partial = await kernel.dispatch({
      kind: 'decide',
      missionId,
      expectedRevision: firstAuthority.missionRevision,
      resolutions: [{ decisionId: 'D2', optionId: 'B' }],
      authority: firstAuthority,
      observedWorkspaceFingerprint: repository.workspaceFingerprint,
    }, decider)
    expect(partial.status).toBe('BLOCKED')
    const afterPartial = await kernel.snapshot(missionId, decider)
    expect(designFrontier(afterPartial).map(decision => decision.decisionId)).toEqual(['D1'])
    expect(afterPartial.designLedger?.resolutions).toEqual([{
      decisionId: 'D2',
      optionId: 'B',
      acceptedRecommendation: false,
      resolvedAt: '2026-09-29T08:00:00.000Z',
      authority: firstAuthority,
    }])

    await expect(kernel.dispatch({
      kind: 'decide',
      missionId,
      expectedRevision: afterPartial.revision,
      resolutions: [{ decisionId: 'D1', optionId: 'A' }],
      authority: { ...firstAuthority, missionRevision: afterPartial.revision, frontierDigest: frontierDigest(designFrontier(afterPartial)) },
      observedWorkspaceFingerprint: repository.workspaceFingerprint,
    }, decider)).rejects.toMatchObject({ code: 'decision_authority_denied' })

    const secondAuthority = await authorityFor(kernel, missionId, 'message-2', 'accept_all')
    const complete = await kernel.dispatch({
      kind: 'decide',
      missionId,
      expectedRevision: secondAuthority.missionRevision,
      resolutions: [{ decisionId: 'D1', optionId: 'A' }],
      authority: secondAuthority,
      observedWorkspaceFingerprint: repository.workspaceFingerprint,
    }, decider)
    expect(complete.status).toBe('ANALYZING')
    const resumed = await kernel.snapshot(missionId, decider)
    expect(resumed.blocked).toBeUndefined()
    expect(resumed.writeLease).toMatchObject({ fencingToken: 2, holderId: 'design-host' })
    expect(resumed.designLedger?.resolutions.at(-1)).toMatchObject({
      decisionId: 'D1',
      optionId: 'A',
      acceptedRecommendation: true,
    })

    await expect(kernel.dispatch({
      kind: 'advance',
      missionId,
      expectedRevision: resumed.revision,
      to: 'PLANNING',
    }, hostAuthority(2))).rejects.toMatchObject({ code: 'illegal_transition' })
  })

  it('rejects stale, unlisted, invalid, and non-recommended accept-all resolutions', async () => {
    const { kernel, start, round } = fixture()
    const missionId = await start()
    await round(missionId, [postinstall, portRange])
    const current = await authorityFor(kernel, missionId, 'message-1')
    const attempt = (resolutions: readonly { decisionId: string; optionId: string }[], authority: DecisionAuthority) => (
      kernel.dispatch({
        kind: 'decide',
        missionId,
        expectedRevision: current.missionRevision,
        resolutions,
        authority,
        observedWorkspaceFingerprint: repository.workspaceFingerprint,
      }, decider)
    )

    await expect(attempt([{ decisionId: 'D1', optionId: 'A' }], { ...current, missionRevision: current.missionRevision - 1 }))
      .rejects.toMatchObject({ code: 'decision_authority_denied' })
    await expect(attempt([{ decisionId: 'D1', optionId: 'A' }], { ...current, frontierDigest: `sha256:${'0'.repeat(64)}` }))
      .rejects.toMatchObject({ code: 'decision_authority_denied' })
    await expect(attempt([{ decisionId: 'D9', optionId: 'A' }], current))
      .rejects.toMatchObject({ code: 'decision_authority_denied' })
    await expect(attempt([{ decisionId: 'D1', optionId: 'C' }], current))
      .rejects.toMatchObject({ code: 'decision_authority_denied' })
    await expect(attempt([{ decisionId: 'D1', optionId: 'A' }, { decisionId: 'D1', optionId: 'B' }], current))
      .rejects.toMatchObject({ code: 'decision_authority_denied' })
    await expect(attempt([], current)).rejects.toMatchObject({ code: 'decision_authority_denied' })
    await expect(attempt(
      [{ decisionId: 'D1', optionId: 'A' }, { decisionId: 'D2', optionId: 'B' }],
      { ...current, grammar: 'accept_all' },
    )).rejects.toMatchObject({ code: 'decision_authority_denied' })
    await expect(attempt([{ decisionId: 'D1', optionId: 'A' }], current)).resolves.toMatchObject({ status: 'BLOCKED' })

    await expect(kernel.dispatch({
      kind: 'decide',
      missionId,
      expectedRevision: current.missionRevision + 1,
      resolutions: [{ decisionId: 'D2', optionId: 'A' }],
      authority: await authorityFor(kernel, missionId, 'message-2'),
      observedWorkspaceFingerprint: repository.workspaceFingerprint,
    }, { ...decider, actions: ['read'] })).rejects.toMatchObject({ code: 'authority_denied' })
  })

  it('keeps the Mission blocked when the workspace changed while waiting for the user', async () => {
    const { kernel, start, round } = fixture()
    const missionId = await start()
    await round(missionId, [postinstall])
    const current = await authorityFor(kernel, missionId, 'message-1')

    const receipt = await kernel.dispatch({
      kind: 'decide',
      missionId,
      expectedRevision: current.missionRevision,
      resolutions: [{ decisionId: 'D1', optionId: 'A' }],
      authority: current,
      observedWorkspaceFingerprint: `sha256:${'2'.repeat(64)}`,
    }, decider)

    expect(receipt.status).toBe('BLOCKED')
    const blocked = await kernel.snapshot(missionId, decider)
    expect(blocked.blocked).toMatchObject({ reason: { code: 'workspace_changed' }, resumeStatus: 'ANALYZING' })
    expect(blocked.writeLease.holderId).toBeUndefined()
    expect(designFrontier(blocked)).toEqual([])
    await expect(kernel.dispatch({
      kind: 'resume',
      missionId,
      expectedRevision: blocked.revision,
    }, { ...hostAuthority(2), actions: ['read', 'resume'] })).resolves.toMatchObject({ status: 'ANALYZING' })
  })

  it('asks the user to confirm Design Closure after User Decisions and closes only on confirmation', async () => {
    const { kernel, start, round, close } = fixture()
    const missionId = await start()
    await round(missionId, [postinstall])
    const answer = await authorityFor(kernel, missionId, 'message-1')
    await kernel.dispatch({
      kind: 'decide',
      missionId,
      expectedRevision: answer.missionRevision,
      resolutions: [{ decisionId: 'D1', optionId: 'A' }],
      authority: answer,
      observedWorkspaceFingerprint: repository.workspaceFingerprint,
    }, decider)

    await close(missionId, 2)
    const awaitingClosure = await kernel.snapshot(missionId, decider)
    expect(awaitingClosure).toMatchObject({
      status: 'BLOCKED',
      blocked: { reason: { code: 'design_decision_required' }, resumeStatus: 'ANALYZING' },
    })
    expect(designFrontier(awaitingClosure)).toMatchObject([{
      decisionId: 'D2',
      kind: 'design_closure',
      recommendedOptionId: 'A',
      options: [{ optionId: 'A' }, { optionId: 'B' }],
    }])
    expect(awaitingClosure.designLedger?.closures).toEqual([])

    const confirm = await authorityFor(kernel, missionId, 'message-2')
    await kernel.dispatch({
      kind: 'decide',
      missionId,
      expectedRevision: confirm.missionRevision,
      resolutions: [{ decisionId: 'D2', optionId: 'A' }],
      authority: confirm,
      observedWorkspaceFingerprint: repository.workspaceFingerprint,
    }, decider)
    const closed = await kernel.snapshot(missionId, decider)
    expect(closed.status).toBe('ANALYZING')
    expect(closed.designLedger?.closures).toMatchObject([{ attempt: 1, throughRound: 2, closureDecisionId: 'D2' }])
    await expect(kernel.dispatch({
      kind: 'advance',
      missionId,
      expectedRevision: closed.revision,
      to: 'PLANNING',
    }, hostAuthority(3))).resolves.toMatchObject({ status: 'PLANNING' })
  })

  it('leaves the design open when the user asks to revisit instead of confirming closure', async () => {
    const { kernel, start, round, close } = fixture()
    const missionId = await start()
    await round(missionId, [postinstall])
    const answer = await authorityFor(kernel, missionId, 'message-1', 'accept_all')
    await kernel.dispatch({
      kind: 'decide',
      missionId,
      expectedRevision: answer.missionRevision,
      resolutions: [{ decisionId: 'D1', optionId: 'A' }],
      authority: answer,
      observedWorkspaceFingerprint: repository.workspaceFingerprint,
    }, decider)
    await close(missionId, 2)
    const revisit = await authorityFor(kernel, missionId, 'message-2')
    await kernel.dispatch({
      kind: 'decide',
      missionId,
      expectedRevision: revisit.missionRevision,
      resolutions: [{ decisionId: 'D2', optionId: 'B' }],
      authority: revisit,
      observedWorkspaceFingerprint: repository.workspaceFingerprint,
    }, decider)

    const reopened = await kernel.snapshot(missionId, decider)
    expect(reopened.status).toBe('ANALYZING')
    expect(reopened.designLedger?.closures).toEqual([])
    await expect(kernel.dispatch({
      kind: 'advance',
      missionId,
      expectedRevision: reopened.revision,
      to: 'PLANNING',
    }, hostAuthority(3))).rejects.toMatchObject({ code: 'illegal_transition' })
  })

  it('closes a zero-decision design after independent review alone', async () => {
    const { kernel, start, round, close } = fixture()
    const missionId = await start()
    await round(missionId, [])
    expect((await kernel.snapshot(missionId, decider)).status).toBe('ANALYZING')

    await close(missionId)

    const closed = await kernel.snapshot(missionId, decider)
    expect(closed.status).toBe('ANALYZING')
    expect(closed.designLedger?.closures).toMatchObject([{ attempt: 1, throughRound: 1 }])
    expect(closed.designLedger?.closures[0]?.closureDecisionId).toBeUndefined()
    await expect(close(missionId)).rejects.toMatchObject({ code: 'illegal_transition' })
  })

  it('never reuses review Evidence that already closed the design', async () => {
    const { kernel, start, round, close } = fixture()
    const missionId = await start()
    await round(missionId, [])
    await close(missionId)
    const closed = await kernel.snapshot(missionId, decider)
    const review = closed.designLedger!.closures[0]!.reviewEvidenceRecordId
    const planning = await kernel.dispatch({
      kind: 'advance',
      missionId,
      expectedRevision: closed.revision,
      to: 'PLANNING',
    }, hostAuthority())

    await expect(kernel.dispatch({
      kind: 'record_design_round',
      missionId,
      expectedRevision: planning.revision,
      source: 'design-reviewer',
      evidenceRecordId: review,
      decisions: [postinstall],
      plannerChoices: [],
    }, hostAuthority())).rejects.toMatchObject({ code: 'invalid_evidence' })
  })

  it('refuses closure before any Planner design round', async () => {
    const { start, close } = fixture()
    const missionId = await start()
    await expect(close(missionId)).rejects.toMatchObject({ code: 'illegal_transition' })
  })

  it('blocks instead of accepting recommendations when a Design Budget is exhausted', async () => {
    const perRound = fixture()
    const first = await perRound.start()
    await perRound.round(first, [postinstall, portRange, { ...portRange, subjectKey: 'behavior.port-type' }])
    const exhausted = await perRound.kernel.snapshot(first, decider)
    expect(exhausted).toMatchObject({
      status: 'BLOCKED',
      blocked: { reason: { code: 'design_budget_exhausted' }, resumeStatus: 'ANALYZING' },
    })
    expect(exhausted.designLedger?.decisions).toEqual([])
    expect(exhausted.designLedger?.resolutions).toEqual([])
    await expect(perRound.kernel.dispatch({
      kind: 'resume',
      missionId: first,
      expectedRevision: exhausted.revision,
    }, { ...hostAuthority(2), actions: ['read', 'resume'] })).rejects.toMatchObject({ code: 'illegal_transition' })

    const total = fixture()
    const second = await total.start()
    await total.round(second, [postinstall, portRange])
    const answer = await authorityFor(total.kernel, second, 'message-1', 'accept_all')
    await total.kernel.dispatch({
      kind: 'decide',
      missionId: second,
      expectedRevision: answer.missionRevision,
      resolutions: [{ decisionId: 'D1', optionId: 'A' }, { decisionId: 'D2', optionId: 'A' }],
      authority: answer,
      observedWorkspaceFingerprint: repository.workspaceFingerprint,
    }, decider)
    await total.round(second, [
      { ...portRange, subjectKey: 'behavior.port-type' },
      { ...portRange, subjectKey: 'behavior.port-message' },
    ], { source: 'design-reviewer', fencingToken: 2 })
    expect((await total.kernel.snapshot(second, decider)).blocked?.reason.code).toBe('design_budget_exhausted')
  })

  it('rejects malformed and duplicate User Decisions', async () => {
    const { kernel, start, round } = fixture()
    const missionId = await start()
    const invalid: readonly DesignDecisionDraft[][] = [
      [{ ...postinstall, options: [{ optionId: 'A', label: 'Only one' }] }],
      [{ ...postinstall, recommendedOptionId: 'C' }],
      [{ ...postinstall, recommendationRationale: ' ' }],
      [{ ...postinstall, options: [{ optionId: 'A', label: 'x' }, { optionId: 'A', label: 'y' }] }],
      [{ ...postinstall, options: [{ optionId: 'a', label: 'x' }, { optionId: 'b', label: 'y' }], recommendedOptionId: 'a' }],
      [{ ...postinstall, category: 'taste' as DesignDecisionDraft['category'] }],
      [{ ...postinstall, subjectKey: 'Has Spaces' }],
      [postinstall, { ...portRange, subjectKey: postinstall.subjectKey }],
    ]
    for (const decisions of invalid) {
      await expect(round(missionId, decisions)).rejects.toMatchObject({ code: 'invalid_design_round' })
    }
    expect((await kernel.snapshot(missionId, decider)).designLedger?.rounds).toEqual([])
  })

  it('requires the Gate input of a v2 Mission to account for Design Closure', async () => {
    const { kernel, start, round, close } = fixture()
    const missionId = await start()
    await round(missionId, [])
    await close(missionId)
    let revision = (await kernel.snapshot(missionId, decider)).revision
    for (const to of ['PLANNING', 'IMPLEMENTING', 'VERIFYING', 'REVIEWING'] as const) {
      revision = (await kernel.dispatch({ kind: 'advance', missionId, expectedRevision: revision, to }, hostAuthority())).revision
    }
    const baseKinds = [
      'context',
      'plan',
      'implementation',
      'verification',
      'test-report',
      'review-report',
      'final-report',
    ] as const
    for (const [index, kind] of [...baseKinds, 'design-closure'].entries()) {
      const recordId = `design-evidence-${kind}`
      revision = (await kernel.dispatch({
        kind: 'record_evidence',
        missionId,
        expectedRevision: revision,
        record: {
          recordId,
          missionId,
          attempt: 1,
          kind,
          schemaVersion: 1,
          digest: `sha256:${String(index + 1).padStart(64, '0')}`,
          byteLength: 128,
          relativePath: `${missionId}/attempt-0001/records/${recordId}.json`,
          redacted: false,
          createdAt: '2026-09-29T10:00:00.000Z',
        },
      }, hostAuthority())).revision
    }
    const input = {
      requiredEvidence: baseKinds.map(kind => ({ kind, state: 'valid' as const })),
      verifications: (['functional', 'negative', 'regression', 'security'] as const)
        .map(category => ({ category, outcome: 'passed' as const })),
      assuranceResults: [],
      reviewerFindings: [],
      implementationSecretCount: 0,
      workspacePolicyViolations: [],
    }
    await expect(kernel.dispatch({ kind: 'decide_gate', missionId, expectedRevision: revision, input }, hostAuthority()))
      .rejects.toMatchObject({ code: 'invalid_evidence' })
    await expect(kernel.dispatch({
      kind: 'decide_gate',
      missionId,
      expectedRevision: revision,
      input: { ...input, requiredEvidence: [...input.requiredEvidence, { kind: 'design-closure', state: 'valid' }] },
    }, hostAuthority())).resolves.toMatchObject({ status: 'APPROVED' })
  })
})
