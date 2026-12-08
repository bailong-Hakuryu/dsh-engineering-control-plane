import {
  parseAssuranceProviderDescriptorV1,
  parseExternalAssessmentFailureV1,
} from './contracts.js'
import type {
  AssuranceProviderDescriptorV1,
  AssuranceProviderCancellationOutcomeV1,
  AssuranceProviderOutcomeV1,
  AssuranceProviderUnavailableCode,
  AssuranceProviderV1,
  AssuranceRequestV1,
  AssuranceExecutionContext,
  AssuranceSubmissionBindingV1,
  AssuranceSubmissionRejectionCode,
  ExternalAssessmentFailureV1,
} from './contracts.js'
import {
  AssuranceSubmissionValidationError,
  validateAssuranceSubmissionV1,
  type ValidatedAssuranceSubmissionV1,
} from './submission.js'
import {
  AssuranceProviderRegistry,
  AssuranceProviderResolutionError,
} from './registry.js'
import {
  EvidenceStoreError,
  type FilesystemEvidenceStore,
} from '../evidence/filesystem-store.js'
import { issueAssuranceProviderInvocationV1 } from '../kernel/assurance-execution-context.js'
import { MissionError } from '../kernel/errors.js'
import type {
  ControlPlaneKernel,
  MissionAuthority,
  MissionReceipt,
  MissionSnapshot,
} from '../kernel/types.js'

export interface AssuranceProviderInvocationCoordinatorOptions {
  readonly kernel: ControlPlaneKernel
  readonly registry: AssuranceProviderRegistry
  readonly evidenceStore: Pick<FilesystemEvidenceStore, 'publish'>
  readonly maxSubmissionBytes: number
  readonly cancellationTimeoutMs?: number
  readonly invocationTimeoutMs?: number
  readonly onError: (message: string) => void
}

const MAX_REVISION_CONFLICT_RETRIES = 32
const DEFAULT_INVOCATION_TIMEOUT_MS = 300_000

function receipt(snapshot: MissionSnapshot): MissionReceipt {
  return {
    missionId: snapshot.missionId,
    revision: snapshot.revision,
    status: snapshot.status,
    attempt: snapshot.attempt,
    acceptedAt: snapshot.updatedAt,
  }
}

/** Process-local execution owner; durable identity and state remain exclusively in the Kernel. */
export class AssuranceProviderInvocationCoordinator {
  private readonly active = new Map<string, AbortController>()
  private readonly admissions = new Map<string, Promise<void>>()
  private readonly recoveryAdmissions = new Map<string, Promise<void>>()
  private readonly recoveryAttempted = new Set<string>()
  private readonly executions = new Map<string, Promise<void>>()
  private readonly cancellations = new Set<Promise<unknown>>()
  private readonly cancellationReserved = new Set<string>()
  private readonly disposeController = new AbortController()
  private disposed = false

  constructor(private readonly options: AssuranceProviderInvocationCoordinatorOptions) {}

  /** Persist admission before calling each exact frozen Provider, then detach its promise. */
  async launch(
    initial: MissionSnapshot,
    authority: MissionAuthority,
  ): Promise<MissionReceipt> {
    if (this.disposed) throw new Error('Assurance Provider invocation coordinator is disposing')
    const invocationIds = (initial.assuranceProviderInvocations ?? [])
      .filter(record => record.attempt === initial.attempt && record.state === 'prepared')
      .map(record => record.invocationId)

    for (const invocationId of invocationIds) {
      if (this.disposed) break
      if (this.active.has(invocationId)) continue
      let admission = this.admissions.get(invocationId)
      const ownsAdmission = admission === undefined
      if (admission === undefined) {
        admission = this.admit(initial.missionId, invocationId, authority)
        this.admissions.set(invocationId, admission)
      }
      try {
        await admission
      } finally {
        if (ownsAdmission && this.admissions.get(invocationId) === admission) {
          this.admissions.delete(invocationId)
        }
      }
    }

    if (this.disposed) return receipt(initial)
    return receipt(await this.options.kernel.snapshot(initial.missionId, authority))
  }

