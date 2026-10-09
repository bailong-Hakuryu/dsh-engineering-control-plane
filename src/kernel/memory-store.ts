import type { DecisionMessageConsumption, MissionId, MissionSnapshot } from './types.js'

/** Result of the atomic Start persistence operation. */
export type StartAcceptance =
  | { readonly kind: 'accepted' | 'replayed'; readonly snapshot: MissionSnapshot }
  | { readonly kind: 'repository_busy'; readonly snapshot: MissionSnapshot }

/** Result of one expected-revision Mission update. */
export type MissionUpdate =
  | { readonly kind: 'updated'; readonly snapshot: MissionSnapshot }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'revision_conflict'; readonly snapshot: MissionSnapshot }
  | { readonly kind: 'decision_message_consumed'; readonly snapshot: MissionSnapshot }

/** Marks a MissionChange; no snapshot decoded from storage can carry it. */
export const MISSION_CHANGE: unique symbol = Symbol('MissionChange')

/** A Mission replacement that also consumes one Decision Message (ADR 0098). */
export interface MissionChange {
  readonly [MISSION_CHANGE]: true
  readonly snapshot: MissionSnapshot
  readonly consumes: DecisionMessageConsumption
}

/** Declare that a Mission replacement consumes one Decision Message. */
export function missionChange(snapshot: MissionSnapshot, consumes: DecisionMessageConsumption): MissionChange {
  return { [MISSION_CHANGE]: true, snapshot, consumes }
}

function isMissionChange(result: MissionSnapshot | MissionChange): result is MissionChange {
  return Object.hasOwn(result, MISSION_CHANGE)
}

/**
 * Separate a replacement from its declared consumption. Every Store refuses a
 * replacement that changes the Mission or does not advance exactly one
 * revision (which also rejects a change whose marker was lost in a copy), and
 * a consumption that does not name the updated Mission and its expected revision.
 */
export function resolveMissionChange(
  missionId: MissionId,
  expectedRevision: number,
  result: MissionSnapshot | MissionChange,
): { readonly snapshot: MissionSnapshot; readonly consumes?: DecisionMessageConsumption } {
  const change = isMissionChange(result) ? result : undefined
  const snapshot = change?.snapshot ?? result as MissionSnapshot
  if (snapshot.missionId !== missionId || snapshot.revision !== expectedRevision + 1) {
    throw new Error('Mission update must preserve identity and increment revision exactly once')
  }
  if (change === undefined) return { snapshot }
  if (change.consumes.missionId !== missionId || change.consumes.missionRevision !== expectedRevision) {
    throw new Error('A Decision Message consumption must name the updated Mission and its expected revision')
  }
  return change
}

/** Minimal Mission persistence seam exercised by the Kernel. */
export interface MissionStore {
  /**
   * Atomically accept or replay one Start invocation.
   * @param idempotencyKey - host tool-call identity.
   * @param canonicalRoot - repository uniqueness key.
   * @param createSnapshot - invoked only when the key and repository are available.
   * @returns the accepted, replayed, or conflicting Mission.
   */
  acceptStart(
    idempotencyKey: string,
    canonicalRoot: string,
    createSnapshot: () => MissionSnapshot,
  ): Promise<StartAcceptance>

  /**
   * Read one Mission revision.
   * @param missionId - Mission to read.
   * @returns the snapshot when present.
   */
  get(missionId: MissionId | string): Promise<MissionSnapshot | undefined>

  /** Enumerate durable non-terminal Missions for explicit startup recovery. */
  listNonTerminal(): Promise<readonly MissionSnapshot[]>

  /**
   * Atomically update one Mission when its revision matches. Declared as a
   * property so a Store whose callback cannot return a MissionChange fails to compile.
   * @param missionId - Mission to update.
   * @param expectedRevision - caller-observed revision.
   * @param update - pure replacement function invoked only after the match; it may
   *   also declare the Decision Message it consumes.
   * @returns update, not-found, conflict, or already-consumed facts.
   */
  readonly update: (
    missionId: MissionId,
    expectedRevision: number,
    update: (current: MissionSnapshot) => MissionSnapshot | MissionChange,
  ) => Promise<MissionUpdate>
}

class InMemoryMissionStore implements MissionStore {
  private readonly missions = new Map<string, MissionSnapshot>()
  private readonly starts = new Map<string, MissionId>()
  private readonly consumed = new Map<string, DecisionMessageConsumption>()

  acceptStart(
    idempotencyKey: string,
    canonicalRoot: string,
    createSnapshot: () => MissionSnapshot,
  ): Promise<StartAcceptance> {
    const acceptedId = this.starts.get(idempotencyKey)
    if (acceptedId !== undefined) {
      return Promise.resolve({ kind: 'replayed', snapshot: this.missions.get(acceptedId)! })
    }

    const active = [...this.missions.values()].find(snapshot =>
      snapshot.repository.canonicalRoot === canonicalRoot
      && snapshot.status !== 'APPROVED'
      && snapshot.status !== 'CANCELLED')
    if (active !== undefined) return Promise.resolve({ kind: 'repository_busy', snapshot: active })

    const snapshot = createSnapshot()
    this.missions.set(snapshot.missionId, snapshot)
    this.starts.set(idempotencyKey, snapshot.missionId)
    return Promise.resolve({ kind: 'accepted', snapshot })
  }

  get(missionId: MissionId | string): Promise<MissionSnapshot | undefined> {
    return Promise.resolve(this.missions.get(missionId))
  }

  listNonTerminal(): Promise<readonly MissionSnapshot[]> {
    return Promise.resolve([...this.missions.values()]
      .filter(snapshot => snapshot.status !== 'APPROVED' && snapshot.status !== 'CANCELLED')
      .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt)
        || left.missionId.localeCompare(right.missionId)))
  }

  async update(
    missionId: MissionId,
    expectedRevision: number,
    update: (current: MissionSnapshot) => MissionSnapshot | MissionChange,
  ): Promise<MissionUpdate> {
    const current = this.missions.get(missionId)
    if (current === undefined) return { kind: 'not_found' }
    if (current.revision !== expectedRevision) return { kind: 'revision_conflict', snapshot: current }
    const { snapshot: next, consumes } = resolveMissionChange(missionId, expectedRevision, update(current))
    if (consumes !== undefined && this.consumed.has(consumes.messageId)) {
      return { kind: 'decision_message_consumed', snapshot: current }
    }
    this.missions.set(missionId, next)
    if (consumes !== undefined) this.consumed.set(consumes.messageId, consumes)
    return { kind: 'updated', snapshot: next }
  }
}

/**
 * Create the deterministic in-memory MissionStore Adapter used by Kernel tests.
 * @returns an empty MissionStore.
 */
export function createInMemoryMissionStore(): MissionStore {
  return new InMemoryMissionStore()
}
