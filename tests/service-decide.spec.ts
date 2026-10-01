import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { Inbox, type Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, Session, SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import SubagentRuntime, { type SubagentProvider } from '@deepseek-ai/dsh-subagent'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { afterEach, describe, expect, it } from 'vitest'
import EngineeringControlPlane from '../src/index.ts'
import type { Config } from '../src/config.ts'
import type { MissionSnapshot } from '../src/kernel/index.ts'

const run = promisify(execFile)
const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function cleanRepository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-control-plane-decide-repo-'))
  temporaryRoots.push(root)
  await run('git', ['init', '-b', 'main'], { cwd: root })
  await run('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: root })
  await run('git', ['config', 'user.name', 'Fixture'], { cwd: root })
  await writeFile(join(root, 'README.md'), '# fixture\n', 'utf8')
  await run('git', ['add', 'README.md'], { cwd: root })
  await run('git', ['commit', '-m', 'fixture baseline'], { cwd: root })
  return root
}

function config(repository: string, home: string): Config {
  const notApplicable = { mode: 'not_applicable' as const, reason: 'Not required by the decision fixture.' }
  return {
    dshHome: home,
    subagentProvider: 'spawn',
    maxSubagentDepth: 1,
    rolePolicies: {
      planner: { allowTools: [], denyTools: [] },
      developer: { allowTools: [], denyTools: [] },
      tester: { allowTools: [], denyTools: [] },
      reviewer: { allowTools: [], denyTools: [] },
    },
    repositories: [{ root: repository, verificationProfile: 'decision-fixture' }],
    verificationProfiles: [{
      name: 'decision-fixture',
      categories: {
        functional: notApplicable,
        negative: notApplicable,
        regression: notApplicable,
        security: notApplicable,
      },
    }],
  }
}

const outputs: Readonly<Record<string, unknown>> = {
  'planner · design': {
    schemaVersion: 1,
    outcome: 'needs_decision',
    summary: 'Fixing install needs an out-of-scope change.',
    decisions: [{
      subjectKey: 'scope.postinstall',
      category: 'scope',
      question: 'Remove the postinstall script that runs a deleted file?',
      options: [{ optionId: 'A', label: 'Remove it' }, { optionId: 'B', label: 'Keep it' }],
      recommendedOptionId: 'A',
      recommendationRationale: 'Every install fails until it is removed.',
    }],
    plannerChoices: [],
    observations: [],
  },
  'reviewer · design-completeness': {
    schemaVersion: 1,
    outcome: 'complete',
    summary: 'The design is complete.',
    decisions: [],
    findings: [],
  },
  planner: {
    schemaVersion: 1,
    outcome: 'planned',
    summary: 'Inspect only.',
    steps: [{ id: 'step-1', objective: 'Inspect', acceptanceSignals: ['done'] }],
    risks: [],
    verificationFocus: ['functional', 'negative', 'regression', 'security'],
  },
  developer: { schemaVersion: 1, outcome: 'implemented', summary: 'No change needed.', changedAreas: [], notes: [] },
  tester: { schemaVersion: 1, outcome: 'assessed', summary: 'Checks are not applicable.', findings: [] },
  reviewer: { schemaVersion: 1, outcome: 'reviewed', summary: 'No finding.', findings: [] },
}

function registerDesignProvider(subagents: Context['subagents']): void {
  let sequence = 0
  const provider: SubagentProvider = {
    name: 'spawn',
    capabilities: { agentOptions: true, outputSchema: true, depthLimit: true, toolFilter: true, persona: true },
    inheritsParentContext: false,
    async start(request) {
      const [role, second] = request.label?.split(' · ') ?? []
      const key = second === 'design' || second === 'design-completeness' ? `${role} · ${second}` : String(role)
      return {
        id: `scripted-decision-${++sequence}` as never,
        localAgent: undefined,
        result: Promise.resolve({ output: [], structured: outputs[key], stopReason: 'completed' }),
        dispose: () => Promise.resolve(),
      }
    },
  }
  subagents.registerProvider(provider)
}

function rootSession(cwd: string): Session {
  const id = SessionId(`decide-root-${Math.random()}`)
  return Session.create(id, [], {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt: Date.now(),
    isSeeded: false,
    cwd,
  } as SessionHeader)
}

async function userTurn(session: Session, turn: number, text: string): Promise<void> {
  // A reply must arrive strictly after the latest durable Frontier revision.
  await new Promise<void>(resolve => setTimeout(resolve, 2))
  if (turn > 1) session.append('turn/end', { turn: turn - 1, reason: { kind: 'completed' } })
  const inbox = new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} })
  inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text }], source: { kind: 'user' },
  }))
  session.append('turn/start', { turn })
  session.append('user/message', inbox.claim('next-turn', turn)[0]!, { surfaceOp: 'append' })
}

