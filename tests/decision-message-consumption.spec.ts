import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openSqliteMissionStore } from '../src/adapters/sqlite-mission-store.ts'
import {
  createControlPlaneKernel,
  createInMemoryMissionStore,
  decisionMessageConsumption,
  missionChange,
  resolveMissionChange,
  decisionMessageConsumptions,
  inspectLedgerDecisionMessages,
  ledgerDecisionMessageConsumptions,
  sameDecisionMessageConsumption,
  type DecisionAuthority,
  type DecisionMessageConsumption,
  type MissionId,
  type MissionSnapshot,
  type MissionStore,
  type MissionUpdate,
} from '../src/kernel/index.ts'
import {
  DECIDED_AT,
  MESSAGE_DIGEST,
  decideAll,
  deciderAuthority,
  decisionAuthorityFor,
  designPolicy,
  missionIds,
  rangeDecision,
  repositoryAt,
  scopeDecision,
  startBlockedOnDecision,
} from './fixtures/design-decision.ts'

describe('Decision Message consumption derivation', () => {
  const authority: DecisionAuthority = {
    principalId: 'human:session-root',
    sessionId: 'session-root',
    turn: 1,
    messageId: 'message-1',
    messageDigest: MESSAGE_DIGEST,
    grammar: 'mapping',
    missionRevision: 4,
    frontierDigest: `sha256:${'8'.repeat(64)}`,
  }

  function ledgerSnapshot(
    missionId: string,
    resolutions: readonly { readonly decisionId: string; readonly authority: DecisionAuthority }[],
  ): MissionSnapshot {
    return {
      missionId,
      designLedger: {
        schemaVersion: 1,
        rounds: [],
        decisions: [],
        plannerChoices: [],
        closures: [],
        resolutions: resolutions.map(resolution => ({
          decisionId: resolution.decisionId,
          optionId: 'A',
          acceptedRecommendation: true,
          resolvedAt: DECIDED_AT,
          authority: resolution.authority,
        })),
      },
    } as unknown as MissionSnapshot
  }

  it('records the Decision Authority bindings of one message', () => {
    expect(decisionMessageConsumption('mission-a' as MissionId, authority, DECIDED_AT)).toEqual({
      messageId: 'message-1',
      missionId: 'mission-a',
      sessionId: 'session-root',
      messageDigest: MESSAGE_DIGEST,
      frontierDigest: authority.frontierDigest,
      missionRevision: 4,
      consumedAt: DECIDED_AT,
    })
  })

  it('derives one consumption per message even when it answered several questions', () => {
    const snapshot = ledgerSnapshot('mission-a', [
      { decisionId: 'D1', authority },
      { decisionId: 'D2', authority },
      { decisionId: 'D3', authority: { ...authority, messageId: 'message-2', missionRevision: 5 } },
    ])
    expect(ledgerDecisionMessageConsumptions(snapshot).map(item => [item.messageId, item.missionRevision]))
      .toEqual([['message-1', 4], ['message-2', 5]])
  })

  it('derives nothing from a Mission without a Design Ledger', () => {
    expect(ledgerDecisionMessageConsumptions({ missionId: 'mission-v1' } as unknown as MissionSnapshot)).toEqual([])
  })

  it.each([
    ['Session', { sessionId: 'session-other' }],
    ['message digest', { messageDigest: `sha256:${'7'.repeat(64)}` }],
    ['Frontier Digest', { frontierDigest: `sha256:${'6'.repeat(64)}` }],
    ['revision', { missionRevision: 9 }],
  ])('refuses resolutions of one message that disagree on %s', (_field, change) => {
    const snapshot = ledgerSnapshot('mission-a', [
      { decisionId: 'D1', authority },
      { decisionId: 'D2', authority: { ...authority, ...change } },
    ])
    expect(() => ledgerDecisionMessageConsumptions(snapshot)).toThrow(/conflicting resolutions/)
  })

  it('reports a conflicting message without discarding the other messages of its Ledger', () => {
    const snapshot = ledgerSnapshot('mission-a', [
      { decisionId: 'D1', authority },
      { decisionId: 'D2', authority: { ...authority, sessionId: 'session-other' } },
      { decisionId: 'D3', authority: { ...authority, messageId: 'message-2', missionRevision: 5 } },
    ])
    const ledger = inspectLedgerDecisionMessages(snapshot)
    expect(ledger.conflictingMessageIds).toEqual(['message-1'])
    expect(ledger.consumptions.map(item => item.messageId)).toEqual(['message-2'])
  })

  it('refuses one message consumed by two Missions across the Store', () => {
    expect(() => decisionMessageConsumptions([
      ledgerSnapshot('mission-a', [{ decisionId: 'D1', authority }]),
      ledgerSnapshot('mission-b', [{ decisionId: 'D1', authority }]),
    ])).toThrow(/more than one Mission/)
  })

  it('compares every binding of two consumptions', () => {
    const consumption = decisionMessageConsumption('mission-a' as MissionId, authority, DECIDED_AT)
    expect(sameDecisionMessageConsumption(consumption, { ...consumption })).toBe(true)
    expect(sameDecisionMessageConsumption(consumption, { ...consumption, consumedAt: '2026-10-08T09:00:01.000Z' }))
      .toBe(false)
    expect(sameDecisionMessageConsumption(consumption, { ...consumption, missionId: 'mission-b' as MissionId }))
      .toBe(false)
  })
})

