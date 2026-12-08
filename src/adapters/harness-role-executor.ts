import { randomUUID } from 'node:crypto'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { SubagentResult, SubagentRuntime } from '@deepseek-ai/dsh-subagent'
import type { ObjectJsonSchema, ToolExecution, ToolRestriction } from '@deepseek-ai/dsh-tools'
import type { RoleName } from '../kernel/types.js'
import type {
  RoleExecutionHandle,
  RoleExecutionRequest,
  RoleExecutor,
} from '../runner/mission-runner.js'

/** Current repository facts used to enforce read-only roles and frozen Git history. */
export interface RepositoryObservation {
  readonly branch: string
  readonly head: string
  readonly workspaceFingerprint: string
  readonly contentFingerprint?: string
}

/** Read-only repository observer implemented by the Harness subprocess Adapter. */
export interface RepositoryObserver {
  observe(canonicalRoot: string, signal: AbortSignal): Promise<RepositoryObservation>
}

export interface HarnessRolePolicy {
  readonly toolFilter: ToolRestriction
  readonly agentOptions?: AgentOptions
}

interface LegacySubagentRunLike {
  readonly id: unknown
  readonly localAgent?: Agent | undefined
  readonly result: Promise<SubagentResult>
  dispose(): Promise<void>
}

interface ManagedActivationLike {
  readonly childId: unknown
  readonly result: Promise<SubagentResult>
  dispose(): Promise<void>
}

type LegacySubagentStartFn = (
  provider: string,
  request: Record<string, unknown>,
) => Promise<LegacySubagentRunLike>

type StartActivationFn = (
  spec: Record<string, unknown>,
) => Promise<ManagedActivationLike>

type GetProviderFn = (
  name: string,
) => { readonly prepareContinuable?: unknown } | undefined

/**
 * Accepts real Harness `SubagentRuntime` across both 0.1.x/0.2.0 (`start`)
 * and 0.2.1+/0.2.2+ (`startActivation`), as well as test fakes.
 */
export type SubagentRuntimeLike = SubagentRuntime | {
  readonly start?: (...args: never[]) => Promise<LegacySubagentRunLike>
  readonly startActivation?: (...args: never[]) => Promise<ManagedActivationLike>
  readonly getProvider?: GetProviderFn
}

/** Host-owned subagent provider and per-role authority policy. */
export interface HarnessRoleExecutorOptions {
  readonly ctx?: Context
  readonly subagents: SubagentRuntimeLike
  readonly parent: Agent
  readonly provider: string
  readonly maxDepth?: number
  readonly policies: Readonly<Record<RoleName, HarnessRolePolicy>>
  readonly repository: RepositoryObserver
}

const WRITE_TOOL_NAMES = new Set(['write', 'edit', 'str_replace_editor', 'apply_patch'])
const PROTECTED_TOP_LEVEL_FILES = new Set([
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pnpmfile.cjs',
  'pnpmfile.cjs',
  'bunfig.toml',
])
const PATH_ARGUMENT_KEYS = ['path', 'file_path', 'filePath', 'target', 'filename', 'file'] as const

function extractCandidatePaths(args: unknown): string[] {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return []
  const record = args as Record<string, unknown>
  const found: string[] = []
  for (const key of PATH_ARGUMENT_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) found.push(value)
  }
  const patch = record['patch'] ?? record['input']
  if (typeof patch === 'string') {
    for (const match of patch.matchAll(/^\*{3}\s+(?:Add|Update|Delete)\s+File:\s+(.+)$/gmu)) {
      const target = match[1]?.trim()
      if (target) found.push(target)
    }
  }
  return found
}

/** Determine whether a target path touches protected VCS or package-manager configuration files. */
export function isProtectedWorkspaceWriteTarget(canonicalRoot: string, candidatePath: string): string | undefined {
  const resolvedRoot = resolve(canonicalRoot)
  const resolvedTarget = isAbsolute(candidatePath)
    ? resolve(candidatePath)
    : resolve(resolvedRoot, candidatePath)
  const rel = relative(resolvedRoot, resolvedTarget)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return 'writes outside the Mission canonical worktree are prohibited'
  }
  const normalized = rel.split(sep).join('/')
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0) return 'cannot overwrite the repository root directory'
  if (segments.some(segment => segment.toLowerCase() === '.git')) {
    return 'Mission roles cannot modify .git metadata, hooks, or configuration'
  }
  const topLevel = segments[0]!.toLowerCase()
  if (segments.length === 1 && PROTECTED_TOP_LEVEL_FILES.has(topLevel)) {
    return `Mission roles cannot modify protected package-manager configuration '${segments[0]}'`
  }
  return undefined
}

/**
 * Create a scoped tool guard enforcing role tool allow/deny lists and protecting
 * `.git/**` and package-manager rc files from Developer writes (ECP-C1).
 */
