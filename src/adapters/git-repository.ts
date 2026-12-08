import { createHash } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import {
  computeAssuranceProducedChangeFingerprintV1,
  computeAssuranceWorkspaceFingerprintV1,
} from '../assurance-provider/workspace-fingerprint.js'
import type { RepositoryIdentity } from '../kernel/types.js'
import type { ImplementationCapture } from '../runner/mission-runner.js'
import type { RepositoryObservation, RepositoryObserver } from './harness-role-executor.js'
import { HarnessCommandExecutor, type CommandExecutionResult } from './harness-command-executor.js'

export interface GitRepositoryAdapterOptions {
  readonly commands: HarnessCommandExecutor
  readonly gitCommand?: string
  readonly commandTimeoutMs?: number
  readonly maxUntrackedFiles?: number
  readonly maxUntrackedBytes?: number
}

interface UntrackedEvidence {
  readonly path: string
  readonly byteLength: number
  readonly digest: string
  readonly content?: string
  readonly binary: boolean
}

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000
const DEFAULT_MAX_UNTRACKED_FILES = 256
const DEFAULT_MAX_UNTRACKED_BYTES = 32 * 1024 * 1024

/** Disable repo-controlled Git execution hooks/filters on every host Git invocation. */
const SAFE_GIT_CONFIG_ARGS = [
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '-c', 'diff.external=',
  '-c', 'core.hooksPath=',
  '-c', 'core.pager=cat',
] as const

const NON_SECRET_TYPE_VALUES = new Set([
  'string',
  'number',
  'boolean',
  'unknown',
  'never',
  'any',
  'void',
  'null',
  'undefined',
  'object',
  'symbol',
  'bigint',
  'true',
  'false',
  'Record',
  'Readonly',
  'Promise',
  'Array',
  'string,',
  'number,',
  'boolean,',
  'string;',
  'number;',
  'boolean;',
  'string|undefined',
  'string|null',
])

function sha256(value: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

function firstLine(value: string): string {
  return value.replaceAll('\r', '').split('\n')[0]?.trim() ?? ''
}

function assertInside(root: string, candidate: string): void {
  if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) {
    throw new Error('Git reported a path outside the canonical worktree')
  }
}

/** Verify no ancestor segment is a symlink/junction and that the canonical parent stays inside root. */
async function assertNoSymlinkEscape(canonicalRoot: string, relativeGitPath: string): Promise<string> {
  const segments = relativeGitPath.split('/')
  if (segments.length === 0 || segments.some(segment => segment.length === 0 || segment === '.' || segment === '..')) {
    throw new Error('Git reported an invalid relative path')
  }
  let current = canonicalRoot
  for (let index = 0; index < segments.length; index += 1) {
    current = resolve(current, segments[index]!)
    assertInside(canonicalRoot, current)
    const entry = await lstat(current)
    if (entry.isSymbolicLink()) {
      throw new Error('Git path traverses a symbolic link')
    }
    if (index < segments.length - 1 && !entry.isDirectory()) {
      throw new Error('Git ancestor path is not a directory')
    }
  }
  const canonicalParent = await realpath(dirname(current))
  assertInside(canonicalRoot, canonicalParent)
  const canonicalTarget = await realpath(current)
  assertInside(canonicalRoot, canonicalTarget)
  return current
}

/** Redact common assignment, bearer-token, prefixed-credential, and private-key forms before Evidence persistence. */
export function redactPotentialSecrets(text: string): { readonly text: string; readonly count: number } {
  let count = 0
  const replace = (_match: string, prefix = ''): string => {
    count += 1
    return `${prefix}[REDACTED]`
  }
  let redacted = text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
    match => replace(match),
  )
  redacted = redacted.replace(
    /(Bearer\s+)[A-Za-z0-9._~+/-]{8,}={0,2}/giu,
    (match, prefix: string) => replace(match, prefix),
  )
  redacted = redacted.replace(
    /\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:sk|rk|xox[baprs])-[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/gu,
    match => replace(match),
  )
  redacted = redacted.replace(
    /((?:[A-Za-z0-9_]*?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|token))\s*([:=])\s*["']?)([^\s"'\\,;()[\]{}]+)/giu,
    (match, prefix: string, operator: string, value: string) => {
      if (value === '[REDACTED]') return match
      // Avoid flagging TypeScript type annotations such as `token: string` when unquoted after `:`.
      if (operator === ':' && !prefix.endsWith('"') && !prefix.endsWith("'") && NON_SECRET_TYPE_VALUES.has(value)) {
        return match
      }
      return replace(match, prefix)
    },
  )
  return { text: redacted, count }
}

