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
  readonly eventIndex: number
}

/**
 * The Harness Session facts Decision Authority reads. Harness `0.1.2-alpha.4`
 * replaced the `events` getter with `snapshotEvents()`; either shape works.
 */
export interface DecisionSession {
  readonly id: string
  readonly header: {
    readonly origin?: string
    readonly delegationDepth?: number
    readonly seedLength?: number
    readonly inheritedEventCount?: number
  }
  readonly events?: readonly SessionEventLike[]
  readonly snapshotEvents?: () => readonly SessionEventLike[]
}

export interface DeriveDecisionAuthorityInput {
  readonly session: DecisionSession
  readonly snapshot: MissionSnapshot
  readonly resolutions: readonly DecisionResolutionInput[]
}

const ACCEPT_ALL = /^(?:全部接受|接受全部|accept\s+all)[\s。.!！]*$/iu
const MAPPING = /^\s*D\d+\s*[=＝:：]\s*[A-F](?:(?:\s+[,，;；、]?\s*|\s*[,，;；、]\s*)D\d+\s*[=＝:：]\s*[A-F])*\s*[,，;；、]?\s*$/iu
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
function openTurn(events: readonly SessionEventLike[]): { readonly turn: number; readonly messages: readonly HumanMessage[] } | undefined {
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
      messages.push({ message, time: event.time, eventIndex: index })
    }
  }
  return undefined
}

interface PendingMessage {
  readonly message: Record<string, unknown>
  readonly time: number | undefined
}

interface ClaimedMessage extends PendingMessage {
  readonly claimTime: number | undefined
}

interface InboxMessageHistory {
  readonly provenance: string
  readonly versions: Map<string, number | undefined>
}

/** Compare the complete immutable message while ignoring JSON object-key order. */
function canonicalMessage(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalMessage).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalMessage(item)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * Prove that the surface message is the unchanged input claimed by this turn.
 * All admitted Harness versions record insertion, replacement, cancellation,
 * and claim with `agent/inbox/spliced`. Its insertion time is the input's
 * arrival time; `user/message.time` is only the later model-surface append.
 */
function replayStartIndex(header: DecisionSession['header'], eventCount: number): number {
  const candidate = header.seedLength ?? header.inheritedEventCount
  if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate <= 0) return 0
  return Math.min(candidate, eventCount)
}

