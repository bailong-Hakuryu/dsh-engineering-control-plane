import { createHash } from 'node:crypto'
import type {
  DecisionAuthority,
  DecisionMessageConsumption,
  DesignDecisionCategory,
  DesignDecisionDraft,
  DesignDecisionRecord,
  DesignLedger,
  EffectiveDesignBudgets,
  MissionId,
  MissionProtocolVersion,
  MissionSnapshot,
  PlannerChoiceDraft,
} from './types.js'

/** Design Closure answers; only confirmation closes the design (ADR 0027). */
export const DESIGN_CLOSURE_CONFIRM = 'A'
export const DESIGN_CLOSURE_REVISIT = 'B'

const CATEGORIES = new Set<DesignDecisionCategory>([
  'scope',
  'behavior',
  'interface',
  'compatibility',
  'security',
  'governance',
])
const SUBJECT_KEY = /^[a-z0-9][a-z0-9._-]{0,79}$/u
const OPTION_ID = /^[A-F]$/u
const MAX_QUESTION_CHARS = 2_000
const MAX_LABEL_CHARS = 300
const MAX_TEXT_CHARS = 2_000
const MAX_PLANNER_CHOICES = 128
const RESERVED_CLOSURE_PREFIX = 'design.closure.'

/** What the Runner must do next to close the design of the current phase. */
export type DesignStep = 'planner_design' | 'design_review' | 'closed'

export function emptyDesignLedger(): DesignLedger {
  return { schemaVersion: 1, rounds: [], decisions: [], plannerChoices: [], resolutions: [], closures: [] }
}

/** Missions accepted before Protocol Versions existed are v1 (ADR 0026). */
export function protocolVersionOf(snapshot: MissionSnapshot): MissionProtocolVersion {
  return snapshot.protocolVersion ?? 1
}

function openDecisions(ledger: DesignLedger): readonly DesignDecisionRecord[] {
  const resolved = new Set(ledger.resolutions.map(resolution => resolution.decisionId))
  return ledger.decisions.filter(decision => !resolved.has(decision.decisionId))
}

