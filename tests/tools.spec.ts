import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import { parseDecisionMessage } from '../src/adapters/decision-authority.ts'
import { parseExternalAssessmentFailureV1 } from '../src/assurance-provider.ts'
import type {
  MissionId,
  MissionReceipt,
  MissionSnapshot,
  RoleName,
} from '../src/kernel/index.ts'
import * as missionTools from '../src/tools.ts'

const signal = new AbortController().signal
const missionId = 'mission-tools-fixture' as MissionId

function snapshot(): MissionSnapshot {
  const roleNames: RoleName[] = ['planner', 'developer', 'tester', 'reviewer']
  return {
    missionId,
    revision: 211,
  repository: {
      canonicalRoot: 'D:/fixture',
      branch: 'main',
      head: 'a'.repeat(40),
      workspaceFingerprint: 'sha256:' + 'b'.repeat(64),
  },
  writeLease: {
    fencingToken: 1,
    holderId: 'tools-fixture-host',
    acquiredAt: '2026-08-22T18:00:00.000Z',
  },
    objective: 'Exercise the tool projection',
    acceptanceCriteria: [],
    constraints: [],
    effectivePolicy: {
      schemaVersion: 1,
      digest: 'sha256:' + 'c'.repeat(64),
      verificationProfile: 'fixture',
    },
    effectivePolicyDigest: 'sha256:' + 'c'.repeat(64),
    status: 'REVIEWING',
    attempt: 2,
    inputRecords: [{
      sequence: 1,
      kind: 'initial',
      submittedBy: 'agent:fixture',
      submittedAt: '2026-08-22T20:00:00.000Z',
      objective: 'Exercise the tool projection',
      acceptanceCriteria: [],
      constraints: [],
    }],
    roleRuns: Array.from({ length: 70 }, (_, index) => ({
      runId: `run-${index}`,
      missionId,
      attempt: index < 4 ? 1 : 2,
      role: roleNames[index % roleNames.length]!,
      state: 'completed' as const,
      createdAt: '2026-08-22T20:00:00.000Z',
      settledAt: '2026-08-22T20:00:01.000Z',
      evidenceRecordIds: [`record-${index}`],
    })),
    evidence: {
      records: Array.from({ length: 140 }, (_, index) => ({
        recordId: `record-${index}`,
        missionId,
        attempt: index < 70 ? 1 : 2,
        kind: `kind-${index}`,
        schemaVersion: 1,
        digest: `sha256:${index.toString(16).padStart(64, '0')}`,
        byteLength: index + 1,
        relativePath: `mission-tools-fixture/attempt-0002/records/record-${index}.json`,
        redacted: false,
        createdAt: '2026-08-22T20:00:00.000Z',
      })),
    },
    gate: {
      kind: 'blocked',
      reasons: [{ code: 'evidence_incomplete', source: 'evidence' }],
    },
    assuranceResults: [{
      schemaVersion: 1,
      requirementId: 'external-provider:fixture/security@1.0.0',
      attempt: 2,
      outcome: 'indeterminate',
      assessmentIds: ['assessment-2'],
      reasonCodes: ['coverage_invalid'],
    }],
    gateHistory: [],
    createdAt: '2026-08-22T20:00:00.000Z',
    updatedAt: '2026-08-22T20:00:02.000Z',
  }
}

class StubControlPlane extends Service {
  readonly starts: unknown[] = []
  readonly resumes: unknown[] = []
  readonly cancels: unknown[] = []
  readonly reworks: unknown[] = []
  readonly decisions: unknown[] = []

  constructor(ctx: Context) {
    super(ctx, 'engineeringControlPlane')
  }

  start(_agent: Agent, request: unknown): Promise<MissionReceipt> {
    this.starts.push(request)
    return Promise.resolve({
      missionId,
      revision: 1,
      status: 'CREATED',
      attempt: 1,
      acceptedAt: '2026-08-22T20:00:00.000Z',
    })
  }

  statusSnapshot: MissionSnapshot | undefined

  status(): Promise<MissionSnapshot> {
    return Promise.resolve(this.statusSnapshot ?? snapshot())
  }

  resume(_agent: Agent, request: unknown): Promise<MissionReceipt> {
    this.resumes.push(request)
    return Promise.resolve({ missionId, revision: 212, status: 'PLANNING', attempt: 2, acceptedAt: 'now' })
  }

