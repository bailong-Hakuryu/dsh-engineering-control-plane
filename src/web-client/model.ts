/**
 * Pure view models for the Mission tool cards. A model is a function of one
 * Harness tool-call block only — no Service access, clock, or storage — so a
 * live stream and a replayed session render the same card. Fields are read
 * defensively: truncated streams, error results, and unknown shapes degrade
 * to a plainer card instead of throwing.
 */
import type { MissionCardMessageKey } from './locales.js'

/** Tools whose calls render as Mission cards instead of the generic row. */
export const MISSION_TOOL_CARD_NAMES = Object.freeze([
  'mission_start',
  'mission_status',
  'mission_resume',
  'mission_rework',
  'mission_cancel',
  'mission_decide',
] as const)

type MissionToolName = (typeof MISSION_TOOL_CARD_NAMES)[number]

export type ToolCardState = 'running' | 'ok' | 'error'
export type ToolCardTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

/**
 * Display text: a localized key whose values may themselves be labels, a
 * canonical identifier shown verbatim, or labels joined by a separator.
 */
export type CardLabel =
  | CardText
  | { readonly literal: string }
  | { readonly join: readonly CardLabel[]; readonly separator?: string }

export interface CardText {
  readonly key: MissionCardMessageKey
  readonly values?: Readonly<Record<string, string | number | CardLabel>>
}

export interface CardChip {
  readonly label: CardLabel
  readonly tone: ToolCardTone
}

export interface CardField {
  readonly label: CardLabel
  readonly value: CardLabel
}

export interface ToolCardModel {
  readonly title: CardText
  readonly state: ToolCardState
  readonly summary: readonly CardLabel[]
  readonly chips: readonly CardChip[]
  readonly fields: readonly CardField[]
  readonly errorText: string | null
  readonly rawInput: string
  readonly rawOutput: string | null
}

type Json = Readonly<Record<string, unknown>>
type Body = Pick<ToolCardModel, 'summary' | 'chips' | 'fields'>

interface ToolCallFacts {
  readonly state: ToolCardState
  readonly argsRaw: string
  readonly args: Json
  readonly outputText: string | null
  readonly output: Json
  readonly errorDetail: string | null
}

const EMPTY: Json = Object.freeze({})
const NONE: Body = Object.freeze({ summary: [], chips: [], fields: [] })

function record(value: unknown): Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : EMPTY
}

