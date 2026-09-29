import { createHash } from 'node:crypto'
import { designFrontier, frontierDigest } from '../kernel/design-ledger.js'
import { MissionError } from '../kernel/errors.js'
import type {
  DecisionAuthority,
  DesignDecisionRecord,
  MissionSnapshot,
} from '../kernel/types.js'

/** One resolution as the model passes it to `mission_decide`. */
export interface DecisionResolutionInput {
  readonly decisionId: string
  readonly optionId: string
}

/** A Decision Message the host can map without model judgment (ADR 0022). */
export interface ParsedDecisionMessage {
  readonly grammar: DecisionAuthority['grammar']
  readonly resolutions: readonly DecisionResolutionInput[]
}

interface SessionEventLike {
  readonly type: string
  /** Unix epoch milliseconds when the Harness appended the event. */
  readonly time?: number
  readonly data?: unknown
}

interface HumanMessage {
  readonly message: Record<string, unknown>
  readonly time: number | undefined
}

/**
 * The Harness Session facts Decision Authority reads. Harness `0.1.2-alpha.4`
 * replaced the `events` getter with `snapshotEvents()`; either shape works.
 */
export interface DecisionSession {
  readonly id: string
  readonly header: { readonly origin?: string }
  readonly events?: readonly SessionEventLike[]
  readonly snapshotEvents?: () => readonly SessionEventLike[]
}

export interface DeriveDecisionAuthorityInput {
  readonly session: DecisionSession
  readonly snapshot: MissionSnapshot
  readonly resolutions: readonly DecisionResolutionInput[]
}

const ACCEPT_ALL = /^(?:全部接受|接受全部|accept\s+all)[\s。.!！]*$/iu
const MAPPING = /^(?:\s*D\d+\s*[=＝:：]\s*[A-F]\s*[,，;；、]?)+\s*$/iu
const PAIR = /(D\d+)\s*[=＝:：]\s*([A-F])/giu

function deny(snapshot: MissionSnapshot, message: string): MissionError {
  return new MissionError('decision_authority_denied', message, {
    missionId: snapshot.missionId,
    status: snapshot.status,
    currentRevision: snapshot.revision,
  })
}

/**
 * Map a Decision Message onto the current Frontier, or return undefined when
 * the text is anything other than the host grammar: `D1=A D2=B` or
 * `全部接受` / `accept all` (every recommended answer).
 */
export function parseDecisionMessage(
  text: string,
  frontier: readonly DesignDecisionRecord[],
): ParsedDecisionMessage | undefined {
  const trimmed = text.trim()
  if (frontier.length === 0 || trimmed.length === 0) return undefined
  if (ACCEPT_ALL.test(trimmed)) {
    return {
      grammar: 'accept_all',
      resolutions: frontier.map(decision => ({
        decisionId: decision.decisionId,
        optionId: decision.recommendedOptionId,
      })),
    }
  }
  if (!MAPPING.test(trimmed)) return undefined
  const open = new Map(frontier.map(decision => [decision.decisionId, decision]))
  const resolutions: DecisionResolutionInput[] = []
  for (const match of trimmed.matchAll(PAIR)) {
    const decisionId = match[1]!.toUpperCase()
    const optionId = match[2]!.toUpperCase()
    const decision = open.get(decisionId)
    if (
      decision === undefined
      || resolutions.some(resolution => resolution.decisionId === decisionId)
      || !decision.options.some(option => option.optionId === optionId)
    ) return undefined
    resolutions.push({ decisionId, optionId })
  }
  return { grammar: 'mapping', resolutions }
}

function sessionEvents(session: DecisionSession): readonly SessionEventLike[] {
  if (typeof session.snapshotEvents === 'function') return session.snapshotEvents()
  return session.events ?? []
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** The open turn number and the human-authored messages it has claimed so far. */
function openTurn(session: DecisionSession): { readonly turn: number; readonly messages: readonly HumanMessage[] } | undefined {
  const events = sessionEvents(session)
  const messages: HumanMessage[] = []
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.type === 'turn/end') return undefined
    if (event.type === 'turn/start') {
      const turn = record(event.data)?.turn
      return typeof turn === 'number' && Number.isSafeInteger(turn) ? { turn, messages: messages.reverse() } : undefined
    }
    if (event.type !== 'user/message') continue
    const message = record(event.data)
    if (message?.role === 'user' && record(message.source)?.kind === 'user' && typeof message.id === 'string') {
      messages.push({ message, time: event.time })
    }
  }
  return undefined
}

function messageText(message: Record<string, unknown>): string {
  const content = Array.isArray(message.content) ? message.content : []
  return content
    .map(block => record(block))
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block!.text as string)
    .join('\n')
}

function sameResolutions(
  left: readonly DecisionResolutionInput[],
  right: readonly DecisionResolutionInput[],
): boolean {
  const key = (items: readonly DecisionResolutionInput[]) => items
    .map(item => `${item.decisionId}=${item.optionId}`)
    .sort()
    .join(' ')
  return left.length === right.length && key(left) === key(right)
}

/**
 * Derive single-use Decision Authority from the latest human message of the
 * caller's open turn (ADR 0022). A delegated session, a plugin-injected or
 * model-only turn, prose that needs interpretation, or tool arguments that
 * differ from what the user wrote are all refused.
 */
export function deriveDecisionAuthority(input: DeriveDecisionAuthorityInput): DecisionAuthority {
  const { session, snapshot } = input
  if (session.header.origin === 'subagent') {
    throw deny(snapshot, 'Design decisions can be recorded only from the top-level user session')
  }
  const frontier = designFrontier(snapshot)
  if (frontier.length === 0) throw deny(snapshot, 'The Mission has no Design Frontier awaiting the user')
  const turn = openTurn(session)
  const latest = turn?.messages.at(-1)
  if (turn === undefined || latest === undefined) {
    throw deny(snapshot, 'mission_decide requires a Decision Message typed by the user in the current turn')
  }
  // An answer must respond to questions the user could have seen, not predate them.
  const askedAt = Math.max(...frontier.map(decision => Date.parse(decision.askedAt)))
  if (typeof latest.time !== 'number' || !Number.isFinite(askedAt) || latest.time <= askedAt) {
    throw deny(snapshot, 'The latest user message was written before the current questions were asked')
  }
  const { message } = latest
  const text = messageText(message)
  const parsed = parseDecisionMessage(text, frontier)
  if (parsed === undefined) {
    throw deny(
      snapshot,
      'The latest user message is not a Decision Message; ask the user to reply with D1=A style answers or accept all',
    )
  }
  if (!sameResolutions(parsed.resolutions, input.resolutions)) {
    throw deny(snapshot, "mission_decide arguments do not match the user's Decision Message")
  }
  const sessionId = String(session.id)
  return {
    principalId: `human:${sessionId}`,
    sessionId,
    turn: turn.turn,
    messageId: message.id as string,
    messageDigest: `sha256:${createHash('sha256').update(JSON.stringify(message.content ?? [])).digest('hex')}`,
    grammar: parsed.grammar,
    missionRevision: snapshot.revision,
    frontierDigest: frontierDigest(frontier),
  }
}
