import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-commands'
import { createUserMessage, type ContextFormed } from '@deepseek-ai/dsh-llm'
import {
  defineTool,
  ToolArgsError,
  type ToolDefinition,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import type {
  MissionReceipt,
  MissionSnapshot,
  MissionStatus,
} from './kernel/index.js'
import { retryableExternalAssuranceInvocations } from './kernel/assurance-retry.js'
import { designClosed, designFrontier, protocolVersionOf } from './kernel/design-ledger.js'
import type {} from './index.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** The /mission command's model-facing instructions. Harness 0.1.7 has no shared plugin kind. */
    'dsh-engineering-control-plane': { kind: 'dsh-engineering-control-plane' } & ContextFormed
  }
}

export const name = 'engineering-control-plane-tools'
export const inject = ['tools', 'engineeringControlPlane']

export const MISSION_COMMAND_NAME = 'mission'

/** Build the model-visible routing request owned by the explicit `/mission` command. */
export function missionCommandPrompt(objective: string): string {
  return [
    'Start a governed Engineering Control Plane Mission for the user objective below.',
    'Call mission_start before making repository changes. Derive observable acceptance criteria and explicit safety constraints from the objective and current workspace.',
    'After acceptance, let the Mission runtime own implementation and verification; report authoritative receipts and follow only legalNextActions from mission_status.',
    'When the Mission waits for design decisions, show the user each question, its options and the recommendation with the reply syntax, and call mission_decide only with the answers the user typed.',
    '',
    'User objective:',
    objective,
  ].join('\n')
}

const MISSION_STATUSES = [
  'CREATED',
  'ANALYZING',
  'PLANNING',
  'IMPLEMENTING',
  'VERIFYING',
  'REVIEWING',
  'APPROVED',
  'REWORK_REQUIRED',
  'BLOCKED',
  'CANCELLED',
] as const satisfies readonly MissionStatus[]

const RECEIPT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    missionId: { type: 'string', required: true },
    revision: { type: 'integer', required: true },
    status: { type: 'string', required: true, enum: MISSION_STATUSES },
    attempt: { type: 'integer', required: true },
    acceptedAt: { type: 'string', required: true },
  },
} as const