  /** Run every prepared invocation for the frozen post-implementation Subject to a stable local point. */
  async execute(
    initial: MissionSnapshot,
    authority: MissionAuthority,
    signal: AbortSignal,
  ): Promise<MissionSnapshot> {
    const invocationIds = (initial.assuranceProviderInvocations ?? [])
      .filter(record => (
        record.attempt === initial.attempt
        && (record.state === 'prepared' || record.state === 'begun')
      ))
      .map(record => record.invocationId)
    await this.launch(initial, authority)
    await this.recoverBegun(initial.missionId, invocationIds, authority)

    while (!this.disposed) {
      const current = await this.options.kernel.snapshot(initial.missionId, authority)
      const pending = (current.assuranceProviderInvocations ?? []).filter(record => (
        record.attempt === current.attempt
        && invocationIds.includes(record.invocationId)
        && (record.state === 'prepared' || record.state === 'begun')
      ))
      if (pending.length === 0) return current
      const owned = pending
        .map(record => this.executions.get(record.invocationId))
        .filter((execution): execution is Promise<void> => execution !== undefined)
      if (owned.length === 0) return current
      await this.waitForOwnedExecutions(invocationIds, owned, signal)
    }
    return this.options.kernel.snapshot(initial.missionId, authority)
  }

  /** Reserve terminal settlement for explicit cancellation before process-local work is aborted. */
  reserveCancellation(initial: MissionSnapshot): readonly string[] {
    const reserved: string[] = []
    for (const invocation of initial.assuranceProviderInvocations ?? []) {
      if (invocation.attempt === initial.attempt && (invocation.state === 'prepared' || invocation.state === 'begun')) {
        this.cancellationReserved.add(invocation.invocationId)
        reserved.push(invocation.invocationId)
      }
    }
    return reserved
  }

  /** Release cancellation reservations after cancellation finishes or fails cleanly. */
  releaseCancellation(invocationIds: readonly string[]): void {
    for (const invocationId of invocationIds) {
      this.cancellationReserved.delete(invocationId)
    }
  }

  /** Explicitly quiesce every begun external assessment before Mission cancellation commits. */
  async cancel(
    initial: MissionSnapshot,
    authority: MissionAuthority,
    signal: AbortSignal,
  ): Promise<{ readonly snapshot: MissionSnapshot; readonly terminatedCount: number }> {
    if (this.disposed) throw new Error('Assurance Provider invocation coordinator is disposing')
    const task = this.cancelInternal(initial, authority, signal)
    this.cancellations.add(task)
    try {
      return await task
    } finally {
      this.cancellations.delete(task)
    }
  }

  private async cancelInternal(
    initial: MissionSnapshot,
    authority: MissionAuthority,
    signal: AbortSignal,
  ): Promise<{ readonly snapshot: MissionSnapshot; readonly terminatedCount: number }> {
    const reserved = this.reserveCancellation(initial)
    const cancellationSignal = AbortSignal.any([
      signal,
      this.disposeController.signal,
      AbortSignal.timeout(this.options.cancellationTimeoutMs ?? 30_000),
    ])
    const invocationIds = (initial.assuranceProviderInvocations ?? [])
      .filter(record => record.attempt === initial.attempt && record.state === 'begun')
      .map(record => record.invocationId)
    let terminatedCount = 0
    try {
      for (const invocationId of invocationIds) {
        if (cancellationSignal.aborted) throw this.cancellationAbort(cancellationSignal.reason)
        const current = await this.options.kernel.snapshot(initial.missionId, authority)
        const invocation = current.assuranceProviderInvocations?.find(record => (
          record.invocationId === invocationId
        ))
        if (invocation === undefined || invocation.state !== 'begun') {
          this.cancellationReserved.delete(invocationId)
          continue
        }
        const descriptor = parseAssuranceProviderDescriptorV1(invocation.descriptor)
        let provider: AssuranceProviderV1
        try {
          provider = this.options.registry.resolveExact(descriptor)
        } catch (error) {
          const code = error instanceof AssuranceProviderResolutionError ? error.code : 'factory_failed'
          throw new Error(`Assurance Provider invocation '${invocationId}' cannot be canceled (${code})`)
        }
        if (typeof provider.cancel !== 'function') {
          throw new Error(`Assurance Provider invocation '${invocationId}' has no cancellation operation`)
        }
        if (!this.options.registry.isRegisteredExact(descriptor)) {
          throw new Error(`Assurance Provider invocation '${invocationId}' lost registration before cancellation`)
        }
        const issued = issueAssuranceProviderInvocationV1(current, invocationId)
        const outcome = await this.awaitProviderCancellation(
          provider.cancel.call(provider, issued.context, issued.request, { signal: cancellationSignal }),
          cancellationSignal,
        )
        const validated = this.validateCancellationOutcome(outcome)
        const terminated = await this.terminateWithRetry(current.missionId, invocationId, validated, authority)
        if (terminated) terminatedCount += 1
        this.cancellationReserved.delete(invocationId)
      }
      return {
        snapshot: await this.options.kernel.snapshot(initial.missionId, authority),
        terminatedCount,
      }
    } finally {
      this.releaseCancellation(reserved)
    }
  }

