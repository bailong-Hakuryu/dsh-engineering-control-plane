import { createInMemoryMissionStore, missionChange, resolveMissionChange } from './memory-store.js'
import type { MissionStore } from './memory-store.js'
import { MissionError } from './errors.js'
import { isMissionPhase, mayAdvance } from './state-machine.js'
import { evaluateGate } from './gate.js'
import {
  DESIGN_CLOSURE_CONFIRM,
  DESIGN_CLOSURE_REVISIT,
  decisionMessageConsumption,
  designBudgetViolation,
  designClosed,
  designFrontier,
  emptyDesignLedger,
  frontierDigest,
  protocolVersionOf,
  uncoveredUserDecisions,
  validateDesignDrafts,
} from './design-ledger.js'
import {
  activeAssuranceProviderInvocations,
  latestAssuranceResults,
  retryableExternalAssuranceInvocations,
} from './assurance-retry.js'
import { parseExternalAssessmentFailureV1 } from '../assurance-provider/contracts.js'
import type {
  AssuranceProviderCancellationOutcomeV1,
  AssuranceProviderUnavailableCode,
  AssuranceSubmissionBindingV1,
  AssuranceSubmissionRejectionCode,
} from '../assurance-provider/contracts.js'
import type {
  AssuranceAssessmentReasonCode,
  AssuranceEligibilityFailureCode,
  AssuranceProviderInvocationRecordV1,
  ControlPlaneKernel,
  EffectivePolicy,
  EvidenceRecord,
  MissionAuthority,
  MissionCommand,
  MissionId,
  MissionReceipt,
  MissionSnapshot,
  RoleAssignment,
  RoleName,
  StartMissionInput,
  WriteLeaseState,
} from './types.js'

const ASSURANCE_PROVIDER_UNAVAILABLE_CODES = new Set<AssuranceProviderUnavailableCode>([
  'registration_missing',
  'factory_failed',
  'invalid_provider',
  'descriptor_mismatch',
])

const ASSURANCE_SUBMISSION_REJECTION_CODES = new Set<AssuranceSubmissionRejectionCode>([
  'malformed_submission',
  'unsupported_schema',
  'unsealed_submission',
  'invocation_mismatch',
  'mission_mismatch',
  'attempt_mismatch',
  'provider_mismatch',
  'subject_mismatch',
  'policy_mismatch',
  'digest_mismatch',
  'redacted_submission',
  'submission_too_large',
])

const SHA256 = /^sha256:[0-9a-f]{64}$/u
const EXTERNAL_ASSESSMENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u

function validProviderCancellationOutcome(
  outcome: AssuranceProviderCancellationOutcomeV1,
): boolean {
  if (outcome.kind === 'external_assessment_not_started') {
    return Object.keys(outcome).length === 1
  }
  if (!EXTERNAL_ASSESSMENT_ID.test(outcome.externalAssessmentId)) return false
  if (outcome.kind === 'external_assessment_canceled') {
    return Object.keys(outcome).length === 2
  }
  return outcome.kind === 'external_assessment_terminal'
    && (outcome.terminalState === 'sealed' || outcome.terminalState === 'canceled')
    && Object.keys(outcome).length === 3
}

const ASSURANCE_ELIGIBILITY_FAILURE_CODES = new Set<AssuranceEligibilityFailureCode>([
  'submission_unreadable',
  'submission_invalid',
  'provider_composition_invalid',
  'provider_policy_invalid',
  'coverage_invalid',
  'source_seal_invalid',
  'provenance_invalid',
  'evidence_missing',
])

export { createInMemoryMissionStore, missionChange, resolveMissionChange }
export { MissionError }
export {
  decisionMessageConsumption,
  decisionMessageConsumptions,
  designClosed,
  designFrontier,
  frontierDigest,
  inspectLedgerDecisionMessages,
  ledgerDecisionMessageConsumptions,
  nextDesignStep,
  protocolVersionOf,
  sameDecisionMessageConsumption,
  DESIGN_CLOSURE_CONFIRM,
  DESIGN_CLOSURE_REVISIT,
} from './design-ledger.js'
export type { DesignStep, LedgerDecisionMessages } from './design-ledger.js'
export type * from './types.js'
export type { MissionChange, MissionStore, MissionUpdate } from './memory-store.js'

/** Construction dependencies hidden behind the ControlPlaneKernel Interface. */
export interface ControlPlaneKernelOptions {
  readonly store: MissionStore
  readonly nextMissionId: () => string
  readonly now: () => string
  readonly resolveEffectivePolicy: (authority: MissionAuthority) => EffectivePolicy
}

function missionId(value: string): MissionId {
  return value as MissionId
}

function roleForStatus(status: MissionSnapshot['status']): RoleName | undefined {
  switch (status) {
    case 'PLANNING': return 'planner'
    case 'IMPLEMENTING': return 'developer'
    case 'VERIFYING': return 'tester'
    case 'REVIEWING': return 'reviewer'
    default: return undefined
  }
}

/** v2 design work runs in ANALYZING and PLANNING; every other phase keeps its single v1 Role. */
function roleAssignmentAllowed(
  snapshot: MissionSnapshot,
  role: RoleName,
  assignment: RoleAssignment | undefined,
): boolean {
  const designProtocol = protocolVersionOf(snapshot) === 2
  const designReview = designProtocol && role === 'reviewer' && assignment === 'design-completeness'
  if (snapshot.status === 'ANALYZING') {
    return designReview || (designProtocol && role === 'planner' && assignment === 'design')
  }
  if (snapshot.status === 'PLANNING' && designReview) return true
  if (snapshot.status === 'PLANNING' && role === 'planner' && assignment === 'design') return designProtocol
  return assignment === undefined && roleForStatus(snapshot.status) === role
}

const DESIGN_REASONS = new Set(['design_decision_required', 'design_budget_exhausted', 'workspace_changed'])

function designPhaseError(snapshot: MissionSnapshot, message: string): MissionError {
  return new MissionError('illegal_transition', message, {
    missionId: snapshot.missionId,
    status: snapshot.status,
    currentRevision: snapshot.revision,
  })
}

/** Require a v2 Mission in a design-capable phase with no open question. */
function requireDesignWork(snapshot: MissionSnapshot, command: string) {
  const ledger = snapshot.designLedger
  if (
    protocolVersionOf(snapshot) !== 2
    || ledger === undefined
    || snapshot.effectivePolicy.design === undefined
    || (snapshot.status !== 'ANALYZING' && snapshot.status !== 'PLANNING')
    || designFrontier(snapshot).length > 0
  ) {
    throw designPhaseError(snapshot, `Mission '${snapshot.missionId}' cannot ${command} from ${snapshot.status}`)
  }
  return { ledger, budgets: snapshot.effectivePolicy.design.budgets, phase: snapshot.status }
}

function hasSelectedAssuranceProviders(snapshot: MissionSnapshot): boolean {
  return (snapshot.assuranceProviderSelections
    ?.find(selection => selection.attempt === snapshot.attempt)
    ?.providers.length ?? 0) > 0
}

function assuranceExecutionUnavailable(snapshot: MissionSnapshot): boolean {
  return snapshot.blocked?.reason.code === 'assurance_execution_unavailable'
}

function currentAssuranceSubject(snapshot: MissionSnapshot) {
  return snapshot.assuranceSubjects?.find(subject => subject.attempt === snapshot.attempt)
}

function externalAssuranceRequirementId(
  descriptor: AssuranceProviderInvocationRecordV1['descriptor'],
): string {
  return `external-provider:${descriptor.providerId}@${descriptor.providerVersion}`
}

function mayExecuteAssurance(snapshot: MissionSnapshot): boolean {
  return snapshot.status === 'IMPLEMENTING'
    || snapshot.status === 'VERIFYING'
    || snapshot.status === 'REVIEWING'
}

function preparedAssuranceProviderInvocationIndex(
  snapshot: MissionSnapshot,
  invocationId: string,
): number {
  const index = snapshot.assuranceProviderInvocations?.findIndex(record => (
    record.invocationId === invocationId
  )) ?? -1
  const invocation = snapshot.assuranceProviderInvocations?.[index]
  if (
    !mayExecuteAssurance(snapshot)
    || currentAssuranceSubject(snapshot) === undefined
    || invocation === undefined
    || invocation.attempt !== snapshot.attempt
    || invocation.state !== 'prepared'
    || invocationId.trim().length === 0
  ) {
    throw new MissionError(
      'illegal_transition',
      `Mission '${snapshot.missionId}' cannot begin Assurance Provider invocation '${invocationId}'`,
      {
        missionId: snapshot.missionId,
        status: snapshot.status,
        currentRevision: snapshot.revision,
      },
    )
  }
  return index
}