const STATUS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    missionId: { type: 'string', required: true },
    revision: { type: 'integer', required: true },
    status: { type: 'string', required: true, enum: MISSION_STATUSES },
    attempt: { type: 'integer', required: true },
    protocolVersion: { type: 'integer', required: true, enum: [1, 2] },
    effectivePolicyDigest: { type: 'string', required: true },
    repository: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        canonicalRoot: { type: 'string', required: true },
        branch: { type: 'string', required: true },
        head: { type: 'string', required: true },
      },
    },
    writeLease: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        fencingToken: { type: 'integer', required: true },
        active: { type: 'boolean', required: true },
      },
    },
    blocked: {
      oneOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            code: {
              type: 'string',
              required: true,
              enum: [
                'needs_input',
                'host_restarted',
                'assurance_execution_unavailable',
                'provider_failure',
                'command_timeout',
                'evidence_incomplete',
                'policy_violation',
                'design_decision_required',
                'design_budget_exhausted',
                'workspace_changed',
              ],
            },
            detail: { type: 'string' },
            resumeStatus: {
              type: 'string',
              required: true,
              enum: ['CREATED', 'ANALYZING', 'PLANNING', 'IMPLEMENTING', 'VERIFYING', 'REVIEWING'],
            },
            blockedAt: { type: 'string', required: true },
            workspaceFingerprint: { type: 'string' },
          },
        },
      ],
      required: true,
    },
    gate: {
      oneOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true, enum: ['approved', 'rework_required', 'blocked'] },
            reasons: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  code: { type: 'string', required: true },
                  source: { type: 'string', required: true },
                },
              },
            },
          },
        },
      ],
      required: true,
    },
    assuranceResults: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          requirementId: { type: 'string', required: true },
          attempt: { type: 'integer', required: true },
          outcome: {
            type: 'string',
            required: true,
            enum: ['satisfied', 'failed', 'indeterminate'],
          },
          assessmentIds: { type: 'array', required: true, items: { type: 'string' } },
          reasonCodes: { type: 'array', required: true, items: { type: 'string' } },
          externalAssessmentIds: {
            type: 'array',
            description: "The Provider's own assessment IDs; read them with that Provider's tools.",
            items: { type: 'string' },
          },
        },
      },
    },
    roleRuns: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string', required: true },
          attempt: { type: 'integer', required: true },
          role: { type: 'string', required: true, enum: ['planner', 'developer', 'tester', 'reviewer'] },
          assignment: { type: 'string', enum: ['design', 'design-completeness'] },
          state: { type: 'string', required: true, enum: ['starting', 'running', 'completed', 'failed', 'aborted'] },
          provider: { type: 'string' },
          providerRunId: { type: 'string' },
          sessionId: { type: 'string' },
          stopReason: { type: 'string' },
          evidenceRecordIds: { type: 'array', required: true, items: { type: 'string' } },
        },
      },
    },
    evidence: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          recordId: { type: 'string', required: true },
          attempt: { type: 'integer', required: true },
          kind: { type: 'string', required: true },
          digest: { type: 'string', required: true },
          byteLength: { type: 'integer', required: true },
          relativePath: { type: 'string', required: true },
          redacted: { type: 'boolean', required: true },
          createdAt: { type: 'string', required: true },
        },
      },
    },
    design: {
      oneOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            closed: { type: 'boolean', required: true },
            frontier: {
              type: 'array',
              required: true,
              description: 'Open User Decisions. Show every question, option and recommendation to the user verbatim.',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  decisionId: { type: 'string', required: true },
                  kind: { type: 'string', required: true, enum: ['user_decision', 'design_closure'] },
                  category: { type: 'string', required: true },
                  question: { type: 'string', required: true },
                  options: {
                    type: 'array',
                    required: true,
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        optionId: { type: 'string', required: true },
                        label: { type: 'string', required: true },
                        consequence: { type: 'string' },
                      },
                    },
                  },
                  recommendedOptionId: { type: 'string', required: true },
                  recommendationRationale: { type: 'string', required: true },
                },
              },
            },
            replySyntax: { type: 'string', description: 'How the user answers in chat; show it with the questions.' },
            resolved: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  decisionId: { type: 'string', required: true },
                  question: { type: 'string', required: true },
                  optionId: { type: 'string', required: true },
                  label: { type: 'string', required: true },
                  acceptedRecommendation: { type: 'boolean', required: true },
                },
              },
            },
            resolvedTruncated: { type: 'boolean', required: true },
          },
        },
      ],
      required: true,
    },
    roleRunsTruncated: { type: 'boolean', required: true },
    evidenceTruncated: { type: 'boolean', required: true },
    assuranceResultsTruncated: { type: 'boolean', required: true },
    legalNextActions: {
      type: 'array',
      required: true,
      items: {
        type: 'string',
        enum: ['mission_status', 'mission_resume', 'mission_cancel', 'mission_rework', 'mission_decide'],
      },
    },
  },
} as const

type ReceiptValue = {
  missionId: string
  revision: number
  status: MissionStatus
  attempt: number
  acceptedAt: string
}

