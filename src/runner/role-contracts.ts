import { emptyDesignLedger, validateDesignDrafts } from '../kernel/design-ledger.js'
import type {
  DesignDecisionDraft,
  PlannerChoiceDraft,
  RoleName,
} from '../kernel/types.js'

export interface PlannerOutput {
  readonly schemaVersion: 1
  readonly outcome: 'planned' | 'needs_input'
  readonly summary: string
  readonly steps: readonly {
    readonly id: string
    readonly objective: string
    readonly acceptanceSignals: readonly string[]
  }[]
  readonly risks: readonly string[]
  readonly verificationFocus: readonly string[]
  readonly question?: string
}

export interface DeveloperOutput {
  readonly schemaVersion: 1
  readonly outcome: 'implemented' | 'needs_input'
  readonly summary: string
  readonly changedAreas: readonly string[]
  readonly notes: readonly string[]
  readonly question?: string
}

export interface RoleFinding {
  readonly code: string
  readonly severity: 'blocking' | 'non_blocking'
  readonly evidence?: string
}

export interface AssessmentOutput {
  readonly schemaVersion: 1
  readonly outcome: 'assessed' | 'reviewed' | 'needs_input'
  readonly summary: string
  readonly findings: readonly RoleFinding[]
  readonly question?: string
}

export type RoleOutput = PlannerOutput | DeveloperOutput | AssessmentOutput

const stringSchema = { type: 'string' } as const
const stringArraySchema = { type: 'array', items: stringSchema } as const
const findingSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    code: stringSchema,
    severity: { type: 'string', enum: ['blocking', 'non_blocking'] },
    evidence: stringSchema,
  },
  required: ['code', 'severity'],
} as const

/** Strict Harness-compatible object schemas; no role can author an approval field. */
export const ROLE_OUTPUT_SCHEMAS: Readonly<Record<RoleName, Readonly<Record<string, unknown>>>> = {
  planner: {
    type: 'object',
    additionalProperties: false,
    properties: {
      schemaVersion: { type: 'integer', const: 1 },
      outcome: { type: 'string', enum: ['planned', 'needs_input'] },
      summary: stringSchema,
      steps: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: stringSchema,
            objective: stringSchema,
            acceptanceSignals: stringArraySchema,
          },
          required: ['id', 'objective', 'acceptanceSignals'],
        },
      },
      risks: stringArraySchema,
      verificationFocus: stringArraySchema,
      question: stringSchema,
    },
    required: ['schemaVersion', 'outcome', 'summary', 'steps', 'risks', 'verificationFocus'],
  },
  developer: {
    type: 'object',
    additionalProperties: false,
    properties: {
      schemaVersion: { type: 'integer', const: 1 },
      outcome: { type: 'string', enum: ['implemented', 'needs_input'] },
      summary: stringSchema,
      changedAreas: stringArraySchema,
      notes: stringArraySchema,
      question: stringSchema,
    },
    required: ['schemaVersion', 'outcome', 'summary', 'changedAreas', 'notes'],
  },
  tester: {
    type: 'object',
    additionalProperties: false,
    properties: {
      schemaVersion: { type: 'integer', const: 1 },
      outcome: { type: 'string', enum: ['assessed', 'needs_input'] },
      summary: stringSchema,
      findings: { type: 'array', items: findingSchema },
      question: stringSchema,
    },
    required: ['schemaVersion', 'outcome', 'summary', 'findings'],
  },
  reviewer: {
    type: 'object',
    additionalProperties: false,
    properties: {
      schemaVersion: { type: 'integer', const: 1 },
      outcome: { type: 'string', enum: ['reviewed', 'needs_input'] },
      summary: stringSchema,
      findings: { type: 'array', items: findingSchema },
      question: stringSchema,
    },
    required: ['schemaVersion', 'outcome', 'summary', 'findings'],
  },
}

const ROLE_KEYS: Readonly<Record<RoleName, readonly string[]>> = {
  planner: ['outcome', 'question', 'risks', 'schemaVersion', 'steps', 'summary', 'verificationFocus'],
  developer: ['changedAreas', 'notes', 'outcome', 'question', 'schemaVersion', 'summary'],
  tester: ['findings', 'outcome', 'question', 'schemaVersion', 'summary'],
  reviewer: ['findings', 'outcome', 'question', 'schemaVersion', 'summary'],
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[]): void {
  const allowedSet = new Set(allowed)
  const unknown = Object.keys(value).find(key => !allowedSet.has(key))
  if (unknown !== undefined) throw new Error(`role output contains unknown field '${unknown}'`)
  const missing = required.find(key => !Object.hasOwn(value, key))
  if (missing !== undefined) throw new Error(`role output is missing '${missing}'`)
}

function nonemptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${label} must be a non-empty string`)
  return value
}

function optionalQuestion(value: Record<string, unknown>, needsInput: boolean): string | undefined {
  const question = value.question
  if (question === undefined) {
    if (needsInput) throw new Error('needs_input role output requires question')
    return undefined
  }
  if (!needsInput && typeof question === 'string' && question.trim().length === 0) return undefined
  return nonemptyString(question, 'question')
}

function stringArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
  return value.map((item, index) => nonemptyString(item, `${label}[${index}]`))
}

function findings(value: unknown): readonly RoleFinding[] {
  if (!Array.isArray(value)) throw new Error('findings must be an array')
  return value.map((item, index) => {
    const row = object(item, `findings[${index}]`)
    exactKeys(row, ['code', 'evidence', 'severity'], ['code', 'severity'])
    const severity = row.severity
    if (severity !== 'blocking' && severity !== 'non_blocking') throw new Error(`findings[${index}].severity is invalid`)
    return {
      code: nonemptyString(row.code, `findings[${index}].code`),
      severity,
      ...row.evidence === undefined ? {} : { evidence: nonemptyString(row.evidence, `findings[${index}].evidence`) },
    }
  })
}

/** Validate even provider-validated structured output at the Kernel Adapter boundary. */
export function validateRoleOutput(role: RoleName, candidate: unknown): RoleOutput {
  const value = object(candidate, `${role} output`)
  if (value.schemaVersion !== 1) throw new Error(`${role} output schemaVersion must be 1`)
  if (role === 'planner') {
    exactKeys(value, ROLE_KEYS.planner, ['schemaVersion', 'outcome', 'summary', 'steps', 'risks', 'verificationFocus'])
    if (value.outcome !== 'planned' && value.outcome !== 'needs_input') throw new Error('planner outcome is invalid')
    if (!Array.isArray(value.steps)) throw new Error('planner steps must be an array')
    const steps = value.steps.map((item, index) => {
      const step = object(item, `steps[${index}]`)
      exactKeys(step, ['acceptanceSignals', 'id', 'objective'], ['acceptanceSignals', 'id', 'objective'])
      return {
        id: nonemptyString(step.id, `steps[${index}].id`),
        objective: nonemptyString(step.objective, `steps[${index}].objective`),
        acceptanceSignals: stringArray(step.acceptanceSignals, `steps[${index}].acceptanceSignals`),
      }
    })
    if (value.outcome === 'planned' && steps.length === 0) throw new Error('planned output requires at least one step')
    const question = optionalQuestion(value, value.outcome === 'needs_input')
    return {
      schemaVersion: 1,
      outcome: value.outcome,
      summary: nonemptyString(value.summary, 'summary'),
      steps,
      risks: stringArray(value.risks, 'risks'),
      verificationFocus: stringArray(value.verificationFocus, 'verificationFocus'),
      ...question === undefined ? {} : { question },
    }
  }
  if (role === 'developer') {
    exactKeys(value, ROLE_KEYS.developer, ['schemaVersion', 'outcome', 'summary', 'changedAreas', 'notes'])
    if (value.outcome !== 'implemented' && value.outcome !== 'needs_input') throw new Error('developer outcome is invalid')
    const question = optionalQuestion(value, value.outcome === 'needs_input')
    return {
      schemaVersion: 1,
      outcome: value.outcome,
      summary: nonemptyString(value.summary, 'summary'),
      changedAreas: stringArray(value.changedAreas, 'changedAreas'),
      notes: stringArray(value.notes, 'notes'),
      ...question === undefined ? {} : { question },
    }
  }
  exactKeys(value, ROLE_KEYS[role], ['schemaVersion', 'outcome', 'summary', 'findings'])
  const expected = role === 'tester' ? 'assessed' : 'reviewed'
  if (value.outcome !== expected && value.outcome !== 'needs_input') throw new Error(`${role} outcome is invalid`)
  const outcome = value.outcome as 'assessed' | 'reviewed' | 'needs_input'
  const question = optionalQuestion(value, value.outcome === 'needs_input')
  return {
    schemaVersion: 1,
    outcome,
    summary: nonemptyString(value.summary, 'summary'),
    findings: findings(value.findings),
    ...question === undefined ? {} : { question },
  }
}

/** v2 Planner design pass in ANALYZING (ADR 0013). */
export interface PlannerDesignOutput {
  readonly schemaVersion: 1
  readonly outcome: 'design_ready' | 'needs_decision'
  readonly summary: string
  readonly decisions: readonly DesignDecisionDraft[]
  readonly plannerChoices: readonly PlannerChoiceDraft[]
  readonly observations: readonly string[]
}

/** v2 Planner that asks User Decisions instead of planning. */
export interface PlannerDecisionOutput {
  readonly schemaVersion: 1
  readonly outcome: 'needs_decision'
  readonly summary: string
  readonly decisions: readonly DesignDecisionDraft[]
  readonly plannerChoices: readonly PlannerChoiceDraft[]
}

/** Independent design-completeness review (ADR 0027). */
export interface DesignReviewOutput {
  readonly schemaVersion: 1
  readonly outcome: 'complete' | 'needs_decision'
  readonly summary: string
  readonly decisions: readonly DesignDecisionDraft[]
  readonly findings: readonly RoleFinding[]
}

/** Output contract selected by Role, Protocol Version and Design Protocol assignment. */
export type RoleContract = RoleName | 'planner-v2' | 'planner-design' | 'design-review'

export type ContractOutput = RoleOutput | PlannerDecisionOutput | PlannerDesignOutput | DesignReviewOutput

const OPTION_IDS = ['A', 'B', 'C', 'D', 'E', 'F'] as const
const DECISION_KEYS = [
  'category',
  'options',
  'question',
  'recommendationRationale',
  'recommendedOptionId',
  'subjectKey',
] as const
const decisionSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    subjectKey: { type: 'string', description: 'Lowercase topic key such as scope.postinstall; each topic is asked once.' },
    category: {
      type: 'string',
      enum: ['scope', 'behavior', 'interface', 'compatibility', 'security', 'governance'],
    },
    question: stringSchema,
    options: {
      type: 'array',
      description: 'Two to six distinct answers.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          optionId: { type: 'string', enum: OPTION_IDS },
          label: stringSchema,
          consequence: stringSchema,
        },
        required: ['optionId', 'label'],
      },
    },
    recommendedOptionId: { type: 'string', enum: OPTION_IDS },
    recommendationRationale: stringSchema,
  },
  required: [...DECISION_KEYS],
} as const
const plannerChoiceSchema = {
  type: 'object',
  additionalProperties: false,
  properties: { subjectKey: stringSchema, choice: stringSchema, rationale: stringSchema },
  required: ['subjectKey', 'choice', 'rationale'],
} as const
const plannerSchema = ROLE_OUTPUT_SCHEMAS.planner as {
  readonly properties: Readonly<Record<string, unknown>>
  readonly required: readonly string[]
}

/** Strict schemas for every Role contract; no contract can author approval or a user answer. */
export const ROLE_CONTRACT_SCHEMAS: Readonly<Record<RoleContract, Readonly<Record<string, unknown>>>> = {
  ...ROLE_OUTPUT_SCHEMAS,
  'planner-v2': {
    ...plannerSchema,
    properties: {
      ...plannerSchema.properties,
      outcome: { type: 'string', enum: ['planned', 'needs_input', 'needs_decision'] },
      decisions: { type: 'array', items: decisionSchema },
      plannerChoices: { type: 'array', items: plannerChoiceSchema },
    },
  },
  'planner-design': {
    type: 'object',
    additionalProperties: false,
    properties: {
      schemaVersion: { type: 'integer', const: 1 },
      outcome: { type: 'string', enum: ['design_ready', 'needs_decision'] },
      summary: stringSchema,
      decisions: { type: 'array', items: decisionSchema },
      plannerChoices: { type: 'array', items: plannerChoiceSchema },
      observations: stringArraySchema,
    },
    required: ['schemaVersion', 'outcome', 'summary', 'decisions', 'plannerChoices', 'observations'],
  },
  'design-review': {
    type: 'object',
    additionalProperties: false,
    properties: {
      schemaVersion: { type: 'integer', const: 1 },
      outcome: { type: 'string', enum: ['complete', 'needs_decision'] },
      summary: stringSchema,
      decisions: { type: 'array', items: decisionSchema },
      findings: { type: 'array', items: findingSchema },
    },
    required: ['schemaVersion', 'outcome', 'summary', 'decisions', 'findings'],
  },
}

function designDrafts(
  decisions: unknown,
  plannerChoices: unknown,
): { readonly decisions: readonly DesignDecisionDraft[]; readonly plannerChoices: readonly PlannerChoiceDraft[] } {
  if (!Array.isArray(decisions)) throw new Error('decisions must be an array')
  if (!Array.isArray(plannerChoices)) throw new Error('plannerChoices must be an array')
  decisions.forEach((item, index) => {
    const row = object(item, `decisions[${index}]`)
    exactKeys(row, DECISION_KEYS, DECISION_KEYS)
    if (!Array.isArray(row.options)) throw new Error(`decisions[${index}].options must be an array`)
    row.options.forEach((option, optionIndex) => exactKeys(
      object(option, `decisions[${index}].options[${optionIndex}]`),
      ['consequence', 'label', 'optionId'],
      ['label', 'optionId'],
    ))
  })
  plannerChoices.forEach((item, index) => {
    const keys = ['choice', 'rationale', 'subjectKey']
    exactKeys(object(item, `plannerChoices[${index}]`), keys, keys)
  })
  return validateDesignDrafts(
    emptyDesignLedger(),
    decisions as DesignDecisionDraft[],
    plannerChoices as PlannerChoiceDraft[],
  )
}

function requireDecisionsMatchOutcome(needsDecision: boolean, count: number, readyOutcome: string): void {
  if (needsDecision && count === 0) throw new Error('needs_decision requires at least one decision')
  if (!needsDecision && count > 0) throw new Error(`${readyOutcome} must not ask decisions`)
}

/** Validate one contract's output at the Kernel Adapter boundary. */
export function validateContractOutput(contract: RoleContract, candidate: unknown): ContractOutput {
  if (contract !== 'planner-v2' && contract !== 'planner-design' && contract !== 'design-review') {
    return validateRoleOutput(contract, candidate)
  }
  const value = object(candidate, `${contract} output`)
  if (value.schemaVersion !== 1) throw new Error(`${contract} output schemaVersion must be 1`)
  if (contract === 'planner-v2') {
    const { decisions = [], plannerChoices = [], ...plan } = value
    if (value.outcome !== 'needs_decision') {
      const asked = !Array.isArray(decisions) || decisions.length > 0
        || !Array.isArray(plannerChoices) || plannerChoices.length > 0
      if (asked) throw new Error('only needs_decision may ask decisions or record planner choices')
      return validateRoleOutput('planner', plan)
    }
    exactKeys(value, [...ROLE_KEYS.planner, 'decisions', 'plannerChoices'], ['schemaVersion', 'outcome', 'summary', 'decisions'])
    const drafts = designDrafts(decisions, plannerChoices)
    requireDecisionsMatchOutcome(true, drafts.decisions.length, 'planned')
    return { schemaVersion: 1, outcome: 'needs_decision', summary: nonemptyString(value.summary, 'summary'), ...drafts }
  }
  if (contract === 'planner-design') {
    const keys = ['decisions', 'observations', 'outcome', 'plannerChoices', 'schemaVersion', 'summary']
    exactKeys(value, keys, keys)
    if (value.outcome !== 'design_ready' && value.outcome !== 'needs_decision') {
      throw new Error('planner-design outcome is invalid')
    }
    const drafts = designDrafts(value.decisions, value.plannerChoices)
    requireDecisionsMatchOutcome(value.outcome === 'needs_decision', drafts.decisions.length, 'design_ready')
    return {
      schemaVersion: 1,
      outcome: value.outcome,
      summary: nonemptyString(value.summary, 'summary'),
      ...drafts,
      observations: stringArray(value.observations, 'observations'),
    }
  }
  const keys = ['decisions', 'findings', 'outcome', 'schemaVersion', 'summary']
  exactKeys(value, keys, keys)
  if (value.outcome !== 'complete' && value.outcome !== 'needs_decision') throw new Error('design-review outcome is invalid')
  const drafts = designDrafts(value.decisions, [])
  requireDecisionsMatchOutcome(value.outcome === 'needs_decision', drafts.decisions.length, 'complete')
  const reviewFindings = findings(value.findings)
  if (value.outcome === 'complete' && reviewFindings.some(finding => finding.severity === 'blocking')) {
    throw new Error('complete must not carry blocking design findings')
  }
  return {
    schemaVersion: 1,
    outcome: value.outcome,
    summary: nonemptyString(value.summary, 'summary'),
    decisions: drafts.decisions,
    findings: reviewFindings,
  }
}