export function createRoleToolGuard(
  request: Pick<RoleExecutionRequest, 'role' | 'toolAccess' | 'repository'>,
  policy: HarnessRolePolicy,
): (exec: ToolExecution) => string | undefined {
  const allow = policy.toolFilter.allow === undefined ? undefined : new Set(policy.toolFilter.allow)
  const deny = new Set(policy.toolFilter.deny ?? [])
  return (exec: ToolExecution): string | undefined => {
    const toolName = exec.name
    if (toolName === 'submit_structured_output') return undefined
    if (deny.has(toolName)) return `Role '${request.role}' is denied tool '${toolName}'`
    if (allow !== undefined && !allow.has(toolName)) {
      return `Role '${request.role}' is not permitted to invoke tool '${toolName}'`
    }
    if (request.toolAccess === 'read_only' && WRITE_TOOL_NAMES.has(toolName)) {
      return `Read-only role '${request.role}' cannot invoke write tool '${toolName}'`
    }
    if (WRITE_TOOL_NAMES.has(toolName)) {
      const candidates = extractCandidatePaths(exec.arguments)
      for (const candidate of candidates) {
        const denial = isProtectedWorkspaceWriteTarget(request.repository.canonicalRoot, candidate)
        if (denial !== undefined) return denial
      }
    }
    return undefined
  }
}

function installScopedChildPolicies(
  agent: Agent,
  request: RoleExecutionRequest,
  policy: HarnessRolePolicy,
  applyPersonaAndFilter: boolean,
): void {
  const childCtx = (agent as { readonly ctx?: Context }).ctx
  if (childCtx === undefined) return
  const tools = childCtx.get('tools') as {
    guard?: (guard: (exec: ToolExecution) => string | undefined) => () => void
    restrict?: (filter: ToolRestriction) => () => void
    definitions?: (scope?: unknown) => readonly { readonly name: string }[]
  } | undefined
  if (typeof tools?.guard === 'function') {
    tools.guard(createRoleToolGuard(request, policy))
  }
  if (applyPersonaAndFilter) {
    const systemPrompt = childCtx.get('systemPrompt') as {
      section?: (section: { name: string; order: number; text: string }) => () => void
      getSectionOrder?: (name: string) => number
    } | undefined
    if (typeof systemPrompt?.section === 'function') {
      const order = typeof systemPrompt.getSectionOrder === 'function'
        ? systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX')
        : 0
      systemPrompt.section({
        name: 'deployment:persona-prefix',
        order,
        text: request.persona,
      })
    }
    if (typeof tools?.restrict === 'function' && typeof tools.definitions === 'function') {
      const known = new Set(tools.definitions(agent).map(item => item.name))
      const allow = policy.toolFilter.allow?.filter(name => known.has(name))
      const deny = policy.toolFilter.deny?.filter(name => known.has(name))
      if (allow !== undefined || (deny !== undefined && deny.length > 0)) {
        try {
          tools.restrict({
            ...allow === undefined ? {} : { allow },
            ...deny === undefined || deny.length === 0 ? {} : { deny },
          })
        } catch {
          // Guard above remains authoritative even when a preset alters global tool names.
        }
      }
    }
  }
}

function policyViolations(
  request: RoleExecutionRequest,
  before: RepositoryObservation,
  after: RepositoryObservation,
): string[] {
  const violations: string[] = []
  if (before.branch !== request.repository.branch || after.branch !== request.repository.branch) {
    violations.push('git_branch_changed')
  }
  if (before.head !== request.repository.head || after.head !== request.repository.head) {
    violations.push('git_head_changed')
  }
  const beforeDigest = before.contentFingerprint ?? before.workspaceFingerprint
  const afterDigest = after.contentFingerprint ?? after.workspaceFingerprint
  if (
    request.toolAccess === 'read_only'
    && (before.workspaceFingerprint !== after.workspaceFingerprint || beforeDigest !== afterDigest)
  ) {
    violations.push('read_only_role_modified_workspace')
  }
  return [...new Set(violations)]
}

/**
 * Harness `ctx.subagents` Adapter supporting both Harness 0.1.x/0.2.0 (`start`)
 * and Harness 0.2.1+/0.2.2+ (`startActivation`); child completion remains a
 * Role result, never a Mission transition.
 */
export class HarnessRoleExecutor implements RoleExecutor {
  constructor(private readonly options: HarnessRoleExecutorOptions) {}

  async start(request: RoleExecutionRequest): Promise<RoleExecutionHandle> {
    const before = await this.options.repository.observe(request.repository.canonicalRoot, request.signal)
    const policy = this.options.policies[request.role]
    const label = [
      request.role,
      ...request.assignment === undefined ? [] : [request.assignment],
      request.missionId,
      `attempt ${request.attempt}`,
    ].join(' · ')

    const startActivationFn = Reflect.get(this.options.subagents, 'startActivation')
    if (typeof startActivationFn === 'function') {
      return this.startWithActivation(
        startActivationFn.bind(this.options.subagents) as StartActivationFn,
        request,
        before,
        policy,
        label,
      )
    }
    const legacyStartFn = Reflect.get(this.options.subagents, 'start')
    if (typeof legacyStartFn !== 'function') {
      throw new Error('Harness subagent runtime provides neither startActivation nor start')
    }
    return this.startWithLegacy(
      legacyStartFn.bind(this.options.subagents) as LegacySubagentStartFn,
      request,
      before,
      policy,
      label,
    )
  }