  private async admit(
    missionId: string,
    invocationId: string,
    authority: MissionAuthority,
  ): Promise<void> {
    let current = await this.options.kernel.snapshot(missionId, authority)
    if (this.disposed) return
    const invocation = current.assuranceProviderInvocations?.find(record => (
      record.invocationId === invocationId
    ))
    if (invocation === undefined || invocation.state !== 'prepared') return

    let provider: AssuranceProviderV1
    const invocationDescriptor = parseAssuranceProviderDescriptorV1(invocation.descriptor)
    try {
      provider = this.options.registry.resolveExact(invocationDescriptor)
    } catch (error) {
      const failureCode = error instanceof AssuranceProviderResolutionError
        ? error.code
        : 'factory_failed'
      this.report(
        `Assurance Provider invocation '${invocation.invocationId}' is unavailable (${failureCode})`,
      )
      await this.markUnavailableWithRetry(
        current.missionId,
        invocation.invocationId,
        'prepared',
        failureCode,
        authority,
      )
      return
    }

    const begun = await this.beginWithRetry(current.missionId, invocation.invocationId, authority)
    if (begun === undefined || this.disposed) return
    current = begun
    if (!this.options.registry.isRegisteredExact(invocationDescriptor)) {
      this.report(
        `Assurance Provider invocation '${invocation.invocationId}' lost registration during admission`,
      )
      await this.markUnavailableWithRetry(
        current.missionId,
        invocation.invocationId,
        'begun',
        'registration_missing',
        authority,
      )
      return
    }
    const issued = issueAssuranceProviderInvocationV1(current, invocation.invocationId)
    this.invoke(
      invocation.invocationId,
      invocationDescriptor,
      provider,
      issued.context,
      issued.request,
      authority,
    )
  }

