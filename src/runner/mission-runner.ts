import { randomUUID } from 'node:crypto'
import type { EvidenceJson, PublishEvidenceInput } from '../evidence/filesystem-store.js'
import type { AssuranceExecutionSubjectV1 } from '../assurance-provider/contracts.js'
import { evaluateAssuranceSubmissionEligibilityV1 } from '../assurance-provider/eligibility.js'
import { validateAssuranceSubmissionV1 } from '../assurance-provider/submission.js'
import type { EvidenceRecord } from '../kernel/types.js'
import type { MissionStore } from '../kernel/memory-store.js'
import { MissionError } from '../kernel/errors.js'
import { evaluateGate } from '../kernel/gate.js'
import { isMissionPhase } from '../kernel/state-machine.js'
import {
  DESIGN_CLOSURE_REVISIT,
  designClosed,
  nextDesignStep,
  protocolVersionOf,
} from '../kernel/design-ledger.js'
import {
  activeAssuranceProviderInvocations,
  latestAssuranceResults,
} from '../kernel/assurance-retry.js'
import type {
  AssuranceProviderEligibilityV1,
  ControlPlaneKernel,
  DesignDecisionDraft,
  GateInput,
  MissionAuthority,
  MissionId,
  MissionPhase,
  MissionSnapshot,
  PlannerChoiceDraft,
  RequiredEvidenceState,
  RoleAssignment,
  RoleName,
  RoleRunTrace,
  VerificationEvidenceState,
} from '../kernel/types.js'
import {
  ROLE_CONTRACT_SCHEMAS,
  validateContractOutput,
  validateRoleOutput,
  type ContractOutput,
  type DesignReviewOutput,
  type PlannerDesignOutput,
  type RoleContract,
  type RoleOutput,
} from './role-contracts.js'

/** Narrow Evidence operations used by the Runner; the filesystem implementation remains replaceable in tests. */
export interface RunnerEvidenceStore {
  publish(input: PublishEvidenceInput): Promise<EvidenceRecord>
  read(record: EvidenceRecord): Promise<EvidenceJson>
  inspect(record: EvidenceRecord): Promise<{ readonly state: 'valid' | 'missing' | 'corrupt' }>
}

/** One role assignment sent to a Harness-specific executor Adapter. */
export interface RoleExecutionRequest {
  readonly missionId: MissionId
  readonly attempt: number
  readonly role: RoleName
  /** Design Protocol work, when the Role is not doing its ordinary phase work. */
  readonly assignment?: RoleAssignment
  readonly repository: MissionSnapshot['repository']
  readonly prompt: string
  readonly persona: string
  readonly toolAccess: 'read_only' | 'workspace_write'
  readonly outputSchema: Readonly<Record<string, unknown>>
  readonly signal: AbortSignal
}

/** Normalized terminal result returned by a role executor. */
export interface RoleExecutionResult {
  readonly stopReason: string
  readonly structured?: unknown
  readonly diagnostic?: string
  readonly workspacePolicyViolations?: readonly string[]
}

/** Published one-shot child owned by the Mission Runner until quiescent disposal. */
export interface RoleExecutionHandle {
  readonly trace: RoleRunTrace
  readonly result: Promise<RoleExecutionResult>
  dispose(): Promise<void>
}

/** Replaceable Harness subagent execution port. */
export interface RoleExecutor {
  start(request: RoleExecutionRequest): Promise<RoleExecutionHandle>
}

/** Host-observed implementation facts; Developer prose is never authoritative for these fields. */
export interface ImplementationCapture {
  readonly payload: unknown
  readonly subject: AssuranceExecutionSubjectV1
  readonly implementationSecretCount: number
  readonly workspacePolicyViolations: readonly string[]
}

/** Host-executed verification facts; Tester only interprets this record. */
export interface VerificationCapture {
  readonly payload: unknown
  readonly outcomes: readonly VerificationEvidenceState[]
}

/** Process-local capabilities retained for one launched Mission. */
export interface MissionExecutionHost {
  readonly evidenceStore: RunnerEvidenceStore
  readonly roleExecutor: RoleExecutor
  captureImplementation(snapshot: MissionSnapshot, signal: AbortSignal): Promise<ImplementationCapture>
  runVerifications(snapshot: MissionSnapshot, signal: AbortSignal): Promise<VerificationCapture>
  runAssuranceProviders?(
    snapshot: MissionSnapshot,
    authority: MissionAuthority,
    signal: AbortSignal,
  ): Promise<MissionSnapshot>
}

/** Construction dependencies for the plugin-owned Mission execution runtime. */
export interface MissionRunnerOptions {
  readonly kernel: ControlPlaneKernel
  readonly store: MissionStore
  readonly authorityFor: (snapshot: MissionSnapshot) => MissionAuthority
  readonly shouldRecoverMission?: (snapshot: MissionSnapshot) => boolean
  readonly observeWorkspaceForRecovery?: (
    snapshot: MissionSnapshot,
  ) => Promise<{ readonly workspaceFingerprint: string }>
  readonly nextRoleRunId?: () => string
  readonly onError?: (error: unknown) => void
}

/** Result of the deterministic startup recovery sweep. */
export interface RestartRecoveryResult {
  readonly blockedMissionIds: readonly MissionId[]
}

/** Process-local handle; Mission state remains in the Kernel, not this object. */
export interface MissionRunHandle {
  readonly settled: Promise<void>
  abort(reason?: unknown): void
}

interface RunningMission {
  readonly controller: AbortController
  readonly handle: MissionRunHandle
}

interface RoleStepResult {
  readonly snapshot: MissionSnapshot
  readonly output?: ContractOutput
  readonly record?: EvidenceRecord
  readonly paused: boolean
}

const ROLE_PERSONAS: Readonly<Record<RoleName, string>> = {
  planner: 'You are the Planner. Produce an incremental, testable plan. Host verification owns every configured command; do not assign those commands to a Role. Report facts only; you cannot approve the Mission.',
  developer: 'You are the Developer. Implement only the accepted Plan. Host verification runs automatically after you return implemented; do not request shell access to run verification. Do not commit, switch branches, or rewrite Git history.',
  tester: 'You are the Tester. Interpret only host-captured verification Evidence. Do not execute commands or claim approval.',
  reviewer: 'You are the Reviewer. Identify blocking and non-blocking findings from Evidence. You cannot approve the Mission.',
}

