import { Context, Service } from '@deepseek-ai/cordis'

export const name = 'engineering-control-plane-client'

export type ProjectedMissionStatus =
  | 'CREATED'
  | 'ANALYZING'
  | 'PLANNING'
  | 'IMPLEMENTING'
  | 'VERIFYING'
  | 'REVIEWING'
  | 'APPROVED'
  | 'REWORK_REQUIRED'
  | 'BLOCKED'
  | 'CANCELLED'

/** Browser-safe whole-value Mission projection; it is never domain authority. */
export interface MissionProjectionSnapshot {
  readonly missionId: string
  readonly revision: number
  readonly status: ProjectedMissionStatus
  readonly attempt: number
  readonly writeLease: {
    readonly fencingToken: number
    readonly active: boolean
  }
  readonly blockedCode?: string
  readonly roleRuns: readonly {
    readonly runId: string
    readonly role: 'planner' | 'developer' | 'tester' | 'reviewer'
    readonly state: 'starting' | 'running' | 'completed' | 'failed' | 'aborted'
  }[]
  readonly evidenceCount: number
  readonly gate?: 'approved' | 'rework_required' | 'blocked'
}

/** One contiguous whole-snapshot event emitted only after the Kernel commit. */
export interface MissionProjectionEvent {
  readonly missionId: string
  readonly revision: number
  readonly snapshot: MissionProjectionSnapshot
}

export type MissionProjectionApplyResult =
  | { readonly kind: 'applied'; readonly snapshot: MissionProjectionSnapshot }
  | { readonly kind: 'stale'; readonly currentRevision: number }
  | {
    readonly kind: 'resync_required'
    readonly missionId: string
    readonly expectedRevision: number
    readonly receivedRevision: number
  }

export type MissionProjectionListener = (snapshot: MissionProjectionSnapshot) => void

declare module '@deepseek-ai/cordis' {
  interface Context {
    engineeringControlPlaneProjection: MissionProjectionStore
  }
}

const VALID_STATUSES = new Set<ProjectedMissionStatus>([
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
])
const VALID_ROLES = new Set(['planner', 'developer', 'tester', 'reviewer'] as const)
const VALID_ROLE_STATES = new Set(['starting', 'running', 'completed', 'failed', 'aborted'] as const)
const VALID_GATES = new Set(['approved', 'rework_required', 'blocked'] as const)

function validateSnapshot(snapshot: MissionProjectionSnapshot): void {
  if (typeof snapshot.missionId !== 'string' || snapshot.missionId.trim().length === 0) {
    throw new TypeError('Mission projection id must not be empty')
  }
  if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1) {
    throw new TypeError('Mission projection revision must be a positive safe integer')
  }
  if (!VALID_STATUSES.has(snapshot.status)) {
    throw new TypeError(`Mission projection status '${String(snapshot.status)}' is invalid`)
  }
  if (!Number.isSafeInteger(snapshot.attempt) || snapshot.attempt < 1) {
    throw new TypeError('Mission projection attempt must be a positive safe integer')
  }
  if (!Number.isSafeInteger(snapshot.evidenceCount) || snapshot.evidenceCount < 0) {
    throw new TypeError('Mission projection evidenceCount must be a non-negative safe integer')
  }
  if (
    typeof snapshot.writeLease !== 'object'
    || snapshot.writeLease === null
    || !Number.isSafeInteger(snapshot.writeLease.fencingToken)
    || snapshot.writeLease.fencingToken < 0
    || typeof snapshot.writeLease.active !== 'boolean'
  ) {
    throw new TypeError('Mission projection writeLease is invalid')
  }
  if (snapshot.blockedCode !== undefined && typeof snapshot.blockedCode !== 'string') {
    throw new TypeError('Mission projection blockedCode must be a string when present')
  }
  if (snapshot.gate !== undefined && !VALID_GATES.has(snapshot.gate)) {
    throw new TypeError(`Mission projection gate '${String(snapshot.gate)}' is invalid`)
  }
  if (!Array.isArray(snapshot.roleRuns)) {
    throw new TypeError('Mission projection roleRuns must be an array')
  }
}

