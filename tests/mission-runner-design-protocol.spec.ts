import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createFilesystemEvidenceStore } from '../src/evidence/filesystem-store.ts'
import {
  createControlPlaneKernel,
  createInMemoryMissionStore,
  designFrontier,
  frontierDigest,
  type ControlPlaneKernel,
  type EffectivePolicy,
  type MissionAuthority,
  type MissionId,
  type RepositoryIdentity,
  type RoleName,
} from '../src/kernel/index.ts'
import {
  createMissionRunner,
  type MissionExecutionHost,
  type RoleExecutionRequest,
} from '../src/runner/mission-runner.ts'

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

const repository: RepositoryIdentity = {
  canonicalRoot: 'D:/runner-design-fixture',
  branch: 'main',
  head: '5555555555555555555555555555555555555555',
  workspaceFingerprint: `sha256:${'3'.repeat(64)}`,
}

const authority: MissionAuthority = {
  principalId: 'agent:mission-owner',
  repository,
  actions: ['start', 'read', 'orchestrate', 'resume', 'cancel', 'rework', 'decide'],
  leaseHolderId: 'runner-design-host',
  writeLease: { holderId: 'runner-design-host', fencingToken: 1 },
}

const policy: EffectivePolicy = {
  schemaVersion: 1,
  digest: 'sha256:runner-design-policy',
  verificationProfile: 'full-fixture',
  design: { schemaVersion: 1, budgets: { maxRounds: 3, maxQuestionsPerRound: 4, maxQuestions: 8 } },
}

const postinstall = {
  subjectKey: 'scope.postinstall',
  category: 'scope',
  question: 'Remove the package.json postinstall script that runs a deleted file?',
  options: [
    { optionId: 'A', label: 'Remove it in this Mission' },
    { optionId: 'B', label: 'Keep it and fix parsePort only' },
  ],
  recommendedOptionId: 'A',
  recommendationRationale: 'Every install fails until it is removed.',
}

const planned = {
  schemaVersion: 1,
  outcome: 'planned',
  summary: 'Fix parsePort and remove the broken postinstall script.',
  steps: [{ id: 'step-1', objective: 'Reject invalid ports', acceptanceSignals: ['tests pass'] }],
  risks: [],
  verificationFocus: ['functional', 'negative', 'regression', 'security'],
}

const phaseOutputs: Readonly<Record<RoleName, unknown>> = {
  planner: planned,
  developer: {
    schemaVersion: 1,
    outcome: 'implemented',
    summary: 'Implemented the accepted Plan.',
    changedAreas: ['src/port.ts', 'package.json'],
    notes: [],
  },
  tester: { schemaVersion: 1, outcome: 'assessed', summary: 'All checks passed.', findings: [] },
  reviewer: { schemaVersion: 1, outcome: 'reviewed', summary: 'No blocking finding.', findings: [] },
}

const designReady = {
  schemaVersion: 1,
  outcome: 'design_ready',
  summary: 'Nothing is left for the user to decide.',
  decisions: [],
  plannerChoices: [{ subjectKey: 'impl.parser', choice: 'Number.parseInt with radix 10', rationale: 'Existing style.' }],
  observations: ['src/port.ts parses with Number()'],
}

const designReviewComplete = {
  schemaVersion: 1,
  outcome: 'complete',
  summary: 'The design is complete.',
  decisions: [],
  findings: [],
}

type Script = (request: RoleExecutionRequest, seen: number) => unknown