function begunAssuranceProviderInvocationIndex(
  snapshot: MissionSnapshot,
  invocationId: string,
): number {
  const index = snapshot.assuranceProviderInvocations?.findIndex(record => (
    record.invocationId === invocationId
  )) ?? -1
  const invocation = snapshot.assuranceProviderInvocations?.[index]
  if (
    !mayExecuteAssurance(snapshot)
    || currentAssuranceSubject(snapshot) === undefined
    || invocation === undefined
    || invocation.attempt !== snapshot.attempt
    || invocation.state !== 'begun'
    || invocationId.trim().length === 0
  ) {
    throw new MissionError(
      'illegal_transition',
      `Mission '${snapshot.missionId}' cannot settle Assurance Provider invocation '${invocationId}'`,
      {
        missionId: snapshot.missionId,
        status: snapshot.status,
        currentRevision: snapshot.revision,
      },
    )
  }
  return index
}

function terminableAssuranceProviderInvocationIndex(
  snapshot: MissionSnapshot,
  invocationId: string,
): number {
  const index = snapshot.assuranceProviderInvocations?.findIndex(record => (
    record.invocationId === invocationId
  )) ?? -1
  const invocation = snapshot.assuranceProviderInvocations?.[index]
  if (
    (!mayExecuteAssurance(snapshot) && snapshot.status !== 'BLOCKED')
    || currentAssuranceSubject(snapshot) === undefined
    || invocation === undefined
    || invocation.attempt !== snapshot.attempt
    || invocation.state !== 'begun'
    || invocationId.trim().length === 0
  ) {
    throw new MissionError(
      'illegal_transition',
      `Mission '${snapshot.missionId}' cannot terminate Assurance Provider invocation '${invocationId}'`,
      {
        missionId: snapshot.missionId,
        status: snapshot.status,
        currentRevision: snapshot.revision,
      },
    )
  }
  return index
}

function unavailableAssuranceProviderInvocationIndex(
  snapshot: MissionSnapshot,
  invocationId: string,
  expectedState: 'prepared' | 'begun',
): number {
  const index = snapshot.assuranceProviderInvocations?.findIndex(record => (
    record.invocationId === invocationId
  )) ?? -1
  const invocation = snapshot.assuranceProviderInvocations?.[index]
  if (
    !mayExecuteAssurance(snapshot)
    || currentAssuranceSubject(snapshot) === undefined
    || invocation === undefined
    || invocation.attempt !== snapshot.attempt
    || invocation.state !== expectedState
    || invocationId.trim().length === 0
  ) {
    throw new MissionError(
      'illegal_transition',
      `Mission '${snapshot.missionId}' cannot mark Assurance Provider invocation '${invocationId}' unavailable`,
      {
        missionId: snapshot.missionId,
        status: snapshot.status,
        currentRevision: snapshot.revision,
      },
    )
  }
  return index
}

function sameSubmissionBinding(
  snapshot: MissionSnapshot,
  invocationId: string,
  binding: AssuranceSubmissionBindingV1,
): boolean {
  const invocation = snapshot.assuranceProviderInvocations?.find(record => (
    record.invocationId === invocationId
  ))
  const frozenSubject = currentAssuranceSubject(snapshot)?.subject
  return invocation !== undefined
    && frozenSubject !== undefined
    && binding.invocationId === invocationId
    && binding.missionId === snapshot.missionId
    && binding.attempt === snapshot.attempt
    && binding.provider.schemaVersion === invocation.descriptor.schemaVersion
    && binding.provider.providerId === invocation.descriptor.providerId
    && binding.provider.providerVersion === invocation.descriptor.providerVersion
    && binding.subject.kind === 'git_worktree'
    && binding.subject.branch === frozenSubject.branch
    && binding.subject.head === frozenSubject.head
    && binding.subject.workspaceFingerprint === frozenSubject.workspaceFingerprint
    && binding.subject.producedChangeFingerprint === frozenSubject.producedChangeFingerprint
    && binding.effectivePolicyDigest === snapshot.effectivePolicyDigest
}

function unavailableAssuranceExecutionError(snapshot: MissionSnapshot): MissionError {
  return new MissionError(
    'illegal_transition',
    'Assurance Provider execution is unavailable in this Control Plane build',
    {
      missionId: snapshot.missionId,
      status: snapshot.status,
      currentRevision: snapshot.revision,
    },
  )
}

function receipt(snapshot: MissionSnapshot): MissionReceipt {
  return {
    missionId: snapshot.missionId,
    revision: snapshot.revision,
    status: snapshot.status,
    attempt: snapshot.attempt,
    acceptedAt: snapshot.updatedAt,
  }
}

function requireAction(authority: MissionAuthority, action: MissionAuthority['actions'][number]): void {
  if (!authority.actions.includes(action)) {
    throw new MissionError('authority_denied', `Mission authority does not grant '${action}'`)
  }
}

function requireRepository(snapshot: MissionSnapshot, authority: MissionAuthority): void {
  if (snapshot.repository.canonicalRoot !== authority.repository.canonicalRoot) {
    throw new MissionError('authority_denied', 'Mission authority belongs to another repository')
  }
}

function leaseError(snapshot: MissionSnapshot, message: string): MissionError {
  return new MissionError('write_lease_denied', message, {
    missionId: snapshot.missionId,
    status: snapshot.status,
    currentRevision: snapshot.revision,
  })
}

function requireLeaseHolderId(authority: MissionAuthority, snapshot?: MissionSnapshot): string {
  const holderId = authority.leaseHolderId
  if (holderId === undefined || holderId.trim().length === 0) {
    if (snapshot !== undefined) throw leaseError(snapshot, 'Mission authority has no Write Lease holder identity')
    throw new MissionError('write_lease_denied', 'Mission authority has no Write Lease holder identity')
  }
  return holderId
}

function requireWriteLease(snapshot: MissionSnapshot, authority: MissionAuthority): void {
  const proof = authority.writeLease
  if (
    proof === undefined
    || proof.holderId.trim().length === 0
    || snapshot.writeLease.holderId !== proof.holderId
    || snapshot.writeLease.fencingToken !== proof.fencingToken
  ) {
    throw leaseError(snapshot, 'Mission authority is not the current fenced Write Lease holder')
  }
}

function activateWriteLease(
  snapshot: MissionSnapshot,
  authority: MissionAuthority,
  acquiredAt: string,
): WriteLeaseState {
  if (snapshot.writeLease.holderId !== undefined) {
    throw leaseError(snapshot, 'Mission Write Lease is still held and cannot be taken over automatically')
  }
  return {
    fencingToken: snapshot.writeLease.fencingToken + 1,
    holderId: requireLeaseHolderId(authority, snapshot),
    acquiredAt,
  }
}

function releaseWriteLease(snapshot: MissionSnapshot, releasedAt: string): WriteLeaseState {
  return {
    fencingToken: snapshot.writeLease.fencingToken,
    releasedAt,
  }
}

const MAX_OBJECTIVE_CHARS = 32_768
const MAX_CONTEXT_CHARS = 65_536
const MAX_LIST_ITEMS = 64
const MAX_LIST_ITEM_CHARS = 2_000
const REQUIRED_GATE_VERIFICATION_CATEGORIES = ['functional', 'negative', 'regression', 'security'] as const
const REQUIRED_GATE_EVIDENCE_KINDS = ['context', 'plan', 'implementation', 'verification', 'test-report', 'review-report', 'final-report'] as const

function validateStartInput(input: StartMissionInput): {
  readonly objective: string
  readonly context?: string
  readonly acceptanceCriteria: readonly string[]
  readonly constraints: readonly string[]
} {
  if (typeof input.objective !== 'string' || input.objective.trim().length === 0) {
    throw new TypeError('Mission objective must be a non-empty string')
  }
  if (input.objective.length > MAX_OBJECTIVE_CHARS) {
    throw new TypeError(`Mission objective exceeds ${MAX_OBJECTIVE_CHARS} characters`)
  }
  if (input.context !== undefined) {
    if (typeof input.context !== 'string') throw new TypeError('Mission context must be a string')
    if (input.context.length > MAX_CONTEXT_CHARS) {
      throw new TypeError(`Mission context exceeds ${MAX_CONTEXT_CHARS} characters`)
    }
  }
  const validateList = (items: readonly string[] | undefined, label: string): readonly string[] => {
    const list = items ?? []
    if (!Array.isArray(list) || list.length > MAX_LIST_ITEMS) {
      throw new TypeError(`Mission ${label} exceeds ${MAX_LIST_ITEMS} items`)
    }
    return list.map((item, index) => {
      if (typeof item !== 'string' || item.trim().length === 0 || item.length > MAX_LIST_ITEM_CHARS) {
        throw new TypeError(`Mission ${label}[${index}] must be a bounded non-empty string`)
      }
      return item
    })
  }
  return {
    objective: input.objective,
    ...input.context === undefined ? {} : { context: input.context },
    acceptanceCriteria: validateList(input.acceptanceCriteria, 'acceptanceCriteria'),
    constraints: validateList(input.constraints, 'constraints'),
  }
}