  cancel(_agent: Agent, request: unknown): Promise<MissionReceipt> {
    this.cancels.push(request)
    return Promise.resolve({ missionId, revision: 212, status: 'CANCELLED', attempt: 2, acceptedAt: 'now' })
  }

  rework(_agent: Agent, request: unknown): Promise<MissionReceipt> {
    this.reworks.push(request)
    return Promise.resolve({ missionId, revision: 212, status: 'PLANNING', attempt: 3, acceptedAt: 'now' })
  }

  decide(_agent: Agent, request: unknown): Promise<MissionReceipt> {
    this.decisions.push(request)
    return Promise.resolve({ missionId, revision: 212, status: 'ANALYZING', attempt: 1, acceptedAt: 'now' })
  }
}

function designSnapshot(code: 'design_decision_required' | 'design_budget_exhausted' | 'workspace_changed'): MissionSnapshot {
  const option = (optionId: string, label: string) => ({ optionId, label })
  return {
    ...snapshot(),
    status: 'BLOCKED',
    attempt: 1,
    protocolVersion: 2,
    blocked: {
      reason: { code, detail: 'fixture' },
      resumeStatus: 'ANALYZING',
      blockedAt: '2026-09-29T11:00:00.000Z',
    },
    designLedger: {
      schemaVersion: 1,
      rounds: [{
        round: 1,
        attempt: 1,
        source: 'planner',
        phase: 'ANALYZING',
        decisionIds: ['D1', 'D2'],
        frontierDigest: `sha256:${'d'.repeat(64)}`,
        openedAt: '2026-09-29T11:00:00.000Z',
      }],
      decisions: [
        {
          decisionId: 'D1',
          kind: 'user_decision',
          round: 1,
          attempt: 1,
          askedAt: '2026-09-29T11:00:00.000Z',
          subjectKey: 'scope.postinstall',
          category: 'scope',
          question: 'Remove the broken postinstall script?',
          options: [option('A', 'Remove it'), { ...option('B', 'Keep it'), consequence: 'Installs keep failing.' }],
          recommendedOptionId: 'A',
          recommendationRationale: 'It runs a deleted file.',
        },
        {
          decisionId: 'D2',
          kind: 'user_decision',
          round: 1,
          attempt: 1,
          askedAt: '2026-09-29T11:00:00.000Z',
          subjectKey: 'behavior.port-zero',
          category: 'behavior',
          question: 'Should port 0 be rejected?',
          options: [option('A', 'Reject 0'), option('B', 'Accept 0')],
          recommendedOptionId: 'A',
          recommendationRationale: 'The CLI documents 1-65535.',
        },
      ],
      plannerChoices: [],
      resolutions: [{
        decisionId: 'D2',
        optionId: 'B',
        acceptedRecommendation: false,
        resolvedAt: '2026-09-29T11:01:00.000Z',
        authority: {
          principalId: 'human:session',
          sessionId: 'session',
          turn: 2,
          messageId: 'message-1',
          messageDigest: `sha256:${'e'.repeat(64)}`,
          grammar: 'mapping',
          missionRevision: 210,
          frontierDigest: `sha256:${'d'.repeat(64)}`,
        },
      }],
      closures: [],
    },
  }
}

async function harness(): Promise<{ readonly ctx: Context; readonly service: StubControlPlane }> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(StubControlPlane)
  await ctx.plugin(missionTools)
  return { ctx, service: ctx.engineeringControlPlane as unknown as StubControlPlane }
}

const agent = { id: 'agent-tools-fixture' } as unknown as Agent

function execute(ctx: Context, name: string, args: unknown): Promise<ToolExecutionResult> {
  return ctx.tools.execute({
    signal,
    callId: `call-${name}` as never,
    name,
    arguments: args,
    agent,
  })
}

function resultValue(result: ToolExecutionResult): Record<string, unknown> {
  expect(result.isError).toBe(false)
  if (result.isError) throw new Error('expected successful tool result')
  return result.value as Record<string, unknown>
}

