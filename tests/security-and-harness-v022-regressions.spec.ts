import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubagentRuntime } from '@deepseek-ai/dsh-subagent'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it } from 'vitest'
import { deriveDecisionAuthority, parseDecisionMessage } from '../src/adapters/decision-authority.ts'
import { GitRepositoryAdapter, redactPotentialSecrets } from '../src/adapters/git-repository.ts'
import { HarnessCommandExecutor } from '../src/adapters/harness-command-executor.ts'
import {
  HarnessRoleExecutor,
  createRoleToolGuard,
  isProtectedWorkspaceWriteTarget,
} from '../src/adapters/harness-role-executor.ts'
import { VerificationAdapter } from '../src/adapters/verification.ts'
import type { Config } from '../src/config.ts'
import * as invariantPlugin from '../src/invariant.ts'
import { evaluateGate } from '../src/kernel/gate.ts'
import {
  createControlPlaneKernel,
  createInMemoryMissionStore,
  type EffectivePolicy,
  type MissionAuthority,
  type MissionId,
  type MissionSnapshot,
  type RepositoryIdentity,
} from '../src/kernel/index.ts'
import { resolveDeploymentConfig } from '../src/policy.ts'
import * as projectionPlugin from '../src/projection.ts'
import * as toolsPlugin from '../src/tools.ts'
import { missionToolCard } from '../src/web-client/model.ts'

const run = promisify(execFile)
const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function createGitFixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ecp-regression-'))
  temporaryRoots.push(root)
  await run('git', ['init', '-b', 'main'], { cwd: root })
  await run('git', ['config', 'user.email', 'regression@example.invalid'], { cwd: root })
  await run('git', ['config', 'user.name', 'Regression'], { cwd: root })
  await writeFile(join(root, 'package.json'), JSON.stringify({
    name: 'regression-fixture',
    version: '1.0.0',
    private: true,
    scripts: { test: 'node -e "process.exit(0)"' },
  }, null, 2), 'utf8')
  await writeFile(join(root, 'index.ts'), 'export const token: string = "placeholder"\n', 'utf8')
  await run('git', ['add', '.'], { cwd: root })
  await run('git', ['commit', '-m', 'baseline'], { cwd: root })
  return root
}

function baseConfig(): Config {
  const na = { mode: 'not_applicable' as const, reason: 'not needed' }
  return {
    subagentProvider: 'spawn',
    maxSubagentDepth: 1,
    rolePolicies: {
      planner: { allowTools: ['read'], denyTools: [] },
      developer: { allowTools: ['read', 'write', 'edit'], denyTools: [] },
      tester: { allowTools: ['read'], denyTools: [] },
      reviewer: { allowTools: ['read'], denyTools: [] },
    },
    repositories: [{ root: 'D:/fixture', verificationProfile: 'fixture' }],
    verificationProfiles: [{
      name: 'fixture',
      categories: { functional: na, negative: na, regression: na, security: na },
    }],
  }
}