const repositoryA = repositoryAt('D:/consumption-a')
const repositoryB = repositoryAt('D:/consumption-b')

interface OpenedStore {
  readonly store: MissionStore
  readonly close: () => Promise<void>
}

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function temporaryDatabase(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-control-plane-consumption-'))
  temporaryRoots.push(root)
  return join(root, 'control-plane.sqlite')
}

function readDecisionMessages(path: string): Record<string, unknown>[] {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare('SELECT * FROM decision_messages ORDER BY message_id').all() as Record<string, unknown>[]
  } finally {
    db.close()
  }
}

const storeFactories: [string, () => Promise<OpenedStore>][] = [
  ['in-memory', async () => ({ store: createInMemoryMissionStore(), close: async () => {} })],
  ['SQLite', async () => {
    const store = await openSqliteMissionStore({ path: await temporaryDatabase() })
    return { store, close: () => store.close() }
  }],
]

function kernelOver(store: MissionStore) {
  return createControlPlaneKernel({
    store,
    nextMissionId: missionIds('mission-a', 'mission-b'),
    now: () => DECIDED_AT,
    resolveEffectivePolicy: () => designPolicy,
  })
}

describe.each(storeFactories)('%s Store: Decision Message consumption', (_name, open) => {
  it('refuses a message already used by another Mission without revealing it', async () => {
    const { store, close } = await open()
    const kernel = kernelOver(store)
    const missionA = await startBlockedOnDecision(kernel, repositoryA, { idempotencyKey: 'start-a' })
    const missionB = await startBlockedOnDecision(kernel, repositoryB, { idempotencyKey: 'start-b' })
    await expect(decideAll(kernel, repositoryA, missionA, 'message-shared')).resolves.toMatchObject({ status: 'ANALYZING' })
    const before = await kernel.snapshot(missionB, deciderAuthority(repositoryB))

    const refusal: unknown = await decideAll(kernel, repositoryB, missionB, 'message-shared')
      .then(() => undefined, (error: unknown) => error)

    expect(refusal).toMatchObject({
      code: 'decision_authority_denied',
      message: 'Decision Message was already used',
      missionId: missionB,
      currentRevision: before.revision,
    })
    expect(JSON.stringify({ ...(refusal as object), message: (refusal as Error).message })).not.toContain(missionA)
    const after = await kernel.snapshot(missionB, deciderAuthority(repositoryB))
    expect(after.revision).toBe(before.revision)
    expect(after.designLedger?.resolutions).toEqual([])
    await expect(decideAll(kernel, repositoryB, missionB, 'message-b')).resolves.toMatchObject({ status: 'ANALYZING' })
    await close()
  })

  it('refuses another Mission a message that answered several questions', async () => {
    const { store, close } = await open()
    const kernel = kernelOver(store)
    const missionA = await startBlockedOnDecision(kernel, repositoryA, {
      idempotencyKey: 'start-a',
      decisions: [scopeDecision, rangeDecision],
    })
    const missionB = await startBlockedOnDecision(kernel, repositoryB, { idempotencyKey: 'start-b' })

    await expect(decideAll(kernel, repositoryA, missionA, 'message-two-answers'))
      .resolves.toMatchObject({ status: 'ANALYZING' })

    const decided = await kernel.snapshot(missionA, deciderAuthority(repositoryA))
    expect(decided.designLedger?.resolutions.map(resolution => resolution.authority.messageId))
      .toEqual(['message-two-answers', 'message-two-answers'])
    await expect(decideAll(kernel, repositoryB, missionB, 'message-two-answers'))
      .rejects.toMatchObject({ code: 'decision_authority_denied' })
    await close()
  })

  it('consumes a message that answered only part of the Frontier', async () => {
    const { store, close } = await open()
    const kernel = kernelOver(store)
    const missionA = await startBlockedOnDecision(kernel, repositoryA, {
      idempotencyKey: 'start-a',
      decisions: [scopeDecision, rangeDecision],
    })
    const missionB = await startBlockedOnDecision(kernel, repositoryB, { idempotencyKey: 'start-b' })
    const partial = await decisionAuthorityFor(kernel, repositoryA, missionA, 'message-partial')

    await expect(kernel.dispatch({
      kind: 'decide',
      missionId: missionA,
      expectedRevision: partial.missionRevision,
      resolutions: [{ decisionId: 'D1', optionId: 'A' }],
      authority: partial,
      observedWorkspaceFingerprint: repositoryA.workspaceFingerprint,
    }, deciderAuthority(repositoryA))).resolves.toMatchObject({ status: 'BLOCKED' })

    await expect(decideAll(kernel, repositoryB, missionB, 'message-partial')).rejects.toMatchObject({
      code: 'decision_authority_denied',
      message: 'Decision Message was already used',
    })
    await close()
  })

  it('consumes a message whose answers leave the Mission blocked on workspace drift', async () => {
    const { store, close } = await open()
    const kernel = kernelOver(store)
    const missionA = await startBlockedOnDecision(kernel, repositoryA, { idempotencyKey: 'start-a' })
    const missionB = await startBlockedOnDecision(kernel, repositoryB, { idempotencyKey: 'start-b' })
    const answer = await decisionAuthorityFor(kernel, repositoryA, missionA, 'message-drift')

    await expect(kernel.dispatch({
      kind: 'decide',
      missionId: missionA,
      expectedRevision: answer.missionRevision,
      resolutions: [{ decisionId: 'D1', optionId: 'A' }],
      authority: answer,
      observedWorkspaceFingerprint: `sha256:${'3'.repeat(64)}`,
    }, deciderAuthority(repositoryA))).resolves.toMatchObject({ status: 'BLOCKED' })

    await expect(decideAll(kernel, repositoryB, missionB, 'message-drift')).rejects.toMatchObject({
      code: 'decision_authority_denied',
      message: 'Decision Message was already used',
    })
    await close()
  })

  it('keeps refusing a retried message within its own Mission', async () => {
    const { store, close } = await open()
    const kernel = kernelOver(store)
    const missionA = await startBlockedOnDecision(kernel, repositoryA, {
      idempotencyKey: 'start-a',
      decisions: [scopeDecision, rangeDecision],
    })
    const first = await decisionAuthorityFor(kernel, repositoryA, missionA, 'message-retried')
    await kernel.dispatch({
      kind: 'decide',
      missionId: missionA,
      expectedRevision: first.missionRevision,
      resolutions: [{ decisionId: 'D1', optionId: 'A' }],
      authority: first,
      observedWorkspaceFingerprint: repositoryA.workspaceFingerprint,
    }, deciderAuthority(repositoryA))
    const retry = await decisionAuthorityFor(kernel, repositoryA, missionA, 'message-retried')

    await expect(kernel.dispatch({
      kind: 'decide',
      missionId: missionA,
      expectedRevision: retry.missionRevision,
      resolutions: [{ decisionId: 'D2', optionId: 'A' }],
      authority: retry,
      observedWorkspaceFingerprint: repositoryA.workspaceFingerprint,
    }, deciderAuthority(repositoryA))).rejects.toMatchObject({
      code: 'decision_authority_denied',
      message: 'Decision Message was already used',
    })
    expect((await kernel.snapshot(missionA, deciderAuthority(repositoryA))).revision).toBe(retry.missionRevision)
    await close()
  })

  it('does not consume a message whose decide was refused', async () => {
    const { store, close } = await open()
    const kernel = kernelOver(store)
    const missionA = await startBlockedOnDecision(kernel, repositoryA, { idempotencyKey: 'start-a' })
    const stale = await decisionAuthorityFor(kernel, repositoryA, missionA, 'message-after-refusal')

    await expect(kernel.dispatch({
      kind: 'decide',
      missionId: missionA,
      expectedRevision: stale.missionRevision,
      resolutions: [{ decisionId: 'D1', optionId: 'A' }],
      authority: { ...stale, frontierDigest: `sha256:${'0'.repeat(64)}` },
      observedWorkspaceFingerprint: repositoryA.workspaceFingerprint,
    }, deciderAuthority(repositoryA))).rejects.toMatchObject({ code: 'decision_authority_denied' })

    await expect(decideAll(kernel, repositoryA, missionA, 'message-after-refusal'))
      .resolves.toMatchObject({ status: 'ANALYZING' })
    await close()
  })
})