describe('Mission tool Adapter', () => {
  it('registers exactly six closed-schema tools', async () => {
    const { ctx } = await harness()
    const names = ['mission_start', 'mission_status', 'mission_resume', 'mission_cancel', 'mission_rework', 'mission_decide']
    expect(names.map(name => ctx.tools.get(name)?.name)).toEqual(names)
    for (const name of names) {
      expect(ctx.tools.get(name)?.parameters).toMatchObject({ additionalProperties: false })
    }
    expect('default' in missionTools).toBe(false)
  })

  it('derives Start idempotency from the Agent and Harness call id', async () => {
    const { ctx, service } = await harness()
    const result = await execute(ctx, 'mission_start', {
      objective: 'Ship the change',
      acceptanceCriteria: ['tests pass'],
    })

    expect(resultValue(result)).toMatchObject({ missionId, revision: 1, status: 'CREATED', attempt: 1 })
    expect(service.starts).toEqual([{
      idempotencyKey: 'agent-tools-fixture:call-mission_start',
      objective: 'Ship the change',
      acceptanceCriteria: ['tests pass'],
    }])
  })

  it('rejects unknown fields before invoking the Service Capability', async () => {
    const { ctx, service } = await harness()
    const result = await execute(ctx, 'mission_start', {
      objective: 'Ship the change',
      repositoryPath: 'D:/forged',
    })

    expect(result.isError).toBe(true)
    expect(result.error?.info?.code).toBe('INVALID_ARGS')
    expect(service.starts).toEqual([])
  })

  it('returns a bounded Status projection with legal next actions', async () => {
    const { ctx } = await harness()
    const result = await execute(ctx, 'mission_status', { missionId })
    const value = resultValue(result)

    expect(value).toMatchObject({
      missionId,
      revision: 211,
      status: 'REVIEWING',
      roleRunsTruncated: true,
      evidenceTruncated: true,
      legalNextActions: ['mission_status', 'mission_cancel'],
      gate: {
        kind: 'blocked',
        reasons: [{ code: 'evidence_incomplete', source: 'evidence' }],
      },
      assuranceResults: [{
        requirementId: 'external-provider:fixture/security@1.0.0',
        attempt: 2,
        outcome: 'indeterminate',
        assessmentIds: ['assessment-2'],
        reasonCodes: ['coverage_invalid'],
      }],
    })
    expect(value['roleRuns']).toHaveLength(64)
    expect(value['evidence']).toHaveLength(128)
  })

  it('does not advertise Resume while frozen Assurance execution is unavailable', () => {
    const blocked: MissionSnapshot = {
      ...snapshot(),
      status: 'BLOCKED',
      blocked: {
        reason: { code: 'assurance_execution_unavailable' },
        resumeStatus: 'CREATED',
        blockedAt: '2026-08-22T20:00:03.000Z',
      },
      writeLease: { fencingToken: 1, releasedAt: '2026-08-22T20:00:03.000Z' },
    }

    expect(missionTools.statusValue(blocked).legalNextActions).toEqual([
      'mission_status',
      'mission_cancel',
    ])
  })

  it('advertises Resume only for a retryable Gate-blocking External Assessment Failure', () => {
    const descriptor = {
      schemaVersion: 1 as const,
      providerId: 'fixture/security',
      providerVersion: '1.0.0',
    }
    const requirementId = 'external-provider:fixture/security@1.0.0'
    const blocked: MissionSnapshot = {
      ...snapshot(),
      status: 'BLOCKED',
      assuranceProviderSelections: [{
        schemaVersion: 1,
        attempt: 2,
        providers: [{ schemaVersion: 1, descriptor, activation: 'required' }],
      }],
      assuranceProviderInvocations: [{
        schemaVersion: 1,
        invocationId: 'invocation-external-failed-1',
        attempt: 2,
        descriptor,
        state: 'external_failed',
        preparedAt: '2026-08-22T20:00:00.000Z',
        begunAt: '2026-08-22T20:00:01.000Z',
        failedAt: '2026-08-22T20:00:02.000Z',
        failure: parseExternalAssessmentFailureV1({
          schemaVersion: 1,
          reason: 'blocked',
          code: 'backend_unavailable',
        }),
      }],
      assuranceAssessments: [{
        schemaVersion: 1,
        assessmentId: 'assessment-external-failed-1',
        requirementId,
        invocationId: 'invocation-external-failed-1',
        attempt: 2,
        assessor: { kind: 'machine_provider', provider: descriptor },
        outcome: 'indeterminate',
        reasonCodes: ['external_assessment_blocked'],
        evidenceRecordIds: [],
        assessedAt: '2026-08-22T20:00:02.000Z',
      }],
      gate: {
        kind: 'blocked',
        reasons: [{ code: 'assurance_indeterminate', source: requirementId }],
      },
      blocked: {
        reason: { code: 'evidence_incomplete' },
        resumeStatus: 'REVIEWING',
        blockedAt: '2026-08-22T20:00:03.000Z',
      },
      writeLease: { fencingToken: 1, releasedAt: '2026-08-22T20:00:03.000Z' },
    }

    expect(missionTools.statusValue(blocked).legalNextActions).toEqual([
      'mission_status',
      'mission_resume',
      'mission_cancel',
    ])

    const terminalFailure = {
      ...blocked,
      assuranceProviderInvocations: [{
        ...blocked.assuranceProviderInvocations![0]!,
        failure: parseExternalAssessmentFailureV1({
          schemaVersion: 1,
          reason: 'failed',
          code: 'repository_binding_mismatch',
        }),
      }],
    } as MissionSnapshot
    expect(missionTools.statusValue(terminalFailure).legalNextActions).toEqual([
      'mission_status',
      'mission_cancel',
    ])
  })

  it('keeps Resume legal when REVIEWING needs input outside a blocked Assurance Gate', () => {
    const blocked: MissionSnapshot = {
      ...snapshot(),
      status: 'BLOCKED',
      blocked: {
        reason: { code: 'needs_input', detail: 'Clarify the implementation requirement.' },
        resumeStatus: 'REVIEWING',
        blockedAt: '2026-08-30T00:00:00.000Z',
      },
      assuranceProviderSelections: [{
        schemaVersion: 1,
        attempt: 1,
        providers: [{
          schemaVersion: 1,
          descriptor: {
            schemaVersion: 1,
            providerId: 'dsh/security-assurance',
            providerVersion: '0.1.0-rc.2',
          },
          activation: 'required',
        }],
      }],
      assuranceProviderInvocations: [],
      writeLease: { fencingToken: 1, releasedAt: '2026-08-30T00:00:00.000Z' },
    }

    expect(missionTools.statusValue(blocked).legalNextActions).toEqual([
      'mission_status',
      'mission_resume',
      'mission_cancel',
    ])
  })

  it('advertises Rework after a failed external Assurance Gate', () => {
    const reworkRequired: MissionSnapshot = {
      ...snapshot(),
      status: 'REWORK_REQUIRED',
      assuranceProviderSelections: [{
        schemaVersion: 1,
        attempt: 2,
        providers: [{
          schemaVersion: 1,
          descriptor: {
            schemaVersion: 1,
            providerId: 'fixture/security',
            providerVersion: '1.0.0',
          },
          activation: 'required',
        }],
      }],
      writeLease: { fencingToken: 1, releasedAt: '2026-08-22T20:00:03.000Z' },
    }

    expect(missionTools.statusValue(reworkRequired).legalNextActions).toEqual([
      'mission_status',
      'mission_rework',
      'mission_cancel',
    ])
  })

  it('passes explicit revisions through each existing-Mission mutation without retrying', async () => {
    const { ctx, service } = await harness()
    await execute(ctx, 'mission_resume', { missionId, expectedRevision: 7, supplementalContext: 'answer' })
    await execute(ctx, 'mission_cancel', { missionId, expectedRevision: 8, reason: 'stop' })
    await execute(ctx, 'mission_rework', { missionId, expectedRevision: 9, instructions: 'fix finding' })

    expect(service.resumes).toEqual([{ missionId, expectedRevision: 7, supplementalContext: 'answer' }])
    expect(service.cancels).toEqual([{ missionId, expectedRevision: 8, reason: 'stop' }])
    expect(service.reworks).toEqual([{ missionId, expectedRevision: 9, instructions: 'fix finding' }])
  })

  it('passes exactly the user mapping through mission_decide and rejects extra fields', async () => {
    const { ctx, service } = await harness()
    const resolutions = [{ decisionId: 'D1', optionId: 'A' }]
    const result = await execute(ctx, 'mission_decide', { missionId, expectedRevision: 5, resolutions })

    expect(resultValue(result)).toMatchObject({ missionId, status: 'ANALYZING' })
    expect(service.decisions).toEqual([{ missionId, expectedRevision: 5, resolutions }])
    const forged = await execute(ctx, 'mission_decide', { missionId, expectedRevision: 5, resolutions, answeredBy: 'user' })
    expect(forged.isError).toBe(true)
    expect(service.decisions).toHaveLength(1)
    expect(ctx.tools.get('mission_decide')?.description).toContain('never choose')
  })

  it('projects the open Design Frontier, its reply syntax, and the recorded answers', async () => {
    const { ctx, service } = await harness()
    service.statusSnapshot = designSnapshot('design_decision_required')
    const value = resultValue(await execute(ctx, 'mission_status', { missionId }))

    expect(value['protocolVersion']).toBe(2)
    expect(value['legalNextActions']).toEqual(['mission_status', 'mission_decide', 'mission_cancel'])
    expect(value['design']).toEqual({
      closed: false,
      frontier: [{
        decisionId: 'D1',
        kind: 'user_decision',
        category: 'scope',
        question: 'Remove the broken postinstall script?',
        options: [
          { optionId: 'A', label: 'Remove it' },
          { optionId: 'B', label: 'Keep it', consequence: 'Installs keep failing.' },
        ],
        recommendedOptionId: 'A',
        recommendationRationale: 'It runs a deleted file.',
      }],
      replySyntax: 'Reply in chat with D1=A (answer any listed question as ID=option), or 全部接受 / accept all for every recommended answer.',
      resolved: [{
        decisionId: 'D2',
        question: 'Should port 0 be rejected?',
        optionId: 'B',
        label: 'Accept 0',
        acceptedRecommendation: false,
      }],
      resolvedTruncated: false,
    })
  })

  it('presents every question of an existing frozen Frontier above the new deployment ceiling', () => {
    const prior = designSnapshot('design_decision_required')
    const first = prior.designLedger!.decisions[0]!
    const decisions = Array.from({ length: 33 }, (_, index) => ({
      ...first,
      decisionId: `D${index + 1}`,
      subjectKey: `scope.legacy-${index + 1}`,
      question: `Question ${index + 1}: keep the legacy behavior?`,
      options: [
        { optionId: 'A', label: `Keep behavior ${index + 1}`, consequence: `Users retain behavior ${index + 1}.` },
        { optionId: 'B', label: `Change behavior ${index + 1}`, consequence: `Users lose behavior ${index + 1}.` },
      ],
      recommendationRationale: `The user originally requested behavior ${index + 1}.`,
    }))
    const frozen: MissionSnapshot = {
      ...prior,
      effectivePolicy: {
        ...prior.effectivePolicy,
        design: { schemaVersion: 1, budgets: { maxRounds: 3, maxQuestionsPerRound: 33, maxQuestions: 40 } },
      },
      designLedger: {
        ...prior.designLedger!,
        rounds: [{ ...prior.designLedger!.rounds[0]!, decisionIds: decisions.map(decision => decision.decisionId) }],
        decisions,
        resolutions: [],
      },
    }
    const projected = missionTools.statusValue(frozen).design!

    expect(projected.frontier).toHaveLength(33)
    expect(projected.frontier.map(question => question.decisionId)).toEqual(decisions.map(question => question.decisionId))
    expect(projected.frontier.at(-1)).toEqual({
      decisionId: 'D33',
      kind: 'user_decision',
      category: 'scope',
      question: decisions[32]!.question,
      options: decisions[32]!.options,
      recommendedOptionId: 'A',
      recommendationRationale: decisions[32]!.recommendationRationale,
    })
    expect(projected.replySyntax).toContain('D33=A')
    expect(parseDecisionMessage('accept all', decisions)?.resolutions).toEqual(
      projected.frontier.map(question => ({ decisionId: question.decisionId, optionId: question.recommendedOptionId })),
    )
    expect(frozen.effectivePolicy.design?.budgets.maxQuestionsPerRound).toBe(33)
  })

  it('offers only cancellation after an exhausted Design Budget and Resume after a workspace change', () => {
    expect(missionTools.statusValue(designSnapshot('design_budget_exhausted')).legalNextActions)
      .toEqual(['mission_status', 'mission_cancel'])
    expect(missionTools.statusValue(designSnapshot('workspace_changed')).legalNextActions)
      .toEqual(['mission_status', 'mission_resume', 'mission_cancel'])
    expect(missionTools.statusValue(snapshot())).toMatchObject({ protocolVersion: 1, design: null })
    const designRun = { ...snapshot().roleRuns[0]!, assignment: 'design' as const }
    expect(missionTools.statusValue({ ...snapshot(), roleRuns: [designRun] }).roleRuns)
      .toMatchObject([{ role: 'planner', assignment: 'design' }])
  })
})