const ROLE_EXECUTION_CONTRACTS: Readonly<Record<RoleName, readonly string[]>> = {
  planner: [
    'Plan repository work only. Treat configured test, typecheck, build, lint, audit, and pack commands as Host verification acceptance signals, never as Planner or Developer actions.',
    'For a validation-only Mission, plan inspection and a no-change Developer handoff; do not require repository mutation merely to reach verification.',
  ],
  developer: [
    'Use only the supplied workspace tools to implement the accepted Plan. The Host owns command execution and will run the frozen verification profile after outcome implemented.',
    'Do not return needs_input merely because shell, test, typecheck, build, lint, audit, or pack commands are unavailable to this Role.',
    'If inspection proves no repository change is required, return implemented with an empty changedAreas array and explain the no-change result in summary or notes.',
  ],
  tester: [
    'Assess only the Host-published verification Evidence. Never request tools to rerun a command.',
    'Assurance evaluation, independent review, the Quality Gate, final-report, and terminal Mission state occur after this Role. Never report their current absence as a finding or needs_input condition.',
  ],
  reviewer: [
    'Review only the published Mission Evidence and report findings. The deterministic Gate owns approval.',
    'Use assuranceContext for Kernel-owned Provider selection, exact version, Assessment, and Result facts; do not require those facts to be repeated in verification command output.',
    'When published Mission Evidence identifies explicit target paths, assess every named target and summarize per-target coverage.',
    'The Quality Gate, final-report, and terminal Mission state occur after this Role. Never report their current absence as a finding or needs_input condition.',
    'Do not repeat a Tester finding that concerns Evidence explicitly deferred beyond the Tester evidence boundary.',
  ],
}

const ROLE_PHASE_CONTEXT = {
  planner: {
    stage: 'planning',
    deferredSystemEvidence: ['implementation', 'verification', 'test-report', 'assurance-assessment', 'assurance-result', 'review-report', 'quality-gate', 'final-report', 'terminal-mission-state'],
  },
  developer: {
    stage: 'implementation',
    deferredSystemEvidence: ['implementation', 'verification', 'test-report', 'assurance-assessment', 'assurance-result', 'review-report', 'quality-gate', 'final-report', 'terminal-mission-state'],
  },
  tester: {
    stage: 'verification-assessment',
    deferredSystemEvidence: ['assurance-assessment', 'assurance-result', 'review-report', 'quality-gate', 'final-report', 'terminal-mission-state'],
  },
  reviewer: {
    stage: 'independent-review',
    deferredSystemEvidence: ['quality-gate', 'final-report', 'terminal-mission-state'],
  },
} as const satisfies Readonly<Record<RoleName, {
  readonly stage: string
  readonly deferredSystemEvidence: readonly string[]
}>>

const DESIGN_PERSONAS: Readonly<Record<RoleAssignment, string>> = {
  design: 'You are the Planner in the design pass. Surface every choice the user must make before planning. You cannot answer those choices yourself and you do not plan steps yet.',
  'design-completeness': 'You are an independent design reviewer. You did not write this design. Challenge it for user choices that are still undecided. You cannot approve the Mission or answer any decision.',
}

const DESIGN_DECISION_FORMAT = 'Each User Decision has a lowercase subjectKey, a category, a question, 2-6 options with optionId A-F, one recommendedOptionId, and a recommendationRationale.'

const DESIGN_EXECUTION_CONTRACTS: Readonly<Record<RoleAssignment, readonly string[]>> = {
  design: [
    'Design pass only: inspect the repository read-only. Do not plan steps and do not modify files.',
    'Ask a User Decision for every open scope, behavior, interface, compatibility, security, or governance choice that a reasonable user could answer differently and that changes the result, including any change outside the stated objective or constraints.',
    DESIGN_DECISION_FORMAT,
    'Ask every question that is ready now in this one round. Never repeat a question already in designLedger; answered decisions are binding.',
    'Record reversible implementation details as plannerChoices and repository facts as observations. Never ask the user about a fact you can observe.',
    'Return design_ready with an empty decisions array when nothing is open. When designLedger.revisitRequested is true, the user declined Design Closure: re-examine the design and ask the follow-up decisions that remain open.',
  ],
  'design-completeness': [
    'Independent design-completeness challenge: using the objective, constraints, repository, designLedger, and the Planner design Evidence, find any consequential user choice that is still undecided.',
    `Return needs_decision with only the missing User Decisions, or complete with an empty decisions array. ${DESIGN_DECISION_FORMAT}`,
    'Never re-ask a topic already in designLedger. Do not plan, modify files, or answer decisions.',
    'Planning, implementation, verification, and the Quality Gate happen later. Never report their current absence.',
  ],
}

const DESIGN_BINDING_CONTRACT = 'designContract lists the binding user answers for this Mission. Never contradict them; if the work needs a different answer, stop and ask instead of deviating.'
const PLANNER_DECISION_CONTRACT = 'If planning reveals a consequential scope, behavior, interface, compatibility, security, or governance choice that designContract does not answer, return needs_decision with structured decisions instead of choosing for the user.'

const DESIGN_DEFERRED_EVIDENCE = ['plan', 'implementation', 'verification', 'test-report', 'assurance-assessment', 'assurance-result', 'review-report', 'quality-gate', 'final-report', 'terminal-mission-state']
const MAX_DESIGN_STEPS = 6

const VERIFICATION_CATEGORIES = ['functional', 'negative', 'regression', 'security'] as const
const CANCELLATION_QUIESCENCE = Symbol('dsh-control-plane-cancellation-quiescence')

function latestRecord(snapshot: MissionSnapshot, kind: string): EvidenceRecord | undefined {
  return latestRecordForAttempt(snapshot, snapshot.attempt, kind)
}

