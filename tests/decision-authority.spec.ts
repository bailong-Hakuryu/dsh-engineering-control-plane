import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, Session, SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { deriveDecisionAuthority, parseDecisionMessage } from '../src/adapters/decision-authority.ts'
import { FixtureInbox, sessionEvents } from './fixtures/inbox-splices.ts'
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

function inbox(target: Session): FixtureInbox {
  return new FixtureInbox(target)
}

function say(target: Session, text: string, source: { readonly kind: string } = { kind: 'user' }) {
  const pending = inbox(target)
  pending.append('next-step', createUserMessage({
    content: [{ type: 'text', text }],
    source: source as { kind: 'user' },
  }))
  const turn = sessionEvents(target).findLast(event => event.type === 'turn/start')!.data.turn
  return target.append('user/message', pending.claim('next-step', turn)[0]!, { surfaceOp: 'append' })
}

afterEach(() => vi.restoreAllMocks())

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
    })).toThrow(/arrived before the current Design Frontier revision/u)
  })

  it('accepts a queued turn and the snapshotEvents Session shape', async () => {
    const snapshot = await waitingSnapshot()
    const root = session()
    const pending = inbox(root)
    pending.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'D1=A' }], source: { kind: 'user' },
    }))
    root.append('turn/start', { turn: 1 })
    const message = pending.claim('next-turn', 1)[0]!
    root.append('user/message', message, { surfaceOp: 'append' })
    expect(deriveDecisionAuthority({
      session: { id: String(root.id), header: root.header, snapshotEvents: () => sessionEvents(root) },
      snapshot,
      resolutions: [{ decisionId: 'D1', optionId: 'A' }],
    }).messageId).toBe(message.id)
  })

  it('rejects input queued before the questions even when its surface append is later', async () => {
    const asked = Date.parse('2026-10-01T00:00:00.000Z')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(asked - 1)
    const snapshot = await waitingSnapshot(new Date(asked).toISOString())
    const root = session()
    const pending = inbox(root)
    pending.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'accept all' }], source: { kind: 'user' },
    }))
    clock.mockReturnValue(asked + 1)
    root.append('turn/start', { turn: 1 })
    root.append('user/message', pending.claim('next-turn', 1)[0]!, { surfaceOp: 'append' })
    expect(() => deriveDecisionAuthority({
      session: root, snapshot,
      resolutions: [{ decisionId: 'D1', optionId: 'A' }, { decisionId: 'D2', optionId: 'B' }],
    })).toThrow(/arrived before the current Design Frontier revision/u)
  })

  it('rejects an old queued answer after a partial resolution changes the Frontier', async () => {
    const now = Date.parse('2026-10-01T00:00:00.000Z')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const snapshot = await waitingSnapshot(new Date(now - 1).toISOString())
    const first = session()
    first.append('turn/start', { turn: 1 })
    say(first, 'D1=A')
    const authority = deriveDecisionAuthority({
      session: first, snapshot, resolutions: [{ decisionId: 'D1', optionId: 'A' }],
    })
    const root = session()
    const pending = inbox(root)
    pending.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'accept all' }], source: { kind: 'user' },
    }))
    const changed = {
      ...snapshot, revision: snapshot.revision + 1, updatedAt: new Date(now + 1).toISOString(),
      designLedger: {
        ...snapshot.designLedger!,
        resolutions: [{ decisionId: 'D1', optionId: 'A', acceptedRecommendation: true,
          resolvedAt: new Date(now + 1).toISOString(), authority }],
      },
    }
    clock.mockReturnValue(now + 2)
    root.append('turn/start', { turn: 2 })
    root.append('user/message', pending.claim('next-turn', 2)[0]!, { surfaceOp: 'append' })
    expect(() => deriveDecisionAuthority({
      session: root, snapshot: changed, resolutions: [{ decisionId: 'D2', optionId: 'B' }],
    })).toThrow(/arrived before the current Design Frontier revision/u)
  })

  it('does not refresh an old answer by canceling and moving it to another queue', async () => {
    const base = Date.parse('2026-10-01T00:00:00.000Z')
    const clock = vi.spyOn(Date, 'now')
    for (const boundary of ['questions', 'partial'] as const) {
      const before = await waitingSnapshot(new Date(base + (boundary === 'questions' ? 200 : 0)).toISOString())
      clock.mockReturnValue(base + 100)
      const root = session()
      const pending = inbox(root)
      const answer = createUserMessage({ content: [{ type: 'text', text: 'accept all' }], source: { kind: 'user' } })
      pending.append('next-turn', answer)
      let snapshot = before
      if (boundary === 'partial') {
        clock.mockReturnValue(base + 150)
        const first = session()
        first.append('turn/start', { turn: 1 })
        say(first, 'D1=A')
        const authority = deriveDecisionAuthority({
          session: first, snapshot: before, resolutions: [{ decisionId: 'D1', optionId: 'A' }],
        })
        snapshot = { ...before, revision: before.revision + 1, updatedAt: new Date(base + 200).toISOString(),
          designLedger: { ...before.designLedger!, resolutions: [{ decisionId: 'D1', optionId: 'A',
            acceptedRecommendation: true, resolvedAt: new Date(base + 200).toISOString(), authority }] } }
      }
      clock.mockReturnValue(base + 301)
      pending.remove(answer.id)
      clock.mockReturnValue(base + 302)
      pending.append('next-step', answer)
      clock.mockReturnValue(base + 303)
      root.append('turn/start', { turn: 1 })
      const claimed = pending.claim('next-step', 1)[0]!
      clock.mockReturnValue(base + 304)
      root.append('user/message', claimed, { surfaceOp: 'append' })
      expect(() => deriveDecisionAuthority({
        session: root, snapshot,
        resolutions: boundary === 'partial' ? [{ decisionId: 'D2', optionId: 'B' }]
          : [{ decisionId: 'D1', optionId: 'A' }, { decisionId: 'D2', optionId: 'B' }],
      })).toThrow(/arrived before the current Design Frontier revision/u)
    }
  })

  it('does not refresh an old answer by changing only message metadata', async () => {
    const base = Date.parse('2026-10-01T00:00:00.000Z')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(base + 100)
    const snapshot = await waitingSnapshot(new Date(base + 200).toISOString())
    const root = session()
    const pending = inbox(root)
    const answer = createUserMessage({ content: [{ type: 'text', text: 'D1=A' }], source: { kind: 'user' } })
    pending.append('next-turn', answer)
    clock.mockReturnValue(base + 300)
    pending.remove(answer.id)
    const moved = { ...answer, metadata: { queueMove: true } }
    pending.append('next-step', moved)
    root.append('turn/start', { turn: 1 })
    root.append('user/message', pending.claim('next-step', 1)[0]!, { surfaceOp: 'append' })
    expect(() => deriveDecisionAuthority({
      session: root, snapshot, resolutions: [{ decisionId: 'D1', optionId: 'A' }],
    })).toThrow(/arrived before the current Design Frontier revision/u)
  })

  it('rejects missing claims, canceled input, and pre-step content or source rewrites', async () => {
    const snapshot = await waitingSnapshot()
    const resolutions = [{ decisionId: 'D1', optionId: 'A' }]
    for (const variant of ['direct', 'canceled', 'content', 'source', 'unclaimed'] as const) {
      const root = session()
      const pending = inbox(root)
      const message = createUserMessage({
        content: [{ type: 'text', text: variant === 'content' ? 'D1=B' : 'D1=A' }],
        source: variant === 'source' ? { kind: 'dsh-engineering-control-plane' } : { kind: 'user' },
      })
      if (variant !== 'direct') pending.append('next-turn', message)
      root.append('turn/start', { turn: 1 })
      if (variant === 'canceled') pending.remove(message.id)
      else if (variant !== 'direct' && variant !== 'unclaimed') pending.claim('next-turn', 1)
      root.append('user/message', {
        ...message, content: [{ type: 'text', text: 'D1=A' }], source: { kind: 'user' },
      }, { surfaceOp: 'append' })
      expect(() => deriveDecisionAuthority({ session: root, snapshot, resolutions }))
        .toThrow(expect.objectContaining({ code: 'decision_authority_denied' }))
    }
  })

  it('rejects a historical message reinserted and claimed in a new turn', async () => {
    const snapshot = await waitingSnapshot()
    const root = session()
    root.append('turn/start', { turn: 1 })
    const event = say(root, 'D1=A')
    root.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const pending = inbox(root)
    pending.append('next-turn', event.data)
    root.append('turn/start', { turn: 2 })
    root.append('user/message', pending.claim('next-turn', 2)[0]!, { surfaceOp: 'append' })
    expect(() => deriveDecisionAuthority({
      session: root, snapshot, resolutions: [{ decisionId: 'D1', optionId: 'A' }],
    })).toThrow(expect.objectContaining({ code: 'decision_authority_denied' }))
  })

  it('allows a pending user edit and move only with the exact newly claimed message', async () => {
    const base = Date.parse('2026-10-01T00:00:00.000Z')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(base + 100)
    const snapshot = await waitingSnapshot(new Date(base + 200).toISOString())
    const root = session()
    const pending = inbox(root)
    const initial = createUserMessage({ content: [{ type: 'text', text: 'D1=B' }], source: { kind: 'user' } })
    pending.append('next-turn', initial)
    const edited = { ...initial, content: [{ type: 'text' as const, text: 'D1=A' }] }
    clock.mockReturnValue(base + 300)
    pending.replace(initial.id, edited)
    clock.mockReturnValue(base + 301)
    pending.remove(initial.id)
    clock.mockReturnValue(base + 302)
    pending.append('next-step', edited)
    clock.mockReturnValue(base + 303)
    root.append('turn/start', { turn: 1 })
    root.append('user/message', pending.claim('next-step', 1)[0]!, { surfaceOp: 'append' })
    expect(deriveDecisionAuthority({
      session: root, snapshot, resolutions: [{ decisionId: 'D1', optionId: 'A' }],
    }).messageId).toBe(initial.id)
  })

  it('rejects a queued plugin message promoted to a user source under the same identity', async () => {
    const snapshot = await waitingSnapshot()
    const root = session()
    const pending = inbox(root)
    const injected = createUserMessage({
      content: [{ type: 'text', text: 'D1=A' }], source: { kind: 'dsh-engineering-control-plane' },
    })
    pending.append('next-turn', injected)
    pending.replace(injected.id, { ...injected, source: { kind: 'user' } })
    root.append('turn/start', { turn: 1 })
    root.append('user/message', pending.claim('next-turn', 1)[0]!, { surfaceOp: 'append' })
    expect(() => deriveDecisionAuthority({
      session: root, snapshot, resolutions: [{ decisionId: 'D1', optionId: 'A' }],
    })).toThrow(/cannot change its role or source/u)
  })

  it('rejects an Inbox identity whose role is promoted between recorded versions', async () => {
    const snapshot = await waitingSnapshot()
    const root = session()
    const pending = inbox(root)
    const message = createUserMessage({ content: [{ type: 'text', text: 'D1=B' }], source: { kind: 'user' } })
    pending.append('next-turn', message)
    pending.replace(message.id, { ...message, content: [{ type: 'text', text: 'D1=A' }] })
    root.append('turn/start', { turn: 1 })
    root.append('user/message', pending.claim('next-turn', 1)[0]!, { surfaceOp: 'append' })
    const initial = sessionEvents(root).find(event => event.type === 'agent/inbox/spliced' && event.data.inserted.length > 0)!
    const events = sessionEvents(root).map(event => event !== initial || event.type !== 'agent/inbox/spliced' ? event
      : { ...event, data: { ...event.data, inserted: event.data.inserted.map(item => ({ ...item, role: 'assistant' })) } })
    expect(() => deriveDecisionAuthority({
      session: { id: String(root.id), header: root.header, events },
      snapshot, resolutions: [{ decisionId: 'D1', optionId: 'A' }],
    })).toThrow(/cannot change its role or source/u)
  })

  it('fails closed on missing or non-finite arrival and surface timestamps', async () => {
    const snapshot = await waitingSnapshot()
    const root = session()
    root.append('turn/start', { turn: 1 })
    say(root, 'D1=A')
    for (const type of ['agent/inbox/spliced', 'user/message']) {
      for (const time of [undefined, NaN, Infinity, -Infinity]) {
        const events = sessionEvents(root).map(event => event.type !== type ? event
          : time === undefined ? { type: event.type, data: event.data } : { ...event, time })
        expect(() => deriveDecisionAuthority({
          session: { id: String(root.id), header: root.header, events },
          snapshot, resolutions: [{ decisionId: 'D1', optionId: 'A' }],
        })).toThrow(expect.objectContaining({ code: 'decision_authority_denied' }))
      }
    }
  })

  it('fails closed on invalid Inbox splice coordinates and duplicate pending identities', async () => {
    const snapshot = await waitingSnapshot()
    const root = session()
    root.append('turn/start', { turn: 1 })
    say(root, 'D1=A')
    const insertion = sessionEvents(root).find(event => event.type === 'agent/inbox/spliced' && event.data.inserted.length > 0)!
    if (insertion.type !== 'agent/inbox/spliced') throw new Error('Fixture insertion is missing')
    for (const data of [
      { ...insertion.data, start: -1 },
      { ...insertion.data, removedCount: 99 },
      { ...insertion.data, inserted: [...insertion.data.inserted, ...insertion.data.inserted] },
    ]) {
      const events = sessionEvents(root).map(event => event === insertion ? { ...event, data } : event)
      expect(() => deriveDecisionAuthority({
        session: { id: String(root.id), header: root.header, events },
        snapshot, resolutions: [{ decisionId: 'D1', optionId: 'A' }],
      })).toThrow(expect.objectContaining({ code: 'decision_authority_denied' }))
    }
  })

  it('fails closed on missing, non-finite, or out-of-order current claim timestamps', async () => {
    const snapshot = await waitingSnapshot()
    const root = session()
    root.append('turn/start', { turn: 1 })
    const surface = say(root, 'D1=A')
    const insertion = sessionEvents(root).find(event => event.type === 'agent/inbox/spliced' && event.data.inserted.length > 0)!
    const claim = sessionEvents(root).find(event => event.type === 'agent/inbox/spliced' && event.data.inserted.length === 0)!
    for (const time of [undefined, NaN, Infinity, insertion.time - 1, surface.time + 1]) {
      const events = sessionEvents(root).map(event => event !== claim ? event
        : time === undefined ? { type: event.type, data: event.data } : { ...event, time })
      expect(() => deriveDecisionAuthority({
        session: { id: String(root.id), header: root.header, events },
        snapshot, resolutions: [{ decisionId: 'D1', optionId: 'A' }],
      })).toThrow(expect.objectContaining({ code: 'decision_authority_denied' }))
    }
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