/** Every unresolved question; a Frontier Round presents all of them at once (ADR 0013). */
export function designFrontier(snapshot: MissionSnapshot): readonly DesignDecisionRecord[] {
  return snapshot.designLedger === undefined ? [] : openDecisions(snapshot.designLedger)
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** Bind an answer to the exact questions, options and recommendations the user saw. */
export function frontierDigest(decisions: readonly DesignDecisionRecord[]): string {
  const view = decisions.map(decision => ({
    decisionId: decision.decisionId,
    kind: decision.kind,
    category: decision.category,
    subjectKey: decision.subjectKey,
    question: decision.question,
    options: decision.options.map(option => ({
      optionId: option.optionId,
      label: option.label,
      consequence: option.consequence,
    })),
    recommendedOptionId: decision.recommendedOptionId,
    recommendationRationale: decision.recommendationRationale,
  }))
  return `sha256:${createHash('sha256').update(canonicalJson(view)).digest('hex')}`
}

/** Closed exactly when the latest Design Closure covers every recorded round. */
export function designClosed(ledger: DesignLedger): boolean {
  const last = ledger.closures.at(-1)
  return last !== undefined && last.throughRound === ledger.rounds.length
}

/** User Decisions asked after the latest confirmed Design Closure. */
export function uncoveredUserDecisions(ledger: DesignLedger): readonly DesignDecisionRecord[] {
  const coveredThrough = ledger.closures.at(-1)?.throughRound ?? 0
  return ledger.decisions.filter(decision => decision.kind === 'user_decision' && decision.round > coveredThrough)
}

/** Choose the next Design Protocol step for a v2 Mission in ANALYZING or PLANNING. */
export function nextDesignStep(snapshot: MissionSnapshot): DesignStep {
  const ledger = snapshot.designLedger
  if (ledger === undefined) throw new Error('Mission has no Design Ledger')
  if (openDecisions(ledger).length > 0) throw new Error('Design Frontier is still open')
  const last = ledger.rounds.at(-1)
  if (last?.source === 'closure') {
    const answer = ledger.resolutions.find(resolution => resolution.decisionId === last.decisionIds[0])
    if (answer?.optionId === DESIGN_CLOSURE_REVISIT) return 'planner_design'
  }
  if (designClosed(ledger)) return 'closed'
  const designed = ledger.rounds.some(round => round.source === 'planner' && round.attempt === snapshot.attempt)
  if (snapshot.status === 'ANALYZING' && !designed) return 'planner_design'
  return 'design_review'
}

function boundedText(value: unknown, label: string, maxChars: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${label} must be a non-empty string`)
  if (value.length > maxChars) throw new Error(`${label} exceeds ${maxChars} characters`)
  return value
}

function subjectKey(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SUBJECT_KEY.test(value)) {
    throw new Error(`${label} must be a lowercase key of letters, digits, '.', '_' or '-'`)
  }
  if (value.startsWith(RESERVED_CLOSURE_PREFIX)) {
    throw new Error(`${label} cannot use reserved prefix '${RESERVED_CLOSURE_PREFIX}'`)
  }
  return value
}

/** Detach and validate proposed questions and choices; the message names the first violation. */
export function validateDesignDrafts(
  ledger: DesignLedger,
  decisions: readonly DesignDecisionDraft[],
  plannerChoices: readonly PlannerChoiceDraft[],
): { readonly decisions: readonly DesignDecisionDraft[]; readonly plannerChoices: readonly PlannerChoiceDraft[] } {
  const askedKeys = new Set(ledger.decisions.map(decision => decision.subjectKey))
  const roundKeys = new Set<string>()
  const detachedDecisions = decisions.map((decision, index) => {
    const label = `decisions[${index}]`
    const key = subjectKey(decision.subjectKey, `${label}.subjectKey`)
    if (askedKeys.has(key) || roundKeys.has(key)) throw new Error(`${label}.subjectKey '${key}' was already asked`)
    roundKeys.add(key)
    if (!CATEGORIES.has(decision.category)) throw new Error(`${label}.category is invalid`)
    if (!Array.isArray(decision.options) || decision.options.length < 2 || decision.options.length > 6) {
      throw new Error(`${label} needs between 2 and 6 options`)
    }
    const optionIds = new Set<string>()
    const options = decision.options.map((option, optionIndex) => {
      const optionLabel = `${label}.options[${optionIndex}]`
      if (typeof option.optionId !== 'string' || !OPTION_ID.test(option.optionId)) {
        throw new Error(`${optionLabel}.optionId must be one letter from A to F`)
      }
      if (optionIds.has(option.optionId)) throw new Error(`${optionLabel}.optionId is duplicated`)
      optionIds.add(option.optionId)
      return {
        optionId: option.optionId,
        label: boundedText(option.label, `${optionLabel}.label`, MAX_LABEL_CHARS),
        ...option.consequence === undefined
          ? {}
          : { consequence: boundedText(option.consequence, `${optionLabel}.consequence`, MAX_TEXT_CHARS) },
      }
    })
    if (!optionIds.has(decision.recommendedOptionId)) throw new Error(`${label}.recommendedOptionId is not an option`)
    return {
      subjectKey: key,
      category: decision.category,
      question: boundedText(decision.question, `${label}.question`, MAX_QUESTION_CHARS),
      options,
      recommendedOptionId: decision.recommendedOptionId,
      recommendationRationale: boundedText(
        decision.recommendationRationale,
        `${label}.recommendationRationale`,
        MAX_TEXT_CHARS,
      ),
    }
  })
  if (ledger.plannerChoices.length + plannerChoices.length > MAX_PLANNER_CHOICES) {
    throw new Error(`plannerChoices would exceed maximum of ${MAX_PLANNER_CHOICES} entries`)
  }
  const detachedChoices = plannerChoices.map((choice, index) => {
    const label = `plannerChoices[${index}]`
    const key = subjectKey(choice.subjectKey, `${label}.subjectKey`)
    if (askedKeys.has(key) || roundKeys.has(key)) {
      throw new Error(`${label}.subjectKey '${key}' belongs to a User Decision`)
    }
    roundKeys.add(key)
    return {
      subjectKey: key,
      choice: boundedText(choice.choice, `${label}.choice`, MAX_TEXT_CHARS),
      rationale: boundedText(choice.rationale, `${label}.rationale`, MAX_TEXT_CHARS),
    }
  })
  return { decisions: detachedDecisions, plannerChoices: detachedChoices }
}

/** Describe the first Design Budget a new round would exceed, if any. */
export function designBudgetViolation(
  ledger: DesignLedger,
  questionCount: number,
  budgets: EffectiveDesignBudgets,
): string | undefined {
  const maxTotalRounds = Math.max(budgets.maxRounds * 4, 64)
  if (ledger.rounds.length + 1 > maxTotalRounds) {
    return `A new Design Round would exceed the total round ceiling ${maxTotalRounds}`
  }
  if (questionCount === 0) return undefined
  const questionRounds = ledger.rounds.filter(round => round.source !== 'closure' && round.decisionIds.length > 0).length
  if (questionRounds + 1 > budgets.maxRounds) {
    return `A new Frontier Round would exceed maxRounds ${budgets.maxRounds}`
  }
  if (questionCount > budgets.maxQuestionsPerRound) {
    return `${questionCount} questions exceed maxQuestionsPerRound ${budgets.maxQuestionsPerRound}`
  }
  const asked = ledger.decisions.filter(decision => decision.kind === 'user_decision').length
  if (asked + questionCount > budgets.maxQuestions) {
    return `${asked + questionCount} User Decisions would exceed maxQuestions ${budgets.maxQuestions}`
  }
  return undefined
}

/** The consumption a `decide` command records for its Decision Message (ADR 0098). */
export function decisionMessageConsumption(
  missionId: MissionId,
  authority: DecisionAuthority,
  consumedAt: string,
): DecisionMessageConsumption {
  return {
    messageId: authority.messageId,
    missionId,
    sessionId: authority.sessionId,
    messageDigest: authority.messageDigest,
    frontierDigest: authority.frontierDigest,
    missionRevision: authority.missionRevision,
    consumedAt,
  }
}

/** True when two consumptions agree on every binding. */
export function sameDecisionMessageConsumption(
  left: DecisionMessageConsumption,
  right: DecisionMessageConsumption,
): boolean {
  return left.messageId === right.messageId
    && left.missionId === right.missionId
    && left.sessionId === right.sessionId
    && left.messageDigest === right.messageDigest
    && left.frontierDigest === right.frontierDigest
    && left.missionRevision === right.missionRevision
    && left.consumedAt === right.consumedAt
}

/** One Mission's derivable consumptions and the messages whose resolutions disagree. */
export interface LedgerDecisionMessages {
  readonly consumptions: readonly DecisionMessageConsumption[]
  readonly conflictingMessageIds: readonly string[]
}

/**
 * Derive one consumption per Decision Message resolved in this Mission's
 * Ledger, in Ledger order. Resolutions of one message that disagree on
 * Session, digests, or revision cannot come from one `decide` command; such a
 * message is reported as conflicting instead of being derived.
 */
function requireConsumptionField(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`Decision Message consumption ${label} must be a non-empty string`)
  }
  return value
}

export function inspectLedgerDecisionMessages(snapshot: MissionSnapshot): LedgerDecisionMessages {
  const byMessage = new Map<string, DecisionMessageConsumption>()
  const conflicting = new Set<string>()
  for (const resolution of snapshot.designLedger?.resolutions ?? []) {
    if (typeof resolution !== 'object' || resolution === null || typeof resolution.authority !== 'object' || resolution.authority === null) {
      throw new TypeError('Decision Resolution authority is missing or malformed')
    }
    const derived = decisionMessageConsumption(snapshot.missionId, resolution.authority, resolution.resolvedAt)
    requireConsumptionField(derived.messageId, 'messageId')
    requireConsumptionField(derived.missionId, 'missionId')
    requireConsumptionField(derived.sessionId, 'sessionId')
    requireConsumptionField(derived.messageDigest, 'messageDigest')
    requireConsumptionField(derived.frontierDigest, 'frontierDigest')
    requireConsumptionField(derived.consumedAt, 'consumedAt')
    if (!Number.isSafeInteger(derived.missionRevision) || derived.missionRevision < 1) {
      throw new TypeError('Decision Message consumption missionRevision must be a positive safe integer')
    }
    const prior = byMessage.get(derived.messageId)
    if (prior === undefined) {
      byMessage.set(derived.messageId, derived)
    } else if (
      prior.sessionId !== derived.sessionId
      || prior.messageDigest !== derived.messageDigest
      || prior.frontierDigest !== derived.frontierDigest
      || prior.missionRevision !== derived.missionRevision
      || prior.consumedAt !== derived.consumedAt
    ) {
      conflicting.add(derived.messageId)
    }
  }
  return {
    consumptions: [...byMessage.values()].filter(consumption => !conflicting.has(consumption.messageId)),
    conflictingMessageIds: [...conflicting],
  }
}

/** One consumption per Decision Message in this Mission's Ledger; a conflicting message throws. */
export function ledgerDecisionMessageConsumptions(snapshot: MissionSnapshot): readonly DecisionMessageConsumption[] {
  const ledger = inspectLedgerDecisionMessages(snapshot)
  const conflict = ledger.conflictingMessageIds[0]
  if (conflict !== undefined) {
    throw new Error(`Decision Message '${conflict}' has conflicting resolutions in Mission '${snapshot.missionId}'`)
  }
  return ledger.consumptions
}

/** Every consumption across the Store; a message resolved by two Missions throws. */
export function decisionMessageConsumptions(
  snapshots: readonly MissionSnapshot[],
): readonly DecisionMessageConsumption[] {
  const all = new Map<string, DecisionMessageConsumption>()
  for (const snapshot of snapshots) {
    for (const consumption of ledgerDecisionMessageConsumptions(snapshot)) {
      if (all.has(consumption.messageId)) {
        throw new Error(`Decision Message '${consumption.messageId}' was consumed by more than one Mission`)
      }
      all.set(consumption.messageId, consumption)
    }
  }
  return [...all.values()]
}