async function fixture(script: Script, options: { readonly observe?: boolean } = {}) {
  const evidenceRoot = await mkdtemp(join(tmpdir(), 'dsh-runner-design-'))
  temporaryRoots.push(evidenceRoot)
  let evidenceSequence = 0
  const evidenceStore = createFilesystemEvidenceStore({
    root: evidenceRoot,
    nextRecordId: () => `record-${++evidenceSequence}`,
    now: () => '2026-09-29T09:00:00.000Z',
  })
  const store = createInMemoryMissionStore()
  const kernel = createControlPlaneKernel({
    store,
    nextMissionId: () => 'mission-runner-design',
    now: () => '2026-09-29T09:00:00.000Z',
    resolveEffectivePolicy: () => policy,
  })
  const requests: RoleExecutionRequest[] = []
  const counts = new Map<string, number>()
  const host: MissionExecutionHost = {
    evidenceStore,
    roleExecutor: {
      async start(request) {
        requests.push(request)
        const key = `${request.role}:${request.assignment ?? 'phase'}`
        const seen = counts.get(key) ?? 0
        counts.set(key, seen + 1)
        return {
          trace: { provider: 'scripted', providerRunId: `${key}-${seen}` },
          result: Promise.resolve({ stopReason: 'completed', structured: script(request, seen) }),
          dispose: () => Promise.resolve(),
        }
      },
    },
    captureImplementation: () => Promise.resolve({
      payload: { files: ['src/port.ts', 'package.json'] },
      subject: {
        kind: 'git_worktree',
        branch: repository.branch,
        head: repository.head,
        workspaceFingerprint: `sha256:${'a'.repeat(64)}`,
        producedChangeFingerprint: `sha256:${'b'.repeat(64)}`,
      },
      implementationSecretCount: 0,
      workspacePolicyViolations: [],
    }),
    runVerifications: () => Promise.resolve({
      payload: { profile: 'full-fixture' },
      outcomes: (['functional', 'negative', 'regression', 'security'] as const)
        .map(category => ({ category, outcome: 'passed' as const })),
    }),
  }
  const runner = createMissionRunner({
    kernel,
    store,
    authorityFor: snapshot => ({ ...authority, repository: snapshot.repository }),
    ...options.observe === true
      ? { observeWorkspaceForRecovery: () => Promise.resolve({ workspaceFingerprint: repository.workspaceFingerprint }) }
      : {},
  })
  const started = await kernel.dispatch({
    kind: 'start',
    idempotencyKey: 'runner-design-start',
    input: { objective: 'Fix parsePort so the CLI rejects invalid ports' },
  }, authority)
  async function run() {
    const current = await kernel.snapshot(started.missionId, authority)
    const execution = {
      ...authority,
      writeLease: { holderId: 'runner-design-host', fencingToken: current.writeLease.fencingToken },
    }
    await runner.launch(started.missionId, execution, host).settled
    return kernel.snapshot(started.missionId, authority)
  }
  return { kernel, missionId: started.missionId, requests, evidenceStore, run }
}

async function answer(kernel: ControlPlaneKernel, missionId: MissionId, messageId: string, optionIds: Record<string, string>) {
  const current = await kernel.snapshot(missionId, authority)
  return kernel.dispatch({
    kind: 'decide',
    missionId,
    expectedRevision: current.revision,
    resolutions: Object.entries(optionIds).map(([decisionId, optionId]) => ({ decisionId, optionId })),
    authority: {
      principalId: 'human:session-root',
      sessionId: 'session-root',
      turn: 2,
      messageId,
      messageDigest: `sha256:${'8'.repeat(64)}`,
      grammar: 'mapping',
      missionRevision: current.revision,
      frontierDigest: frontierDigest(designFrontier(current)),
    },
    observedWorkspaceFingerprint: repository.workspaceFingerprint,
  }, authority)
}

function roleSequence(requests: readonly RoleExecutionRequest[]): string[] {
  return requests.map(request => request.assignment === undefined ? request.role : `${request.role}:${request.assignment}`)
}