type StatusValue = {
  missionId: string
  revision: number
  status: MissionStatus
  attempt: number
  protocolVersion: 1 | 2
  effectivePolicyDigest: string
  repository: { canonicalRoot: string; branch: string; head: string }
  writeLease: { fencingToken: number; active: boolean }
  blocked: null | {
    code: NonNullable<MissionSnapshot['blocked']>['reason']['code']
    detail?: string
    resumeStatus: NonNullable<MissionSnapshot['blocked']>['resumeStatus']
    blockedAt: string
    workspaceFingerprint?: string
  }
  gate: null | {
    kind: 'approved' | 'rework_required' | 'blocked'
    reasons: { code: string; source: string }[]
  }
  assuranceResults: {
    requirementId: string
    attempt: number
    outcome: 'satisfied' | 'failed' | 'indeterminate'
    assessmentIds: string[]
    reasonCodes: string[]
    /** The Provider's own assessments; look them up with that Provider's tools (ADR 0095). */
    externalAssessmentIds?: string[]
  }[]
  roleRuns: {
    runId: string
    attempt: number
    role: 'planner' | 'developer' | 'tester' | 'reviewer'
    assignment?: 'design' | 'design-completeness'
    state: 'starting' | 'running' | 'completed' | 'failed' | 'aborted'
    provider?: string
    providerRunId?: string
    sessionId?: string
    stopReason?: string
    evidenceRecordIds: string[]
  }[]
  evidence: {
    recordId: string
    attempt: number
    kind: string
    digest: string
    byteLength: number
    relativePath: string
    redacted: boolean
    createdAt: string
  }[]
  design: null | {
    closed: boolean
    frontier: {
      decisionId: string
      kind: 'user_decision' | 'design_closure'
      category: string
      question: string
      options: { optionId: string; label: string; consequence?: string }[]
      recommendedOptionId: string
      recommendationRationale: string
    }[]
    replySyntax?: string
    resolved: {
      decisionId: string
      question: string
      optionId: string
      label: string
      acceptedRecommendation: boolean
    }[]
    resolvedTruncated: boolean
  }
  roleRunsTruncated: boolean
  evidenceTruncated: boolean
  assuranceResultsTruncated: boolean
  legalNextActions: ('mission_status' | 'mission_resume' | 'mission_cancel' | 'mission_rework' | 'mission_decide')[]
}

const MAX_STATUS_ROLE_RUNS = 64
const MAX_STATUS_EVIDENCE = 128
const MAX_STATUS_ASSURANCE_RESULTS = 64
const MAX_STATUS_TEXT = 4_096
const MAX_STATUS_RESOLVED = 32

function requireAgent(exec: ToolRunContext, toolName: string): Agent {
  if (exec.agent === undefined) throw new Error(`${toolName} requires a calling Agent`)
  return exec.agent
}

function isDelegatedAgent(agent: Agent): boolean {
  const header = (agent as {
    readonly session?: { readonly header?: { readonly origin?: string; readonly delegationDepth?: number } }
  }).session?.header
  return header?.origin === 'subagent' || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)
}

function requireTopLevelAgent(exec: ToolRunContext, toolName: string): Agent {
  const agent = requireAgent(exec, toolName)
  if (isDelegatedAgent(agent)) {
    throw new Error(`${toolName} can only be invoked from a top-level user session`)
  }
  return agent
}

function currentTurnNumber(agent: Agent): number | undefined {
  const session = (agent as {
    readonly session?: {
      readonly events?: readonly { readonly type?: string; readonly data?: unknown }[]
      readonly snapshotEvents?: () => readonly { readonly type?: string; readonly data?: unknown }[]
    }
  }).session
  const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : session?.events
  if (!Array.isArray(events)) return undefined
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'turn/end') return undefined
    if (event?.type === 'turn/start') {
      const turn = typeof event.data === 'object' && event.data !== null
        ? Reflect.get(event.data, 'turn')
        : undefined
      if (typeof turn === 'number' && Number.isSafeInteger(turn) && turn >= 0) return turn
      return undefined
    }
  }
  return undefined
}

function startIdempotencyKey(agent: Agent, callId: unknown): string {
  const turn = currentTurnNumber(agent)
  return turn === undefined
    ? `${String(agent.id)}:${String(callId)}`
    : `${String(agent.id)}:t${turn}:${String(callId)}`
}

/** Close defineTool's intentionally open parameter root for this authority-sensitive surface. */
function strictTool(definition: ToolDefinition): ToolDefinition {
  const parameters = definition.parameters as {
    readonly properties?: Readonly<Record<string, unknown>>
    readonly [key: string]: unknown
  }
  const allowed = new Set(Object.keys(parameters.properties ?? {}))
  const execute = definition.execute.bind(definition)
  return {
    ...definition,
    parameters: { ...parameters, additionalProperties: false },
    async execute(args, exec) {
      if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
        const unknown = Object.keys(args).filter(key => !allowed.has(key))
        if (unknown.length > 0) {
          throw new ToolArgsError(unknown.map(key => `.${key} is not allowed`))
        }
      }
      return execute(args, exec)
    },
  }
}