function sameStartInput(
  snapshot: MissionSnapshot,
  input: ReturnType<typeof validateStartInput>,
): boolean {
  return snapshot.objective === input.objective
    && snapshot.context === input.context
    && snapshot.acceptanceCriteria.length === input.acceptanceCriteria.length
    && snapshot.acceptanceCriteria.every((item, index) => item === input.acceptanceCriteria[index])
    && snapshot.constraints.length === input.constraints.length
    && snapshot.constraints.every((item, index) => item === input.constraints[index])
}

function requireIndexableEvidence(
  snapshot: MissionSnapshot,
  record: EvidenceRecord,
  expectedKind?: string,
): EvidenceRecord {
  const validShape = typeof record === 'object' && record !== null
    && typeof record.recordId === 'string' && record.recordId.trim().length > 0
    && typeof record.kind === 'string' && record.kind.trim().length > 0
    && Number.isSafeInteger(record.schemaVersion) && record.schemaVersion >= 1
    && typeof record.digest === 'string' && SHA256.test(record.digest)
    && Number.isSafeInteger(record.byteLength) && record.byteLength >= 0
    && typeof record.relativePath === 'string' && record.relativePath.trim().length > 0
    && !record.relativePath.includes('\\') && !record.relativePath.includes('..')
    && typeof record.redacted === 'boolean'
    && typeof record.createdAt === 'string' && record.createdAt.trim().length > 0
  const belongsToAttempt = validShape && record.missionId === snapshot.missionId && record.attempt === snapshot.attempt
  const hasExpectedKind = expectedKind === undefined || record.kind === expectedKind
  const duplicate = validShape && snapshot.evidence.records.some(current => current.recordId === record.recordId)
  if (!validShape || !belongsToAttempt || !hasExpectedKind || duplicate) {
    throw new MissionError(
      'invalid_evidence',
      `Evidence Record '${String(record?.recordId ?? '')}' cannot be indexed for this Mission Attempt`,
      {
        missionId: snapshot.missionId,
        status: snapshot.status,
        currentRevision: snapshot.revision,
      },
    )
  }
  return {
    recordId: record.recordId,
    missionId: record.missionId,
    attempt: record.attempt,
    kind: record.kind,
    schemaVersion: record.schemaVersion,
    digest: record.digest,
    byteLength: record.byteLength,
    relativePath: record.relativePath,
    redacted: record.redacted,
    createdAt: record.createdAt,
  }
}

function updateError(
  result: Exclude<Awaited<ReturnType<MissionStore['update']>>, { readonly kind: 'updated' }>,
  missionId: MissionId,
): never {
  if (result.kind === 'not_found') {
    throw new MissionError('mission_not_found', `Mission '${missionId}' was not found`)
  }
  if (result.kind === 'decision_message_consumed') {
    throw new MissionError('decision_authority_denied', 'Decision Message was already used', {
      missionId: result.snapshot.missionId,
      status: result.snapshot.status,
      currentRevision: result.snapshot.revision,
    })
  }
  throw new MissionError(
    'revision_conflict',
    `Mission '${missionId}' is at revision ${result.snapshot.revision}`,
    {
      missionId: result.snapshot.missionId,
      status: result.snapshot.status,
      currentRevision: result.snapshot.revision,
    },
  )
}

/**
 * Create the deep Kernel Module over explicit persistence, identity, clock and policy dependencies.
 * @param options - construction dependencies owned by the host Adapter.
 * @returns the ControlPlaneKernel Interface.
 */