function freezeSnapshot(snapshot: MissionProjectionSnapshot): MissionProjectionSnapshot {
  validateSnapshot(snapshot)
  const roleRuns = snapshot.roleRuns.map((run) => {
    if (
      typeof run !== 'object'
      || run === null
      || typeof run.runId !== 'string'
      || run.runId.trim().length === 0
      || !VALID_ROLES.has(run.role)
      || !VALID_ROLE_STATES.has(run.state)
    ) {
      throw new TypeError('Mission projection roleRun entry is invalid')
    }
    return Object.freeze({
      runId: run.runId,
      role: run.role,
      state: run.state,
    })
  })
  return Object.freeze({
    missionId: snapshot.missionId,
    revision: snapshot.revision,
    status: snapshot.status,
    attempt: snapshot.attempt,
    writeLease: Object.freeze({
      fencingToken: snapshot.writeLease.fencingToken,
      active: snapshot.writeLease.active,
    }),
    ...snapshot.blockedCode === undefined ? {} : { blockedCode: snapshot.blockedCode },
    roleRuns: Object.freeze(roleRuns),
    evidenceCount: snapshot.evidenceCount,
    ...snapshot.gate === undefined ? {} : { gate: snapshot.gate },
  })
}

/** Revision-aware browser store that detects gaps and requires authoritative snapshot resynchronization. */
export class MissionProjectionStore extends Service {
  private readonly snapshots = new Map<string, MissionProjectionSnapshot>()
  private readonly listeners = new Set<MissionProjectionListener>()

  constructor(ctx: Context) {
    super(ctx, 'engineeringControlPlaneProjection')
  }

  get(missionId: string): MissionProjectionSnapshot | undefined {
    return this.snapshots.get(missionId)
  }

  /** Install an authoritative full snapshot after initial load or gap recovery. */
  installSnapshot(snapshot: MissionProjectionSnapshot): MissionProjectionSnapshot {
    const frozen = freezeSnapshot(snapshot)
    const current = this.snapshots.get(frozen.missionId)
    if (current !== undefined && frozen.revision <= current.revision) return current
    this.snapshots.set(frozen.missionId, frozen)
    this.publish(frozen)
    return frozen
  }

  /** Apply only the next contiguous revision; stale events are ignored and gaps never guessed across. */
  applyEvent(event: MissionProjectionEvent): MissionProjectionApplyResult {
    if (event.missionId !== event.snapshot.missionId || event.revision !== event.snapshot.revision) {
      throw new TypeError('Mission projection event identity does not match its whole snapshot')
    }
    const current = this.snapshots.get(event.missionId)
    if (current === undefined) {
      return {
        kind: 'resync_required',
        missionId: event.missionId,
        expectedRevision: 1,
        receivedRevision: event.revision,
      }
    }
    if (event.revision <= current.revision) return { kind: 'stale', currentRevision: current.revision }
    if (event.revision !== current.revision + 1) {
      return {
        kind: 'resync_required',
        missionId: event.missionId,
        expectedRevision: current.revision + 1,
        receivedRevision: event.revision,
      }
    }
    const snapshot = freezeSnapshot(event.snapshot)
    this.snapshots.set(snapshot.missionId, snapshot)
    this.publish(snapshot)
    return { kind: 'applied', snapshot }
  }

  subscribe(listener: MissionProjectionListener): () => void {
    const dispose = this.ctx.effect(() => {
      this.listeners.add(listener)
      return () => { this.listeners.delete(listener) }
    })
    return () => { dispose() }
  }

  private publish(snapshot: MissionProjectionSnapshot): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(snapshot)
      } catch (error) {
        this.ctx.logger?.warn('engineering control plane projection listener failed', error)
      }
    }
  }
}

/** Install the browser-safe projection capability without importing any Node-only root code. */
export function apply(ctx: Context): void {
  new MissionProjectionStore(ctx)
}