function boundedText(value: string): string {
  return value.length <= MAX_STATUS_TEXT ? value : `${value.slice(0, MAX_STATUS_TEXT)}…`
}

function receiptValue(receipt: MissionReceipt): ReceiptValue {
  return {
    missionId: receipt.missionId,
    revision: receipt.revision,
    status: receipt.status,
    attempt: receipt.attempt,
    acceptedAt: receipt.acceptedAt,
  }
}

function legalNextActions(snapshot: MissionSnapshot): StatusValue['legalNextActions'] {
  const hasSelectedAssuranceProviders = (snapshot.assuranceProviderSelections
    ?.find(selection => selection.attempt === snapshot.attempt)
    ?.providers.length ?? 0) > 0
  if (snapshot.status === 'BLOCKED') {
    if (snapshot.blocked?.reason.code === 'design_decision_required') {
      return ['mission_status', 'mission_decide', 'mission_cancel']
    }
    if (snapshot.blocked?.reason.code === 'design_budget_exhausted') return ['mission_status', 'mission_cancel']
    if (
      snapshot.blocked?.reason.code === 'assurance_execution_unavailable'
      || (
        snapshot.blocked?.reason.code !== 'needs_input'
        && snapshot.blocked?.resumeStatus === 'REVIEWING'
        && hasSelectedAssuranceProviders
        && snapshot.gate?.kind === 'blocked'
        && snapshot.gate.reasons.some(reason => reason.code === 'assurance_indeterminate')
        && retryableExternalAssuranceInvocations(snapshot).length === 0
      )
    ) {
      return ['mission_status', 'mission_cancel']
    }
    return ['mission_status', 'mission_resume', 'mission_cancel']
  }
  if (snapshot.status === 'REWORK_REQUIRED') {
    return ['mission_status', 'mission_rework', 'mission_cancel']
  }
  if (snapshot.status === 'APPROVED' || snapshot.status === 'CANCELLED') return ['mission_status']
  return ['mission_status', 'mission_cancel']
}

/** The Design Ledger as the model must present it to the user; null for a v1 Mission. */
function designValue(snapshot: MissionSnapshot): StatusValue['design'] {
  const ledger = snapshot.designLedger
  if (protocolVersionOf(snapshot) !== 2 || ledger === undefined) return null
  // Existing Missions retain their frozen budgets, including Frontiers above new deployment ceilings.
  const frontier = designFrontier(snapshot)
  const questions = new Map(ledger.decisions.map(decision => [decision.decisionId, decision]))
  const resolutions = ledger.resolutions.slice(-MAX_STATUS_RESOLVED)
  const example = frontier.map(decision => `${decision.decisionId}=${decision.recommendedOptionId}`).join(' ')
  return {
    closed: designClosed(ledger),
    frontier: frontier.map(decision => ({
      decisionId: decision.decisionId,
      kind: decision.kind,
      category: decision.category,
      question: decision.question,
      options: decision.options.map(option => ({
        optionId: option.optionId,
        label: option.label,
        ...option.consequence === undefined ? {} : { consequence: option.consequence },
      })),
      recommendedOptionId: decision.recommendedOptionId,
      recommendationRationale: decision.recommendationRationale,
    })),
    ...frontier.length === 0
      ? {}
      : {
          replySyntax: `Reply in chat with ${example} (answer any listed question as ID=option), `
            + 'or 全部接受 / accept all for every recommended answer.',
        },
    resolved: resolutions.map((resolution) => {
      const question = questions.get(resolution.decisionId)
      return {
        decisionId: resolution.decisionId,
        question: question?.question ?? '',
        optionId: resolution.optionId,
        label: question?.options.find(option => option.optionId === resolution.optionId)?.label ?? '',
        acceptedRecommendation: resolution.acceptedRecommendation,
      }
    }),
    resolvedTruncated: ledger.resolutions.length > resolutions.length,
  }
}

