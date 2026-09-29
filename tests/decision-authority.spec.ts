import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, Session, SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { deriveDecisionAuthority, parseDecisionMessage } from '../src/adapters/decision-authority.ts'
import {
  createControlPlaneKernel,
  createInMemoryMissionStore,
  designFrontier,
  frontierDigest,
  type DesignDecisionDraft,
  type MissionAuthority,
  type MissionSnapshot,
  type RepositoryIdentity,
} from '../src/kernel/index.ts'

const repository: RepositoryIdentity = {
  canonicalRoot: 'D:/decision-authority-fixture',
  branch: 'main',
  head: '6666666666666666666666666666666666666666',
  workspaceFingerprint: `sha256:${'4'.repeat(64)}`,
}

const host: MissionAuthority = {
  principalId: 'agent:root',
  repository,
  actions: ['start', 'read', 'orchestrate'],
  leaseHolderId: 'decision-host',
  writeLease: { holderId: 'decision-host', fencingToken: 1 },
}

function draft(subjectKey: string, recommendedOptionId: string): DesignDecisionDraft {
  return {
    subjectKey,
    category: 'scope',
    question: `Decide ${subjectKey}?`,
    options: [{ optionId: 'A', label: 'Yes' }, { optionId: 'B', label: 'No' }],
    recommendedOptionId,
    recommendationRationale: 'Fixture recommendation.',
  }
}

/** The questions are asked at `askedAt`; a Decision Message must come later. */
async function waitingSnapshot(askedAt = '2020-01-01T00:00:00.000Z'): Promise<MissionSnapshot> {
  const kernel = createControlPlaneKernel({
    store: createInMemoryMissionStore(),
    nextMissionId: () => 'mission-decision-authority',
    now: () => askedAt,
    resolveEffectivePolicy: () => ({
      schemaVersion: 1,
      digest: 'sha256:decision-authority-policy',
      verificationProfile: 'fixture',
      design: { schemaVersion: 1, budgets: { maxRounds: 3, maxQuestionsPerRound: 4, maxQuestions: 8 } },
    }),
  })
  const started = await kernel.dispatch({
    kind: 'start',
    idempotencyKey: 'decision-authority-start',
    input: { objective: 'Fix parsePort' },
  }, host)
  const analyzing = await kernel.dispatch({
    kind: 'advance',
    missionId: started.missionId,
    expectedRevision: started.revision,
    to: 'ANALYZING',
  }, host)
  const indexed = await kernel.dispatch({
    kind: 'record_evidence',
    missionId: started.missionId,
    expectedRevision: analyzing.revision,
    record: {
      recordId: 'record-design',
      missionId: started.missionId,
      attempt: 1,
      kind: 'design-round',
      schemaVersion: 1,
      digest: `sha256:${'5'.repeat(64)}`,
      byteLength: 1,
      relativePath: 'design.json',
      redacted: false,
      createdAt: '2026-09-29T10:00:00.000Z',
    },
  }, host)
  await kernel.dispatch({
    kind: 'record_design_round',
    missionId: started.missionId,
    expectedRevision: indexed.revision,
    source: 'planner',
    evidenceRecordId: 'record-design',
    decisions: [draft('scope.postinstall', 'A'), draft('behavior.port-zero', 'B')],
    plannerChoices: [],
  }, host)
  return kernel.snapshot(started.missionId, host)
}

function session(options: { readonly origin?: 'subagent' } = {}): Session {
  const id = SessionId(`decision-authority-${Math.random()}`)
  return Session.create(id, [], {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt: Date.now(),
    isSeeded: false,
    ...options.origin === undefined ? {} : { origin: options.origin },
  } as SessionHeader)
}

function say(target: Session, text: string, source: { readonly kind: string } = { kind: 'user' }) {
  return target.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: source as { kind: 'user' },
  }), { surfaceOp: 'append' })
}