export function createControlPlaneKernel(options: ControlPlaneKernelOptions): ControlPlaneKernel {
  return {
    async dispatch(command: MissionCommand, authority: MissionAuthority): Promise<MissionReceipt> {
      if (command.kind === 'start') {
        requireAction(authority, 'start')

        const holderId = requireLeaseHolderId(authority)
        const validatedInput = validateStartInput(command.input)
        const acceptance = await options.store.acceptStart(
          command.idempotencyKey,
          authority.repository.canonicalRoot,
          () => {
            const acceptedAt = options.now()
            const policy = options.resolveEffectivePolicy(authority)
            const acceptedMissionId = missionId(options.nextMissionId())
            const providerSelections = (policy.selectedAssuranceProviders ?? []).map(selection => ({
              schemaVersion: 1 as const,
              descriptor: { ...selection.descriptor },
              activation: selection.activation,
              ...selection.configuration === undefined
                ? {}
                : { configuration: { ...selection.configuration } },
            }))
            return {
              missionId: acceptedMissionId,
              revision: 1,
              repository: authority.repository,
              writeLease: {
                fencingToken: 1,
                holderId,
                acquiredAt: acceptedAt,
              },
              objective: validatedInput.objective,
              ...validatedInput.context === undefined ? {} : { context: validatedInput.context },
              acceptanceCriteria: [...validatedInput.acceptanceCriteria],
              constraints: [...validatedInput.constraints],
              effectivePolicy: policy,
              effectivePolicyDigest: policy.digest,
              ...policy.design === undefined
                ? { protocolVersion: 1 as const }
                : { protocolVersion: 2 as const, designLedger: emptyDesignLedger() },
              assuranceProviderSelections: [{
                schemaVersion: 1,
                attempt: 1,
                providers: providerSelections,
              }],
              assuranceProviderInvocations: providerSelections.map((selection, index) => ({
                schemaVersion: 1,
                invocationId: `${acceptedMissionId}:assurance:1:${index + 1}`,
                attempt: 1,
                descriptor: { ...selection.descriptor },
                ...selection.configuration === undefined
                  ? {}
                  : { configuration: { ...selection.configuration } },
                state: 'prepared' as const,
                preparedAt: acceptedAt,
              })),
              status: 'CREATED',
              attempt: 1,
              inputRecords: [{
                sequence: 1,
                kind: 'initial',
                submittedBy: authority.principalId,
                submittedAt: acceptedAt,
                objective: validatedInput.objective,
                ...validatedInput.context === undefined ? {} : { context: validatedInput.context },
                acceptanceCriteria: [...validatedInput.acceptanceCriteria],
                constraints: [...validatedInput.constraints],
              }],
              roleRuns: [],
              evidence: { records: [] },
              gateHistory: [],
              createdAt: acceptedAt,
              updatedAt: acceptedAt,
            } satisfies MissionSnapshot
          },
        )
        if (acceptance.kind === 'repository_busy') {
          throw new MissionError(
            'repository_busy',
            `Repository '${authority.repository.canonicalRoot}' already has a non-terminal Mission`,
            {
              missionId: acceptance.snapshot.missionId,
              status: acceptance.snapshot.status,
              currentRevision: acceptance.snapshot.revision,
            },
          )
        }
        if (acceptance.kind === 'replayed') {
          requireRepository(acceptance.snapshot, authority)
          if (!sameStartInput(acceptance.snapshot, validatedInput)) {
            throw new MissionError(
              'illegal_transition',
              `Idempotency key '${command.idempotencyKey}' was already used with different Mission inputs`,
              {
                missionId: acceptance.snapshot.missionId,
                status: acceptance.snapshot.status,
                currentRevision: acceptance.snapshot.revision,
              },
            )
          }
        }
        return receipt(acceptance.snapshot)
      }

      if (command.kind === 'cancel') {
        requireAction(authority, 'cancel')
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          if (current.status === 'APPROVED' || current.status === 'CANCELLED') {
            throw new MissionError(
              'illegal_transition',
              `Mission '${current.missionId}' cannot be cancelled from ${current.status}`,
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          const hasBegunExternalAssurance = (current.assuranceProviderInvocations ?? []).some(invocation => (
            invocation.attempt === current.attempt && invocation.state === 'begun'
          ))
          if (hasBegunExternalAssurance) {
            throw new MissionError(
              'illegal_transition',
              `Mission '${current.missionId}' cannot commit cancellation while an external Assurance invocation is still begun`,
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          const detachedFinalEvidence = requireIndexableEvidence(
            current,
            command.finalRepositoryEvidence,
            'cancellation-repository-state',
          )
          const requestedAt = options.now()
          return {
            ...current,
            revision: current.revision + 1,
            status: 'CANCELLED',
            roleRuns: current.roleRuns.map(run => (
              run.state === 'starting' || run.state === 'running'
                ? {
                    ...run,
                    state: 'aborted' as const,
                    settledAt: requestedAt,
                    stopReason: 'mission-cancelled',
                  }
                : run
            )),
            cancellation: {
              ...command.reason === undefined ? {} : { reason: command.reason },
              requestedBy: authority.principalId,
              requestedAt,
              repositoryEvidenceRecordId: detachedFinalEvidence.recordId,
            },
            evidence: {
              records: [...current.evidence.records, detachedFinalEvidence],
            },
            writeLease: releaseWriteLease(current, requestedAt),
            updatedAt: requestedAt,
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'advance') {
        requireAction(authority, 'orchestrate')
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          requireWriteLease(current, authority)
          const designOpen = protocolVersionOf(current) === 2
            && (command.to === 'PLANNING' || command.to === 'IMPLEMENTING')
            && (current.designLedger === undefined || !designClosed(current.designLedger))
          if (!mayAdvance(current.status, command.to) || designOpen) {
            throw new MissionError(
              'illegal_transition',
              `Mission '${current.missionId}' cannot advance from ${current.status} to ${command.to}`
                + (designOpen ? ' before Design Closure' : ''),
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          return {
            ...current,
            revision: current.revision + 1,
            status: command.to,
            updatedAt: options.now(),
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'block') {
        const restartRecovery = command.reason.code === 'host_restarted' && authority.actions.includes('recover')
        const cancellationRecovery = command.reason.code === 'evidence_incomplete'
          && command.sealLiveRoleRuns !== undefined
          && command.sealLiveRoleRuns.stopReason === 'cancellation-evidence-failed'
          && authority.actions.includes('cancel')
        if (!restartRecovery && !cancellationRecovery) requireAction(authority, 'orchestrate')
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          if (!restartRecovery && !cancellationRecovery) requireWriteLease(current, authority)
          if (!isMissionPhase(current.status) || DESIGN_REASONS.has(command.reason.code)) {
            throw new MissionError(
              'illegal_transition',
              `Mission '${current.missionId}' cannot be blocked from ${current.status}`,
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          const blockedAt = options.now()
          if (command.workspaceFingerprint !== undefined && command.workspaceFingerprint.trim().length === 0) {
            throw new TypeError('Blocked Workspace Fingerprint must not be empty')
          }
          const seal = restartRecovery
            ? {
                stopReason: 'host-restarted',
                diagnostic: 'Host process restarted before the Role Run settled.',
              }
            : command.sealLiveRoleRuns
          return {
            ...current,
            revision: current.revision + 1,
            status: 'BLOCKED',
            blocked: {
              reason: command.reason,
              resumeStatus: current.status,
              blockedAt,
              ...command.workspaceFingerprint === undefined
                ? {}
                : { workspaceFingerprint: command.workspaceFingerprint },
            },
            roleRuns: seal === undefined
              ? current.roleRuns
              : current.roleRuns.map(run => (
                  run.state === 'starting' || run.state === 'running'
                    ? {
                        ...run,
                        state: 'aborted' as const,
                        settledAt: blockedAt,
                        stopReason: seal.stopReason,
                        ...seal.diagnostic === undefined ? {} : { diagnostic: seal.diagnostic },
                      }
                    : run
                )),
            writeLease: releaseWriteLease(current, blockedAt),
            updatedAt: blockedAt,
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'resume') {
        requireAction(authority, 'resume')
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          if (current.status !== 'BLOCKED' || current.blocked === undefined) {
            throw new MissionError(
              'illegal_transition',
              `Mission '${current.missionId}' cannot resume from ${current.status}`,
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          if (assuranceExecutionUnavailable(current)) {
            throw unavailableAssuranceExecutionError(current)
          }
          if (current.blocked.reason.code === 'design_decision_required') {
            throw designPhaseError(current, `Mission '${current.missionId}' awaits user decisions; use decide, not resume`)
          }
          if (current.blocked.reason.code === 'design_budget_exhausted') {
            throw designPhaseError(current, `Mission '${current.missionId}' exhausted its Design Budget and can only be cancelled`)
          }
          const nonRetryableAssuranceBlock = current.blocked.reason.code !== 'needs_input'
            && current.blocked.resumeStatus === 'REVIEWING'
            && hasSelectedAssuranceProviders(current)
            && current.gate?.kind === 'blocked'
            && current.gate.reasons.some(reason => reason.code === 'assurance_indeterminate')
            && retryableExternalAssuranceInvocations(current).length === 0
          if (nonRetryableAssuranceBlock) {
            throw new MissionError(
              'illegal_transition',
              `Mission '${current.missionId}' is blocked by a non-retryable Assurance result and can only be cancelled`,
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          const resumedAt = options.now()
          const retryableInvocations = retryableExternalAssuranceInvocations(current)
          const currentAttemptInvocationCount = (current.assuranceProviderInvocations ?? [])
            .filter(invocation => invocation.attempt === current.attempt).length
          const { blocked, ...unblocked } = current
          return {
            ...unblocked,
            revision: current.revision + 1,
            status: blocked.resumeStatus,
            writeLease: activateWriteLease(current, authority, resumedAt),
            assuranceProviderInvocations: [
              ...(current.assuranceProviderInvocations ?? []),
              ...retryableInvocations.map((invocation, index) => ({
                schemaVersion: 1 as const,
                invocationId: `${current.missionId}:assurance:${current.attempt}:${currentAttemptInvocationCount + index + 1}`,
                replacementForInvocationId: invocation.invocationId,
                attempt: current.attempt,
                descriptor: { ...invocation.descriptor },
                ...invocation.configuration === undefined
                  ? {}
                  : { configuration: { ...invocation.configuration } },
                state: 'prepared' as const,
                preparedAt: resumedAt,
              })),
            ],
            inputRecords: [
              ...current.inputRecords,
              {
                sequence: current.inputRecords.length + 1,
                kind: 'resume',
                submittedBy: authority.principalId,
                submittedAt: resumedAt,
                ...command.supplementalContext === undefined
                  ? {}
                  : { supplementalContext: command.supplementalContext },
              },
            ],
            updatedAt: resumedAt,
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'rework') {
        requireAction(authority, 'rework')
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          if (current.status !== 'REWORK_REQUIRED') {
            throw new MissionError(
              'illegal_transition',
              `Mission '${current.missionId}' cannot start Rework from ${current.status}`,
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          if (assuranceExecutionUnavailable(current)) {
            throw unavailableAssuranceExecutionError(current)
          }
          const submittedAt = options.now()
          const nextAttempt = current.attempt + 1
          const priorSelection = current.assuranceProviderSelections
            ?.find(selection => selection.attempt === current.attempt)
          const providers = (priorSelection?.providers
            ?? current.effectivePolicy.selectedAssuranceProviders
            ?? []).map(provider => ({
            schemaVersion: 1 as const,
            descriptor: { ...provider.descriptor },
            activation: provider.activation,
            ...provider.configuration === undefined
              ? {}
              : { configuration: { ...provider.configuration } },
          }))
          return {
            ...current,
            revision: current.revision + 1,
            status: 'PLANNING',
            attempt: nextAttempt,
            writeLease: activateWriteLease(current, authority, submittedAt),
            assuranceProviderSelections: [
              ...(current.assuranceProviderSelections ?? []),
              { schemaVersion: 1, attempt: nextAttempt, providers },
            ],
            assuranceProviderInvocations: [
              ...(current.assuranceProviderInvocations ?? []),
              ...providers.map((provider, index) => ({
                schemaVersion: 1 as const,
                invocationId: `${current.missionId}:assurance:${nextAttempt}:${index + 1}`,
                attempt: nextAttempt,
                descriptor: { ...provider.descriptor },
                ...provider.configuration === undefined
                  ? {}
                  : { configuration: { ...provider.configuration } },
                state: 'prepared' as const,
                preparedAt: submittedAt,
              })),
            ],
            inputRecords: [
              ...current.inputRecords,
              {
                sequence: current.inputRecords.length + 1,
                kind: 'rework',
                submittedBy: authority.principalId,
                submittedAt,
                ...command.instructions === undefined ? {} : { instructions: command.instructions },
              },
            ],
            updatedAt: submittedAt,
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'freeze_assurance_subject') {
        requireAction(authority, 'orchestrate')
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          requireWriteLease(current, authority)
          const implementationEvidence = current.evidence.records.find(record => (
            record.recordId === command.implementationEvidenceRecordId
            && record.attempt === current.attempt
            && record.kind === 'implementation'
            && !record.redacted
          ))
          const alreadyFrozen = currentAssuranceSubject(current) !== undefined
          const selectedProviders = current.assuranceProviderSelections
            ?.find(selection => selection.attempt === current.attempt)
            ?.providers ?? []
          const currentInvocations = (current.assuranceProviderInvocations ?? [])
            .filter(invocation => invocation.attempt === current.attempt)
          const allPrepared = currentInvocations.length === selectedProviders.length
            && currentInvocations.every((invocation, index) => {
              const selected = selectedProviders[index]
              return selected !== undefined
                && invocation.state === 'prepared'
                && invocation.descriptor.schemaVersion === selected.descriptor.schemaVersion
                && invocation.descriptor.providerId === selected.descriptor.providerId
                && invocation.descriptor.providerVersion === selected.descriptor.providerVersion
            })
          if (
            current.status !== 'IMPLEMENTING'
            || !hasSelectedAssuranceProviders(current)
            || implementationEvidence === undefined
            || alreadyFrozen
            || !allPrepared
            || command.subject.kind !== 'git_worktree'
            || command.subject.branch !== current.repository.branch
            || command.subject.head !== current.repository.head
            || !SHA256.test(command.subject.workspaceFingerprint)
            || !SHA256.test(command.subject.producedChangeFingerprint)
          ) {
            throw new MissionError(
              'illegal_transition',
              `Mission '${current.missionId}' cannot freeze its Assurance Subject`,
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          const frozenAt = options.now()
          return {
            ...current,
            revision: current.revision + 1,
            assuranceSubjects: [
              ...(current.assuranceSubjects ?? []),
              {
                schemaVersion: 1 as const,
                attempt: current.attempt,
                subject: {
                  kind: 'git_worktree' as const,
                  branch: command.subject.branch,
                  head: command.subject.head,
                  workspaceFingerprint: command.subject.workspaceFingerprint,
                  producedChangeFingerprint: command.subject.producedChangeFingerprint,
                },
                implementationEvidenceRecordId: implementationEvidence.recordId,
                frozenAt,
              },
            ],
            updatedAt: frozenAt,
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'begin_assurance_provider_invocation') {
        requireAction(authority, 'orchestrate')
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          requireWriteLease(current, authority)
          const invocationIndex = preparedAssuranceProviderInvocationIndex(current, command.invocationId)
          const begunAt = options.now()
          return {
            ...current,
            revision: current.revision + 1,
            assuranceProviderInvocations: current.assuranceProviderInvocations!.map((record, index) => (
              index === invocationIndex
                ? { ...record, state: 'begun' as const, begunAt }
                : record
            )),
            updatedAt: begunAt,
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'mark_assurance_provider_invocation_unavailable') {
        requireAction(authority, 'orchestrate')
        if (command.expectedState !== 'prepared' && command.expectedState !== 'begun') {
          throw new TypeError('Assurance Provider unavailable expectedState is invalid')
        }
        if (!ASSURANCE_PROVIDER_UNAVAILABLE_CODES.has(command.failureCode)) {
          throw new TypeError('Assurance Provider unavailable failureCode is invalid')
        }
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          requireWriteLease(current, authority)
          const invocationIndex = unavailableAssuranceProviderInvocationIndex(
            current,
            command.invocationId,
            command.expectedState,
          )
          const unavailableAt = options.now()
          return {
            ...current,
            revision: current.revision + 1,
            assuranceProviderInvocations: current.assuranceProviderInvocations!.map((record, index) => (
              index === invocationIndex
                ? {
                    ...record,
                    state: 'unavailable' as const,
                    unavailableAt,
                    failureCode: command.failureCode,
                  }
                : record
            )),
            updatedAt: unavailableAt,
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'settle_assurance_provider_invocation') {
        requireAction(authority, 'orchestrate')
        const terminalOutcome = command.outcome
        if (
          terminalOutcome.kind !== 'sealed_submission'
          && terminalOutcome.kind !== 'rejected_submission'
          && terminalOutcome.kind !== 'import_failed'
          && terminalOutcome.kind !== 'external_failure'
        ) throw new TypeError('Assurance Provider terminal outcome kind is invalid')
        if (
          terminalOutcome.kind === 'rejected_submission'
          && !ASSURANCE_SUBMISSION_REJECTION_CODES.has(terminalOutcome.failureCode)
        ) {
          throw new TypeError('Assurance Submission rejection failureCode is invalid')
        }
        if (
          terminalOutcome.kind === 'import_failed'
          && terminalOutcome.failureCode !== 'evidence_store_failure'
        ) throw new TypeError('Assurance Submission import failureCode is invalid')
        const externalFailure = terminalOutcome.kind === 'external_failure'
          ? parseExternalAssessmentFailureV1(terminalOutcome.failure)
          : undefined
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          requireWriteLease(current, authority)
          const invocationIndex = begunAssuranceProviderInvocationIndex(current, command.invocationId)
          const begunInvocation = current.assuranceProviderInvocations?.[invocationIndex]
          if (begunInvocation?.state !== 'begun') throw new Error('Unreachable begun invocation')
          const terminalAt = options.now()
          if (terminalOutcome.kind === 'sealed_submission') {
            if (
              !sameSubmissionBinding(current, command.invocationId, terminalOutcome.binding)
              || !SHA256.test(terminalOutcome.submissionDigest)
              || (terminalOutcome.claimedOutcome !== 'satisfied'
                && terminalOutcome.claimedOutcome !== 'failed'
                && terminalOutcome.claimedOutcome !== 'indeterminate')
              || terminalOutcome.evidenceRecord.redacted
              || (terminalOutcome.externalAssessmentId !== undefined
                && !EXTERNAL_ASSESSMENT_ID.test(terminalOutcome.externalAssessmentId))
            ) {
              throw new MissionError(
                'invalid_evidence',
                `Submission Evidence for invocation '${command.invocationId}' is not bound to this Mission Attempt`,
                {
                  missionId: current.missionId,
                  status: current.status,
                  currentRevision: current.revision,
                },
              )
            }
            const detachedSubmissionEvidence = requireIndexableEvidence(
              current,
              terminalOutcome.evidenceRecord,
              'assurance-provider-submission',
            )
            return {
              ...current,
              revision: current.revision + 1,
              assuranceProviderInvocations: current.assuranceProviderInvocations!.map((record, index) => (
                index === invocationIndex
                  ? {
                      ...begunInvocation,
                      state: 'settled' as const,
                      settledAt: terminalAt,
                      outcome: {
                        kind: 'sealed_submission' as const,
                        submissionDigest: terminalOutcome.submissionDigest,
                        evidenceRecordId: detachedSubmissionEvidence.recordId,
                        claimedOutcome: terminalOutcome.claimedOutcome,
                        ...terminalOutcome.externalAssessmentId === undefined
                          ? {}
                          : { externalAssessmentId: terminalOutcome.externalAssessmentId },
                      },
                    }
                  : record
              )),
              evidence: {
                records: [...current.evidence.records, detachedSubmissionEvidence],
              },
              updatedAt: terminalAt,
            }
          }
          if (terminalOutcome.kind === 'import_failed') {
            return {
              ...current,
              revision: current.revision + 1,
              assuranceProviderInvocations: current.assuranceProviderInvocations!.map((record, index) => (
                index === invocationIndex
                  ? {
                      ...begunInvocation,
                      state: 'import_failed' as const,
                      failedAt: terminalAt,
                      failureCode: terminalOutcome.failureCode,
                    }
                  : record
              )),
              updatedAt: terminalAt,
            }
          }
          if (terminalOutcome.kind === 'external_failure') {
            if (externalFailure === undefined) throw new Error('Unreachable External Assessment Failure')
            return {
              ...current,
              revision: current.revision + 1,
              assuranceProviderInvocations: current.assuranceProviderInvocations!.map((record, index) => (
                index === invocationIndex
                  ? {
                      ...begunInvocation,
                      state: 'external_failed' as const,
                      failedAt: terminalAt,
                      failure: { ...externalFailure },
                    }
                  : record
              )),
              updatedAt: terminalAt,
            }
          }
          return {
            ...current,
            revision: current.revision + 1,
            assuranceProviderInvocations: current.assuranceProviderInvocations!.map((record, index) => (
              index === invocationIndex
                ? {
                    ...begunInvocation,
                    state: 'rejected' as const,
                    rejectedAt: terminalAt,
                    failureCode: terminalOutcome.failureCode,
                  }
                : record
            )),
            updatedAt: terminalAt,
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'terminate_assurance_provider_invocation') {
        requireAction(authority, 'cancel')
        if (!validProviderCancellationOutcome(command.outcome)) {
          throw new TypeError('Assurance Provider cancellation outcome is invalid')
        }
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          const invocationIndex = terminableAssuranceProviderInvocationIndex(current, command.invocationId)
          const begunInvocation = current.assuranceProviderInvocations?.[invocationIndex]
          if (begunInvocation?.state !== 'begun') throw new Error('Unreachable begun invocation')
          const terminatedAt = options.now()
          return {
            ...current,
            revision: current.revision + 1,
            assuranceProviderInvocations: current.assuranceProviderInvocations!.map((record, index) => (
              index === invocationIndex
                ? {
                    ...begunInvocation,
                    state: 'terminated' as const,
                    terminatedAt,
                    outcome: { ...command.outcome },
                  }
                : record
            )),
            updatedAt: terminatedAt,
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'evaluate_assurance_provider_invocations') {
        requireAction(authority, 'orchestrate')
        const eligibilityByInvocation = new Map<string, (typeof command.eligibilities)[number]>()
        for (const eligibility of command.eligibilities) {
          if (
            typeof eligibility !== 'object'
            || eligibility === null
            || typeof eligibility.invocationId !== 'string'
            || eligibility.invocationId.trim().length === 0
            || (eligibility.kind !== 'eligible' && eligibility.kind !== 'indeterminate')
            || (eligibility.kind === 'indeterminate'
              && !ASSURANCE_ELIGIBILITY_FAILURE_CODES.has(eligibility.failureCode))
            || eligibilityByInvocation.has(eligibility.invocationId)
          ) throw new TypeError('Assurance Provider eligibility is invalid')
          eligibilityByInvocation.set(eligibility.invocationId, eligibility)
        }
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          requireWriteLease(current, authority)
          const assessedInvocationIds = new Set((current.assuranceAssessments ?? [])
            .filter(assessment => assessment.attempt === current.attempt)
            .map(assessment => assessment.invocationId))
          const invocations = activeAssuranceProviderInvocations(current)
            .filter(invocation => !assessedInvocationIds.has(invocation.invocationId))
          const settledIds = new Set(invocations
            .filter(invocation => invocation.state === 'settled')
            .map(invocation => invocation.invocationId))
          const completeEligibility = eligibilityByInvocation.size === settledIds.size
            && [...eligibilityByInvocation.keys()].every(id => settledIds.has(id))
          if (
            current.status !== 'REVIEWING'
            || !hasSelectedAssuranceProviders(current)
            || currentAssuranceSubject(current) === undefined
            || invocations.length === 0
            || !completeEligibility
          ) {
            throw new MissionError(
              'illegal_transition',
              `Mission '${current.missionId}' cannot evaluate Assurance Provider invocations`,
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          const assessedAt = options.now()
          const assessments = invocations.map((invocation) => {
            const requirementId = externalAssuranceRequirementId(invocation.descriptor)
            const assessmentId = `${invocation.invocationId}:assessment:1`
            let outcome: 'satisfied' | 'failed' | 'indeterminate' = 'indeterminate'
            let reasonCodes: AssuranceAssessmentReasonCode[]
            let evidenceRecordIds: string[] = []
            let externalAssessmentId: string | undefined
            if (invocation.state === 'settled') {
              externalAssessmentId = invocation.outcome.externalAssessmentId
              const eligibility = eligibilityByInvocation.get(invocation.invocationId)
              if (eligibility === undefined) throw new Error('Unreachable settled eligibility')
              evidenceRecordIds = [invocation.outcome.evidenceRecordId]
              if (eligibility.kind === 'eligible') {
                outcome = invocation.outcome.claimedOutcome
                reasonCodes = ['eligible_submission']
              } else {
                reasonCodes = [eligibility.failureCode]
              }
            } else if (invocation.state === 'unavailable') {
              reasonCodes = ['provider_unavailable']
            } else if (invocation.state === 'rejected') {
              reasonCodes = ['submission_rejected']
            } else if (invocation.state === 'import_failed') {
              reasonCodes = ['submission_import_failed']
            } else if (invocation.state === 'external_failed') {
              reasonCodes = [`external_assessment_${invocation.failure.reason}`]
            } else {
              reasonCodes = ['provider_incomplete']
            }
            return {
              schemaVersion: 1 as const,
              assessmentId,
              requirementId,
              invocationId: invocation.invocationId,
              attempt: current.attempt,
              assessor: {
                kind: 'machine_provider' as const,
                provider: { ...invocation.descriptor },
              },
              outcome,
              reasonCodes,
              evidenceRecordIds,
              ...externalAssessmentId === undefined ? {} : { externalAssessmentId },
              assessedAt,
            }
          })
          const assuranceResults = assessments.map(assessment => ({
            schemaVersion: 1 as const,
            requirementId: assessment.requirementId,
            attempt: current.attempt,
            outcome: assessment.outcome,
            assessmentIds: [assessment.assessmentId],
            reasonCodes: [...assessment.reasonCodes],
            ...assessment.externalAssessmentId === undefined
              ? {}
              : { externalAssessmentIds: [assessment.externalAssessmentId] },
          }))
          return {
            ...current,
            revision: current.revision + 1,
            assuranceAssessments: [...(current.assuranceAssessments ?? []), ...assessments],
            assuranceResults: [...(current.assuranceResults ?? []), ...assuranceResults],
            updatedAt: assessedAt,
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'prepare_role_run') {
        requireAction(authority, 'orchestrate')
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          requireWriteLease(current, authority)
          const allowedRole = roleAssignmentAllowed(current, command.role, command.assignment)
          const hasLiveRun = current.roleRuns.some(run => run.state === 'starting' || run.state === 'running')
          const duplicateId = current.roleRuns.some(run => run.runId === command.runId)
          if (!allowedRole || hasLiveRun || duplicateId || command.runId.trim().length === 0) {
            throw new MissionError(
              'invalid_role_run',
              `Mission '${current.missionId}' cannot prepare ${command.role} Role Run '${command.runId}' from ${current.status}`,
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          const createdAt = options.now()
          return {
            ...current,
            revision: current.revision + 1,
            roleRuns: [
              ...current.roleRuns,
              {
                runId: command.runId,
                missionId: current.missionId,
                attempt: current.attempt,
                role: command.role,
                ...command.assignment === undefined ? {} : { assignment: command.assignment },
                state: 'starting',
                createdAt,
                evidenceRecordIds: [],
              },
            ],
            updatedAt: createdAt,
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'publish_role_run') {
        requireAction(authority, 'orchestrate')
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          requireWriteLease(current, authority)
          const runIndex = current.roleRuns.findIndex(run => run.runId === command.runId)
          const run = current.roleRuns[runIndex]
          if (
            run === undefined
            || run.attempt !== current.attempt
            || run.state !== 'starting'
            || !roleAssignmentAllowed(current, run.role, run.assignment)
            || command.trace.provider.trim().length === 0
            || command.trace.providerRunId.trim().length === 0
          ) {
            throw new MissionError(
              'invalid_role_run',
              `Mission '${current.missionId}' cannot publish Role Run '${command.runId}'`,
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          const publishedAt = options.now()
          return {
            ...current,
            revision: current.revision + 1,
            roleRuns: current.roleRuns.map((record, index) => index === runIndex
              ? { ...record, state: 'running', trace: command.trace, publishedAt }
              : record),
            updatedAt: publishedAt,
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'settle_role_run') {
        requireAction(authority, 'orchestrate')
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          requireWriteLease(current, authority)
          const runIndex = current.roleRuns.findIndex(run => run.runId === command.runId)
          const run = current.roleRuns[runIndex]
          const evidenceIds = new Set(command.evidenceRecordIds)
          const indexedEvidence = new Set(current.evidence.records
            .filter(record => record.attempt === current.attempt)
            .map(record => record.recordId))
          const invalidEvidence = evidenceIds.size !== command.evidenceRecordIds.length
            || [...evidenceIds].some(id => !indexedEvidence.has(id))
          const missingCompletedOutput = command.outcome === 'completed' && evidenceIds.size === 0
          const diagnosticTooLarge = command.diagnostic !== undefined
            && Buffer.byteLength(command.diagnostic, 'utf8') > 4_096
          if (
            run === undefined
            || run.attempt !== current.attempt
            || (run.state !== 'starting' && run.state !== 'running')
            || !roleAssignmentAllowed(current, run.role, run.assignment)
            || invalidEvidence
            || missingCompletedOutput
            || diagnosticTooLarge
          ) {
            throw new MissionError(
              'invalid_role_run',
              `Mission '${current.missionId}' cannot settle Role Run '${command.runId}'`,
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          const settledAt = options.now()
          return {
            ...current,
            revision: current.revision + 1,
            roleRuns: current.roleRuns.map((record, index) => index === runIndex
              ? {
                  ...record,
                  state: command.outcome,
                  settledAt,
                  evidenceRecordIds: [...command.evidenceRecordIds],
                  ...command.stopReason === undefined ? {} : { stopReason: command.stopReason },
                  ...command.diagnostic === undefined ? {} : { diagnostic: command.diagnostic },
                }
              : record),
            updatedAt: settledAt,
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'record_design_round') {
        requireAction(authority, 'orchestrate')
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          requireWriteLease(current, authority)
          const { ledger, budgets, phase } = requireDesignWork(current, 'record a Design Round')
          const expectedKind = command.source === 'planner' ? 'design-round' : 'design-review'
          const evidence = current.evidence.records.find(record => (
            record.recordId === command.evidenceRecordId
            && record.attempt === current.attempt
            && record.kind === expectedKind
            && !record.redacted
          ))
          const reused = ledger.rounds.some(round => round.evidenceRecordId === command.evidenceRecordId)
            || ledger.closures.some(closure => closure.reviewEvidenceRecordId === command.evidenceRecordId)
          if (evidence === undefined || reused) {
            throw new MissionError(
              'invalid_evidence',
              `Design Round Evidence '${command.evidenceRecordId}' is not unused ${expectedKind} Evidence of this Attempt`,
              { missionId: current.missionId, status: current.status, currentRevision: current.revision },
            )
          }
          let drafts: ReturnType<typeof validateDesignDrafts>
          try {
            if (command.source === 'design-reviewer' && (command.decisions.length === 0 || command.plannerChoices.length > 0)) {
              throw new Error('A design-completeness review records only the User Decisions it found missing')
            }
            drafts = validateDesignDrafts(ledger, command.decisions, command.plannerChoices)
          } catch (error) {
            throw new MissionError(
              'invalid_design_round',
              error instanceof Error ? error.message : String(error),
              { missionId: current.missionId, status: current.status, currentRevision: current.revision },
            )
          }
          if (command.workspaceFingerprint !== undefined && command.workspaceFingerprint.trim().length === 0) {
            throw new TypeError('Design Round Workspace Fingerprint must not be empty')
          }
          const openedAt = options.now()
          const exhausted = designBudgetViolation(ledger, drafts.decisions.length, budgets)
          if (exhausted !== undefined) {
            return {
              ...current,
              revision: current.revision + 1,
              status: 'BLOCKED',
              blocked: {
                reason: { code: 'design_budget_exhausted', detail: exhausted },
                resumeStatus: phase,
                blockedAt: openedAt,
                ...command.workspaceFingerprint === undefined
                  ? {}
                  : { workspaceFingerprint: command.workspaceFingerprint },
              },
              writeLease: releaseWriteLease(current, openedAt),
              updatedAt: openedAt,
            }
          }
          const round = ledger.rounds.length + 1
          const decisions = drafts.decisions.map((draft, index) => ({
            ...draft,
            decisionId: `D${ledger.decisions.length + index + 1}`,
            kind: 'user_decision' as const,
            round,
            attempt: current.attempt,
            askedAt: openedAt,
          }))
          const designLedger = {
            ...ledger,
            rounds: [...ledger.rounds, {
              round,
              attempt: current.attempt,
              source: command.source,
              phase,
              decisionIds: decisions.map(decision => decision.decisionId),
              ...decisions.length === 0 ? {} : { frontierDigest: frontierDigest(decisions) },
              evidenceRecordId: command.evidenceRecordId,
              openedAt,
            }],
            decisions: [...ledger.decisions, ...decisions],
            plannerChoices: [
              ...ledger.plannerChoices,
              ...drafts.plannerChoices.map(choice => ({ ...choice, round, attempt: current.attempt })),
            ],
          }
          if (decisions.length === 0) {
            return { ...current, revision: current.revision + 1, designLedger, updatedAt: openedAt }
          }
          return {
            ...current,
            revision: current.revision + 1,
            designLedger,
            status: 'BLOCKED',
            blocked: {
              reason: {
                code: 'design_decision_required',
                detail: `${decisions.length} design decision(s) await the user`,
              },
              resumeStatus: phase,
              blockedAt: openedAt,
              ...command.workspaceFingerprint === undefined
                ? {}
                : { workspaceFingerprint: command.workspaceFingerprint },
            },
            writeLease: releaseWriteLease(current, openedAt),
            updatedAt: openedAt,
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'close_design') {
        requireAction(authority, 'orchestrate')
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          requireWriteLease(current, authority)
          const { ledger, phase } = requireDesignWork(current, 'close its design')
          if (!ledger.rounds.some(round => round.source === 'planner') || designClosed(ledger)) {
            throw designPhaseError(current, `Mission '${current.missionId}' has no open Planner design to close`)
          }
          const review = current.evidence.records.find(record => (
            record.recordId === command.reviewEvidenceRecordId
            && record.attempt === current.attempt
            && record.kind === 'design-review'
            && !record.redacted
          ))
          const reused = ledger.rounds.some(round => round.evidenceRecordId === command.reviewEvidenceRecordId)
            || ledger.closures.some(closure => closure.reviewEvidenceRecordId === command.reviewEvidenceRecordId)
          if (review === undefined || reused) {
            throw new MissionError(
              'invalid_evidence',
              `Design review Evidence '${command.reviewEvidenceRecordId}' is not unused design-review Evidence of this Attempt`,
              { missionId: current.missionId, status: current.status, currentRevision: current.revision },
            )
          }
          if (command.workspaceFingerprint !== undefined && command.workspaceFingerprint.trim().length === 0) {
            throw new TypeError('Design Closure Workspace Fingerprint must not be empty')
          }
          const closedAt = options.now()
          const uncovered = uncoveredUserDecisions(ledger)
          if (uncovered.length === 0) {
            return {
              ...current,
              revision: current.revision + 1,
              designLedger: {
                ...ledger,
                closures: [...ledger.closures, {
                  attempt: current.attempt,
                  throughRound: ledger.rounds.length,
                  reviewEvidenceRecordId: command.reviewEvidenceRecordId,
                  closedAt,
                }],
              },
              updatedAt: closedAt,
            }
          }
          const round = ledger.rounds.length + 1
          const closureDecision = {
            decisionId: `D${ledger.decisions.length + 1}`,
            kind: 'design_closure' as const,
            subjectKey: `design.closure.${round}`,
            category: 'governance' as const,
            question: `Confirm ${uncovered.map(decision => decision.decisionId).join(', ')} as the binding design `
              + 'of this Mission and continue to planning?',
            options: [
              { optionId: DESIGN_CLOSURE_CONFIRM, label: 'Confirm the design and continue to planning' },
              { optionId: DESIGN_CLOSURE_REVISIT, label: 'Revisit: run another design round before planning' },
            ],
            recommendedOptionId: DESIGN_CLOSURE_CONFIRM,
            recommendationRationale: 'An independent design-completeness review found no missing User Decision.',
            round,
            attempt: current.attempt,
            askedAt: closedAt,
            reviewEvidenceRecordId: command.reviewEvidenceRecordId,
          }
          return {
            ...current,
            revision: current.revision + 1,
            designLedger: {
              ...ledger,
              rounds: [...ledger.rounds, {
                round,
                attempt: current.attempt,
                source: 'closure' as const,
                phase,
                decisionIds: [closureDecision.decisionId],
                frontierDigest: frontierDigest([closureDecision]),
                evidenceRecordId: command.reviewEvidenceRecordId,
                openedAt: closedAt,
              }],
              decisions: [...ledger.decisions, closureDecision],
            },
            status: 'BLOCKED',
            blocked: {
              reason: { code: 'design_decision_required', detail: 'Design Closure awaits user confirmation' },
              resumeStatus: phase,
              blockedAt: closedAt,
              ...command.workspaceFingerprint === undefined
                ? {}
                : { workspaceFingerprint: command.workspaceFingerprint },
            },
            writeLease: releaseWriteLease(current, closedAt),
            updatedAt: closedAt,
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'decide') {
        requireAction(authority, 'decide')
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          const ledger = current.designLedger
          const blocked = current.blocked
          if (
            protocolVersionOf(current) !== 2
            || ledger === undefined
            || current.status !== 'BLOCKED'
            || blocked?.reason.code !== 'design_decision_required'
          ) {
            throw designPhaseError(current, `Mission '${current.missionId}' has no Design Frontier awaiting the user`)
          }
          const deny = (message: string) => new MissionError('decision_authority_denied', message, {
            missionId: current.missionId,
            status: current.status,
            currentRevision: current.revision,
          })
          const frontier = designFrontier(current)
          const proof = command.authority
          if (
            [proof.principalId, proof.sessionId, proof.messageId].some(value => value.trim().length === 0)
            || !SHA256.test(proof.messageDigest)
            || !Number.isSafeInteger(proof.turn)
            || proof.turn < 0
            || (proof.grammar !== 'mapping' && proof.grammar !== 'accept_all')
          ) {
            throw deny('Decision Authority is incomplete')
          }
          if (proof.missionRevision !== current.revision) throw deny('Decision Authority is bound to another Mission revision')
          if (proof.frontierDigest !== frontierDigest(frontier)) throw deny('Decision Authority is bound to another Design Frontier')
          if (ledger.resolutions.some(resolution => resolution.authority.messageId === proof.messageId)) {
            throw deny('Decision Message was already used')
          }
          if (command.resolutions.length === 0) throw deny('Decision resolves no question')
          const open = new Map(frontier.map(decision => [decision.decisionId, decision]))
          const chosen = new Set<string>()
          for (const resolution of command.resolutions) {
            const decision = open.get(resolution.decisionId)
            if (
              decision === undefined
              || chosen.has(resolution.decisionId)
              || !decision.options.some(option => option.optionId === resolution.optionId)
            ) {
              throw deny(`'${resolution.decisionId}=${resolution.optionId}' is not a listed answer of the current Frontier`)
            }
            chosen.add(resolution.decisionId)
          }
          if (
            proof.grammar === 'accept_all'
            && (chosen.size !== frontier.length
              || command.resolutions.some(resolution => resolution.optionId !== open.get(resolution.decisionId)?.recommendedOptionId))
          ) {
            throw deny('accept all resolves exactly the recommended answer of every current question')
          }
          const resolvedAt = options.now()
          const consumes = decisionMessageConsumption(current.missionId, proof, resolvedAt)
          const resolutions = command.resolutions.map(resolution => ({
            decisionId: resolution.decisionId,
            optionId: resolution.optionId,
            acceptedRecommendation: resolution.optionId === open.get(resolution.decisionId)?.recommendedOptionId,
            resolvedAt,
            authority: { ...proof },
          }))
          const confirmedClosures = command.resolutions.flatMap(resolution => {
            const decision = open.get(resolution.decisionId)
            if (
              decision?.kind !== 'design_closure'
              || resolution.optionId !== DESIGN_CLOSURE_CONFIRM
              || decision.reviewEvidenceRecordId === undefined
            ) return []
            return [{
              attempt: current.attempt,
              throughRound: decision.round,
              reviewEvidenceRecordId: decision.reviewEvidenceRecordId,
              closureDecisionId: decision.decisionId,
              closedAt: resolvedAt,
            }]
          })
          const decided = {
            ...current,
            revision: current.revision + 1,
            designLedger: {
              ...ledger,
              resolutions: [...ledger.resolutions, ...resolutions],
              closures: [...ledger.closures, ...confirmedClosures],
            },
            updatedAt: resolvedAt,
          }
          const remaining = frontier.length - chosen.size
          if (remaining > 0) {
            return missionChange({
              ...decided,
              blocked: {
                ...blocked,
                reason: { code: 'design_decision_required' as const, detail: `${remaining} design decision(s) await the user` },
              },
            }, consumes)
          }
          if (
            blocked.workspaceFingerprint !== undefined
            && command.observedWorkspaceFingerprint !== blocked.workspaceFingerprint
          ) {
            return missionChange({
              ...decided,
              blocked: {
                ...blocked,
                reason: {
                  code: 'workspace_changed' as const,
                  detail: 'The workspace changed while the Mission waited for design decisions',
                },
                blockedAt: resolvedAt,
              },
            }, consumes)
          }
          const { blocked: _answered, ...unblocked } = decided
          return missionChange({
            ...unblocked,
            status: blocked.resumeStatus,
            writeLease: activateWriteLease(current, authority, resolvedAt),
          }, consumes)
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'decide_gate') {
        requireAction(authority, 'orchestrate')
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          requireWriteLease(current, authority)
          if (current.status !== 'REVIEWING') {
            throw new MissionError(
              'illegal_transition',
              `Mission '${current.missionId}' cannot decide its Gate from ${current.status}`,
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          const hasLiveRoleRun = current.roleRuns.some(run => (
            run.attempt === current.attempt && (run.state === 'starting' || run.state === 'running')
          ))
          if (hasLiveRoleRun) {
            throw new MissionError(
              'illegal_transition',
              `Mission '${current.missionId}' cannot decide its Gate while a Role Run is still active`,
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          const verificationCategories = new Set(command.input.verifications.map(item => item.category))
          if (
            verificationCategories.size !== REQUIRED_GATE_VERIFICATION_CATEGORIES.length
            || command.input.verifications.length !== REQUIRED_GATE_VERIFICATION_CATEGORIES.length
            || !REQUIRED_GATE_VERIFICATION_CATEGORIES.every(category => verificationCategories.has(category))
          ) {
            throw new MissionError(
              'invalid_evidence',
              `Mission '${current.missionId}' Gate input must include all four verification categories exactly once`,
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          const activeInvocations = activeAssuranceProviderInvocations(current)
          const assessedInvocationIds = new Set((current.assuranceAssessments ?? [])
            .filter(assessment => assessment.attempt === current.attempt)
            .map(assessment => assessment.invocationId))
          const hasUnevaluatedInvocation = activeInvocations.some(invocation => (
            invocation.state === 'prepared'
            || invocation.state === 'begun'
            || !assessedInvocationIds.has(invocation.invocationId)
          ))
          const selectedCount = current.assuranceProviderSelections
            ?.find(selection => selection.attempt === current.attempt)
            ?.providers.length ?? 0
          const persistedAssurance = latestAssuranceResults(current)
          const gateAssurance = new Map(command.input.assuranceResults.map(item => [item.requirementId, item]))
          const exactAssuranceResults = gateAssurance.size === command.input.assuranceResults.length
            && persistedAssurance.length === command.input.assuranceResults.length
            && persistedAssurance.every(item => (
              gateAssurance.get(item.requirementId)?.outcome === item.outcome
            ))
          if (
            !exactAssuranceResults
            || hasUnevaluatedInvocation
            || (hasSelectedAssuranceProviders(current) && persistedAssurance.length < selectedCount)
          ) {
            throw new MissionError(
              'invalid_evidence',
              `Mission '${current.missionId}' Gate input does not match its Kernel-owned Assurance Results`,
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          const requiredEvidenceMap = new Map(command.input.requiredEvidence.map(item => [item.kind, item]))
          const expectedEvidenceKinds = [
            ...REQUIRED_GATE_EVIDENCE_KINDS,
            ...protocolVersionOf(current) === 2 ? ['design-closure'] : [],
          ]
          if (
            requiredEvidenceMap.size !== command.input.requiredEvidence.length
            || !expectedEvidenceKinds.every(kind => requiredEvidenceMap.has(kind))
          ) {
            throw new MissionError(
              'invalid_evidence',
              `Mission '${current.missionId}' Gate input omitted required Evidence kinds`,
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          const attemptIndexedKinds = new Set(current.evidence.records
            .filter(record => record.attempt === current.attempt)
            .map(record => record.kind))
          for (const item of command.input.requiredEvidence) {
            if (item.state === 'valid' && !attemptIndexedKinds.has(item.kind)) {
              throw new MissionError(
                'invalid_evidence',
                `Mission '${current.missionId}' Gate input claims '${item.kind}' is valid without indexed Attempt Evidence`,
                {
                  missionId: current.missionId,
                  status: current.status,
                  currentRevision: current.revision,
                },
              )
            }
          }
          if (protocolVersionOf(current) === 2) {
            const closure = requiredEvidenceMap.get('design-closure')
            const closed = current.designLedger !== undefined && designClosed(current.designLedger)
            if (closure === undefined || (closure.state === 'valid' && !closed)) {
              throw new MissionError(
                'invalid_evidence',
                `Mission '${current.missionId}' Gate input does not account for its Design Closure`,
                {
                  missionId: current.missionId,
                  status: current.status,
                  currentRevision: current.revision,
                },
              )
            }
          }
          const gate = evaluateGate(command.input)
          const decidedAt = options.now()
          return {
            ...current,
            revision: current.revision + 1,
            status: gate.kind === 'approved'
              ? 'APPROVED'
              : gate.kind === 'rework_required'
                ? 'REWORK_REQUIRED'
                : 'BLOCKED',
            gate,
            gateHistory: [
              ...current.gateHistory,
              { attempt: current.attempt, decidedAt, decision: gate },
            ],
            ...gate.kind === 'blocked'
              ? {
                  blocked: {
                    reason: {
                      code: 'evidence_incomplete' as const,
                      detail: gate.reasons.map(reason => `${reason.source}:${reason.code}`).join(', '),
                    },
                    resumeStatus: 'REVIEWING' as const,
                    blockedAt: decidedAt,
                  },
                }
              : {},
            writeLease: releaseWriteLease(current, decidedAt),
            updatedAt: decidedAt,
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      if (command.kind === 'record_evidence') {
        requireAction(authority, 'orchestrate')
        const result = await options.store.update(command.missionId, command.expectedRevision, current => {
          requireRepository(current, authority)
          requireWriteLease(current, authority)
          if (!isMissionPhase(current.status)) {
            throw new MissionError(
              'illegal_transition',
              `Mission '${current.missionId}' cannot index Evidence from ${current.status}`,
              {
                missionId: current.missionId,
                status: current.status,
                currentRevision: current.revision,
              },
            )
          }
          const detachedRecord = requireIndexableEvidence(current, command.record)
          const indexedAt = options.now()
          return {
            ...current,
            revision: current.revision + 1,
            evidence: { records: [...current.evidence.records, detachedRecord] },
            updatedAt: indexedAt,
          }
        })
        if (result.kind !== 'updated') return updateError(result, command.missionId)
        return receipt(result.snapshot)
      }

      throw new Error('Unreachable Mission command')
    },

    async snapshot(id: MissionId | string, authority: MissionAuthority): Promise<MissionSnapshot> {
      requireAction(authority, 'read')
      const snapshot = await options.store.get(id)
      if (snapshot === undefined) throw new MissionError('mission_not_found', `Mission '${id}' was not found`)
      requireRepository(snapshot, authority)
      return snapshot
    },
  }
}