/** Produce the intentionally bounded model projection; durable truth remains in the Kernel. */
export function statusValue(snapshot: MissionSnapshot): StatusValue {
  const selectedRoleRuns = snapshot.roleRuns.slice(-MAX_STATUS_ROLE_RUNS)
  const selectedEvidence = snapshot.evidence.records.slice(-MAX_STATUS_EVIDENCE)
  const selectedAssuranceResults = (snapshot.assuranceResults ?? [])
    .slice(-MAX_STATUS_ASSURANCE_RESULTS)
  return {
    missionId: snapshot.missionId,
    revision: snapshot.revision,
    status: snapshot.status,
    attempt: snapshot.attempt,
    protocolVersion: protocolVersionOf(snapshot),
    effectivePolicyDigest: snapshot.effectivePolicyDigest,
    repository: {
      canonicalRoot: boundedText(snapshot.repository.canonicalRoot),
      branch: boundedText(snapshot.repository.branch),
      head: snapshot.repository.head,
    },
    writeLease: {
      fencingToken: snapshot.writeLease.fencingToken,
      active: snapshot.writeLease.holderId !== undefined,
    },
    blocked: snapshot.blocked === undefined
      ? null
      : {
          code: snapshot.blocked.reason.code,
          ...snapshot.blocked.reason.detail === undefined
            ? {}
            : { detail: boundedText(snapshot.blocked.reason.detail) },
          resumeStatus: snapshot.blocked.resumeStatus,
          blockedAt: snapshot.blocked.blockedAt,
          ...snapshot.blocked.workspaceFingerprint === undefined
            ? {}
            : { workspaceFingerprint: snapshot.blocked.workspaceFingerprint },
        },
    gate: snapshot.gate === undefined
      ? null
      : {
          kind: snapshot.gate.kind,
          reasons: snapshot.gate.reasons.slice(0, 32).map(reason => ({
            code: boundedText(reason.code),
            source: boundedText(reason.source),
          })),
        },
    assuranceResults: selectedAssuranceResults.map(result => ({
      requirementId: boundedText(result.requirementId),
      attempt: result.attempt,
      outcome: result.outcome,
      assessmentIds: result.assessmentIds.slice(0, 32),
      reasonCodes: result.reasonCodes.slice(0, 32).map(boundedText),
      ...result.externalAssessmentIds === undefined
        ? {}
        : { externalAssessmentIds: result.externalAssessmentIds.slice(0, 32).map(boundedText) },
    })),
    roleRuns: selectedRoleRuns.map(run => ({
      runId: run.runId,
      attempt: run.attempt,
      role: run.role,
      ...run.assignment === undefined ? {} : { assignment: run.assignment },
      state: run.state,
      ...run.trace === undefined
        ? {}
        : {
            provider: boundedText(run.trace.provider),
            providerRunId: boundedText(run.trace.providerRunId),
            ...run.trace.sessionId === undefined ? {} : { sessionId: boundedText(run.trace.sessionId) },
          },
      ...run.stopReason === undefined ? {} : { stopReason: boundedText(run.stopReason) },
      evidenceRecordIds: run.evidenceRecordIds.slice(0, 32),
    })),
    evidence: selectedEvidence.map(record => ({
      recordId: record.recordId,
      attempt: record.attempt,
      kind: boundedText(record.kind),
      digest: record.digest,
      byteLength: record.byteLength,
      relativePath: boundedText(record.relativePath),
      redacted: record.redacted,
      createdAt: record.createdAt,
    })),
    design: designValue(snapshot),
    roleRunsTruncated: snapshot.roleRuns.length > selectedRoleRuns.length,
    evidenceTruncated: snapshot.evidence.records.length > selectedEvidence.length,
    assuranceResultsTruncated: (snapshot.assuranceResults?.length ?? 0) > selectedAssuranceResults.length,
    legalNextActions: legalNextActions(snapshot),
  }
}

const RECEIPT_OUTPUT = {
  schema: RECEIPT_SCHEMA,
  render: (_args: unknown, value: ReceiptValue) => [{ type: 'text' as const, text: JSON.stringify(value) }],
}