function latestRecordForAttempt(
  snapshot: MissionSnapshot,
  attempt: number,
  kind: string,
): EvidenceRecord | undefined {
  return [...snapshot.evidence.records]
    .reverse()
    .find(record => record.attempt === attempt && record.kind === kind)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function boundedDiagnostic(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.byteLength <= 4_096) return value
  let end = 4_096
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeVerificationOutcomes(value: readonly VerificationEvidenceState[]): readonly VerificationEvidenceState[] {
  const byCategory = new Map(value.map(item => [item.category, item]))
  if (byCategory.size !== VERIFICATION_CATEGORIES.length || value.length !== VERIFICATION_CATEGORIES.length) {
    throw new Error('Verification Capture must contain each required category exactly once')
  }
  return VERIFICATION_CATEGORIES.map((category) => {
    const item = byCategory.get(category)
    if (item === undefined) throw new Error(`Verification Capture omitted ${category}`)
    return { category, outcome: item.outcome }
  })
}

function reportKind(contract: RoleContract, role: RoleName, output: ContractOutput): string {
  if (contract === 'design-review') return 'design-review'
  if (contract === 'planner-design' || output.outcome === 'needs_decision') return 'design-round'
  if (role === 'planner') return output.outcome === 'planned' ? 'plan' : 'planner-report'
  if (role === 'developer') return 'developer-report'
  if (role === 'tester') return output.outcome === 'assessed' ? 'test-report' : 'tester-report'
  return output.outcome === 'reviewed' ? 'review-report' : 'reviewer-report'
}

function needsInput(output: ContractOutput): output is RoleOutput & { readonly outcome: 'needs_input'; readonly question: string } {
  return output.outcome === 'needs_input'
}

/** Pick the output contract for a Role from its Design Protocol assignment and Protocol Version. */
function roleContract(snapshot: MissionSnapshot, role: RoleName, assignment?: RoleAssignment): RoleContract {
  if (assignment === 'design') return 'planner-design'
  if (assignment === 'design-completeness') return 'design-review'
  return role === 'planner' && protocolVersionOf(snapshot) === 2 ? 'planner-v2' : role
}

/** The Ledger a design Role reads: every question, its recommendation, and the user's answer if any. */
function designLedgerView(snapshot: MissionSnapshot) {
  const ledger = snapshot.designLedger
  if (ledger === undefined) return undefined
  const answers = new Map(ledger.resolutions.map(resolution => [resolution.decisionId, resolution.optionId]))
  const last = ledger.rounds.at(-1)
  return {
    schemaVersion: 1,
    revisitRequested: last?.source === 'closure' && answers.get(last.decisionIds[0] ?? '') === DESIGN_CLOSURE_REVISIT,
    decisions: ledger.decisions.map(decision => ({
      decisionId: decision.decisionId,
      kind: decision.kind,
      subjectKey: decision.subjectKey,
      category: decision.category,
      question: decision.question,
      options: decision.options,
      recommendedOptionId: decision.recommendedOptionId,
      recommendationRationale: decision.recommendationRationale,
      ...answers.has(decision.decisionId) ? { answerOptionId: answers.get(decision.decisionId) } : {},
    })),
    plannerChoices: ledger.plannerChoices.map(choice => ({
      subjectKey: choice.subjectKey,
      choice: choice.choice,
      rationale: choice.rationale,
    })),
    rounds: ledger.rounds.map(round => ({
      round: round.round,
      attempt: round.attempt,
      source: round.source,
      phase: round.phase,
      decisionIds: round.decisionIds,
    })),
  }
}

/** Answered User Decisions that bind every later v2 Role (ADR 0013). */
function designContract(snapshot: MissionSnapshot) {
  const ledger = snapshot.designLedger
  if (protocolVersionOf(snapshot) !== 2 || ledger === undefined) return undefined
  const answers = new Map(ledger.resolutions.map(resolution => [resolution.decisionId, resolution.optionId]))
  return {
    resolvedDecisions: ledger.decisions.flatMap((decision) => {
      const optionId = answers.get(decision.decisionId)
      const option = decision.options.find(item => item.optionId === optionId)
      if (decision.kind !== 'user_decision' || option === undefined) return []
      return [{
        decisionId: decision.decisionId,
        subjectKey: decision.subjectKey,
        question: decision.question,
        answer: { optionId: option.optionId, label: option.label },
      }]
    }),
    plannerChoices: ledger.plannerChoices.map(choice => ({
      subjectKey: choice.subjectKey,
      choice: choice.choice,
      rationale: choice.rationale,
    })),
  }
}

function hasSelectedAssuranceProviders(snapshot: MissionSnapshot): boolean {
  return (snapshot.assuranceProviderSelections
    ?.find(selection => selection.attempt === snapshot.attempt)
    ?.providers.length ?? 0) > 0
}

function needsFinalReport(snapshot: MissionSnapshot): boolean {
  const reportCount = snapshot.evidence.records.filter(record => (
    record.attempt === snapshot.attempt && record.kind === 'final-report'
  )).length
  const gateDecisionCount = snapshot.gateHistory.filter(record => record.attempt === snapshot.attempt).length
  return reportCount <= gateDecisionCount
}

function currentAssuranceContext(snapshot: MissionSnapshot): {
  readonly schemaVersion: 1
  readonly providers: readonly {
    readonly descriptor: {
      readonly schemaVersion: 1
      readonly providerId: string
      readonly providerVersion: string
    }
    readonly activation: 'when-available' | 'required'
  }[]
  readonly assessments: NonNullable<MissionSnapshot['assuranceAssessments']>
  readonly results: NonNullable<MissionSnapshot['assuranceResults']>
} {
  const providers = snapshot.assuranceProviderSelections
    ?.find(selection => selection.attempt === snapshot.attempt)
    ?.providers.map(provider => ({
      descriptor: provider.descriptor,
      activation: provider.activation,
    })) ?? []
  return {
    schemaVersion: 1,
    providers,
    assessments: (snapshot.assuranceAssessments ?? [])
      .filter(assessment => assessment.attempt === snapshot.attempt),
    results: latestAssuranceResults(snapshot),
  }
}

/** Process-local execution owner over durable Kernel state; deliberately not a Harness Job. */
export class MissionRunner {
  private readonly running = new Map<string, RunningMission>()
  private readonly nextRoleRunId: () => string
  private disposed = false

  constructor(private readonly options: MissionRunnerOptions) {
    this.nextRoleRunId = options.nextRoleRunId ?? randomUUID
  }

  /** Launch or return the existing process-local owner for one Mission. */
  launch(missionId: MissionId | string, authority: MissionAuthority, host: MissionExecutionHost): MissionRunHandle {
    if (this.disposed) {
      return { settled: Promise.resolve(), abort: () => {} }
    }
    const key = String(missionId)
    const existing = this.running.get(key)
    if (existing !== undefined) return existing.handle

    const controller = new AbortController()
    const handle: MissionRunHandle = {
      settled: Promise.resolve(),
      abort: reason => controller.abort(reason),
    }
    const settled = Promise.resolve()
      .then(() => this.runSafely(missionId, authority, host, controller.signal))
      .finally(() => this.running.delete(key))
    const published: MissionRunHandle = { settled, abort: handle.abort }
    this.running.set(key, { controller, handle: published })
    return published
  }

  /** Abort one live execution owner and wait for its child/process cleanup. */
  async abort(missionId: MissionId | string, reason?: unknown): Promise<void> {
    const running = this.running.get(String(missionId))
    if (running === undefined) return
    running.controller.abort(reason)
    await running.handle.settled
  }

  /**
   * Stop the process-local child owner without consuming a durable revision.
   * The following Kernel Cancel command atomically seals any persisted live Role Run.
   */
  async quiesceForCancellation(missionId: MissionId | string): Promise<void> {
    const running = this.running.get(String(missionId))
    if (running === undefined) return
    running.controller.abort(CANCELLATION_QUIESCENCE)
    await running.handle.settled
  }

  /** Quiesce every process-local Mission owner. Durable recovery occurs on the next startup. */
  async dispose(): Promise<void> {
    this.disposed = true
    const active = [...this.running.values()]
    for (const item of active) item.controller.abort(new Error('Mission Runner disposed'))
    await Promise.allSettled(active.map(item => item.handle.settled))
  }

  /**
   * Convert every persisted active phase owned by this host into recoverable Blocked state.
   * Any interrupted Role Run is first sealed as aborted history. No work auto-resumes.
   */
  async recoverAfterRestart(): Promise<RestartRecoveryResult> {
    const blockedMissionIds: MissionId[] = []
    for (const listed of await this.options.store.listNonTerminal()) {
      if (this.options.shouldRecoverMission !== undefined && !this.options.shouldRecoverMission(listed)) {
        continue
      }
      let current = listed
      while (isMissionPhase(current.status)) {
        const authority = this.options.authorityFor(current)
        try {
          let workspaceFingerprint: string | undefined
          try {
            workspaceFingerprint = (await this.options.observeWorkspaceForRecovery?.(current))
              ?.workspaceFingerprint
          } catch (error) {
            this.options.onError?.(error)
          }
          await this.options.kernel.dispatch({
            kind: 'block',
            missionId: current.missionId,
            expectedRevision: current.revision,
            reason: { code: 'host_restarted' },
            ...workspaceFingerprint === undefined ? {} : { workspaceFingerprint },
          }, authority)
          blockedMissionIds.push(current.missionId)
          break
        } catch (error) {
          if (!(error instanceof MissionError) || error.code !== 'revision_conflict') throw error
          current = await this.options.kernel.snapshot(current.missionId, authority)
        }
      }
    }
    return { blockedMissionIds }
  }

  private async runSafely(
    missionId: MissionId | string,
    authority: MissionAuthority,
    host: MissionExecutionHost,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await this.runMission(missionId, authority, host, signal)
    } catch (error) {
      this.options.onError?.(error)
      if (signal.aborted) return
      try {
        const snapshot = await this.options.kernel.snapshot(missionId, authority)
        if (isMissionPhase(snapshot.status)) {
          await this.options.kernel.dispatch({
            kind: 'block',
            missionId: snapshot.missionId,
            expectedRevision: snapshot.revision,
            reason: {
              code: 'evidence_incomplete',
              detail: 'Mission Runner could not complete the current phase safely.',
            },
          }, authority)
        }
      } catch (blockingError) {
        this.options.onError?.(blockingError)
      }
    }
  }

  private async runMission(
    missionId: MissionId | string,
    authority: MissionAuthority,
    host: MissionExecutionHost,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return
    let snapshot = await this.options.kernel.snapshot(missionId, authority)
    if (signal.aborted) return
    if (snapshot.status === 'CREATED') snapshot = await this.advance(snapshot, authority, 'ANALYZING')
    if (signal.aborted) return

    if (snapshot.status === 'ANALYZING') {
      snapshot = await this.ensureAttemptContext(snapshot, authority, host.evidenceStore)
      if (signal.aborted) return
      if (protocolVersionOf(snapshot) === 2) {
        const design = await this.runDesignProtocol(snapshot, authority, host, signal)
        snapshot = design.snapshot
        if (design.paused || signal.aborted) return
      }
      snapshot = await this.advance(snapshot, authority, 'PLANNING')
      if (signal.aborted) return
    }

    if (snapshot.status === 'PLANNING') {
      // Rework enters the next attempt at PLANNING; the Gate still requires that attempt's context.
      snapshot = await this.ensureAttemptContext(snapshot, authority, host.evidenceStore)
      if (signal.aborted) return
      if (protocolVersionOf(snapshot) === 2) {
        const design = await this.runDesignProtocol(snapshot, authority, host, signal)
        snapshot = design.snapshot
        if (design.paused || signal.aborted) return
      }
      if (latestRecord(snapshot, 'plan') === undefined) {
        const planner = await this.executeRole(snapshot, authority, host, 'planner', signal)
        snapshot = planner.snapshot
        if (planner.paused || signal.aborted) return
        const output = planner.output
        if (output?.outcome === 'needs_decision' && planner.record !== undefined) {
          // Not yet implementing, so a late question opens a new round in this Attempt (ADR 0019).
          await this.recordDesignRound(
            snapshot,
            authority,
            'planner',
            planner.record,
            output.decisions,
            'plannerChoices' in output ? output.plannerChoices : [],
          )
          return
        }
      }
      if (signal.aborted) return
      snapshot = await this.advance(snapshot, authority, 'IMPLEMENTING')
      if (signal.aborted) return
    }

    if (snapshot.status === 'IMPLEMENTING') {
      if (latestRecord(snapshot, 'implementation') === undefined) {
        const priorDeveloper = await this.readRoleOutput(snapshot, host.evidenceStore, 'developer-report', 'developer')
        if (priorDeveloper?.outcome !== 'implemented') {
          const developer = await this.executeRole(snapshot, authority, host, 'developer', signal)
          snapshot = developer.snapshot
          if (developer.paused || signal.aborted) return
        }
        if (signal.aborted) return
        const capture = await host.captureImplementation(snapshot, signal)
        if (signal.aborted) return
        if (!Number.isSafeInteger(capture.implementationSecretCount) || capture.implementationSecretCount < 0) {
          throw new Error('Implementation Capture secret count is invalid')
        }
        const publishedImplementation = await this.publishEvidence(
          snapshot,
          authority,
          host.evidenceStore,
          'implementation',
          {
          schemaVersion: 1,
          capture: capture.payload,
          gateFacts: {
            implementationSecretCount: capture.implementationSecretCount,
            workspacePolicyViolations: [...capture.workspacePolicyViolations],
          },
          },
        )
        snapshot = publishedImplementation.snapshot
        if (capture.workspacePolicyViolations.length > 0) {
          await this.block(snapshot, authority, 'policy_violation', capture.workspacePolicyViolations.join(', '))
          return
        }
        if (hasSelectedAssuranceProviders(snapshot)) {
          if (signal.aborted) return
          const frozen = await this.options.kernel.dispatch({
            kind: 'freeze_assurance_subject',
            missionId: snapshot.missionId,
            expectedRevision: snapshot.revision,
            subject: capture.subject,
            implementationEvidenceRecordId: publishedImplementation.record.recordId,
          }, authority)
          snapshot = await this.options.kernel.snapshot(frozen.missionId, authority)
          if (signal.aborted) return
          if (host.runAssuranceProviders === undefined) {
            throw new Error('Mission host omitted Assurance Provider execution')
          }
          snapshot = await host.runAssuranceProviders(snapshot, authority, signal)
          if (signal.aborted) return
        }
      }
      const pendingProviderInvocation = (snapshot.assuranceProviderInvocations ?? []).some(record => (
        record.attempt === snapshot.attempt
        && (record.state === 'prepared' || record.state === 'begun')
      ))
      if (pendingProviderInvocation) {
        if (signal.aborted) return
        if (host.runAssuranceProviders === undefined) {
          throw new Error('Mission host omitted Assurance Provider execution')
        }
        snapshot = await host.runAssuranceProviders(snapshot, authority, signal)
        if (signal.aborted) return
      }
      snapshot = await this.advance(snapshot, authority, 'VERIFYING')
      if (signal.aborted) return
    }

    if (snapshot.status === 'VERIFYING') {
      if (latestRecord(snapshot, 'verification') === undefined) {
        if (signal.aborted) return
        const verification = await host.runVerifications(snapshot, signal)
        if (signal.aborted) return
        const outcomes = normalizeVerificationOutcomes(verification.outcomes)
        snapshot = (await this.publishEvidence(snapshot, authority, host.evidenceStore, 'verification', {
          schemaVersion: 1,
          capture: verification.payload,
          outcomes,
        })).snapshot
      }
      if (signal.aborted) return
      const priorTester = await this.readRoleOutput(snapshot, host.evidenceStore, 'test-report', 'tester')
      if (priorTester?.outcome !== 'assessed') {
        const tester = await this.executeRole(snapshot, authority, host, 'tester', signal)
        snapshot = tester.snapshot
        if (tester.paused || signal.aborted) return
      }
      if (signal.aborted) return
      snapshot = await this.advance(snapshot, authority, 'REVIEWING')
      if (signal.aborted) return
    }

    if (snapshot.status === 'REVIEWING') {
      let evaluatedFreshAssurance = false
      const pendingProviderInvocation = activeAssuranceProviderInvocations(snapshot).some(record => (
        record.state === 'prepared' || record.state === 'begun'
      ))
      if (pendingProviderInvocation) {
        if (signal.aborted) return
        if (host.runAssuranceProviders === undefined) {
          throw new Error('Mission host omitted Assurance Provider execution')
        }
        snapshot = await host.runAssuranceProviders(snapshot, authority, signal)
        if (signal.aborted) return
      }
      if (
        hasSelectedAssuranceProviders(snapshot)
        && activeAssuranceProviderInvocations(snapshot).some(invocation => (
          !(snapshot.assuranceAssessments ?? []).some(assessment => (
            assessment.attempt === snapshot.attempt
            && assessment.invocationId === invocation.invocationId
          ))
        ))
      ) {
        if (signal.aborted) return
        const evaluated = await this.options.kernel.dispatch({
          kind: 'evaluate_assurance_provider_invocations',
          missionId: snapshot.missionId,
          expectedRevision: snapshot.revision,
          eligibilities: await this.assuranceEligibilities(snapshot, host.evidenceStore),
        }, authority)
        snapshot = await this.options.kernel.snapshot(evaluated.missionId, authority)
        evaluatedFreshAssurance = true
      }
      if (signal.aborted) return
      const priorReviewerRecord = latestRecord(snapshot, 'review-report')
      const latestAssuranceAt = (snapshot.assuranceAssessments ?? [])
        .filter(assessment => assessment.attempt === snapshot.attempt)
        .map(assessment => Date.parse(assessment.assessedAt))
        .filter(Number.isFinite)
        .reduce((max, current) => Math.max(max, current), -Infinity)
      const reviewerStaleAfterAssurance = evaluatedFreshAssurance || (
        priorReviewerRecord !== undefined
        && Number.isFinite(latestAssuranceAt)
        && Date.parse(priorReviewerRecord.createdAt) < latestAssuranceAt
      )
      const priorReviewer = reviewerStaleAfterAssurance
        ? undefined
        : await this.readRoleOutput(snapshot, host.evidenceStore, 'review-report', 'reviewer')
      if (priorReviewer?.outcome !== 'reviewed') {
        const reviewer = await this.executeRole(snapshot, authority, host, 'reviewer', signal)
        snapshot = reviewer.snapshot
        if (reviewer.paused || signal.aborted) return
      }
      if (signal.aborted) return
      if (needsFinalReport(snapshot)) {
        const preliminaryInput = await this.buildGateInput(snapshot, host.evidenceStore, false)
        const preliminaryDecision = evaluateGate(preliminaryInput)
        const currentResults = latestAssuranceResults(snapshot)
        const currentAssessmentIds = new Set(currentResults.flatMap(result => result.assessmentIds))
        snapshot = (await this.publishEvidence(snapshot, authority, host.evidenceStore, 'final-report', {
          schemaVersion: 1,
          missionId: snapshot.missionId,
          attempt: snapshot.attempt,
          decision: preliminaryDecision,
          assuranceAssessments: (snapshot.assuranceAssessments ?? [])
            .filter(assessment => currentAssessmentIds.has(assessment.assessmentId)),
          assuranceResults: currentResults,
          evidenceRecordIds: snapshot.evidence.records
            .filter(record => record.attempt === snapshot.attempt)
            .map(record => record.recordId),
        }, {
          viewOrdinal: snapshot.gateHistory.filter(record => record.attempt === snapshot.attempt).length + 1,
        })).snapshot
      }
      if (signal.aborted) return
      const input = await this.buildGateInput(snapshot, host.evidenceStore, true)
      if (signal.aborted) return
      await this.options.kernel.dispatch({
        kind: 'decide_gate',
        missionId: snapshot.missionId,
        expectedRevision: snapshot.revision,
        input,
      }, authority)
    }
  }

  private async executeRole(
    initial: MissionSnapshot,
    authority: MissionAuthority,
    host: MissionExecutionHost,
    role: RoleName,
    signal: AbortSignal,
    assignment?: RoleAssignment,
  ): Promise<RoleStepResult> {
    const runId = this.nextRoleRunId()
    const contract = roleContract(initial, role, assignment)
    const prepared = await this.options.kernel.dispatch({
      kind: 'prepare_role_run',
      missionId: initial.missionId,
      expectedRevision: initial.revision,
      runId,
      role,
      ...assignment === undefined ? {} : { assignment },
    }, authority)
    let snapshot = await this.options.kernel.snapshot(prepared.missionId, authority)
    let handle: RoleExecutionHandle | undefined
    try {
      handle = await host.roleExecutor.start({
        missionId: snapshot.missionId,
        attempt: snapshot.attempt,
        role,
        ...assignment === undefined ? {} : { assignment },
        repository: snapshot.repository,
        prompt: await this.rolePrompt(snapshot, role, host.evidenceStore, assignment),
        persona: assignment === undefined ? ROLE_PERSONAS[role] : DESIGN_PERSONAS[assignment],
        toolAccess: role === 'developer' ? 'workspace_write' : 'read_only',
        outputSchema: ROLE_CONTRACT_SCHEMAS[contract],
        signal,
      })
      const published = await this.options.kernel.dispatch({
        kind: 'publish_role_run',
        missionId: snapshot.missionId,
        expectedRevision: snapshot.revision,
        runId,
        trace: handle.trace,
      }, authority)
      snapshot = await this.options.kernel.snapshot(published.missionId, authority)
      const result = await handle.result
      if (signal.aborted) {
        if (signal.reason !== CANCELLATION_QUIESCENCE) {
          await this.trySettleAbortedRole(snapshot, authority, runId)
        }
        return { snapshot: await this.options.kernel.snapshot(snapshot.missionId, authority), paused: true }
      }
      if (result.stopReason !== 'completed' || result.structured === undefined) {
        snapshot = await this.settleFailedRole(snapshot, authority, runId, result.stopReason, result.diagnostic)
        snapshot = await this.block(snapshot, authority, 'provider_failure', `Role ${role} ended with ${result.stopReason}`)
        return { snapshot, paused: true }
      }

      if ((result.workspacePolicyViolations?.length ?? 0) > 0) {
        const violationDetail = result.workspacePolicyViolations!.join(', ')
        snapshot = await this.settleFailedRole(snapshot, authority, runId, 'policy-violation', violationDetail)
        snapshot = await this.block(snapshot, authority, 'policy_violation', violationDetail)
        return { snapshot, paused: true }
      }

      let output: ContractOutput
      try {
        output = validateContractOutput(contract, result.structured)
      } catch (error) {
        snapshot = await this.settleFailedRole(snapshot, authority, runId, 'invalid-structured-output', errorMessage(error))
        snapshot = await this.block(snapshot, authority, 'evidence_incomplete', `Role ${role} returned invalid structured output`)
        return { snapshot, paused: true }
      }
      const publishedEvidence = await this.publishEvidence(
        snapshot,
        authority,
        host.evidenceStore,
        reportKind(contract, role, output),
        output,
      )
      snapshot = publishedEvidence.snapshot
      const settled = await this.options.kernel.dispatch({
        kind: 'settle_role_run',
        missionId: snapshot.missionId,
        expectedRevision: snapshot.revision,
        runId,
        outcome: 'completed',
        evidenceRecordIds: [publishedEvidence.record.recordId],
        stopReason: result.stopReason,
      }, authority)
      snapshot = await this.options.kernel.snapshot(settled.missionId, authority)

      if (needsInput(output)) {
        snapshot = await this.block(snapshot, authority, 'needs_input', output.question)
        return { snapshot, output, paused: true }
      }
      return { snapshot, output, record: publishedEvidence.record, paused: false }
    } catch (error) {
      if (signal.aborted) {
        if (signal.reason !== CANCELLATION_QUIESCENCE) {
          await this.trySettleAbortedRole(snapshot, authority, runId)
        }
        return { snapshot: await this.options.kernel.snapshot(snapshot.missionId, authority), paused: true }
      }
      snapshot = await this.settleFailedRole(snapshot, authority, runId, 'executor-error', errorMessage(error))
      snapshot = await this.block(snapshot, authority, 'provider_failure', `Role ${role} could not be executed`)
      return { snapshot, paused: true }
    } finally {
      if (handle !== undefined) {
        try {
          await handle.dispose()
        } catch (error) {
          this.options.onError?.(error)
        }
      }
    }
  }

  /**
   * Drive the v2 Design Protocol until the design is closed or the Mission waits for the user.
   * Questions, reviews and closure are Kernel records; this loop only runs Roles and reports them.
   */
  private async runDesignProtocol(
    initial: MissionSnapshot,
    authority: MissionAuthority,
    host: MissionExecutionHost,
    signal: AbortSignal,
  ): Promise<RoleStepResult> {
    let snapshot = initial
    for (let step = 0; step < MAX_DESIGN_STEPS; step += 1) {
      const next = nextDesignStep(snapshot)
      if (next === 'closed') {
        return { snapshot: await this.ensureAttemptDesignClosure(snapshot, authority, host.evidenceStore), paused: false }
      }
      if (next === 'planner_design') {
        const planner = await this.executeRole(snapshot, authority, host, 'planner', signal, 'design')
        if (planner.paused || planner.record === undefined) return { ...planner, paused: true }
        const output = planner.output as PlannerDesignOutput
        snapshot = await this.recordDesignRound(
          planner.snapshot,
          authority,
          'planner',
          planner.record,
          output.decisions,
          output.plannerChoices,
        )
      } else {
        const reviewer = await this.executeRole(snapshot, authority, host, 'reviewer', signal, 'design-completeness')
        if (reviewer.paused || reviewer.record === undefined) return { ...reviewer, paused: true }
        const output = reviewer.output as DesignReviewOutput
        snapshot = output.outcome === 'needs_decision'
          ? await this.recordDesignRound(reviewer.snapshot, authority, 'design-reviewer', reviewer.record, output.decisions, [])
          : await this.closeDesign(reviewer.snapshot, authority, reviewer.record)
      }
      if (snapshot.status === 'BLOCKED') return { snapshot, paused: true }
    }
    throw new Error('Design Protocol did not settle within its step bound')
  }

  private async recordDesignRound(
    snapshot: MissionSnapshot,
    authority: MissionAuthority,
    source: 'planner' | 'design-reviewer',
    record: EvidenceRecord,
    decisions: readonly DesignDecisionDraft[],
    plannerChoices: readonly PlannerChoiceDraft[],
  ): Promise<MissionSnapshot> {
    const workspaceFingerprint = await this.observeWorkspace(snapshot)
    const receipt = await this.options.kernel.dispatch({
      kind: 'record_design_round',
      missionId: snapshot.missionId,
      expectedRevision: snapshot.revision,
      source,
      evidenceRecordId: record.recordId,
      decisions,
      plannerChoices,
      ...workspaceFingerprint === undefined ? {} : { workspaceFingerprint },
    }, authority)
    return this.options.kernel.snapshot(receipt.missionId, authority)
  }

  private async closeDesign(
    snapshot: MissionSnapshot,
    authority: MissionAuthority,
    review: EvidenceRecord,
  ): Promise<MissionSnapshot> {
    const workspaceFingerprint = await this.observeWorkspace(snapshot)
    const receipt = await this.options.kernel.dispatch({
      kind: 'close_design',
      missionId: snapshot.missionId,
      expectedRevision: snapshot.revision,
      reviewEvidenceRecordId: review.recordId,
      ...workspaceFingerprint === undefined ? {} : { workspaceFingerprint },
    }, authority)
    return this.options.kernel.snapshot(receipt.missionId, authority)
  }

  /** A decision wait may last long; its Workspace Fingerprint lets `decide` detect changes (ADR 0018). */
  private async observeWorkspace(snapshot: MissionSnapshot): Promise<string | undefined> {
    return (await this.options.observeWorkspaceForRecovery?.(snapshot))?.workspaceFingerprint
  }

  /** Publish the closed Ledger as canonical Evidence once per Attempt and closure (ADR 0020). */
  private async ensureAttemptDesignClosure(
    snapshot: MissionSnapshot,
    authority: MissionAuthority,
    store: RunnerEvidenceStore,
  ): Promise<MissionSnapshot> {
    const ledger = snapshot.designLedger
    const closure = ledger?.closures.at(-1)
    if (ledger === undefined || closure === undefined || !designClosed(ledger)) {
      throw new Error('Design Closure Evidence requires a closed Design Ledger')
    }
    const existing = latestRecord(snapshot, 'design-closure')
    if (existing !== undefined) {
      try {
        const payload = await store.read(existing)
        if (isRecord(payload) && payload.throughRound === closure.throughRound) return snapshot
      } catch {
        // An unreadable closure record is replaced by a fresh one for this Attempt.
      }
    }
    return (await this.publishEvidence(snapshot, authority, store, 'design-closure', {
      schemaVersion: 1,
      missionId: snapshot.missionId,
      attempt: snapshot.attempt,
      protocolVersion: 2,
      throughRound: closure.throughRound,
      closure,
      ledger,
    })).snapshot
  }

  private async publishEvidence(
    snapshot: MissionSnapshot,
    authority: MissionAuthority,
    store: RunnerEvidenceStore,
    kind: string,
    payload: unknown,
    options: { readonly viewOrdinal?: number } = {},
  ): Promise<{ readonly snapshot: MissionSnapshot; readonly record: EvidenceRecord }> {
    const record = await store.publish({
      missionId: snapshot.missionId,
      attempt: snapshot.attempt,
      kind,
      schemaVersion: 1,
      payload,
      ...options.viewOrdinal === undefined ? {} : { viewOrdinal: options.viewOrdinal },
    })
    const indexed = await this.options.kernel.dispatch({
      kind: 'record_evidence',
      missionId: snapshot.missionId,
      expectedRevision: snapshot.revision,
      record,
    }, authority)
    return {
      snapshot: await this.options.kernel.snapshot(indexed.missionId, authority),
      record,
    }
  }

  private async advance(
    snapshot: MissionSnapshot,
    authority: MissionAuthority,
    to: MissionPhase,
  ): Promise<MissionSnapshot> {
    const receipt = await this.options.kernel.dispatch({
      kind: 'advance',
      missionId: snapshot.missionId,
      expectedRevision: snapshot.revision,
      to,
    }, authority)
    return this.options.kernel.snapshot(receipt.missionId, authority)
  }

  private async block(
    snapshot: MissionSnapshot,
    authority: MissionAuthority,
    code: 'needs_input' | 'provider_failure' | 'evidence_incomplete' | 'policy_violation',
    detail?: string,
  ): Promise<MissionSnapshot> {
    const receipt = await this.options.kernel.dispatch({
      kind: 'block',
      missionId: snapshot.missionId,
      expectedRevision: snapshot.revision,
      reason: { code, ...detail === undefined ? {} : { detail } },
    }, authority)
    return this.options.kernel.snapshot(receipt.missionId, authority)
  }

  private async settleFailedRole(
    snapshot: MissionSnapshot,
    authority: MissionAuthority,
    runId: string,
    stopReason: string,
    diagnostic?: string,
  ): Promise<MissionSnapshot> {
    const safeDiagnostic = boundedDiagnostic(diagnostic)
    const receipt = await this.options.kernel.dispatch({
      kind: 'settle_role_run',
      missionId: snapshot.missionId,
      expectedRevision: snapshot.revision,
      runId,
      outcome: 'failed',
      evidenceRecordIds: [],
      stopReason,
      ...safeDiagnostic === undefined ? {} : { diagnostic: safeDiagnostic },
    }, authority)
    return this.options.kernel.snapshot(receipt.missionId, authority)
  }

  private async trySettleAbortedRole(
    snapshot: MissionSnapshot,
    authority: MissionAuthority,
    runId: string,
  ): Promise<void> {
    try {
      await this.options.kernel.dispatch({
        kind: 'settle_role_run',
        missionId: snapshot.missionId,
        expectedRevision: snapshot.revision,
        runId,
        outcome: 'aborted',
        evidenceRecordIds: [],
        stopReason: 'aborted',
      }, authority)
    } catch (error) {
      this.options.onError?.(error)
    }
  }

  private async ensureAttemptContext(
    snapshot: MissionSnapshot,
    authority: MissionAuthority,
    store: RunnerEvidenceStore,
  ): Promise<MissionSnapshot> {
    if (latestRecord(snapshot, 'context') !== undefined) return snapshot
    return (await this.publishEvidence(snapshot, authority, store, 'context', {
      schemaVersion: 1,
      missionId: snapshot.missionId,
      attempt: snapshot.attempt,
      repository: snapshot.repository,
      intent: {
        objective: snapshot.objective,
        ...snapshot.context === undefined ? {} : { context: snapshot.context },
        acceptanceCriteria: snapshot.acceptanceCriteria,
        constraints: snapshot.constraints,
      },
      inputRecords: snapshot.inputRecords,
      effectivePolicyDigest: snapshot.effectivePolicyDigest,
    })).snapshot
  }

  private async rolePrompt(
    snapshot: MissionSnapshot,
    role: RoleName,
    store: RunnerEvidenceStore,
    assignment?: RoleAssignment,
  ): Promise<string> {
    const evidence: Record<string, unknown> = {}
    if (assignment !== undefined) {
      for (const kind of assignment === 'design' ? ['context'] : ['context', 'design-round']) {
        const record = latestRecord(snapshot, kind)
        if (record !== undefined) evidence[kind] = await store.read(record)
      }
      return JSON.stringify({
        mission: {
          missionId: snapshot.missionId,
          attempt: snapshot.attempt,
          objective: snapshot.objective,
          acceptanceCriteria: snapshot.acceptanceCriteria,
          constraints: snapshot.constraints,
          latestInput: snapshot.inputRecords.at(-1),
        },
        assignment,
        executionContract: DESIGN_EXECUTION_CONTRACTS[assignment],
        phaseContext: { schemaVersion: 1, stage: assignment, deferredSystemEvidence: DESIGN_DEFERRED_EVIDENCE },
        designLedger: designLedgerView(snapshot),
        evidence,
      })
    }
    const binding = designContract(snapshot)
    const executionContract = binding === undefined
      ? ROLE_EXECUTION_CONTRACTS[role]
      : [
          ...ROLE_EXECUTION_CONTRACTS[role],
          DESIGN_BINDING_CONTRACT,
          ...role === 'planner' ? [PLANNER_DECISION_CONTRACT] : [],
        ]
    const relevantKinds: Readonly<Record<RoleName, readonly string[]>> = {
      planner: ['context'],
      developer: ['context', 'plan'],
      tester: ['context', 'plan', 'implementation', 'verification'],
      reviewer: ['context', 'plan', 'implementation', 'verification', 'test-report'],
    }
    for (const kind of relevantKinds[role]) {
      const record = latestRecord(snapshot, kind)
      if (record !== undefined) evidence[kind] = await store.read(record)
    }
    const priorAttempt = role === 'planner'
      ? await this.reworkPlannerContext(snapshot, store)
      : undefined
    return JSON.stringify({
      mission: {
        missionId: snapshot.missionId,
        attempt: snapshot.attempt,
        objective: snapshot.objective,
        acceptanceCriteria: snapshot.acceptanceCriteria,
        constraints: snapshot.constraints,
        latestInput: snapshot.inputRecords.at(-1),
        previousGate: snapshot.gate,
      },
      executionContract,
      phaseContext: {
        schemaVersion: 1,
        ...ROLE_PHASE_CONTEXT[role],
      },
      ...binding === undefined ? {} : { designContract: binding },
      ...role === 'reviewer' ? { assuranceContext: currentAssuranceContext(snapshot) } : {},
      evidence,
      ...priorAttempt === undefined ? {} : { priorAttempt },
    })
  }

  private async reworkPlannerContext(
    snapshot: MissionSnapshot,
    store: RunnerEvidenceStore,
  ): Promise<{
    readonly attempt: number
    readonly gate: MissionSnapshot['gateHistory'][number]
    readonly plan: EvidenceJson
    readonly evidence: readonly {
      readonly record: EvidenceRecord
      readonly payload: EvidenceJson
    }[]
  } | undefined> {
    if (snapshot.attempt <= 1) return undefined
    const attempt = snapshot.attempt - 1
    const gate = [...snapshot.gateHistory].reverse().find(item => item.attempt === attempt)
    if (gate === undefined) throw new Error(`Prior Attempt ${attempt} Gate decision is missing`)
    const records = snapshot.evidence.records.filter(record => record.attempt === attempt)
    const planRecord = latestRecordForAttempt(snapshot, attempt, 'plan')
    if (planRecord === undefined) throw new Error(`Prior Attempt ${attempt} Plan Evidence is missing`)
    const evidence = await Promise.all(records.map(async record => ({
      record,
      payload: await store.read(record),
    })))
    const indexedPlan = evidence.find(item => item.record.recordId === planRecord.recordId)
    if (indexedPlan === undefined) throw new Error(`Prior Attempt ${attempt} Plan Evidence is not indexed`)
    return {
      attempt,
      gate,
      plan: indexedPlan.payload,
      evidence,
    }
  }

  private async readRoleOutput(
    snapshot: MissionSnapshot,
    store: RunnerEvidenceStore,
    kind: string,
    role: RoleName,
  ): Promise<RoleOutput | undefined> {
    const record = latestRecord(snapshot, kind)
    if (record === undefined) return undefined
    try {
      return validateRoleOutput(role, await store.read(record))
    } catch {
      return undefined
    }
  }

  private async buildGateInput(
    snapshot: MissionSnapshot,
    store: RunnerEvidenceStore,
    includeFinal: boolean,
  ): Promise<GateInput> {
    const designProtocol = protocolVersionOf(snapshot) === 2
    const kinds = [
      'context',
      ...designProtocol ? ['design-closure'] : [],
      'plan',
      'implementation',
      'verification',
      'test-report',
      'review-report',
      ...includeFinal ? ['final-report'] : [],
    ]
    const states = new Map<string, RequiredEvidenceState>()
    const payloads = new Map<string, EvidenceJson>()
    for (const kind of kinds) {
      const record = latestRecord(snapshot, kind)
      if (record === undefined) {
        states.set(kind, { kind, state: 'missing' })
        continue
      }
      const inspection = await store.inspect(record)
      if (inspection.state !== 'valid') {
        states.set(kind, { kind, state: inspection.state })
        continue
      }
      if (record.redacted) {
        states.set(kind, { kind, state: 'redacted' })
      } else {
        states.set(kind, { kind, state: 'valid' })
      }
      try {
        payloads.set(kind, await store.read(record))
      } catch {
        states.set(kind, { kind, state: 'corrupt' })
      }
    }

    if (designProtocol && states.get('design-closure')?.state === 'valid') {
      const ledger = snapshot.designLedger
      const closure = ledger !== undefined && designClosed(ledger) ? ledger.closures.at(-1) : undefined
      const payload = payloads.get('design-closure')
      if (closure === undefined || !isRecord(payload) || payload.throughRound !== closure.throughRound) {
        states.set('design-closure', { kind: 'design-closure', state: 'missing' })
      }
    }

    let implementationSecretCount = 0
    let workspacePolicyViolations: readonly string[] = []
    const implementation = payloads.get('implementation')
    if (implementation !== undefined) {
      try {
        const envelope = isRecord(implementation) ? implementation : undefined
        const gateFacts = envelope !== undefined && isRecord(envelope.gateFacts) ? envelope.gateFacts : undefined
        if (gateFacts === undefined || !Number.isSafeInteger(gateFacts.implementationSecretCount)) throw new Error()
        const count = gateFacts.implementationSecretCount as number
        if (count < 0 || !Array.isArray(gateFacts.workspacePolicyViolations)
          || gateFacts.workspacePolicyViolations.some(item => typeof item !== 'string')) throw new Error()
        implementationSecretCount = count
        workspacePolicyViolations = gateFacts.workspacePolicyViolations as string[]
      } catch {
        states.set('implementation', { kind: 'implementation', state: 'corrupt' })
      }
    }

    let verifications: readonly VerificationEvidenceState[] = VERIFICATION_CATEGORIES
      .map(category => ({ category, outcome: 'missing' as const }))
    const verification = payloads.get('verification')
    if (verification !== undefined) {
      try {
        if (!isRecord(verification) || !Array.isArray(verification.outcomes)) throw new Error()
        verifications = normalizeVerificationOutcomes(verification.outcomes as unknown as VerificationEvidenceState[])
      } catch {
        states.set('verification', { kind: 'verification', state: 'corrupt' })
      }
    }

    let reviewerFindings: GateInput['reviewerFindings'] = []
    const review = payloads.get('review-report')
    if (review !== undefined) {
      try {
        const output = validateRoleOutput('reviewer', review)
        if (!('findings' in output)) throw new Error()
        reviewerFindings = output.findings.map(finding => ({ severity: finding.severity, code: finding.code }))
      } catch {
        states.set('review-report', { kind: 'review-report', state: 'corrupt' })
      }
    }

    return {
      requiredEvidence: kinds.map(kind => states.get(kind) ?? { kind, state: 'missing' }),
      verifications,
      assuranceResults: latestAssuranceResults(snapshot)
        .map(result => ({ requirementId: result.requirementId, outcome: result.outcome })),
      reviewerFindings,
      implementationSecretCount,
      workspacePolicyViolations,
    }
  }

  private async assuranceEligibilities(
    snapshot: MissionSnapshot,
    store: RunnerEvidenceStore,
  ): Promise<AssuranceProviderEligibilityV1[]> {
    const subject = snapshot.assuranceSubjects?.find(item => item.attempt === snapshot.attempt)?.subject
    if (subject === undefined) throw new Error('Assurance evaluation requires a frozen Subject')
    const maxSubmissionBytes = snapshot.effectivePolicy.artifactBudgets?.maxRecordBytes
      ?? 16 * 1024 * 1024
    const eligibilities: AssuranceProviderEligibilityV1[] = []
    const assessedInvocationIds = new Set((snapshot.assuranceAssessments ?? [])
      .filter(assessment => assessment.attempt === snapshot.attempt)
      .map(assessment => assessment.invocationId))
    for (const invocation of activeAssuranceProviderInvocations(snapshot)) {
      if (invocation.state !== 'settled' || assessedInvocationIds.has(invocation.invocationId)) continue
      const evidence = snapshot.evidence.records.find(record => (
        record.recordId === invocation.outcome.evidenceRecordId
        && record.attempt === snapshot.attempt
        && record.kind === 'assurance-provider-submission'
      ))
      if (evidence === undefined || evidence.redacted) {
        eligibilities.push({
          invocationId: invocation.invocationId,
          kind: 'indeterminate' as const,
          failureCode: 'submission_unreadable' as const,
        })
        continue
      }
      try {
        if ((await store.inspect(evidence)).state !== 'valid') throw new Error()
        const validated = validateAssuranceSubmissionV1(
          await store.read(evidence),
          {
            invocationId: invocation.invocationId,
            missionId: snapshot.missionId,
            attempt: snapshot.attempt,
            provider: invocation.descriptor,
            subject,
            effectivePolicyDigest: snapshot.effectivePolicyDigest,
          },
          maxSubmissionBytes,
        )
        if (
          validated.submissionDigest !== invocation.outcome.submissionDigest
          || validated.claimedOutcome !== invocation.outcome.claimedOutcome
        ) throw new Error()
        const eligibility = evaluateAssuranceSubmissionEligibilityV1(validated.submission)
        eligibilities.push(eligibility.kind === 'eligible'
          ? { invocationId: invocation.invocationId, kind: 'eligible' }
          : {
              invocationId: invocation.invocationId,
              kind: 'indeterminate',
              failureCode: eligibility.failureCode,
            })
      } catch {
        eligibilities.push({
          invocationId: invocation.invocationId,
          kind: 'indeterminate' as const,
          failureCode: 'submission_invalid' as const,
        })
      }
    }
    return eligibilities
  }
}

/** Create the process-local Mission Runner over one durable store and Kernel. */
export function createMissionRunner(options: MissionRunnerOptions): MissionRunner {
  return new MissionRunner(options)
}