  private async startWithActivation(
    startActivation: StartActivationFn,
    request: RoleExecutionRequest,
    before: RepositoryObservation,
    policy: HarnessRolePolicy,
    label: string,
  ): Promise<RoleExecutionHandle> {
    const rawGetProvider = Reflect.get(this.options.subagents, 'getProvider')
    const provider = typeof rawGetProvider === 'function'
      ? (rawGetProvider.call(this.options.subagents, this.options.provider) as { readonly prepareContinuable?: unknown } | undefined)
      : undefined
    const isLocalProvider = provider === undefined || provider.prepareContinuable !== undefined
    const reservedChildId = isLocalProvider ? `ecp-role-${randomUUID()}` : undefined
    let disposeCreatedListener: (() => void) | undefined
    if (this.options.ctx !== undefined && reservedChildId !== undefined) {
      disposeCreatedListener = this.options.ctx.on('agent/created', ({ agent }) => {
        if (String(agent.id) === reservedChildId) {
          installScopedChildPolicies(agent, request, policy, true)
        }
      })
    }
    let activation: ManagedActivationLike
    try {
      activation = await startActivation({
        provider: this.options.provider,
        label,
        prompt: [{ type: 'text', text: request.prompt }],
        parent: this.options.parent,
        cwd: request.repository.canonicalRoot,
        signal: request.signal,
        delivery: 'caller',
        outputSchema: request.outputSchema as unknown as ObjectJsonSchema,
        ...reservedChildId === undefined ? {} : { childId: reservedChildId },
        ...this.options.maxDepth === undefined ? {} : { maxDepth: this.options.maxDepth },
        ...policy.agentOptions === undefined ? {} : { agentOptions: policy.agentOptions },
      })
    } finally {
      disposeCreatedListener?.()
    }

    // In Harness 0.2.1+, startActivation detaches the startup signal after
    // publication; callers must explicitly dispose() on later abort.
    const onAbort = (): void => {
      void activation.dispose().catch(() => {})
    }
    request.signal.addEventListener('abort', onAbort, { once: true })
    if (request.signal.aborted) onAbort()

    return {
      trace: {
        provider: this.options.provider,
        providerRunId: String(activation.childId),
        ...isLocalProvider ? { sessionId: String(activation.childId) } : {},
      },
      result: activation.result.then(async (result: SubagentResult) => ({
        stopReason: result.stopReason,
        ...result.structured === undefined ? {} : { structured: result.structured },
        ...result.diagnostic === undefined ? {} : { diagnostic: result.diagnostic },
        workspacePolicyViolations: policyViolations(
          request,
          before,
          await this.options.repository.observe(request.repository.canonicalRoot, request.signal),
        ),
      })),
      dispose: async () => {
        request.signal.removeEventListener('abort', onAbort)
        await activation.dispose()
      },
    }
  }

  private async startWithLegacy(
    legacyStart: LegacySubagentStartFn,
    request: RoleExecutionRequest,
    before: RepositoryObservation,
    policy: HarnessRolePolicy,
    label: string,
  ): Promise<RoleExecutionHandle> {
    let disposeCreatedListener: (() => void) | undefined
    const guardedAgents = new WeakSet<Agent>()
    if (this.options.ctx !== undefined) {
      disposeCreatedListener = this.options.ctx.on('agent/created', ({ agent }) => {
        const header = agent.session.header as { readonly parentSession?: string; readonly origin?: string }
        if (header.origin === 'subagent' && String(header.parentSession) === String(this.options.parent.id)) {
          guardedAgents.add(agent)
          installScopedChildPolicies(agent, request, policy, false)
        }
      })
    }
    let run: LegacySubagentRunLike
    try {
      run = await legacyStart(this.options.provider, {
        label,
        prompt: [{ type: 'text', text: request.prompt }],
        parent: this.options.parent,
        signal: request.signal,
        outputSchema: request.outputSchema as unknown as ObjectJsonSchema,
        toolFilter: policy.toolFilter,
        persona: request.persona,
        ...this.options.maxDepth === undefined ? {} : { maxDepth: this.options.maxDepth },
        ...policy.agentOptions === undefined ? {} : { agentOptions: policy.agentOptions },
      })
    } finally {
      disposeCreatedListener?.()
    }
    if (run.localAgent !== undefined && !guardedAgents.has(run.localAgent)) {
      installScopedChildPolicies(run.localAgent, request, policy, false)
    }

    return {
      trace: {
        provider: this.options.provider,
        providerRunId: String(run.id),
        ...run.localAgent === undefined ? {} : { sessionId: String(run.localAgent.id) },
      },
      result: run.result.then(async (result: SubagentResult) => ({
        stopReason: result.stopReason,
        ...result.structured === undefined ? {} : { structured: result.structured },
        ...result.diagnostic === undefined ? {} : { diagnostic: result.diagnostic },
        workspacePolicyViolations: policyViolations(
          request,
          before,
          await this.options.repository.observe(request.repository.canonicalRoot, request.signal),
        ),
      })),
      dispose: () => run.dispose(),
    }
  }
}