describe.each(storeFactories)('%s Store: consumption contract', (_name, open) => {
  it('commits a declared consumption only with its Mission update', async () => {
    const { store, close } = await open()
    const kernel = kernelOver(store)
    const missionId = await startBlockedOnDecision(kernel, repositoryA, { idempotencyKey: 'start-a' })
    const base = (await store.get(missionId))!
    const bump = (snapshot: MissionSnapshot): MissionSnapshot => ({ ...snapshot, revision: snapshot.revision + 1 })
    const consumption = (
      revision: number,
      change: Partial<DecisionMessageConsumption> = {},
    ): DecisionMessageConsumption => ({
      messageId: 'message-contract',
      missionId,
      sessionId: 'session-root',
      messageDigest: MESSAGE_DIGEST,
      frontierDigest: `sha256:${'8'.repeat(64)}`,
      missionRevision: revision,
      consumedAt: DECIDED_AT,
      ...change,
    })

    await expect(store.update(missionId, base.revision, current => (
      missionChange(bump(current), consumption(base.revision - 1))
    ))).rejects.toThrow(/expected revision/)
    await expect(store.update(missionId, base.revision, current => (
      missionChange(bump(current), consumption(base.revision, { missionId: 'mission-other' as MissionId }))
    ))).rejects.toThrow(/updated Mission/)
    await expect(store.update(missionId, base.revision, () => {
      throw new Error('callback failed')
    })).rejects.toThrow('callback failed')
    await expect(store.update(missionId, base.revision + 1, current => (
      missionChange(bump(current), consumption(base.revision + 1))
    ))).resolves.toMatchObject({ kind: 'revision_conflict' })
    expect((await store.get(missionId))?.revision).toBe(base.revision)

    await expect(store.update(missionId, base.revision, current => (
      missionChange(bump(current), consumption(base.revision))
    ))).resolves.toMatchObject({ kind: 'updated', snapshot: { revision: base.revision + 1 } })
    await expect(store.update(missionId, base.revision + 1, current => (
      missionChange(bump(current), consumption(base.revision + 1))
    ))).resolves.toMatchObject({ kind: 'decision_message_consumed', snapshot: { revision: base.revision + 1 } })
    expect((await store.get(missionId))?.revision).toBe(base.revision + 1)
    await close()
  })

  it('refuses a replacement that changes the Mission, skips a revision, or lost its change marker', async () => {
    const { store, close } = await open()
    const kernel = kernelOver(store)
    const missionId = await startBlockedOnDecision(kernel, repositoryA, { idempotencyKey: 'start-a' })
    const base = (await store.get(missionId))!
    const bump = (snapshot: MissionSnapshot): MissionSnapshot => ({ ...snapshot, revision: snapshot.revision + 1 })
    const identity = /preserve identity and increment revision exactly once/

    await expect(store.update(missionId, base.revision, current => ({ ...current, revision: current.revision + 2 })))
      .rejects.toThrow(identity)
    await expect(store.update(missionId, base.revision, current => ({
      ...bump(current),
      missionId: 'mission-other' as MissionId,
    }))).rejects.toThrow(identity)
    await expect(store.update(missionId, base.revision, current => (
      structuredClone(missionChange(bump(current), {} as DecisionMessageConsumption)) as unknown as MissionSnapshot
    ))).rejects.toThrow(identity)
    expect((await store.get(missionId))?.revision).toBe(base.revision)
    await close()
  })

  it('treats a snapshot that carries a consumes key as a snapshot', async () => {
    const { store, close } = await open()
    const kernel = kernelOver(store)
    const missionId = await startBlockedOnDecision(kernel, repositoryA, { idempotencyKey: 'start-a' })
    const base = (await store.get(missionId))!
    const stray = {
      ...base,
      revision: base.revision + 1,
      consumes: { messageId: 'message-stray', missionId: 'mission-other' },
    } as unknown as MissionSnapshot

    await expect(store.update(missionId, base.revision, () => stray))
      .resolves.toMatchObject({ kind: 'updated', snapshot: { revision: base.revision + 1 } })
    await expect(store.update(missionId, base.revision + 1, current => ({ ...current, revision: current.revision + 1 })))
      .resolves.toMatchObject({ kind: 'updated', snapshot: { revision: base.revision + 2 } })
    await close()
  })
})