  private async terminateWithRetry(
    missionId: string,
    invocationId: string,
    outcome: AssuranceProviderCancellationOutcomeV1,
    authority: MissionAuthority,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < MAX_REVISION_CONFLICT_RETRIES; attempt += 1) {
      if (this.disposed) {
        throw new Error('Assurance Provider invocation coordinator disposed before cancellation was recorded')
      }
      const current = await this.options.kernel.snapshot(missionId, authority)
      const invocation = current.assuranceProviderInvocations?.find(record => (
        record.invocationId === invocationId
      ))
      if (invocation?.state !== 'begun') return false
      try {
        await this.options.kernel.dispatch({
          kind: 'terminate_assurance_provider_invocation',
          missionId: current.missionId,
          expectedRevision: current.revision,
          invocationId,
          outcome,
        }, authority)
        return true
      } catch (error) {
        if (error instanceof MissionError && error.code === 'revision_conflict') continue
        throw error
      }
    }
    throw new Error(`Assurance Provider invocation '${invocationId}' exceeded revision retry limit during termination`)
  }

  private validateCancellationOutcome(candidate: unknown): AssuranceProviderCancellationOutcomeV1 {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
      throw new TypeError('Assurance Provider cancellation outcome must be an object')
    }
    const value = candidate as Record<string, unknown>
    if (value.kind === 'external_assessment_not_started') {
      if (Object.keys(value).length !== 1) throw new TypeError('Provider cancellation outcome has unknown fields')
      return Object.freeze({ kind: 'external_assessment_not_started' })
    }
    if (
      typeof value.externalAssessmentId !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(value.externalAssessmentId)
    ) throw new TypeError('Provider cancellation outcome has an invalid external Assessment ID')
    if (value.kind === 'external_assessment_canceled') {
      if (Object.keys(value).length !== 2) throw new TypeError('Provider cancellation outcome has unknown fields')
      return Object.freeze({
        kind: 'external_assessment_canceled',
        externalAssessmentId: value.externalAssessmentId,
      })
    }
    if (
      value.kind === 'external_assessment_terminal'
      && (value.terminalState === 'sealed' || value.terminalState === 'canceled')
      && Object.keys(value).length === 3
    ) {
      return Object.freeze({
        kind: 'external_assessment_terminal',
        externalAssessmentId: value.externalAssessmentId,
        terminalState: value.terminalState,
      })
    }
    throw new TypeError('Provider cancellation outcome kind is invalid')
  }

  private async awaitProviderCancellation(
    cancellation: Promise<AssuranceProviderCancellationOutcomeV1>,
    signal: AbortSignal,
  ): Promise<AssuranceProviderCancellationOutcomeV1> {
    if (signal.aborted) throw this.cancellationAbort(signal.reason)
    let rejectAbort!: (reason: unknown) => void
    const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject })
    const onAbort = () => rejectAbort(this.cancellationAbort(signal.reason))
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await Promise.race([cancellation, aborted])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  private cancellationAbort(reason: unknown): Error {
    return reason instanceof Error ? reason : new Error('Assurance Provider cancellation aborted')
  }

  /** Re-enter only durably begun work, and only through a Provider's explicit recovery seam. */
  private async recoverBegun(
    missionId: string,
    invocationIds: readonly string[],
    authority: MissionAuthority,
  ): Promise<void> {
    for (const invocationId of invocationIds) {
      if (this.disposed || this.active.has(invocationId) || this.recoveryAttempted.has(invocationId)) continue
      let admission = this.recoveryAdmissions.get(invocationId)
      const ownsAdmission = admission === undefined
      if (admission === undefined) {
        this.recoveryAttempted.add(invocationId)
        admission = this.admitRecovery(missionId, invocationId, authority)
        this.recoveryAdmissions.set(invocationId, admission)
      }
      try {
        await admission
      } finally {
        if (ownsAdmission && this.recoveryAdmissions.get(invocationId) === admission) {
          this.recoveryAdmissions.delete(invocationId)
        }
      }
    }
  }

  private async admitRecovery(
    missionId: string,
    invocationId: string,
    authority: MissionAuthority,
  ): Promise<void> {
    const current = await this.options.kernel.snapshot(missionId, authority)
    if (this.disposed) return
    const invocation = current.assuranceProviderInvocations?.find(record => (
      record.invocationId === invocationId
    ))
    if (invocation === undefined || invocation.state !== 'begun') return

    const invocationDescriptor = parseAssuranceProviderDescriptorV1(invocation.descriptor)
    let provider: AssuranceProviderV1
    try {
      provider = this.options.registry.resolveExact(invocationDescriptor)
    } catch (error) {
      const failureCode = error instanceof AssuranceProviderResolutionError
        ? error.code
        : 'factory_failed'
      this.report(
        `Assurance Provider invocation '${invocation.invocationId}' cannot be recovered (${failureCode})`,
      )
      await this.markUnavailableWithRetry(
        current.missionId,
        invocation.invocationId,
        'begun',
        failureCode,
        authority,
      )
      return
    }
    if (typeof provider.recover !== 'function') {
      this.report(
        `Assurance Provider invocation '${invocation.invocationId}' has no recovery operation`,
      )
      await this.markUnavailableWithRetry(
        current.missionId,
        invocation.invocationId,
        'begun',
        'invalid_provider',
        authority,
      )
      return
    }
    if (!this.options.registry.isRegisteredExact(invocationDescriptor)) {
      await this.markUnavailableWithRetry(
        current.missionId,
        invocation.invocationId,
        'begun',
        'registration_missing',
        authority,
      )
      return
    }

    const issued = issueAssuranceProviderInvocationV1(current, invocation.invocationId)
    this.invoke(
      invocation.invocationId,
      invocationDescriptor,
      provider,
      issued.context,
      issued.request,
      authority,
      'recover',
    )
  }

  /** Abort process-local work and await full quiescence before releasing durable storage. */
  async dispose(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true
      const reason = new Error('Engineering Control Plane disposed')
      this.disposeController.abort(reason)
      for (const controller of this.active.values()) {
        controller.abort(reason)
      }
    }
    const pending = Promise.allSettled([
      ...this.admissions.values(),
      ...this.recoveryAdmissions.values(),
      ...this.executions.values(),
      ...this.cancellations.values(),
    ])
    const graceMs = Math.min(this.options.cancellationTimeoutMs ?? 30_000, 5_000)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        pending,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs) }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    this.active.clear()
    this.cancellationReserved.clear()
  }

  private invoke(
    invocationId: string,
    descriptor: AssuranceProviderDescriptorV1,
    provider: AssuranceProviderV1,
    context: AssuranceExecutionContext,
    request: AssuranceRequestV1,
    authority: MissionAuthority,
    operation: 'assess' | 'recover' = 'assess',
  ): void {
    if (this.disposed) return
    const controller = new AbortController()
    this.active.set(invocationId, controller)
    const timeoutMs = this.options.invocationTimeoutMs ?? DEFAULT_INVOCATION_TIMEOUT_MS
    const invocationTimer = setTimeout(() => {
      controller.abort(new Error(`Assurance Provider ${operation} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    const outcome: Promise<AssuranceProviderOutcomeV1> = Promise.resolve().then(() => {
      const execute = operation === 'assess' ? provider.assess : provider.recover
      if (execute === undefined) throw new Error('Provider recovery operation is unavailable')
      return execute.call(provider, context, request, { signal: controller.signal })
    })
    let execution!: Promise<void>
    execution = outcome.then(
      result => this.acceptOutcome(
        invocationId,
        descriptor,
        context,
        result,
        authority,
        controller,
      ),
      async () => {
        if (!this.owns(invocationId, controller)) return
        this.report(`Assurance Provider invocation '${invocationId}' failed after it began`)
        await this.settleWithRetry(
          invocationId,
          context,
          {
            kind: 'external_failure',
            failure: parseExternalAssessmentFailureV1({
              schemaVersion: 1,
              reason: 'failed',
              code: 'provider_execution_failed',
            }),
          },
          authority,
          controller,
        )
      },
    ).catch(() => {
      this.report(`Assurance Provider invocation '${invocationId}' outcome could not be imported`)
    }).finally(() => {
      clearTimeout(invocationTimer)
      if (this.active.get(invocationId) === controller) this.active.delete(invocationId)
      if (this.executions.get(invocationId) === execution) this.executions.delete(invocationId)
    })
    this.executions.set(invocationId, execution)
  }

  private async beginWithRetry(
    missionId: string,
    invocationId: string,
    authority: MissionAuthority,
  ): Promise<MissionSnapshot | undefined> {
    for (let attempt = 0; attempt < MAX_REVISION_CONFLICT_RETRIES && !this.disposed; attempt += 1) {
      const current = await this.options.kernel.snapshot(missionId, authority)
      if (this.disposed) return undefined
      const invocation = current.assuranceProviderInvocations?.find(record => (
        record.invocationId === invocationId
      ))
      if (invocation?.state !== 'prepared') return undefined
      try {
        await this.options.kernel.dispatch({
          kind: 'begin_assurance_provider_invocation',
          missionId: current.missionId,
          expectedRevision: current.revision,
          invocationId,
        }, authority)
        if (this.disposed) return undefined
        return await this.options.kernel.snapshot(current.missionId, authority)
      } catch (error) {
        if (error instanceof MissionError && error.code === 'revision_conflict') continue
        throw error
      }
    }
    return undefined
  }

  private async markUnavailableWithRetry(
    missionId: string,
    invocationId: string,
    expectedState: 'prepared' | 'begun',
    failureCode: AssuranceProviderUnavailableCode,
    authority: MissionAuthority,
  ): Promise<void> {
    for (let attempt = 0; attempt < MAX_REVISION_CONFLICT_RETRIES && !this.disposed; attempt += 1) {
      const current = await this.options.kernel.snapshot(missionId, authority)
      if (this.disposed) return
      const invocation = current.assuranceProviderInvocations?.find(record => (
        record.invocationId === invocationId
      ))
      if (invocation?.state !== expectedState) return
      try {
        await this.options.kernel.dispatch({
          kind: 'mark_assurance_provider_invocation_unavailable',
          missionId: current.missionId,
          expectedRevision: current.revision,
          invocationId,
          expectedState,
          failureCode,
        }, authority)
        return
      } catch (error) {
        if (error instanceof MissionError && error.code === 'revision_conflict') continue
        throw error
      }
    }
  }

  private async acceptOutcome(
    invocationId: string,
    descriptor: AssuranceProviderDescriptorV1,
    context: AssuranceExecutionContext,
    outcome: AssuranceProviderOutcomeV1,
    authority: MissionAuthority,
    controller: AbortController,
  ): Promise<void> {
    if (!this.owns(invocationId, controller)) return
    let submission: unknown
    let externalFailure: ExternalAssessmentFailureV1 | undefined
    try {
      if (typeof outcome !== 'object' || outcome === null || Array.isArray(outcome)) {
        throw new TypeError('Provider outcome must be an object')
      }
      const kind = Reflect.get(outcome, 'kind')
      if (kind === 'external_failure') {
        const keys = Object.keys(outcome)
        if (keys.length !== 2 || !keys.includes('kind') || !keys.includes('failure')) {
          throw new TypeError('External Assessment Failure outcome contains unknown or missing fields')
        }
        externalFailure = parseExternalAssessmentFailureV1(Reflect.get(outcome, 'failure'))
      } else {
        if (kind !== 'sealed_submission') throw new TypeError('Provider outcome kind is invalid')
        const keys = Object.keys(outcome)
        if (keys.length !== 2 || !keys.includes('kind') || !keys.includes('submission')) {
          throw new TypeError('Sealed Submission outcome contains unknown or missing fields')
        }
        submission = Reflect.get(outcome, 'submission')
      }
    } catch {
      this.report(`Assurance Provider invocation '${invocationId}' returned a malformed outcome`)
      await this.settleRejected(
        invocationId,
        context,
        'malformed_submission',
        authority,
        controller,
      )
      return
    }
    if (externalFailure !== undefined) {
      this.report(
        `Assurance Provider invocation '${invocationId}' returned External Assessment Failure (${externalFailure.reason}:${externalFailure.code})`,
      )
      await this.settleWithRetry(
        invocationId,
        context,
        { kind: 'external_failure', failure: externalFailure },
        authority,
        controller,
      )
      return
    }
    if (submission === undefined) {
      this.report(`Assurance Provider invocation '${invocationId}' returned no sealed Submission`)
      await this.settleRejected(
        invocationId,
        context,
        'malformed_submission',
        authority,
        controller,
      )
      return
    }

    const expectedBinding: AssuranceSubmissionBindingV1 = {
      invocationId: context.invocationId,
      missionId: context.missionId,
      attempt: context.attempt,
      provider: descriptor,
      subject: context.subject,
      effectivePolicyDigest: context.effectivePolicyDigest,
    }
    let validated: ValidatedAssuranceSubmissionV1
    try {
      validated = validateAssuranceSubmissionV1(
        submission,
        expectedBinding,
        this.options.maxSubmissionBytes,
      )
    } catch (error) {
      const failureCode = error instanceof AssuranceSubmissionValidationError
        ? error.code
        : 'malformed_submission'
      this.report(`Assurance Provider invocation '${invocationId}' Submission was rejected (${failureCode})`)
      await this.settleRejected(invocationId, context, failureCode, authority, controller)
      return
    }
    if (!this.owns(invocationId, controller)) return

    let evidenceRecord: Awaited<ReturnType<FilesystemEvidenceStore['publish']>>
    try {
      evidenceRecord = await this.options.evidenceStore.publish({
        missionId: context.missionId,
        attempt: context.attempt,
        kind: 'assurance-provider-submission',
        schemaVersion: 1,
        payload: validated.submission,
      })
    } catch (error) {
      if (!this.owns(invocationId, controller)) return
      this.report(`Assurance Provider invocation '${invocationId}' Submission Evidence could not be published`)
      if (error instanceof EvidenceStoreError && error.code === 'artifact_too_large') {
        await this.settleRejected(
          invocationId,
          context,
          'submission_too_large',
          authority,
          controller,
        )
      } else {
        await this.settleImportFailed(invocationId, context, authority, controller)
      }
      return
    }
    if (!this.owns(invocationId, controller)) return

    await this.settleWithRetry(
      invocationId,
      context,
      {
        kind: 'sealed_submission',
        binding: validated.binding,
        submissionDigest: validated.submissionDigest,
        claimedOutcome: validated.claimedOutcome,
        evidenceRecord,
        ...externalAssessmentReference(validated.submission.payload.externalAssessment.assessmentId),
      },
      authority,
      controller,
    )
  }

  private async settleRejected(
    invocationId: string,
    context: AssuranceExecutionContext,
    failureCode: AssuranceSubmissionRejectionCode,
    authority: MissionAuthority,
    controller: AbortController,
  ): Promise<void> {
    await this.settleWithRetry(
      invocationId,
      context,
      { kind: 'rejected_submission', failureCode },
      authority,
      controller,
    )
  }

  private async settleImportFailed(
    invocationId: string,
    context: AssuranceExecutionContext,
    authority: MissionAuthority,
    controller: AbortController,
  ): Promise<void> {
    await this.settleWithRetry(
      invocationId,
      context,
      { kind: 'import_failed', failureCode: 'evidence_store_failure' },
      authority,
      controller,
    )
  }

  private async settleWithRetry(
    invocationId: string,
    context: AssuranceExecutionContext,
    outcome: Extract<
      Parameters<ControlPlaneKernel['dispatch']>[0],
      { readonly kind: 'settle_assurance_provider_invocation' }
    >['outcome'],
    authority: MissionAuthority,
    controller: AbortController,
  ): Promise<void> {
    for (let attempt = 0; attempt < MAX_REVISION_CONFLICT_RETRIES && this.owns(invocationId, controller); attempt += 1) {
      const current = await this.options.kernel.snapshot(context.missionId, authority)
      if (!this.owns(invocationId, controller)) return
      const invocation = current.assuranceProviderInvocations?.find(record => (
        record.invocationId === invocationId
      ))
      if (invocation === undefined || invocation.state !== 'begun') return
      try {
        await this.options.kernel.dispatch({
          kind: 'settle_assurance_provider_invocation',
          missionId: current.missionId,
          expectedRevision: current.revision,
          invocationId,
          outcome,
        }, authority)
        return
      } catch (error) {
        if (error instanceof MissionError && error.code === 'revision_conflict') continue
        throw error
      }
    }
  }

  private owns(invocationId: string, controller: AbortController): boolean {
    return !this.disposed
      && !this.cancellationReserved.has(invocationId)
      && this.active.get(invocationId) === controller
  }

  private async waitForOwnedExecutions(
    invocationIds: readonly string[],
    executions: readonly Promise<void>[],
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) {
      this.abortInvocations(invocationIds, signal.reason)
      throw signal.reason instanceof Error ? signal.reason : new Error('Assurance Provider execution aborted')
    }
    let rejectAbort!: (reason: unknown) => void
    const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject })
    const onAbort = () => {
      this.abortInvocations(invocationIds, signal.reason)
      rejectAbort(signal.reason instanceof Error ? signal.reason : new Error('Assurance Provider execution aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      await Promise.race([Promise.allSettled(executions).then(() => {}), aborted])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  private abortInvocations(invocationIds: readonly string[], reason: unknown): void {
    for (const invocationId of invocationIds) {
      this.active.get(invocationId)?.abort(reason)
    }
  }

  private report(message: string): void {
    try {
      this.options.onError(message)
    } catch {
      // Diagnostics cannot become Provider execution authority or block durable state changes.
    }
  }
}

/**
 * Carry the Provider's own assessment identity when it is a plain reference
 * the Kernel can record (ADR 0095); an unusual identity never blocks settling.
 */
function externalAssessmentReference(assessmentId: string): { externalAssessmentId?: string } {
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(assessmentId) ? { externalAssessmentId: assessmentId } : {}
}