describe('Decision Authority from the current human message', () => {
  it('binds a mapping to the exact human message, turn, Mission revision and Frontier', async () => {
    const snapshot = await waitingSnapshot()
    const root = session()
    root.append('turn/start', { turn: 4 })
    const event = say(root, ' d1 = a，D2=B ')

    const authority = deriveDecisionAuthority({
      session: root,
      snapshot,
      resolutions: [{ decisionId: 'D2', optionId: 'B' }, { decisionId: 'D1', optionId: 'A' }],
    })

    expect(authority).toEqual({
      principalId: `human:${String(root.id)}`,
      sessionId: String(root.id),
      turn: 4,
      messageId: event.data.id,
      messageDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
      grammar: 'mapping',
      missionRevision: snapshot.revision,
      frontierDigest: frontierDigest(designFrontier(snapshot)),
    })
  })

  it('accepts only the recommended answers for accept all', async () => {
    const snapshot = await waitingSnapshot()
    for (const text of ['全部接受', 'accept all', 'Accept All.']) {
      const root = session()
      root.append('turn/start', { turn: 1 })
      say(root, text)
      expect(deriveDecisionAuthority({
        session: root,
        snapshot,
        resolutions: [{ decisionId: 'D1', optionId: 'A' }, { decisionId: 'D2', optionId: 'B' }],
      }).grammar).toBe('accept_all')
      expect(() => deriveDecisionAuthority({
        session: root,
        snapshot,
        resolutions: [{ decisionId: 'D1', optionId: 'A' }, { decisionId: 'D2', optionId: 'A' }],
      })).toThrow(expect.objectContaining({ code: 'decision_authority_denied' }))
    }
  })

  it('rejects tool arguments that differ from what the user wrote', async () => {
    const snapshot = await waitingSnapshot()
    const root = session()
    root.append('turn/start', { turn: 1 })
    say(root, 'D1=A')
    for (const resolutions of [
      [{ decisionId: 'D1', optionId: 'B' }],
      [{ decisionId: 'D1', optionId: 'A' }, { decisionId: 'D2', optionId: 'B' }],
      [],
    ]) {
      expect(() => deriveDecisionAuthority({ session: root, snapshot, resolutions }))
        .toThrow(/do not match the user's Decision Message/u)
    }
  })

  it('rejects model-only, plugin-injected, previous-turn, delegated, and prose answers', async () => {
    const snapshot = await waitingSnapshot()
    const resolutions = [{ decisionId: 'D1', optionId: 'A' }]
    const denied = (target: Session) => expect(() => deriveDecisionAuthority({ session: target, snapshot, resolutions }))
      .toThrow(expect.objectContaining({ code: 'decision_authority_denied' }))

    const modelOnly = session()
    modelOnly.append('turn/start', { turn: 1 })
    denied(modelOnly)

    const injected = session()
    injected.append('turn/start', { turn: 1 })
    say(injected, 'D1=A', { kind: 'dsh-engineering-control-plane' })
    denied(injected)

    const previousTurn = session()
    previousTurn.append('turn/start', { turn: 1 })
    say(previousTurn, 'D1=A')
    previousTurn.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    previousTurn.append('turn/start', { turn: 2 })
    denied(previousTurn)

    const closedTurn = session()
    closedTurn.append('turn/start', { turn: 1 })
    say(closedTurn, 'D1=A')
    closedTurn.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    denied(closedTurn)

    const child = session({ origin: 'subagent' })
    child.append('turn/start', { turn: 1 })
    say(child, 'D1=A')
    denied(child)

    const prose = session()
    prose.append('turn/start', { turn: 1 })
    say(prose, '我选 A 吧')
    denied(prose)

    const unlisted = session()
    unlisted.append('turn/start', { turn: 1 })
    say(unlisted, 'D1=A D9=B')
    denied(unlisted)
  })

  it('rejects a message written before the questions were asked', async () => {
    const snapshot = await waitingSnapshot(new Date(Date.now() + 60_000).toISOString())
    const root = session()
    root.append('turn/start', { turn: 1 })
    say(root, '全部接受')
    expect(() => deriveDecisionAuthority({
      session: root,
      snapshot,
      resolutions: [{ decisionId: 'D1', optionId: 'A' }, { decisionId: 'D2', optionId: 'B' }],
    })).toThrow(/written before the current questions were asked/u)
  })

  it('uses the latest human message of the open turn', async () => {
    const snapshot = await waitingSnapshot()
    const root = session()
    root.append('turn/start', { turn: 1 })
    say(root, 'D1=B')
    const latest = say(root, 'D1=A')
    say(root, 'D1=B', { kind: 'dsh-engineering-control-plane' })
    expect(deriveDecisionAuthority({
      session: root,
      snapshot,
      resolutions: [{ decisionId: 'D1', optionId: 'A' }],
    }).messageId).toBe(latest.data.id)
  })

  it('parses only the deterministic Decision Message grammar', async () => {
    const frontier = designFrontier(await waitingSnapshot())
    expect(parseDecisionMessage('D1=A D2=B', frontier)).toEqual({
      grammar: 'mapping',
      resolutions: [{ decisionId: 'D1', optionId: 'A' }, { decisionId: 'D2', optionId: 'B' }],
    })
    expect(parseDecisionMessage('D2＝a；d1:B', frontier)).toEqual({
      grammar: 'mapping',
      resolutions: [{ decisionId: 'D2', optionId: 'A' }, { decisionId: 'D1', optionId: 'B' }],
    })
    expect(parseDecisionMessage('全部接受。', frontier)).toEqual({
      grammar: 'accept_all',
      resolutions: [{ decisionId: 'D1', optionId: 'A' }, { decisionId: 'D2', optionId: 'B' }],
    })
    for (const text of ['', 'D1=A please', 'D1=G', 'D1=A D1=B', 'D1', 'accept D1', 'D3=A']) {
      expect(parseDecisionMessage(text, frontier)).toBeUndefined()
    }
  })
})