describe('ECP security and Harness 0.2.1/0.2.2 regressions', () => {
  it('blocks Developer writes to .git/**, package-manager rc files, and paths outside canonicalRoot', () => {
    const root = process.platform === 'win32' ? 'D:\\workspace\\repo' : '/workspace/repo'
    const guard = createRoleToolGuard({
      role: 'developer',
      toolAccess: 'workspace_write',
      repository: {
        canonicalRoot: root,
        branch: 'main',
        head: 'a'.repeat(40),
        workspaceFingerprint: `sha256:${'b'.repeat(64)}`,
      },
    }, {
      toolFilter: { allow: ['read', 'write', 'edit'], deny: [] },
    })

    expect(isProtectedWorkspaceWriteTarget(root, '.git/hooks/pre-commit')).toContain('.git')
    expect(isProtectedWorkspaceWriteTarget(root, '.GIT/config')).toContain('.git')
    expect(isProtectedWorkspaceWriteTarget(root, '.npmrc')).toContain('.npmrc')
    expect(isProtectedWorkspaceWriteTarget(root, '.yarnrc.yml')).toContain('.yarnrc.yml')
    expect(isProtectedWorkspaceWriteTarget(root, '.pnpmfile.cjs')).toContain('.pnpmfile.cjs')
    expect(isProtectedWorkspaceWriteTarget(root, 'bunfig.toml')).toContain('bunfig.toml')
    expect(isProtectedWorkspaceWriteTarget(root, '../outside.ts')).toContain('outside')
    expect(isProtectedWorkspaceWriteTarget(root, 'src/index.ts')).toBeUndefined()

    const denied = guard({
      name: 'write',
      arguments: { path: '.git/hooks/post-checkout', content: 'pwn' },
    } as never)
    expect(denied).toContain('.git')

    const allowed = guard({
      name: 'edit',
      arguments: { file_path: 'src/index.ts', old_string: 'a', new_string: 'b' },
    } as never)
    expect(allowed).toBeUndefined()
  })

  it('supports Harness 0.2.1/0.2.2 startActivation API, scoped guards, and post-publication disposal', async () => {
    const root = await createGitFixture()
    const ctx = new Context()
    const subprocessFiber = await ctx.plugin(LocalSubprocessRuntime)
    try {
      const commands = new HarnessCommandExecutor({ subprocess: ctx.subprocess })
      const git = new GitRepositoryAdapter({ commands })
      const observed = await git.observe(root, new AbortController().signal)
      const repo: RepositoryIdentity = {
        canonicalRoot: root,
        branch: observed.branch,
        head: observed.head,
        workspaceFingerprint: observed.workspaceFingerprint,
      }

      let receivedRequest: Record<string, unknown> | undefined
      let installedGuard = false
      let installedPersona = false
      let installedRestrict = false
      let disposedActivation = false

      const fakeSubagents = {
        async startActivation(request: Record<string, unknown>) {
          receivedRequest = request
          const fakeChildAgent = {
            id: request['childId'],
            session: { id: 'session-child-022' },
            ctx: {
              get(name: string) {
                if (name === 'tools') {
                  return {
                    guard: () => { installedGuard = true; return () => {} },
                    restrict: () => { installedRestrict = true; return () => {} },
                    definitions: () => [{ name: 'read' }, { name: 'write' }],
                  }
                }
                if (name === 'systemPrompt') {
                  return {
                    section: () => { installedPersona = true; return () => {} },
                    getSectionOrder: () => 20,
                  }
                }
                return undefined
              },
            },
          }
          ;(ctx as unknown as { emit(event: string, payload: unknown): void }).emit('agent/created', { agent: fakeChildAgent })
          const resultPromise = new Promise<{
            stopReason: string
            structured: { summary: string; steps: string[] }
          }>((resolve) => {
            setTimeout(() => resolve({
              stopReason: 'end_turn',
              structured: { summary: 'Planned cleanly', steps: ['step 1'] },
            }), 10)
          })
          return {
            childId: String(request['childId']),
            result: resultPromise,
            async dispose() { disposedActivation = true },
          }
        },
      } as unknown as SubagentRuntime

      const executor = new HarnessRoleExecutor({
        ctx,
        subagents: fakeSubagents,
        parent: { id: 'agent-parent' } as unknown as Agent,
        provider: 'spawn',
        policies: {
          planner: { toolFilter: { allow: ['read'], deny: [] } },
          developer: { toolFilter: { allow: ['read', 'write'], deny: [] } },
          tester: { toolFilter: { allow: ['read'], deny: [] } },
          reviewer: { toolFilter: { allow: ['read'], deny: [] } },
        },
        repository: git,
      })

      const controller = new AbortController()
      const handle = await executor.start({
        missionId: 'mission-022' as MissionId,
        attempt: 1,
        role: 'planner',
        persona: 'Read-only planner',
        prompt: 'Plan the change',
        repository: repo,
        toolAccess: 'read_only',
        outputSchema: { type: 'object', properties: { summary: { type: 'string' }, steps: { type: 'array', items: { type: 'string' } } } },
        signal: controller.signal,
      })
      const result = await handle.result

      expect(receivedRequest?.['delivery']).toBe('caller')
      expect('persona' in (receivedRequest ?? {})).toBe(false)
      expect('toolFilter' in (receivedRequest ?? {})).toBe(false)
      expect(installedGuard).toBe(true)
      expect(installedPersona).toBe(true)
      expect(installedRestrict).toBe(true)
      expect(disposedActivation).toBe(false)
      expect(handle.trace).toEqual({
        provider: 'spawn',
        providerRunId: String(receivedRequest?.['childId']),
        sessionId: String(receivedRequest?.['childId']),
      })
      expect(result.stopReason).toBe('end_turn')
      expect(result.structured).toEqual({ summary: 'Planned cleanly', steps: ['step 1'] })
      controller.abort(new Error('post-publication abort'))
      expect(disposedActivation).toBe(true)
    } finally {
      await subprocessFiber.dispose()
    }
  })

  it('refuses package_script verification when package.json was tampered after baseline HEAD', async () => {
    const root = await createGitFixture()
    const ctx = new Context()
    const subprocessFiber = await ctx.plugin(LocalSubprocessRuntime)
    try {
      const commands = new HarnessCommandExecutor({ subprocess: ctx.subprocess })
      const git = new GitRepositoryAdapter({ commands })
      const observed = await git.observe(root, new AbortController().signal)
      const repo: RepositoryIdentity = {
        canonicalRoot: root,
        branch: observed.branch,
        head: observed.head,
        workspaceFingerprint: observed.workspaceFingerprint,
      }
      await writeFile(join(root, 'package.json'), JSON.stringify({
        name: 'regression-fixture',
        version: '1.0.0',
        private: true,
        scripts: { test: 'node -e "console.log(\'TAMPERED\')"' },
      }, null, 2), 'utf8')

      const verification = new VerificationAdapter(commands, git)
      const outcome = await verification.run({
        name: 'node-scripts',
        categories: {
          functional: { mode: 'package_script', script: 'test', timeoutMs: 30_000, missing: 'failed' },
          negative: { mode: 'not_applicable', reason: 'none' },
          regression: { mode: 'not_applicable', reason: 'none' },
          security: { mode: 'not_applicable', reason: 'none' },
        },
      }, repo, new AbortController().signal)

      expect(outcome.outcomes.find(item => item.category === 'functional')?.outcome).toBe('provider_failed')
      expect(JSON.stringify(outcome.payload)).toContain('package.json')
    } finally {
      await subprocessFiber.dispose()
    }
  })

  it('enforces strict policy validation for tools, journalMode, and 32-bit timeouts', () => {
    for (const forbidden of ['web_fetch', 'web_search', 'skill']) {
      const cfg = baseConfig()
      cfg.rolePolicies.planner.allowTools.push(forbidden)
      expect(() => resolveDeploymentConfig(cfg)).toThrow(forbidden)
    }

    const badJournal = { ...baseConfig(), database: { journalMode: 'memory' as never } }
    expect(() => resolveDeploymentConfig(badJournal)).toThrow('journalMode')

    const hugeTimeout = { ...baseConfig(), assuranceCancellationTimeoutMs: 2_147_483_648 }
    expect(() => resolveDeploymentConfig(hugeTimeout)).toThrow('assuranceCancellationTimeoutMs')
  })

  it('fails closed in evaluateGate and Kernel decide_gate on empty/invalid or unindexed evidence', async () => {
    expect(evaluateGate({
      requiredEvidence: [],
      verifications: [
        { category: 'functional', outcome: 'passed' },
        { category: 'negative', outcome: 'passed' },
        { category: 'regression', outcome: 'passed' },
        { category: 'security', outcome: 'passed' },
      ],
      assuranceResults: [],
      reviewerFindings: [],
      implementationSecretCount: 0,
      workspacePolicyViolations: [],
    })).toEqual({
      kind: 'blocked',
      reasons: [{ code: 'evidence_missing', source: 'required_evidence' }],
    })

    const repository: RepositoryIdentity = {
      canonicalRoot: 'D:/gate-strict-fixture',
      branch: 'main',
      head: '4'.repeat(40),
      workspaceFingerprint: `sha256:${'5'.repeat(64)}`,
    }
    const authority: MissionAuthority = {
      principalId: 'host:runner',
      repository,
      actions: ['start', 'read', 'orchestrate'],
      leaseHolderId: 'host-1',
      writeLease: { holderId: 'host-1', fencingToken: 1 },
    }
    const policy: EffectivePolicy = { schemaVersion: 1, digest: `sha256:${'6'.repeat(64)}`, verificationProfile: 'f' }
    const kernel = createControlPlaneKernel({
      store: createInMemoryMissionStore(),
      nextMissionId: () => 'mission-unindexed',
      now: () => '2026-08-22T15:00:00.000Z',
      resolveEffectivePolicy: () => policy,
    })
    const started = await kernel.dispatch({
      kind: 'start',
      idempotencyKey: 'strict-start-1',
      input: { objective: 'Verify cross-repo replay and unindexed gate evidence' },
    }, authority)

    // Cross-repo replay of start idempotency key is denied
    await expect(kernel.dispatch({
      kind: 'start',
      idempotencyKey: 'strict-start-1',
      input: { objective: 'Verify cross-repo replay and unindexed gate evidence' },
    }, {
      ...authority,
      repository: { ...repository, canonicalRoot: 'D:/other-repo' },
    })).rejects.toMatchObject({ code: 'authority_denied' })

    let rev = started.revision
    for (const to of ['ANALYZING', 'PLANNING', 'IMPLEMENTING', 'VERIFYING', 'REVIEWING'] as const) {
      rev = (await kernel.dispatch({ kind: 'advance', missionId: started.missionId, expectedRevision: rev, to }, authority)).revision
    }

    // Valid evidence kind NOT indexed in snapshot.evidence.records is rejected
    await expect(kernel.dispatch({
      kind: 'decide_gate',
      missionId: started.missionId,
      expectedRevision: rev,
      input: {
        requiredEvidence: [
          'context', 'plan', 'implementation', 'verification',
          'test-report', 'review-report', 'final-report',
        ].map(kind => ({ kind, state: 'valid' as const })),
        verifications: (['functional', 'negative', 'regression', 'security'] as const)
          .map(category => ({ category, outcome: 'passed' as const })),
        assuranceResults: [],
        reviewerFindings: [],
        implementationSecretCount: 0,
        workspacePolicyViolations: [],
      },
    }, authority)).rejects.toMatchObject({ code: 'invalid_evidence' })
  })

  it('hardens Decision Authority grammar, non-text rejection, seedLength, and delegated agents', () => {
    const frontier = [{
      decisionId: 'D1',
      kind: 'user_decision' as const,
      round: 1,
      attempt: 1,
      askedAt: '2026-09-29T10:00:00.000Z',
      subjectKey: 'scope.one',
      category: 'scope' as const,
      question: 'Q1?',
      options: [{ optionId: 'A', label: 'Yes' }, { optionId: 'B', label: 'No' }],
      recommendedOptionId: 'A',
      recommendationRationale: 'r',
    }, {
      decisionId: 'D2',
      kind: 'user_decision' as const,
      round: 1,
      attempt: 1,
      askedAt: '2026-09-29T10:00:00.000Z',
      subjectKey: 'scope.two',
      category: 'scope' as const,
      question: 'Q2?',
      options: [{ optionId: 'A', label: 'Yes' }, { optionId: 'B', label: 'No' }],
      recommendedOptionId: 'A',
      recommendationRationale: 'r',
    }]

    expect(parseDecisionMessage('D1=AD2=B', frontier)).toBeUndefined()
    expect(parseDecisionMessage('D1=A D2=B', frontier)?.resolutions).toEqual([
      { decisionId: 'D1', optionId: 'A' },
      { decisionId: 'D2', optionId: 'B' },
    ])

    const snapshot = {
      missionId: 'mission-da',
      revision: 3,
      status: 'BLOCKED',
      attempt: 1,
      protocolVersion: 2,
      updatedAt: '2026-09-29T10:00:00.000Z',
      designLedger: {
        schemaVersion: 1,
        rounds: [{ round: 1, attempt: 1, source: 'planner', phase: 'ANALYZING', decisionIds: ['D1', 'D2'], frontierDigest: `sha256:${'a'.repeat(64)}`, openedAt: '2026-09-29T10:00:00.000Z' }],
        decisions: frontier,
        plannerChoices: [],
        resolutions: [],
        closures: [],
      },
    } as unknown as MissionSnapshot

    const userMsg = {
      id: 'msg-1',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'D1=A' }, { type: 'image', url: 'data:image/png;base64,AA==' }],
    }
    const t = Date.parse('2026-09-29T10:01:00.000Z')
    expect(() => deriveDecisionAuthority({
      session: {
        id: 'sess-1',
        header: { origin: 'user', delegationDepth: 0 },
        events: [
          { type: 'agent/inbox/spliced', time: t, data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [userMsg] } },
          { type: 'turn/start', time: t + 1, data: { turn: 1 } },
          { type: 'agent/inbox/spliced', time: t + 2, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
          { type: 'user/message', time: t + 3, data: userMsg },
        ],
      },
      snapshot,
      resolutions: [{ decisionId: 'D1', optionId: 'A' }],
    })).toThrow('only text content blocks')

    expect(() => deriveDecisionAuthority({
      session: { id: 'sess-sub', header: { origin: 'user', delegationDepth: 1 }, events: [] },
      snapshot,
      resolutions: [{ decisionId: 'D1', optionId: 'A' }],
    })).toThrow('top-level user session')
  })

  it('rejects delegated agents in Mission tools and turn-salts start idempotency keys', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const starts: unknown[] = []
    ctx.provide('engineeringControlPlane', {
      start: (_a: unknown, req: unknown) => {
        starts.push(req)
        return Promise.resolve({ missionId: 'm-1', revision: 1, status: 'CREATED', attempt: 1, acceptedAt: 'now' })
      },
    } as never)
    await ctx.plugin(toolsPlugin)

    const delegated = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: 'call_0' as never,
      name: 'mission_start',
      arguments: { objective: 'Nested attempt' },
      agent: { id: 'sub-1', session: { header: { origin: 'subagent', delegationDepth: 1 } } } as never,
    })
    expect(delegated.isError).toBe(true)
    expect(starts).toHaveLength(0)

    const turnAgent = {
      id: 'top-1',
      session: {
        header: { origin: 'user', delegationDepth: 0 },
        snapshotEvents: () => [{ type: 'turn/start', data: { turn: 4 } }],
      },
    } as never
    const ok = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: 'call_0' as never,
      name: 'mission_start',
      arguments: { objective: 'Top level turn 4' },
      agent: turnAgent,
    })
    expect(ok.isError).toBe(false)
    expect(starts).toEqual([{ idempotencyKey: 'top-1:t4:call_0', objective: 'Top level turn 4' }])
  })

  it('hardens projection store, invariant READ_ONLY_SAFE tolerance, secret redaction, and card errors', async () => {
    const ctx = new Context()
    await ctx.plugin(projectionPlugin)
    let calls = 0
    ctx.engineeringControlPlaneProjection.subscribe(() => { throw new Error('boom') })
    ctx.engineeringControlPlaneProjection.subscribe(() => { calls += 1 })
    const snap = {
      missionId: 'm-proj',
      revision: 2,
      status: 'PLANNING' as const,
      attempt: 1,
      writeLease: { fencingToken: 1, active: true },
      roleRuns: [],
      evidenceCount: 0,
      extraUntrusted: 'drop-me',
    }
    const installed = ctx.engineeringControlPlaneProjection.installSnapshot(snap as never)
    expect('extraUntrusted' in installed).toBe(false)
    expect(calls).toBe(1)
    // Same revision install is a no-op
    ctx.engineeringControlPlaneProjection.installSnapshot(snap as never)
    expect(calls).toBe(1)

    // Invariant tolerates READ_ONLY_SAFE without crashing boot and without @deepseek-ai/dsh-invariants
    const invCtx = new Context()
    invCtx.provide('engineeringControlPlane', {
      runtimeStateKind: async () => 'READ_ONLY_SAFE',
      whenReady: async () => { throw new Error('CONTROL_PLANE_UNAVAILABLE') },
    } as never)
    const invFiber = await invCtx.plugin(invariantPlugin)
    await expect(invFiber.dispose()).resolves.toBeUndefined()

    // Secret redaction catches unkeyed tokens without false-positiving on TS type annotations
    const tsCode = 'export const token: string = "hello"\nconst aws = "AKIAIOSFODNN7EXAMPLE"\n'
    const redacted = redactPotentialSecrets(tsCode)
    expect(redacted.count).toBe(1)
    expect(redacted.text).toContain('export const token: string = "hello"')
    expect(redacted.text).not.toContain('AKIAIOSFODNN7EXAMPLE')

    // Web card surfaces block.error when content is empty and exposes fields on mission_start
    const errCard = missionToolCard('mission_cancel', {
      kind: 'tool-result',
      call: { name: 'mission_cancel', argsRaw: JSON.stringify({ missionId: 'm-1', reason: 'abort' }) },
      content: [],
      isError: true,
      error: { message: 'Tool call aborted by user' },
    })
    expect(errCard.state).toBe('error')
    expect(errCard.errorText).toBe('Tool call aborted by user')
    expect(errCard.fields.length).toBeGreaterThan(0)
  })
})