function parseRecord(raw: string | null): Json {
  if (raw === null) return EMPTY
  try {
    return record(JSON.parse(raw))
  } catch {
    return EMPTY
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

function errorMessage(error: unknown): string | undefined {
  if (typeof error === 'string' && error.trim().length > 0) return error
  const structured = record(error)
  const message = text(structured['message'])
  if (message !== undefined) return message
  const code = text(structured['code'])
  return code
}

/** Normalize a running call or a settled result node (same shape in every supported Harness). */
function readToolCall(block: unknown): ToolCallFacts {
  const node = record(block)
  const settled = node['kind'] === 'tool-result'
  const head = settled ? record(node['call']) : node
  const argsRaw = typeof head['argsRaw'] === 'string' ? head['argsRaw'] : ''
  const args = parseRecord(argsRaw)
  if (!settled) {
    const runningError = errorMessage(node['error'])
    if (runningError !== undefined) {
      return {
        state: 'error',
        argsRaw,
        args,
        outputText: null,
        output: EMPTY,
        errorDetail: runningError,
      }
    }
    return { state: 'running', argsRaw, args, outputText: null, output: EMPTY, errorDetail: null }
  }
  const outputText = list(node['content'])
    .map(record)
    .filter(item => item['type'] === 'text' && typeof item['text'] === 'string')
    .map(item => item['text'] as string)
    .join('\n')
  const structuredError = errorMessage(node['error'])
  const isError = node['isError'] === true || structuredError !== undefined
  return {
    state: isError ? 'error' : 'ok',
    argsRaw,
    args,
    outputText,
    output: isError ? EMPTY : parseRecord(outputText),
    errorDetail: isError ? (outputText.trim().length > 0 ? outputText : (structuredError ?? '')) : null,
  }
}

function literal(value: string): CardLabel {
  return { literal: value }
}

function msg(key: MissionCardMessageKey, values?: CardText['values']): CardText {
  return values === undefined ? { key } : { key, values }
}

/** `mission-4f3a9c21-…` → `mission-4f3a9c21`: enough to tell records apart in one line. */
function shortId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  return /^([a-z]+-[0-9a-f]{8})-/u.exec(value)?.[1] ?? value
}

/** Map a closed enum value onto its message key and tone, ignoring unknown values. */
function lookup<V extends string, K extends MissionCardMessageKey>(
  value: unknown,
  table: Readonly<Record<V, readonly [K, ToolCardTone]>>,
): readonly [K, ToolCardTone] | undefined {
  return typeof value === 'string' && Object.hasOwn(table, value) ? table[value as V] : undefined
}

const STATUS = {
  CREATED: ['status.CREATED', 'info'],
  ANALYZING: ['status.ANALYZING', 'info'],
  PLANNING: ['status.PLANNING', 'info'],
  IMPLEMENTING: ['status.IMPLEMENTING', 'info'],
  VERIFYING: ['status.VERIFYING', 'info'],
  REVIEWING: ['status.REVIEWING', 'info'],
  APPROVED: ['status.APPROVED', 'success'],
  REWORK_REQUIRED: ['status.REWORK_REQUIRED', 'warning'],
  BLOCKED: ['status.BLOCKED', 'warning'],
  CANCELLED: ['status.CANCELLED', 'neutral'],
} as const
const GATE = {
  approved: ['gate.approved', 'success'],
  rework_required: ['gate.rework_required', 'warning'],
  blocked: ['gate.blocked', 'danger'],
} as const
const BLOCKED = {
  needs_input: ['blocked.needs_input', 'warning'],
  host_restarted: ['blocked.host_restarted', 'warning'],
  assurance_execution_unavailable: ['blocked.assurance_execution_unavailable', 'warning'],
  provider_failure: ['blocked.provider_failure', 'warning'],
  command_timeout: ['blocked.command_timeout', 'warning'],
  evidence_incomplete: ['blocked.evidence_incomplete', 'warning'],
  policy_violation: ['blocked.policy_violation', 'danger'],
  design_decision_required: ['blocked.design_decision_required', 'warning'],
  design_budget_exhausted: ['blocked.design_budget_exhausted', 'danger'],
  workspace_changed: ['blocked.workspace_changed', 'warning'],
} as const
const ROLE = {
  planner: ['role.planner', 'neutral'],
  developer: ['role.developer', 'neutral'],
  tester: ['role.tester', 'neutral'],
  reviewer: ['role.reviewer', 'neutral'],
} as const
const ASSIGNMENT = {
  design: ['assignment.design', 'neutral'],
  'design-completeness': ['assignment.design-completeness', 'neutral'],
} as const
const RUN = {
  starting: ['run.starting', 'info'],
  running: ['run.running', 'info'],
  completed: ['run.completed', 'success'],
  failed: ['run.failed', 'danger'],
  aborted: ['run.aborted', 'neutral'],
} as const
const OUTCOME = {
  satisfied: ['outcome.satisfied', 'success'],
  failed: ['outcome.failed', 'danger'],
  indeterminate: ['outcome.indeterminate', 'warning'],
} as const
const ACTION = {
  mission_status: ['action.mission_status', 'neutral'],
  mission_resume: ['action.mission_resume', 'neutral'],
  mission_cancel: ['action.mission_cancel', 'neutral'],
  mission_rework: ['action.mission_rework', 'neutral'],
  mission_decide: ['action.mission_decide', 'neutral'],
} as const

type Table = Parameters<typeof lookup>[1]

function chip(value: unknown, table: Table): CardChip[] {
  const entry = lookup(value, table)
  return entry === undefined ? [] : [{ label: msg(entry[0]), tone: entry[1] }]
}

function label(value: unknown, table: Table): CardLabel[] {
  const entry = lookup(value, table)
  return entry === undefined ? [] : [msg(entry[0])]
}

function missionAndRevision(output: Json): CardLabel[] {
  const id = shortId(text(output['missionId']))
  const revision = count(output['revision'])
  return [
    ...id === undefined ? [] : [literal(id)],
    ...revision === undefined ? [] : [msg('summary.revision', { revision })],
  ]
}

function start({ state, args, output }: ToolCallFacts): Body {
  const objective = text(args['objective'])
  const missionId = text(output['missionId'])
  const accepted = shortId(missionId)
  const revision = count(output['revision'])
  return {
    summary: [
      ...objective === undefined ? [] : [literal(objective)],
      ...accepted === undefined ? [] : [msg('summary.accepted', { id: accepted })],
    ],
    chips: state === 'ok' ? chip(output['status'], STATUS) : [],
    fields: [
      ...objective === undefined ? [] : [{ label: msg('field.objective'), value: literal(objective) }],
      ...state === 'ok' && missionId !== undefined ? [{ label: msg('field.mission'), value: literal(missionId) }] : [],
      ...state === 'ok' && revision !== undefined ? [{ label: msg('field.revision'), value: literal(String(revision)) }] : [],
    ],
  }
}

function status({ state, args, output }: ToolCallFacts): Body {
  if (state !== 'ok') {
    const id = shortId(text(args['missionId']))
    return { summary: id === undefined ? [] : [literal(id)], chips: [], fields: [] }
  }
  const repository = record(output['repository'])
  const branch = text(repository['branch'])
  const head = text(repository['head'])
  const attempt = count(output['attempt'])
  const id = text(output['missionId'])
  const revision = count(output['revision'])
  const roles = list(output['roleRuns']).map(record).flatMap((run) => {
    const role = label(run['role'], ROLE)
    const state = label(run['state'], RUN)
    return role.length === 0 || state.length === 0
      ? []
      : [{ join: [...role, ...label(run['assignment'], ASSIGNMENT), ...state] }]
  })
  const assurance = list(output['assuranceResults']).map(record).flatMap((result) => {
    const requirement = text(result['requirementId'])
    const outcome = label(result['outcome'], OUTCOME)
    // The Provider's own assessments (ADR 0095), looked up with that Provider's tools.
    const external = list(result['externalAssessmentIds']).flatMap(id => {
      const value = text(id)
      return value === undefined ? [] : [literal(value)]
    })
    return requirement === undefined || outcome.length === 0
      ? []
      : [{ join: [literal(requirement), ...outcome, ...external] }]
  })
  const actions = list(output['legalNextActions']).flatMap(action => label(action, ACTION))
  return {
    summary: [
      ...branch === undefined ? [] : [literal(branch)],
      ...attempt === undefined ? [] : [msg('summary.attempt', { attempt })],
    ],
    chips: [
      ...chip(output['status'], STATUS),
      ...chip(record(output['gate'])['kind'], GATE),
      ...chip(record(output['blocked'])['code'], BLOCKED),
    ],
    fields: [
      ...id === undefined ? [] : [{ label: msg('field.mission'), value: literal(id) }],
      ...revision === undefined ? [] : [{ label: msg('field.revision'), value: literal(String(revision)) }],
      ...branch === undefined
        ? []
        : [{
            label: msg('field.branch'),
            value: literal(head === undefined ? branch : `${branch} @ ${head.slice(0, 8)}`),
          }],
      ...roles.length === 0 ? [] : [{ label: msg('field.roles'), value: { join: roles, separator: ' / ' } }],
      ...assurance.length === 0 ? [] : [{ label: msg('field.assurance'), value: { join: assurance, separator: ' / ' } }],
      ...designFields(record(output['design'])),
      ...actions.length === 0 ? [] : [{ label: msg('field.actions'), value: { join: actions } }],
    ],
  }
}

/** One option as `A. label`, preserving the original beside localized Design Closure wording. */
function optionLabel(option: Json, closure: boolean): CardLabel[] {
  const id = text(option['optionId'])
  if (id === undefined) return []
  const closureKey = id === 'A' ? 'design.closure.confirm' : id === 'B' ? 'design.closure.revisit' : undefined
  const original = text(option['label'])
  const localized = closure && closureKey !== undefined
  const name = localized ? msg(closureKey) : literal(original ?? '')
  const consequence = text(option['consequence'])
  return [
    { join: [literal(`${id}.`), name], separator: ' ' },
    ...!localized || original === undefined ? [] : [literal(original)],
    ...consequence === undefined ? [] : [literal(consequence)],
  ]
}

/** Every open question with its options and recommendation, how to reply, and what is decided. */
function designFields(design: Json): CardField[] {
  const frontier = list(design['frontier']).map(record).flatMap((decision) => {
    const id = text(decision['decisionId'])
    const question = text(decision['question'])
    if (id === undefined || question === undefined) return []
    const closure = decision['kind'] === 'design_closure'
    const recommended = text(decision['recommendedOptionId'])
    const rationale = text(decision['recommendationRationale'])
    return [{
      id,
      recommended,
      field: {
        label: literal(id),
        value: {
          join: [
            ...closure ? [msg('design.closure'), literal(question)] : [literal(question)],
            ...list(decision['options']).map(record).flatMap(option => optionLabel(option, closure)),
            ...recommended === undefined ? [] : [msg('design.recommended', { option: recommended })],
            ...rationale === undefined ? [] : [literal(rationale)],
          ],
        },
      },
    }]
  })
  const example = frontier.flatMap(item => item.recommended === undefined ? [] : [`${item.id}=${item.recommended}`])
  const resolved = list(design['resolved']).map(record).flatMap((resolution) => {
    const id = text(resolution['decisionId'])
    const option = text(resolution['optionId'])
    return id === undefined || option === undefined ? [] : [literal(`${id}=${option}`)]
  })
  return [
    ...frontier.map(item => item.field),
    ...example.length === 0 ? [] : [{ label: msg('field.reply'), value: msg('design.reply', { example: example.join(' ') }) }],
    ...resolved.length === 0 ? [] : [{ label: msg('field.decided'), value: { join: resolved, separator: ' ' } }],
  ]
}

function decide({ state, args, output }: ToolCallFacts): Body {
  const answers = list(args['resolutions']).map(record).flatMap((resolution) => {
    const id = text(resolution['decisionId'])
    const option = text(resolution['optionId'])
    return id === undefined || option === undefined ? [] : [`${id}=${option}`]
  })
  const missionId = text(output['missionId']) ?? text(args['missionId'])
  const revision = count(output['revision'])
  return {
    summary: [
      ...answers.length === 0 ? [] : [literal(answers.join(' '))],
      ...state === 'ok' ? missionAndRevision(output) : [],
    ],
    chips: state === 'ok' ? chip(output['status'], STATUS) : [],
    fields: [
      ...missionId === undefined ? [] : [{ label: msg('field.mission'), value: literal(missionId) }],
      ...state === 'ok' && revision !== undefined ? [{ label: msg('field.revision'), value: literal(String(revision)) }] : [],
      ...answers.length === 0 ? [] : [{ label: msg('field.answers'), value: literal(answers.join(' ')) }],
    ],
  }
}

function receipt({ state, args, output }: ToolCallFacts): Body {
  const missionId = text(output['missionId']) ?? text(args['missionId'])
  const note = text(args['reason']) ?? text(args['instructions']) ?? text(args['supplementalContext'])
  if (state !== 'ok') {
    const id = shortId(missionId)
    return {
      summary: id === undefined ? [] : [literal(id)],
      chips: [],
      fields: [
        ...missionId === undefined ? [] : [{ label: msg('field.mission'), value: literal(missionId) }],
        ...note === undefined ? [] : [{ label: msg('field.reason'), value: literal(note) }],
      ],
    }
  }
  const revision = count(output['revision'])
  return {
    summary: missionAndRevision(output),
    chips: chip(output['status'], STATUS),
    fields: [
      ...missionId === undefined ? [] : [{ label: msg('field.mission'), value: literal(missionId) }],
      ...revision === undefined ? [] : [{ label: msg('field.revision'), value: literal(String(revision)) }],
      ...note === undefined ? [] : [{ label: msg('field.reason'), value: literal(note) }],
    ],
  }
}

const CARDS: Readonly<Record<MissionToolName, readonly [MissionCardMessageKey, (facts: ToolCallFacts) => Body]>> = {
  mission_start: ['title.start', start],
  mission_status: ['title.status', status],
  mission_resume: ['title.resume', receipt],
  mission_rework: ['title.rework', receipt],
  mission_cancel: ['title.cancel', receipt],
  mission_decide: ['title.decide', decide],
}

/** Build the card model for one Mission tool call block. */
export function missionToolCard(toolName: MissionToolName | string, block: unknown): ToolCardModel {
  const facts = readToolCall(block)
  const card = Object.hasOwn(CARDS, toolName) ? CARDS[toolName as MissionToolName] : undefined
  const body = card === undefined ? NONE : card[1](facts)
  return {
    title: msg(card?.[0] ?? 'title.status'),
    state: facts.state,
    summary: body.summary,
    chips: facts.state === 'error' ? [] : body.chips,
    fields: body.fields,
    errorText: facts.state === 'error' ? (facts.errorDetail ?? facts.outputText ?? '').split('\n')[0] ?? '' : null,
    rawInput: facts.argsRaw,
    rawOutput: facts.outputText,
  }
}