describe('MissionRunner Design Protocol', () => {
  it('blocks before planning when the independent design review contradicts its completeness claim', async () => {
    const { requests, run } = await fixture(request => {
      if (request.assignment === 'design') return designReady
      if (request.assignment === 'design-completeness') {
        return {
          ...designReviewComplete,
          findings: [{ code: 'scope_unresolved', severity: 'blocking' }],
        }
      }
      return phaseOutputs[request.role]
    })
    const blocked = await run()
    expect(blocked.status).toBe('BLOCKED')
    expect(blocked.blocked?.reason.code).toBe('evidence_incomplete')
    expect(blocked.designLedger?.closures).toEqual([])
    expect(blocked.evidence.records.some(record => record.kind === 'design-closure')).toBe(false)
    expect(roleSequence(requests)).toEqual(['planner:design', 'reviewer:design-completeness'])
  })

  it('asks, waits, reviews, confirms closure, and only then plans with the decision as a binding contract', async () => {
    const { kernel, missionId, requests, run } = await fixture((request) => {
      if (request.assignment === 'design') {
        return {
          schemaVersion: 1,
          outcome: 'needs_decision',
          summary: 'Fixing install requires an out-of-scope change.',
          decisions: [postinstall],
          plannerChoices: [],
          observations: ['package.json postinstall runs scripts/setup.js, which does not exist'],
        }
      }
      if (request.assignment === 'design-completeness') return designReviewComplete
      return phaseOutputs[request.role]
    }, { observe: true })

    const waiting = await run()
    expect(waiting).toMatchObject({
      status: 'BLOCKED',
      blocked: {
        reason: { code: 'design_decision_required' },
        resumeStatus: 'ANALYZING',
        workspaceFingerprint: repository.workspaceFingerprint,
      },
    })
    expect(waiting.writeLease.holderId).toBeUndefined()
    expect(designFrontier(waiting).map(decision => decision.question)).toEqual([postinstall.question])
    expect(roleSequence(requests)).toEqual(['planner:design'])
    expect(requests[0]?.toolAccess).toBe('read_only')
    expect(requests[0]?.outputSchema).toMatchObject({ properties: { outcome: { enum: ['design_ready', 'needs_decision'] } } })

    await answer(kernel, missionId, 'message-1', { D1: 'A' })
    const awaitingClosure = await run()
    expect(awaitingClosure.blocked?.reason.code).toBe('design_decision_required')
    expect(designFrontier(awaitingClosure)).toMatchObject([{ decisionId: 'D2', kind: 'design_closure' }])
    expect(roleSequence(requests)).toEqual(['planner:design', 'reviewer:design-completeness'])

    await answer(kernel, missionId, 'message-2', { D2: 'A' })
    const approved = await run()

    expect(approved.status).toBe('APPROVED')
    expect(roleSequence(requests)).toEqual([
      'planner:design',
      'reviewer:design-completeness',
      'planner',
      'developer',
      'tester',
      'reviewer',
    ])
    expect(approved.evidence.records.map(record => record.kind)).toEqual([
      'context',
      'design-round',
      'design-review',
      'design-closure',
      'plan',
      'developer-report',
      'implementation',
      'verification',
      'test-report',
      'review-report',
      'final-report',
    ])
    const plannerPrompt = JSON.parse(requests[2]!.prompt) as { designContract?: unknown; executionContract: string[] }
    const developerPrompt = JSON.parse(requests[3]!.prompt) as { designContract?: unknown }
    const binding = {
      resolvedDecisions: [{
        decisionId: 'D1',
        subjectKey: 'scope.postinstall',
        question: postinstall.question,
        answer: { optionId: 'A', label: 'Remove it in this Mission' },
      }],
      plannerChoices: [],
    }
    expect(plannerPrompt.designContract).toEqual(binding)
    expect(developerPrompt.designContract).toEqual(binding)
    expect(plannerPrompt.executionContract.join(' ')).toContain('binding')
  })

  it('closes a zero-decision design after independent review without asking the user', async () => {
    const { requests, run } = await fixture((request) => {
      if (request.assignment === 'design') return designReady
      if (request.assignment === 'design-completeness') return designReviewComplete
      return phaseOutputs[request.role]
    })

    const approved = await run()

    expect(approved.status).toBe('APPROVED')
    expect(roleSequence(requests).slice(0, 3)).toEqual(['planner:design', 'reviewer:design-completeness', 'planner'])
    expect(approved.designLedger).toMatchObject({
      rounds: [{ round: 1, source: 'planner', decisionIds: [] }],
      plannerChoices: [{ subjectKey: 'impl.parser' }],
      closures: [{ attempt: 1, throughRound: 1 }],
    })
    const reviewPrompt = JSON.parse(requests[1]!.prompt) as { designLedger?: { rounds: unknown[] }; evidence: Record<string, unknown> }
    expect(reviewPrompt.designLedger?.rounds).toHaveLength(1)
    expect(reviewPrompt.evidence['design-round']).toMatchObject({ outcome: 'design_ready' })
  })

  it('opens a new round when the design review finds a missing decision', async () => {
    const { kernel, requests, run } = await fixture((request) => {
      if (request.assignment === 'design') return designReady
      if (request.assignment === 'design-completeness') {
        return {
          schemaVersion: 1,
          outcome: 'needs_decision',
          summary: 'The postinstall scope question was never asked.',
          decisions: [postinstall],
          findings: [],
        }
      }
      return phaseOutputs[request.role]
    })

    const waiting = await run()

    expect(waiting.blocked?.reason.code).toBe('design_decision_required')
    expect(waiting.designLedger?.rounds.map(round => round.source)).toEqual(['planner', 'design-reviewer'])
    expect(designFrontier(waiting)).toMatchObject([{ decisionId: 'D1', subjectKey: 'scope.postinstall' }])
    expect(roleSequence(requests)).toEqual(['planner:design', 'reviewer:design-completeness'])
    expect(kernel).toBeDefined()
  })

  it('lets the Planner ask a decision while planning and re-closes the design before planning again', async () => {
    const { kernel, missionId, requests, run } = await fixture((request, seen) => {
      if (request.assignment === 'design') return designReady
      if (request.assignment === 'design-completeness') return designReviewComplete
      if (request.role === 'planner' && seen === 0) {
        return {
          ...planned,
          outcome: 'needs_decision',
          steps: [],
          decisions: [postinstall],
          plannerChoices: [],
        }
      }
      return phaseOutputs[request.role]
    })

    const waiting = await run()
    expect(waiting.blocked).toMatchObject({ reason: { code: 'design_decision_required' }, resumeStatus: 'PLANNING' })
    expect(waiting.evidence.records.map(record => record.kind)).toEqual([
      'context', 'design-round', 'design-review', 'design-closure', 'design-round',
    ])

    await answer(kernel, missionId, 'message-1', { D1: 'B' })
    const awaitingClosure = await run()
    expect(designFrontier(awaitingClosure)).toMatchObject([{ decisionId: 'D2', kind: 'design_closure' }])

    await answer(kernel, missionId, 'message-2', { D2: 'A' })
    const approved = await run()
    expect(approved.status).toBe('APPROVED')
    expect(roleSequence(requests)).toEqual([
      'planner:design',
      'reviewer:design-completeness',
      'planner',
      'reviewer:design-completeness',
      'planner',
      'developer',
      'tester',
      'reviewer',
    ])
    const plannerPrompt = JSON.parse(requests[4]!.prompt) as { designContract: { resolvedDecisions: unknown[] } }
    expect(plannerPrompt.designContract.resolvedDecisions).toMatchObject([
      { decisionId: 'D1', answer: { optionId: 'B', label: 'Keep it and fix parsePort only' } },
    ])
    expect(requests[2]?.outputSchema).toMatchObject({
      properties: { outcome: { enum: ['planned', 'needs_input', 'needs_decision'] } },
    })
  })

  it('runs another Planner design pass when the user revisits instead of confirming closure', async () => {
    const { kernel, missionId, requests, run } = await fixture((request, seen) => {
      if (request.assignment === 'design' && seen === 0) {
        return { ...designReady, outcome: 'needs_decision', decisions: [postinstall], plannerChoices: [] }
      }
      if (request.assignment === 'design') return designReady
      if (request.assignment === 'design-completeness') return designReviewComplete
      return phaseOutputs[request.role]
    })

    await run()
    await answer(kernel, missionId, 'message-1', { D1: 'A' })
    await run()
    await answer(kernel, missionId, 'message-2', { D2: 'B' })
    const secondClosure = await run()

    expect(roleSequence(requests)).toEqual([
      'planner:design',
      'reviewer:design-completeness',
      'planner:design',
      'reviewer:design-completeness',
    ])
    const revisitPrompt = JSON.parse(requests[2]!.prompt) as { designLedger: { revisitRequested: boolean } }
    expect(revisitPrompt.designLedger.revisitRequested).toBe(true)
    expect(designFrontier(secondClosure)).toMatchObject([{ decisionId: 'D3', kind: 'design_closure' }])
  })
})
