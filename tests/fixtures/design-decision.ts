import {
  designFrontier,
  frontierDigest,
  type ControlPlaneKernel,
  type DecisionAuthority,
  type DesignDecisionDraft,
  type EffectivePolicy,
  type EvidenceRecord,
  type MissionAuthority,
  type MissionId,
  type MissionReceipt,
  type RepositoryIdentity,
} from '../../src/kernel/index.ts'

export const DECIDED_AT = '2026-10-08T09:00:00.000Z'
export const MESSAGE_DIGEST = `sha256:${'9'.repeat(64)}`

/** A frozen policy carrying the Design Protocol, so new Missions are Protocol Version 2. */
export const designPolicy: EffectivePolicy = {
  schemaVersion: 1,
  digest: `sha256:${'d'.repeat(64)}`,
  verificationProfile: 'fixture',
  design: {
    schemaVersion: 1,
    budgets: { maxRounds: 3, maxQuestionsPerRound: 5, maxQuestions: 12 },
  },
}

export const scopeDecision: DesignDecisionDraft = {
  subjectKey: 'scope.postinstall',
  category: 'scope',
  question: 'Remove the package.json postinstall script outside the stated scope?',
  options: [
    { optionId: 'A', label: 'Remove it in this Mission' },
    { optionId: 'B', label: 'Keep it' },
  ],
  recommendedOptionId: 'A',
  recommendationRationale: 'The script breaks every install.',
}

export const rangeDecision: DesignDecisionDraft = {
  subjectKey: 'behavior.port-range',
  category: 'behavior',
  question: 'Should parsePort reject port 0?',
  options: [
    { optionId: 'A', label: 'Reject 0' },
    { optionId: 'B', label: 'Accept 0' },
  ],
  recommendedOptionId: 'A',
  recommendationRationale: 'The CLI documents 1-65535.',
}

const LEASE_HOLDER = 'consumption-host'

export function repositoryAt(canonicalRoot: string): RepositoryIdentity {
  return {
    canonicalRoot,
    branch: 'main',
    head: '7'.repeat(40),
    workspaceFingerprint: `sha256:${'1'.repeat(64)}`,
  }
}

export function hostAuthority(repository: RepositoryIdentity): MissionAuthority {
  return {
    principalId: 'agent:root',
    repository,
    actions: ['start', 'read', 'orchestrate', 'resume', 'cancel'],
    leaseHolderId: LEASE_HOLDER,
    writeLease: { holderId: LEASE_HOLDER, fencingToken: 1 },
  }
}

export function deciderAuthority(repository: RepositoryIdentity): MissionAuthority {
  return {
    principalId: 'agent:root',
    repository,
    actions: ['read', 'decide'],
    leaseHolderId: LEASE_HOLDER,
  }
}

export interface BlockedMissionOptions {
  readonly idempotencyKey: string
  readonly decisions?: readonly DesignDecisionDraft[]
  /** Publish real Evidence when a test inspects it; defaults to an unpublished record. */
  readonly designEvidence?: (missionId: MissionId) => Promise<EvidenceRecord>
}

/** Start a Protocol Version 2 Mission and block it on an open Design Frontier. */
export async function startBlockedOnDecision(
  kernel: ControlPlaneKernel,
  repository: RepositoryIdentity,
  options: BlockedMissionOptions,
): Promise<MissionId> {
  const host = hostAuthority(repository)
  const started = await kernel.dispatch({
    kind: 'start',
    idempotencyKey: options.idempotencyKey,
    input: { objective: 'Fix parsePort so the CLI rejects invalid ports' },
  }, host)
  const analyzing = await kernel.dispatch({
    kind: 'advance',
    missionId: started.missionId,
    expectedRevision: started.revision,
    to: 'ANALYZING',
  }, host)
  const record: EvidenceRecord = options.designEvidence === undefined
    ? {
        recordId: `${started.missionId}-design-round`,
        missionId: started.missionId,
        attempt: 1,
        kind: 'design-round',
        schemaVersion: 1,
        digest: `sha256:${'2'.repeat(64)}`,
        byteLength: 10,
        relativePath: `${started.missionId}/design-round.json`,
        redacted: false,
        createdAt: DECIDED_AT,
      }
    : await options.designEvidence(started.missionId)
  const recorded = await kernel.dispatch({
    kind: 'record_evidence',
    missionId: started.missionId,
    expectedRevision: analyzing.revision,
    record,
  }, host)
  await kernel.dispatch({
    kind: 'record_design_round',
    missionId: started.missionId,
    expectedRevision: recorded.revision,
    source: 'planner',
    evidenceRecordId: record.recordId,
    decisions: options.decisions ?? [scopeDecision],
    plannerChoices: [],
    workspaceFingerprint: repository.workspaceFingerprint,
  }, host)
  return started.missionId
}

/** Decision Authority for one user message answering the Mission's current Frontier. */
export async function decisionAuthorityFor(
  kernel: ControlPlaneKernel,
  repository: RepositoryIdentity,
  missionId: MissionId,
  messageId: string,
): Promise<DecisionAuthority> {
  const current = await kernel.snapshot(missionId, deciderAuthority(repository))
  return {
    principalId: 'human:session-root',
    sessionId: 'session-root',
    turn: 1,
    messageId,
    messageDigest: MESSAGE_DIGEST,
    grammar: 'mapping',
    missionRevision: current.revision,
    frontierDigest: frontierDigest(designFrontier(current)),
  }
}

/** Answer every open question with its recommendation from one user message. */
export async function decideAll(
  kernel: ControlPlaneKernel,
  repository: RepositoryIdentity,
  missionId: MissionId,
  messageId: string,
): Promise<MissionReceipt> {
  const current = await kernel.snapshot(missionId, deciderAuthority(repository))
  const authority = await decisionAuthorityFor(kernel, repository, missionId, messageId)
  return kernel.dispatch({
    kind: 'decide',
    missionId,
    expectedRevision: current.revision,
    resolutions: designFrontier(current).map(decision => ({
      decisionId: decision.decisionId,
      optionId: decision.recommendedOptionId,
    })),
    authority,
    observedWorkspaceFingerprint: repository.workspaceFingerprint,
  }, deciderAuthority(repository))
}

/** Deterministic Mission IDs in creation order. */
export function missionIds(...ids: readonly string[]): () => string {
  let index = 0
  return () => {
    const id = ids[index]
    index += 1
    if (id === undefined) throw new Error('Fixture ran out of Mission IDs')
    return id
  }
}