describe('MissionStore contract types', () => {
  it('rejects a Store whose update callback cannot declare a consumption', () => {
    const store = createInMemoryMissionStore()
    const legacyUpdate = (
      _missionId: MissionId,
      _expectedRevision: number,
      _update: (current: MissionSnapshot) => MissionSnapshot,
    ): Promise<MissionUpdate> => Promise.resolve({ kind: 'not_found' })
    const legacy: MissionStore = {
      acceptStart: (idempotencyKey, canonicalRoot, createSnapshot) => (
        store.acceptStart(idempotencyKey, canonicalRoot, createSnapshot)
      ),
      get: missionId => store.get(missionId),
      listNonTerminal: () => store.listNonTerminal(),
      // @ts-expect-error a Store written for 0.2.2 cannot accept a callback that returns a MissionChange
      update: legacyUpdate,
    }
    expect(legacy.update).toBe(legacyUpdate)
  })

  it('lets a custom Store recognise a declared consumption', () => {
    const snapshot = { missionId: 'mission-a', revision: 2 } as unknown as MissionSnapshot
    const consumes = decisionMessageConsumption('mission-a' as MissionId, {
      principalId: 'human:session-root',
      sessionId: 'session-root',
      turn: 1,
      messageId: 'message-custom',
      messageDigest: MESSAGE_DIGEST,
      grammar: 'mapping',
      missionRevision: 1,
      frontierDigest: `sha256:${'8'.repeat(64)}`,
    }, DECIDED_AT)

    expect(resolveMissionChange('mission-a' as MissionId, 1, missionChange(snapshot, consumes)))
      .toMatchObject({ snapshot, consumes })
    expect(resolveMissionChange('mission-a' as MissionId, 1, { ...snapshot, consumes } as unknown as MissionSnapshot).consumes)
      .toBeUndefined()
  })
})

