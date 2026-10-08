import { describe, expect, it } from 'vitest'
import {
  decisionMessageConsumption,
  decisionMessageConsumptions,
  ledgerDecisionMessageConsumptions,
  sameDecisionMessageConsumption,
  type DecisionAuthority,
  type MissionId,
  type MissionSnapshot,
} from '../src/kernel/index.ts'

const DECIDED_AT = '2026-10-08T09:00:00.000Z'
const MESSAGE_DIGEST = `sha256:${'9'.repeat(64)}`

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