const STATUS_OUTPUT = {
  schema: STATUS_SCHEMA,
  render: (_args: unknown, value: StatusValue) => [{ type: 'text' as const, text: JSON.stringify(value) }],
}

/** Register the six explicit Mission controls over the root Service Capability. */
export function apply(ctx: Context): void {
  ctx.tools.register(strictTool(defineTool({
    name: 'mission_start',
    description:
      'Default top-level entry point when the user asks to implement, fix, refactor, migrate, or run governed '
      + 'release validation in a repository. Call before repository mutation unless the user explicitly requests '
      + 'direct/ordinary mode without a Mission. Do not use for a read-only explanation, review, or diagnosis, '
      + 'and never start a nested Mission from a delegated role. Atomically start one evidence-backed engineering '
      + 'Mission in the calling Agent Session cwd. '
      + 'The host selects repository identity, subagents, models, tools and verification policy. '
      + 'Do not call when a Mission is already non-terminal for this worktree. After acceptance, the Mission '
      + 'runtime owns implementation and verification; do not duplicate that work directly.',
    parameters: {
      objective: { type: 'string', required: true, description: 'Concrete engineering outcome to deliver.' },
      context: { type: 'string', description: 'Optional bounded context not already captured by the objective.' },
      acceptanceCriteria: {
        type: 'array',
        items: { type: 'string' },
        description: 'Observable acceptance criteria.',
      },
      constraints: {
        type: 'array',
        items: { type: 'string' },
        description: 'Explicit implementation or safety constraints.',
      },
    },
    output: RECEIPT_OUTPUT,
    async execute(args, exec) {
      const agent = requireTopLevelAgent(exec, 'mission_start')
      return receiptValue(await ctx.engineeringControlPlane.start(agent, {
        idempotencyKey: startIdempotencyKey(agent, exec.callId),
        objective: args.objective,
        ...args.context === undefined ? {} : { context: args.context },
        ...args.acceptanceCriteria === undefined ? {} : { acceptanceCriteria: args.acceptanceCriteria },
        ...args.constraints === undefined ? {} : { constraints: args.constraints },
      }, exec.signal))
    },
  })))

  ctx.tools.register(strictTool(defineTool({
    name: 'mission_status',
    description:
      'Read the bounded authoritative snapshot of one Mission. Use its exact revision for any subsequent mutation. '
      + 'When legalNextActions includes mission_decide, show the user every design.frontier question with its '
      + 'options, recommendation and design.replySyntax, then wait for the user to answer.',
    parameters: {
      missionId: { type: 'string', required: true, description: 'Exact Mission id returned by mission_start.' },
    },
    output: STATUS_OUTPUT,
    async execute(args, exec) {
      const agent = requireAgent(exec, 'mission_status')
      return statusValue(await ctx.engineeringControlPlane.status(agent, args.missionId, exec.signal))
    },
  })))

  ctx.tools.register(strictTool(defineTool({
    name: 'mission_resume',
    description:
      'Resume an exact BLOCKED Mission revision in the same Attempt. A retryable blocked or canceled external assessment gets a new Provider Invocation; terminal failure, quality rework, and stale revisions are never retried.',
    parameters: {
      missionId: { type: 'string', required: true },
      expectedRevision: { type: 'integer', required: true },
      supplementalContext: { type: 'string', description: 'New information addressing the recorded blocker.' },
    },
    output: RECEIPT_OUTPUT,
    async execute(args, exec) {
      const agent = requireTopLevelAgent(exec, 'mission_resume')
      return receiptValue(await ctx.engineeringControlPlane.resume(agent, {
        missionId: args.missionId,
        expectedRevision: args.expectedRevision,
        ...args.supplementalContext === undefined ? {} : { supplementalContext: args.supplementalContext },
      }, exec.signal))
    },
  })))

  ctx.tools.register(strictTool(defineTool({
    name: 'mission_cancel',
    description:
      'Quiesce execution and terminally cancel an exact non-terminal Mission revision. Files and audit Evidence are preserved.',
    parameters: {
      missionId: { type: 'string', required: true },
      expectedRevision: { type: 'integer', required: true },
      reason: { type: 'string', description: 'Optional human-readable cancellation reason.' },
    },
    output: RECEIPT_OUTPUT,
    async execute(args, exec) {
      const agent = requireTopLevelAgent(exec, 'mission_cancel')
      return receiptValue(await ctx.engineeringControlPlane.cancel(agent, {
        missionId: args.missionId,
        expectedRevision: args.expectedRevision,
        ...args.reason === undefined ? {} : { reason: args.reason },
      }, exec.signal))
    },
  })))

  ctx.tools.register(strictTool(defineTool({
    name: 'mission_rework',
    description:
      'Start a new incremental Attempt from an exact REWORK_REQUIRED revision. Only the Kernel Gate can create that state.',
    parameters: {
      missionId: { type: 'string', required: true },
      expectedRevision: { type: 'integer', required: true },
      instructions: { type: 'string', description: 'Optional incremental rework direction.' },
    },
    output: RECEIPT_OUTPUT,
    async execute(args, exec) {
      const agent = requireTopLevelAgent(exec, 'mission_rework')
      return receiptValue(await ctx.engineeringControlPlane.rework(agent, {
        missionId: args.missionId,
        expectedRevision: args.expectedRevision,
        ...args.instructions === undefined ? {} : { instructions: args.instructions },
      }, exec.signal))
    },
  })))

  ctx.tools.register(strictTool(defineTool({
    name: 'mission_decide',
    description:
      "Record the user's answers to the open Design Frontier of an exact BLOCKED Mission revision whose "
      + 'legalNextActions include mission_decide. First show the user every design.frontier question with its options, '
      + 'recommendation and design.replySyntax. Call only after the user has replied in this turn with the Decision '
      + 'Message grammar: D1=A D2=B for any listed questions, or 全部接受 / accept all for every recommended answer. '
      + 'Pass exactly the mapping the user typed; never choose, infer, complete, or reinterpret answers for the user. '
      + "The host checks the call against the user's own message and rejects anything else.",
    parameters: {
      missionId: { type: 'string', required: true },
      expectedRevision: { type: 'integer', required: true },
      resolutions: {
        type: 'array',
        required: true,
        description: 'The user answers exactly as typed, one entry per answered question.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            decisionId: { type: 'string', required: true, description: 'A design.frontier decisionId such as D1.' },
            optionId: { type: 'string', required: true, description: 'The option letter the user chose.' },
          },
        },
      },
    },
    output: RECEIPT_OUTPUT,
    async execute(args, exec) {
      const agent = requireTopLevelAgent(exec, 'mission_decide')
      return receiptValue(await ctx.engineeringControlPlane.decide(agent, {
        missionId: args.missionId,
        expectedRevision: args.expectedRevision,
        resolutions: args.resolutions.map(resolution => ({
          decisionId: resolution.decisionId,
          optionId: resolution.optionId,
        })),
      }, exec.signal))
    },
  })))

  // Optional interactive surface. The command steers an ordinary user request
  // so the model still exercises the same typed Mission tools and receipts.
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      name: MISSION_COMMAND_NAME,
      // Harness localizes only its built-in commands, so plugin text carries
      // both product languages.
      description: '启动受治理的工程 Mission · Start a governed engineering Mission',
      input: { hint: '<objective>' },
      handler: ({ agent, rawInput }) => {
        if (isDelegatedAgent(agent)) {
          return {
            kind: 'error',
            text: '/mission 只能在顶层会话中使用 · /mission is available only in a top-level session.',
          }
        }
        const objective = rawInput.trim()
        if (objective.length === 0) {
          return { kind: 'error', text: '用法：/mission <目标> · Usage: /mission <objective>' }
        }
        agent.steer(createUserMessage({
          content: [{ type: 'text', text: missionCommandPrompt(objective) }],
          source: { kind: 'dsh-engineering-control-plane', form: 'instructions' },
        }))
        return { kind: 'success', text: '已提交 Mission 请求 · Mission request submitted.' }
      },
    })
  })
}