function claimedArrival(
  events: readonly SessionEventLike[],
  latest: HumanMessage,
  snapshot: MissionSnapshot,
  startIndex: number,
): number {
  if (latest.eventIndex < startIndex) {
    throw deny(snapshot, 'Decision Message must originate after seeded session history')
  }
  const queues: Record<'next-turn' | 'next-step', PendingMessage[]> = { 'next-turn': [], 'next-step': [] }
  const claimed = new Map<string, ClaimedMessage>()
  const arrivals = new Map<string, InboxMessageHistory>()
  const surfaced = new Set<string>()
  let turnOpen = false
  for (let index = startIndex; index <= latest.eventIndex; index += 1) {
    const event = events[index]!
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      turnOpen = event.type === 'turn/start'
      claimed.clear()
      continue
    }
    if (event.type === 'agent/inbox/spliced') {
      const splice = record(event.data)
      const target = splice?.target
      if (splice === undefined || (target !== 'next-turn' && target !== 'next-step')) {
        throw deny(snapshot, 'Decision Message has an invalid Inbox provenance')
      }
      const queue = queues[target]
      const start = splice.start
      const removedCount = splice.removedCount ?? 0
      const inserted = splice.inserted
      if (
        typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0 || start > queue.length
        || typeof removedCount !== 'number' || !Number.isSafeInteger(removedCount) || removedCount < 0
        || start + removedCount > queue.length || !Array.isArray(inserted)
        || (splice.outcome !== undefined && splice.outcome !== 'canceled')
      ) throw deny(snapshot, 'Decision Message has an invalid Inbox provenance')
      const additions = inserted.map(value => {
        const message = record(value)
        if (message === undefined || typeof message.id !== 'string' || message.id.length === 0) {
          throw deny(snapshot, 'Decision Message has an invalid Inbox identity')
        }
        const provenance = canonicalMessage({ role: message.role, source: message.source })
        const prior = arrivals.get(message.id)
        if (prior !== undefined && prior.provenance !== provenance) {
          throw deny(snapshot, 'An Inbox message identity cannot change its role or source')
        }
        const history = prior ?? { provenance, versions: new Map<string, number | undefined>() }
        const version = canonicalMessage(message.content)
        // Queue movement is not new user input. Preserve the first arrival of
        // each content version; metadata changes cannot refresh old answers.
        if (!history.versions.has(version)) history.versions.set(version, event.time)
        arrivals.set(message.id, history)
        return { message, time: history.versions.get(version) }
      })
      const pending = [...queue.slice(0, start), ...additions, ...queue.slice(start + removedCount),
        ...queues[target === 'next-turn' ? 'next-step' : 'next-turn']]
      const ids = pending.map(item => item.message.id)
      if (new Set(ids).size !== ids.length) throw deny(snapshot, 'Decision Message has a duplicate Inbox identity')
      const removed = queue.splice(start, removedCount, ...additions)
      if (turnOpen && splice.outcome === undefined && additions.length === 0) {
        for (const item of removed) claimed.set(item.message.id as string, { ...item, claimTime: event.time })
      }
      continue
    }
    if (event.type !== 'user/message') continue
    const message = record(event.data)
    const id = message?.id
    if (typeof id !== 'string') continue
    if (index === latest.eventIndex) {
      const arrival = claimed.get(id)
      if (
        surfaced.has(id) || arrival === undefined
        || canonicalMessage(arrival.message) !== canonicalMessage(latest.message)
        || typeof arrival.time !== 'number' || !Number.isFinite(arrival.time)
        || typeof arrival.claimTime !== 'number' || !Number.isFinite(arrival.claimTime)
        || typeof latest.time !== 'number' || !Number.isFinite(latest.time)
        || arrival.time > arrival.claimTime || arrival.claimTime > latest.time
      ) throw deny(snapshot, 'Decision Message must be unchanged fresh user input claimed from the Inbox in this turn')
      return arrival.time
    }
    surfaced.add(id)
    claimed.delete(id)
  }
  throw deny(snapshot, 'Decision Message has no current Inbox claim')
}

function messageText(message: Record<string, unknown>): string | undefined {
  if (!Array.isArray(message.content) || message.content.length === 0) return undefined
  const parts: string[] = []
  for (const item of message.content) {
    const block = record(item)
    if (block === undefined || block.type !== 'text' || typeof block.text !== 'string') {
      return undefined
    }
    parts.push(block.text)
  }
  return parts.join('\n')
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
  if (
    session.header.origin === 'subagent'
    || (typeof session.header.delegationDepth === 'number' && session.header.delegationDepth > 0)
  ) {
    throw deny(snapshot, 'Design decisions can be recorded only from the top-level user session')
  }
  const frontier = designFrontier(snapshot)
  if (frontier.length === 0) throw deny(snapshot, 'The Mission has no Design Frontier awaiting the user')
  const events = sessionEvents(session)
  const turn = openTurn(events)
  const latest = turn?.messages.at(-1)
  if (turn === undefined || latest === undefined) {
    throw deny(snapshot, 'mission_decide requires a Decision Message typed by the user in the current turn')
  }
  // A partial resolution changes the Frontier/revision without re-asking its
  // remaining questions. Old queued input must not be rebound to that revision.
  const currentFrontierAt = Math.max(Date.parse(snapshot.updatedAt), ...frontier.map(decision => Date.parse(decision.askedAt)))
  const startIndex = replayStartIndex(session.header, events.length)
  const arrivedAt = claimedArrival(events, latest, snapshot, startIndex)
  if (!Number.isFinite(currentFrontierAt) || arrivedAt <= currentFrontierAt) {
    throw deny(snapshot, 'The latest user message arrived before the current Design Frontier revision')
  }
  const { message } = latest
  const text = messageText(message)
  if (text === undefined) {
    throw deny(
      snapshot,
      'Decision Message must contain only text content blocks without attachments or non-text payloads',
    )
  }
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
    messageDigest: `sha256:${createHash('sha256').update(canonicalMessage(message.content ?? [])).digest('hex')}`,
    grammar: parsed.grammar,
    missionRevision: snapshot.revision,
    frontierDigest: frontierDigest(frontier),
  }
}