async function waitFor(
  service: EngineeringControlPlane,
  agent: Agent,
  missionId: string,
  done: (snapshot: MissionSnapshot) => boolean,
): Promise<MissionSnapshot> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const current = await service.status(agent, missionId, new AbortController().signal)
    if (done(current)) return current
    await new Promise<void>(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Mission did not reach the expected state')
}

describe('EngineeringControlPlane.decide', () => {
  it('records only answers the user typed, then resumes the Mission under a new Write Lease', async () => {
    const repository = await cleanRepository()
    const home = await mkdtemp(join(tmpdir(), 'dsh-control-plane-decide-home-'))
    temporaryRoots.push(home)
    const ctx = new Context()
    const subprocessFiber = await ctx.plugin(LocalSubprocessRuntime)
    const subagentFiber = await ctx.plugin(SubagentRuntime)
    registerDesignProvider(ctx.subagents)
    const serviceFiber = await ctx.plugin(EngineeringControlPlane, config(repository, home))
    const service = ctx.engineeringControlPlane
    await service.whenReady()
    const session = rootSession(repository)
    const agent = { id: 'agent-decide-fixture', session } as unknown as Agent
    const signal = new AbortController().signal
    try {
      const started = await service.start(agent, {
        idempotencyKey: 'decide-fixture:start',
        objective: 'Fix parsePort',
      }, signal)
      const waiting = await waitFor(service, agent, started.missionId, current => current.status === 'BLOCKED')
      expect(waiting.blocked).toMatchObject({ reason: { code: 'design_decision_required' }, resumeStatus: 'ANALYZING' })
      expect(waiting.blocked?.workspaceFingerprint).toMatch(/^sha256:/u)

      await expect(service.decide(agent, {
        missionId: started.missionId,
        expectedRevision: waiting.revision,
        resolutions: [{ decisionId: 'D1', optionId: 'A' }],
      }, signal)).rejects.toMatchObject({ code: 'decision_authority_denied' })
      await userTurn(session, 1, 'D1=B')
      await expect(service.decide(agent, {
        missionId: started.missionId,
        expectedRevision: waiting.revision,
        resolutions: [{ decisionId: 'D1', optionId: 'A' }],
      }, signal)).rejects.toMatchObject({ code: 'decision_authority_denied' })
      expect((await service.status(agent, started.missionId, signal)).revision).toBe(waiting.revision)

      await userTurn(session, 2, 'D1=A')
      const decided = await service.decide(agent, {
        missionId: started.missionId,
        expectedRevision: waiting.revision,
        resolutions: [{ decisionId: 'D1', optionId: 'A' }],
      }, signal)
      expect(decided.status).toBe('ANALYZING')

      const closure = await waitFor(service, agent, started.missionId, current => current.status === 'BLOCKED')
      expect(closure.designLedger?.decisions.at(-1)).toMatchObject({ decisionId: 'D2', kind: 'design_closure' })
      await userTurn(session, 3, '全部接受')
      await service.decide(agent, {
        missionId: started.missionId,
        expectedRevision: closure.revision,
        resolutions: [{ decisionId: 'D2', optionId: 'A' }],
      }, signal)

      const approved = await waitFor(
        service,
        agent,
        started.missionId,
        current => current.status === 'APPROVED' || current.status === 'BLOCKED',
      )
      expect(approved.status).toBe('APPROVED')
      expect(approved.writeLease.fencingToken).toBe(3)
      expect(approved.designLedger?.resolutions.map(resolution => ({
        decisionId: resolution.decisionId,
        grammar: resolution.authority.grammar,
        sessionId: resolution.authority.sessionId,
        turn: resolution.authority.turn,
      }))).toEqual([
        { decisionId: 'D1', grammar: 'mapping', sessionId: String(session.id), turn: 2 },
        { decisionId: 'D2', grammar: 'accept_all', sessionId: String(session.id), turn: 3 },
      ])
      expect(approved.evidence.records.map(record => record.kind)).toContain('design-closure')
    } finally {
      await serviceFiber.dispose()
      await subagentFiber.dispose()
      await subprocessFiber.dispose()
    }
  })
})