/**
 * Redact secrets across the entire unified diff so none reach Evidence, while
 * counting `implementationSecretCount` only on added `+` lines (excluding `+++`
 * headers, context lines, and deleted `-` lines so removing a secret is not blocked).
 */
export function redactTrackedDiffSecrets(diffText: string): { readonly text: string; readonly addedSecretCount: number } {
  // Handle multiline private keys first by scanning added-line regions.
  const lines = diffText.split('\n')
  const addedLines: string[] = []
  for (const line of lines) {
    if (line.startsWith('+') && !line.startsWith('+++')) {
      addedLines.push(line.slice(1))
    }
  }
  const addedOnly = redactPotentialSecrets(addedLines.join('\n'))
  const fullRedacted = redactPotentialSecrets(diffText)
  return { text: fullRedacted.text, addedSecretCount: addedOnly.count }
}

/** Git-backed Repository Identity, workspace inspection, and Implementation Evidence Adapter. */
export class GitRepositoryAdapter implements RepositoryObserver {
  private readonly gitCommand: string
  private readonly commandTimeoutMs: number
  private readonly maxUntrackedFiles: number
  private readonly maxUntrackedBytes: number

  constructor(private readonly options: GitRepositoryAdapterOptions) {
    this.gitCommand = options.gitCommand ?? 'git'
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
    this.maxUntrackedFiles = options.maxUntrackedFiles ?? DEFAULT_MAX_UNTRACKED_FILES
    this.maxUntrackedBytes = options.maxUntrackedBytes ?? DEFAULT_MAX_UNTRACKED_BYTES
    for (const [name, value] of Object.entries({
      commandTimeoutMs: this.commandTimeoutMs,
      maxUntrackedFiles: this.maxUntrackedFiles,
      maxUntrackedBytes: this.maxUntrackedBytes,
    })) {
      if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer`)
    }
  }

  /** Derive and freeze a clean canonical worktree identity from the calling Session cwd. */
  async deriveStartIdentity(cwd: string, signal: AbortSignal): Promise<RepositoryIdentity> {
    const canonicalRoot = await this.canonicalRoot(cwd, signal)
    const observation = await this.observe(canonicalRoot, signal)
    const status = await this.status(canonicalRoot, signal)
    if (status.length > 0) throw new Error('mission_start requires a clean Git worktree and index')
    return {
      canonicalRoot,
      branch: observation.branch,
      head: observation.head,
      workspaceFingerprint: observation.workspaceFingerprint,
    }
  }

  /** Resolve only canonical worktree ownership for Status/control calls, even when the worktree is dirty. */
  async canonicalRoot(cwd: string, signal: AbortSignal): Promise<string> {
    if (!isAbsolute(cwd)) throw new Error('Calling Session cwd must be absolute')
    const canonicalCwd = await realpath(cwd)
    const rootResult = await this.git(['rev-parse', '--show-toplevel'], canonicalCwd, signal)
    return realpath(firstLine(rootResult.stdout))
  }

  async observe(canonicalRoot: string, signal: AbortSignal): Promise<RepositoryObservation> {
    const branch = firstLine((await this.git(
      ['symbolic-ref', '--quiet', '--short', 'HEAD'],
      canonicalRoot,
      signal,
    )).stdout)
    if (branch.length === 0) throw new Error('Detached HEAD is not supported for a Mission')
    const head = firstLine((await this.git(['rev-parse', 'HEAD'], canonicalRoot, signal)).stdout)
    if (!/^[0-9a-f]{40,64}$/u.test(head)) throw new Error('Git returned an invalid HEAD object id')
    const status = await this.status(canonicalRoot, signal)
    const workspaceFingerprint = computeAssuranceWorkspaceFingerprintV1({ branch, head, status })
    const contentFingerprint = await this.computeContentFingerprint(canonicalRoot, branch, head, status, signal)
    return {
      branch,
      head,
      workspaceFingerprint,
      contentFingerprint,
    }
  }

  /** Capture complete bounded change facts relative to the frozen HEAD without modifying the worktree. */
  async captureImplementation(
    repository: RepositoryIdentity,
    signal: AbortSignal,
  ): Promise<ImplementationCapture> {
    const canonicalRoot = await realpath(repository.canonicalRoot)
    const current = await this.observe(canonicalRoot, signal)
    const workspacePolicyViolations: string[] = []
    if (current.branch !== repository.branch) workspacePolicyViolations.push('git_branch_changed')
    if (current.head !== repository.head) workspacePolicyViolations.push('git_head_changed')

    const diffResult = await this.options.commands.execute({
      argv: [this.gitCommand, ...SAFE_GIT_CONFIG_ARGS, 'diff', '--binary', '--no-ext-diff', '--no-textconv', 'HEAD', '--'],
      cwd: canonicalRoot,
      timeoutMs: this.commandTimeoutMs,
      signal,
    })
    this.requireGitExit(diffResult, 'capture tracked implementation diff')
    if (diffResult.stdoutTruncated || diffResult.stderrTruncated) {
      workspacePolicyViolations.push('implementation_diff_truncated')
    }
    const redactedDiff = redactTrackedDiffSecrets(diffResult.stdout)

    const untrackedResult = await this.options.commands.execute({
      argv: [this.gitCommand, ...SAFE_GIT_CONFIG_ARGS, 'ls-files', '--others', '--exclude-standard', '-z'],
      cwd: canonicalRoot,
      timeoutMs: this.commandTimeoutMs,
      signal,
    })
    this.requireGitExit(untrackedResult, 'enumerate untracked implementation files')
    if (untrackedResult.stdoutTruncated || untrackedResult.stderrTruncated) {
      workspacePolicyViolations.push('untracked_listing_truncated')
    }
    const paths = untrackedResult.stdout.split('\0').filter(Boolean)
    if (paths.length > this.maxUntrackedFiles) workspacePolicyViolations.push('untracked_file_count_exceeded')

    const untracked: UntrackedEvidence[] = []
    let untrackedBytes = 0
    let secretCount = redactedDiff.addedSecretCount
    for (const path of paths.slice(0, this.maxUntrackedFiles)) {
      if (signal.aborted) throw new Error('Git implementation capture was aborted')
      try {
        const absolute = await assertNoSymlinkEscape(canonicalRoot, path)
        const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)
        const handle = await open(absolute, openFlags)
        let bytes: Buffer
        try {
          const before = await handle.stat()
          if (!before.isFile()) {
            workspacePolicyViolations.push(`untracked_non_regular:${path}`)
            continue
          }
          if (untrackedBytes + before.size > this.maxUntrackedBytes) {
            workspacePolicyViolations.push('untracked_byte_budget_exceeded')
            break
          }
          bytes = await handle.readFile()
          if (untrackedBytes + bytes.byteLength > this.maxUntrackedBytes) {
            workspacePolicyViolations.push('untracked_byte_budget_exceeded')
            break
          }
          const after = await lstat(absolute)
          if (
            after.isSymbolicLink()
            || before.size !== after.size
            || before.mtimeMs !== after.mtimeMs
            || (before.ino !== 0 && after.ino !== 0 && before.ino !== after.ino)
          ) {
            workspacePolicyViolations.push(`untracked_file_changed_during_capture:${path}`)
            continue
          }
        } finally {
          await handle.close()
        }
        untrackedBytes += bytes.byteLength
        const binary = bytes.includes(0)
        if (binary) {
          workspacePolicyViolations.push(`untracked_binary_content_opaque:${path}`)
          untracked.push({
            path,
            byteLength: bytes.byteLength,
            digest: sha256(bytes),
            binary: true,
          })
          continue
        }
        const redacted = redactPotentialSecrets(bytes.toString('utf8'))
        secretCount += redacted.count
        untracked.push({
          path,
          byteLength: bytes.byteLength,
          digest: sha256(bytes),
          content: redacted.text,
          binary: false,
        })
      } catch {
        workspacePolicyViolations.push(`untracked_capture_failed:${path}`)
      }
    }

    return {
      payload: {
        schemaVersion: 1,
        baseline: repository,
        observed: {
          branch: current.branch,
          head: current.head,
          workspaceFingerprint: current.workspaceFingerprint,
        },
        trackedDiff: redactedDiff.text,
        trackedDiffTruncated: diffResult.stdoutTruncated,
        untracked,
      },
      subject: {
        kind: 'git_worktree',
        branch: current.branch,
        head: current.head,
        workspaceFingerprint: current.workspaceFingerprint,
        producedChangeFingerprint: computeAssuranceProducedChangeFingerprintV1({
          baseCommit: current.head,
          trackedDiff: diffResult.stdout,
          untrackedFiles: untracked.map(file => ({ path: file.path, digest: file.digest })),
        }),
      },
      implementationSecretCount: secretCount,
      workspacePolicyViolations: [...new Set(workspacePolicyViolations)],
    }
  }

  /** Return changed/untracked paths matching a fixed set of sensitive package-manager files relative to HEAD. */
  async changedSensitiveFiles(
    canonicalRoot: string,
    head: string,
    candidates: readonly string[],
    signal: AbortSignal,
  ): Promise<readonly string[]> {
    const root = await realpath(canonicalRoot)
    const diff = await this.options.commands.execute({
      argv: [this.gitCommand, ...SAFE_GIT_CONFIG_ARGS, 'diff', '--name-only', '--no-ext-diff', '--no-textconv', head, '--', ...candidates],
      cwd: root,
      timeoutMs: this.commandTimeoutMs,
      signal,
    })
    this.requireGitExit(diff, 'inspect sensitive repository files')
    const untracked = await this.options.commands.execute({
      argv: [this.gitCommand, ...SAFE_GIT_CONFIG_ARGS, 'ls-files', '--others', '--exclude-standard', '--', ...candidates],
      cwd: root,
      timeoutMs: this.commandTimeoutMs,
      signal,
    })
    this.requireGitExit(untracked, 'inspect untracked sensitive repository files')
    const changed = [
      ...diff.stdout.split(/\r?\n/u),
      ...untracked.stdout.split(/\r?\n/u),
    ].map(line => line.trim()).filter(Boolean)
    return [...new Set(changed)].sort()
  }

  private async computeContentFingerprint(
    canonicalRoot: string,
    branch: string,
    head: string,
    status: string,
    signal: AbortSignal,
  ): Promise<string> {
    if (status.length === 0) {
      return computeAssuranceWorkspaceFingerprintV1({ branch, head, status })
    }
    const diffResult = await this.options.commands.execute({
      argv: [this.gitCommand, ...SAFE_GIT_CONFIG_ARGS, 'diff', '--binary', '--no-ext-diff', '--no-textconv', 'HEAD', '--'],
      cwd: canonicalRoot,
      timeoutMs: this.commandTimeoutMs,
      signal,
    })
    this.requireGitExit(diffResult, 'hash tracked worktree diff')
    const untrackedResult = await this.options.commands.execute({
      argv: [this.gitCommand, ...SAFE_GIT_CONFIG_ARGS, 'ls-files', '--others', '--exclude-standard', '-z'],
      cwd: canonicalRoot,
      timeoutMs: this.commandTimeoutMs,
      signal,
    })
    this.requireGitExit(untrackedResult, 'hash untracked worktree files')
    const root = await realpath(canonicalRoot)
    const paths = untrackedResult.stdout.split('\0').filter(Boolean)
    const hash = createHash('sha256')
    hash.update(`${branch}\0${head}\0${status}\0`)
    hash.update(sha256(diffResult.stdout))
    hash.update(`\0${String(diffResult.stdoutTruncated)}\0`)
    let budgetedBytes = 0
    for (const path of paths.slice(0, this.maxUntrackedFiles)) {
      if (signal.aborted) throw new Error('Git workspace observation was aborted')
      hash.update(`${path}\0`)
      try {
        const absolute = await assertNoSymlinkEscape(root, path)
        const handle = await open(absolute, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
        try {
          const stats = await handle.stat()
          if (!stats.isFile()) {
            hash.update('non-regular\0')
            continue
          }
          if (budgetedBytes + stats.size > this.maxUntrackedBytes) {
            hash.update(`over-budget:${stats.size}:${stats.mtimeMs}\0`)
            continue
          }
          const bytes = await handle.readFile()
          budgetedBytes += bytes.byteLength
          hash.update(`${sha256(bytes)}\0`)
        } finally {
          await handle.close()
        }
      } catch {
        hash.update('unreadable\0')
      }
    }
    return `sha256:${hash.digest('hex')}`
  }

  private async status(root: string, signal: AbortSignal): Promise<string> {
    return (await this.git(
      ['status', '--porcelain=v2', '-z', '--untracked-files=all'],
      root,
      signal,
    )).stdout
  }

  private async git(args: readonly string[], cwd: string, signal: AbortSignal): Promise<CommandExecutionResult> {
    const result = await this.options.commands.execute({
      argv: [this.gitCommand, ...SAFE_GIT_CONFIG_ARGS, ...args],
      cwd,
      timeoutMs: this.commandTimeoutMs,
      signal,
    })
    this.requireGitExit(result, args[0] ?? 'Git operation')
    if (result.stdoutTruncated || result.stderrTruncated) throw new Error(`Git ${args[0] ?? 'operation'} output was truncated`)
    return result
  }

  private requireGitExit(result: CommandExecutionResult, operation: string): void {
    if (result.timedOut) throw new Error(`Git timed out while attempting to ${operation}`)
    if (result.aborted) throw new Error(`Git was aborted while attempting to ${operation}`)
    if (result.exitCode !== 0) throw new Error(`Git could not ${operation} (exit ${result.exitCode ?? 'signal'})`)
  }
}