describe('SQLite Store: Decision Message consumption across connections', () => {
  it('records one row for a message that answers several questions', async () => {
    const path = await temporaryDatabase()
    const store = await openSqliteMissionStore({ path })
    const kernel = createControlPlaneKernel({
      store,
      nextMissionId: missionIds('mission-a'),
      now: () => DECIDED_AT,
      resolveEffectivePolicy: () => designPolicy,
    })
    const missionA = await startBlockedOnDecision(kernel, repositoryA, {
      idempotencyKey: 'start-a',
      decisions: [scopeDecision, rangeDecision],
    })
    await decideAll(kernel, repositoryA, missionA, 'message-two-answers')
    await store.close()

    expect(readDecisionMessages(path)).toEqual([
      expect.objectContaining({ message_id: 'message-two-answers', mission_id: missionA }),
    ])
  })

  it('keeps a consumed message refused on every connection and after restart', async () => {
    const path = await temporaryDatabase()
    const first = await openSqliteMissionStore({ path })
    const second = await openSqliteMissionStore({ path })
    const firstKernel = createControlPlaneKernel({
      store: first,
      nextMissionId: missionIds('mission-a', 'mission-b'),
      now: () => DECIDED_AT,
      resolveEffectivePolicy: () => designPolicy,
    })
    const secondKernel = createControlPlaneKernel({
      store: second,
      nextMissionId: missionIds(),
      now: () => DECIDED_AT,
      resolveEffectivePolicy: () => designPolicy,
    })
    const missionA = await startBlockedOnDecision(firstKernel, repositoryA, { idempotencyKey: 'start-a' })
    const missionB = await startBlockedOnDecision(firstKernel, repositoryB, { idempotencyKey: 'start-b' })

    const outcomes = await Promise.allSettled([
      decideAll(firstKernel, repositoryA, missionA, 'message-raced'),
      decideAll(secondKernel, repositoryB, missionB, 'message-raced'),
    ])

    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1)
    expect(outcomes.find(outcome => outcome.status === 'rejected'))
      .toMatchObject({ reason: { code: 'decision_authority_denied' } })
    await first.close()
    await second.close()

    const rows = readDecisionMessages(path)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      message_id: 'message-raced',
      session_id: 'session-root',
      message_digest: MESSAGE_DIGEST,
      consumed_at: DECIDED_AT,
    })
    const loser = rows[0]?.mission_id === missionA
      ? { missionId: missionB, repository: repositoryB }
      : { missionId: missionA, repository: repositoryA }

    const reopened = await openSqliteMissionStore({ path })
    const reopenedKernel = createControlPlaneKernel({
      store: reopened,
      nextMissionId: missionIds(),
      now: () => DECIDED_AT,
      resolveEffectivePolicy: () => designPolicy,
    })
    await expect(decideAll(reopenedKernel, loser.repository, loser.missionId, 'message-raced'))
      .rejects.toMatchObject({ code: 'decision_authority_denied' })
    await reopened.close()
  })
})
