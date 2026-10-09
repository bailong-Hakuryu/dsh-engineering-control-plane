# Decision Message Consumption Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make each Decision Message usable once across the whole Control Plane Mission Store, recorded atomically with the Ledger update that consumes it.

**Architecture:** `decide` declares the consumption by returning `{ snapshot, consumes }` from its Store `update` callback (option B). Both Stores insert the record in the same transaction as the Mission write and refuse an already-consumed message ID. SQLite schema 3 adds the `decision_messages` table, and migration from schema 1 or 2 backfills it with a pure derivation from every Design Ledger. The read-only doctor checks the table against the Ledgers with the same derivation.

**Tech Stack:** TypeScript 6 (strict, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`), Node `node:sqlite` `DatabaseSync`, Vitest 4, oxlint, pnpm.

**Spec:** `docs/adr/0098-decision-messages-are-consumed-once-per-mission-store.md`

## Global Constraints

- Work only in `D:\Deepseek\DSH Engineering Control Plane`, on branch `feat/decision-message-consumption`. Do not touch the Security Assurance repository.
- Commit locally after each task. No push, tag, Release, npm publish or dist-tag change.
- No package version, peer, or Assurance Provider binding change. `package.json` stays unchanged.
- No new dependencies.
- The consumption key is the Harness message ID alone (`message_id TEXT PRIMARY KEY`).
- The SQLite schema version becomes `3`, and the new table is named `decision_messages`.
- Reuse of a consumed message surfaces as `MissionError('decision_authority_denied', 'Decision Message was already used', …)`. Its facts are the target Mission's own, and the error never names or reveals another Mission.
- Migration takes one backup named `control-plane.sqlite.v{N}.backup-*` and runs in a single transaction. On a conflict it throws `MissionStoreFormatError('corrupt_store', …)`, rolls back, and leaves `user_version` unchanged.
- The doctor stays read-only. Its issue codes are exactly `decision_message_consumption_missing`, `decision_message_consumption_mismatch` and `orphan_decision_message_consumption`.
- Code style follows the repository: no semicolons, single quotes, 2-space indent, JSDoc on exported symbols, and sparse comments.
- `pnpm lint` runs `oxlint --deny-warnings`, so unused imports or functions fail the build.

## Review Focus

- Upgrading a real 0.2.2 store that holds an unanswered `BLOCKED` Mission, like the sandbox Mission, must leave that Mission answerable with a fresh message after migration. Pinned in Task 3's v2 migration test.
- One message that answers several questions (`D1=A D2=B`) must produce one consumption record, not a false conflict. Pinned in Task 1 (derivation), Task 2 (Kernel), and Task 3 (backfill).
- A model retrying `mission_decide` with a message already used in the same Mission must still get "Decision Message was already used", and the Mission must not change. Pinned in Task 2.
- A `decide` refused for another reason, such as a stale Frontier, must not use up the message. Pinned in Task 2.
- Running the doctor before the new version first opens the store (still schema 2) must not migrate or change any byte. Pinned in Task 4.

Baseline before Task 1: `pnpm typecheck` passed, and `pnpm test` reported 41 files and 233 tests passing.

---

### Task 1: Consumption record and pure derivation

**Files:**
- Modify: `src/kernel/types.ts` (add an interface after `DesignDecisionResolution`, around line 242)
- Modify: `src/kernel/design-ledger.ts` (imports and new functions at the end)
- Modify: `src/kernel/index.ts:100-108` (exports)
- Create: `tests/decision-message-consumption.spec.ts`

**Interfaces:**
- Consumes: `DecisionAuthority`, `MissionId`, `MissionSnapshot` from `src/kernel/types.ts`.
- Produces:
  - `interface DecisionMessageConsumption { messageId: string; missionId: MissionId; sessionId: string; messageDigest: string; frontierDigest: string; missionRevision: number; consumedAt: string }` (all readonly)
  - `decisionMessageConsumption(missionId: MissionId, authority: DecisionAuthority, consumedAt: string): DecisionMessageConsumption`
  - `ledgerDecisionMessageConsumptions(snapshot: MissionSnapshot): readonly DecisionMessageConsumption[]`, which throws `Error` matching `/conflicting resolutions/`
  - `decisionMessageConsumptions(snapshots: readonly MissionSnapshot[]): readonly DecisionMessageConsumption[]`, which throws `Error` matching `/more than one Mission/`
  - `sameDecisionMessageConsumption(left, right): boolean`
  - All four functions are exported from `src/kernel/index.ts`.

- [ ] **Step 1: Write the failing derivation tests**

Create `tests/decision-message-consumption.spec.ts`:

```ts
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm vitest run tests/decision-message-consumption.spec.ts`
Expected: FAIL, because `decisionMessageConsumption` and the other derivation functions are not exported from `src/kernel/index.ts`.

- [ ] **Step 3: Add the record type**

In `src/kernel/types.ts`, directly after the `DesignDecisionResolution` interface, add:

```ts
/** One consumed Decision Message; its message ID is unique across the Mission Store (ADR 0098). */
export interface DecisionMessageConsumption {
  readonly messageId: string
  readonly missionId: MissionId
  readonly sessionId: string
  readonly messageDigest: string
  readonly frontierDigest: string
  /** The Mission revision the answer was bound to. */
  readonly missionRevision: number
  readonly consumedAt: string
}
```

- [ ] **Step 4: Add the derivation functions**

In `src/kernel/design-ledger.ts`, replace the type import block with:

```ts
import type {
  DecisionAuthority,
  DecisionMessageConsumption,
  DesignDecisionCategory,
  DesignDecisionDraft,
  DesignDecisionRecord,
  DesignLedger,
  EffectiveDesignBudgets,
  MissionId,
  MissionProtocolVersion,
  MissionSnapshot,
  PlannerChoiceDraft,
} from './types.js'
```

Append at the end of the file:

```ts
/** The consumption a `decide` command records for its Decision Message (ADR 0098). */
export function decisionMessageConsumption(
  missionId: MissionId,
  authority: DecisionAuthority,
  consumedAt: string,
): DecisionMessageConsumption {
  return {
    messageId: authority.messageId,
    missionId,
    sessionId: authority.sessionId,
    messageDigest: authority.messageDigest,
    frontierDigest: authority.frontierDigest,
    missionRevision: authority.missionRevision,
    consumedAt,
  }
}

/** True when two consumptions agree on every binding. */
export function sameDecisionMessageConsumption(
  left: DecisionMessageConsumption,
  right: DecisionMessageConsumption,
): boolean {
  return left.messageId === right.messageId
    && left.missionId === right.missionId
    && left.sessionId === right.sessionId
    && left.messageDigest === right.messageDigest
    && left.frontierDigest === right.frontierDigest
    && left.missionRevision === right.missionRevision
    && left.consumedAt === right.consumedAt
}

/**
 * One consumption per Decision Message resolved in this Mission's Ledger, in
 * Ledger order. Resolutions of one message that disagree on Session, digests,
 * or revision cannot come from one `decide` command and throw.
 */
export function ledgerDecisionMessageConsumptions(snapshot: MissionSnapshot): readonly DecisionMessageConsumption[] {
  const byMessage = new Map<string, DecisionMessageConsumption>()
  for (const resolution of snapshot.designLedger?.resolutions ?? []) {
    const derived = decisionMessageConsumption(snapshot.missionId, resolution.authority, resolution.resolvedAt)
    const prior = byMessage.get(derived.messageId)
    if (prior === undefined) {
      byMessage.set(derived.messageId, derived)
    } else if (
      prior.sessionId !== derived.sessionId
      || prior.messageDigest !== derived.messageDigest
      || prior.frontierDigest !== derived.frontierDigest
      || prior.missionRevision !== derived.missionRevision
    ) {
      throw new Error(`Decision Message '${derived.messageId}' has conflicting resolutions in Mission '${snapshot.missionId}'`)
    }
  }
  return [...byMessage.values()]
}

/** Every consumption across the Store; a message resolved by two Missions throws. */
export function decisionMessageConsumptions(
  snapshots: readonly MissionSnapshot[],
): readonly DecisionMessageConsumption[] {
  const all = new Map<string, DecisionMessageConsumption>()
  for (const snapshot of snapshots) {
    for (const consumption of ledgerDecisionMessageConsumptions(snapshot)) {
      if (all.has(consumption.messageId)) {
        throw new Error(`Decision Message '${consumption.messageId}' was consumed by more than one Mission`)
      }
      all.set(consumption.messageId, consumption)
    }
  }
  return [...all.values()]
}
```

- [ ] **Step 5: Export the functions**

In `src/kernel/index.ts`, replace the `export { … } from './design-ledger.js'` block (lines 100-108) with:

```ts
export {
  decisionMessageConsumption,
  decisionMessageConsumptions,
  designClosed,
  designFrontier,
  frontierDigest,
  ledgerDecisionMessageConsumptions,
  nextDesignStep,
  protocolVersionOf,
  sameDecisionMessageConsumption,
  DESIGN_CLOSURE_CONFIRM,
  DESIGN_CLOSURE_REVISIT,
} from './design-ledger.js'
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `pnpm vitest run tests/decision-message-consumption.spec.ts && pnpm typecheck`
Expected: PASS (11 tests), and typecheck exits 0.

- [ ] **Step 7: Commit**

```bash
git add src/kernel/types.ts src/kernel/design-ledger.ts src/kernel/index.ts tests/decision-message-consumption.spec.ts
git commit -m "feat(design): derive Decision Message consumption records (ADR 0098)" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Store contract, in-memory Store, and Kernel `decide`

**Files:**
- Modify: `src/kernel/memory-store.ts` (whole file shown below)
- Modify: `src/kernel/index.ts` (the `updateError` function at about lines 450-466, the `decide` callback at about lines 1666-1731, the design-ledger import at lines 6-17, and the type export at line 111)
- Create: `tests/fixtures/design-decision.ts`
- Modify: `tests/decision-message-consumption.spec.ts` (append)

**Interfaces:**
- Consumes: `DecisionMessageConsumption` and `decisionMessageConsumption()` from Task 1.
- Produces:
  - `interface MissionChange { snapshot: MissionSnapshot; consumes: DecisionMessageConsumption }`
  - `MissionUpdate` gains the variant `{ kind: 'decision_message_consumed'; snapshot: MissionSnapshot }`
  - `MissionStore.update(missionId, expectedRevision, update: (current: MissionSnapshot) => MissionSnapshot | MissionChange): Promise<MissionUpdate>`
  - `resolveMissionChange(missionId: MissionId, expectedRevision: number, result: MissionSnapshot | MissionChange): { snapshot: MissionSnapshot; consumes?: DecisionMessageConsumption }`, which throws `Error('A Decision Message consumption must name the updated Mission and its expected revision')`
  - Fixture exports from `tests/fixtures/design-decision.ts`: `DECIDED_AT`, `MESSAGE_DIGEST`, `designPolicy`, `scopeDecision`, `rangeDecision`, `repositoryAt()`, `hostAuthority()`, `deciderAuthority()`, `startBlockedOnDecision()`, `decisionAuthorityFor()`, `decideAll()`, `missionIds()`

- [ ] **Step 1: Create the shared test fixture**

Create `tests/fixtures/design-decision.ts`:

```ts
import {
  designFrontier,
  frontierDigest,
  type ControlPlaneKernel,
  type DecisionAuthority,
  type DesignDecisionDraft,
  type EffectivePolicy,
  type EvidenceRecord,
  type MissionAuthority,
  type MissionId,
  type MissionReceipt,
  type RepositoryIdentity,
} from '../../src/kernel/index.ts'

export const DECIDED_AT = '2026-10-08T09:00:00.000Z'
export const MESSAGE_DIGEST = `sha256:${'9'.repeat(64)}`

/** A frozen policy carrying the Design Protocol, so new Missions are Protocol Version 2. */
export const designPolicy: EffectivePolicy = {
  schemaVersion: 1,
  digest: `sha256:${'d'.repeat(64)}`,
  verificationProfile: 'fixture',
  design: {
    schemaVersion: 1,
    budgets: { maxRounds: 3, maxQuestionsPerRound: 5, maxQuestions: 12 },
  },
}

export const scopeDecision: DesignDecisionDraft = {
  subjectKey: 'scope.postinstall',
  category: 'scope',
  question: 'Remove the package.json postinstall script outside the stated scope?',
  options: [
    { optionId: 'A', label: 'Remove it in this Mission' },
    { optionId: 'B', label: 'Keep it' },
  ],
  recommendedOptionId: 'A',
  recommendationRationale: 'The script breaks every install.',
}

export const rangeDecision: DesignDecisionDraft = {
  subjectKey: 'behavior.port-range',
  category: 'behavior',
  question: 'Should parsePort reject port 0?',
  options: [
    { optionId: 'A', label: 'Reject 0' },
    { optionId: 'B', label: 'Accept 0' },
  ],
  recommendedOptionId: 'A',
  recommendationRationale: 'The CLI documents 1-65535.',
}

const LEASE_HOLDER = 'consumption-host'

export function repositoryAt(canonicalRoot: string): RepositoryIdentity {
  return {
    canonicalRoot,
    branch: 'main',
    head: '7'.repeat(40),
    workspaceFingerprint: `sha256:${'1'.repeat(64)}`,
  }
}

export function hostAuthority(repository: RepositoryIdentity): MissionAuthority {
  return {
    principalId: 'agent:root',
    repository,
    actions: ['start', 'read', 'orchestrate', 'resume', 'cancel'],
    leaseHolderId: LEASE_HOLDER,
    writeLease: { holderId: LEASE_HOLDER, fencingToken: 1 },
  }
}

export function deciderAuthority(repository: RepositoryIdentity): MissionAuthority {
  return {
    principalId: 'agent:root',
    repository,
    actions: ['read', 'decide'],
    leaseHolderId: LEASE_HOLDER,
  }
}

export interface BlockedMissionOptions {
  readonly idempotencyKey: string
  readonly decisions?: readonly DesignDecisionDraft[]
  /** Publish real Evidence when a test inspects it; defaults to an unpublished record. */
  readonly designEvidence?: (missionId: MissionId) => Promise<EvidenceRecord>
}

/** Start a Protocol Version 2 Mission and block it on an open Design Frontier. */
export async function startBlockedOnDecision(
  kernel: ControlPlaneKernel,
  repository: RepositoryIdentity,
  options: BlockedMissionOptions,
): Promise<MissionId> {
  const host = hostAuthority(repository)
  const started = await kernel.dispatch({
    kind: 'start',
    idempotencyKey: options.idempotencyKey,
    input: { objective: 'Fix parsePort so the CLI rejects invalid ports' },
  }, host)
  const analyzing = await kernel.dispatch({
    kind: 'advance',
    missionId: started.missionId,
    expectedRevision: started.revision,
    to: 'ANALYZING',
  }, host)
  const record: EvidenceRecord = options.designEvidence === undefined
    ? {
        recordId: `${started.missionId}-design-round`,
        missionId: started.missionId,
        attempt: 1,
        kind: 'design-round',
        schemaVersion: 1,
        digest: `sha256:${'2'.repeat(64)}`,
        byteLength: 10,
        relativePath: `${started.missionId}/design-round.json`,
        redacted: false,
        createdAt: DECIDED_AT,
      }
    : await options.designEvidence(started.missionId)
  const recorded = await kernel.dispatch({
    kind: 'record_evidence',
    missionId: started.missionId,
    expectedRevision: analyzing.revision,
    record,
  }, host)
  await kernel.dispatch({
    kind: 'record_design_round',
    missionId: started.missionId,
    expectedRevision: recorded.revision,
    source: 'planner',
    evidenceRecordId: record.recordId,
    decisions: options.decisions ?? [scopeDecision],
    plannerChoices: [],
    workspaceFingerprint: repository.workspaceFingerprint,
  }, host)
  return started.missionId
}

/** Decision Authority for one user message answering the Mission's current Frontier. */
export async function decisionAuthorityFor(
  kernel: ControlPlaneKernel,
  repository: RepositoryIdentity,
  missionId: MissionId,
  messageId: string,
): Promise<DecisionAuthority> {
  const current = await kernel.snapshot(missionId, deciderAuthority(repository))
  return {
    principalId: 'human:session-root',
    sessionId: 'session-root',
    turn: 1,
    messageId,
    messageDigest: MESSAGE_DIGEST,
    grammar: 'mapping',
    missionRevision: current.revision,
    frontierDigest: frontierDigest(designFrontier(current)),
  }
}

/** Answer every open question with its recommendation from one user message. */
export async function decideAll(
  kernel: ControlPlaneKernel,
  repository: RepositoryIdentity,
  missionId: MissionId,
  messageId: string,
): Promise<MissionReceipt> {
  const current = await kernel.snapshot(missionId, deciderAuthority(repository))
  const authority = await decisionAuthorityFor(kernel, repository, missionId, messageId)
  return kernel.dispatch({
    kind: 'decide',
    missionId,
    expectedRevision: current.revision,
    resolutions: designFrontier(current).map(decision => ({
      decisionId: decision.decisionId,
      optionId: decision.recommendedOptionId,
    })),
    authority,
    observedWorkspaceFingerprint: repository.workspaceFingerprint,
  }, deciderAuthority(repository))
}

/** Deterministic Mission IDs in creation order. */
export function missionIds(...ids: readonly string[]): () => string {
  let index = 0
  return () => {
    const id = ids[index]
    index += 1
    if (id === undefined) throw new Error('Fixture ran out of Mission IDs')
    return id
  }
}
```

- [ ] **Step 2: Write the failing Kernel and Store contract tests**

In `tests/decision-message-consumption.spec.ts`, replace the import block at the top with:

```ts
import { describe, expect, it } from 'vitest'
import {
  createControlPlaneKernel,
  createInMemoryMissionStore,
  decisionMessageConsumption,
  decisionMessageConsumptions,
  ledgerDecisionMessageConsumptions,
  sameDecisionMessageConsumption,
  type DecisionAuthority,
  type DecisionMessageConsumption,
  type MissionId,
  type MissionSnapshot,
  type MissionStore,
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
```

Delete the two local constants `DECIDED_AT` and `MESSAGE_DIGEST` that Task 1 declared at the top of the file, because the fixture now provides them. Then append:

```ts
const repositoryA = repositoryAt('D:/consumption-a')
const repositoryB = repositoryAt('D:/consumption-b')

interface OpenedStore {
  readonly store: MissionStore
  readonly close: () => Promise<void>
}

const storeFactories: [string, () => Promise<OpenedStore>][] = [
  ['in-memory', async () => ({ store: createInMemoryMissionStore(), close: async () => {} })],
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
    expect((refusal as Error).message).not.toContain(missionA)
    const after = await kernel.snapshot(missionB, deciderAuthority(repositoryB))
    expect(after.revision).toBe(before.revision)
    expect(after.designLedger?.resolutions).toEqual([])
    await expect(decideAll(kernel, repositoryB, missionB, 'message-b')).resolves.toMatchObject({ status: 'ANALYZING' })
    await close()
  })

  it('records one consumption for a message that answers several questions', async () => {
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

    await expect(store.update(missionId, base.revision, current => ({
      snapshot: bump(current),
      consumes: consumption(base.revision - 1),
    }))).rejects.toThrow(/expected revision/)
    await expect(store.update(missionId, base.revision, current => ({
      snapshot: bump(current),
      consumes: consumption(base.revision, { missionId: 'mission-other' as MissionId }),
    }))).rejects.toThrow(/updated Mission/)
    await expect(store.update(missionId, base.revision, () => {
      throw new Error('callback failed')
    })).rejects.toThrow('callback failed')
    await expect(store.update(missionId, base.revision + 1, current => ({
      snapshot: bump(current),
      consumes: consumption(base.revision + 1),
    }))).resolves.toMatchObject({ kind: 'revision_conflict' })
    expect((await store.get(missionId))?.revision).toBe(base.revision)

    await expect(store.update(missionId, base.revision, current => ({
      snapshot: bump(current),
      consumes: consumption(base.revision),
    }))).resolves.toMatchObject({ kind: 'updated', snapshot: { revision: base.revision + 1 } })
    await expect(store.update(missionId, base.revision + 1, current => ({
      snapshot: bump(current),
      consumes: consumption(base.revision + 1),
    }))).resolves.toMatchObject({ kind: 'decision_message_consumed', snapshot: { revision: base.revision + 1 } })
    expect((await store.get(missionId))?.revision).toBe(base.revision + 1)
    await close()
  })
})
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `pnpm vitest run tests/decision-message-consumption.spec.ts`
Expected: FAIL. Typecheck errors aside, the cross-Mission test resolves instead of rejecting, and the contract test stores `{ snapshot, consumes }` as if it were a snapshot.

- [ ] **Step 4: Rewrite the in-memory Store and the Store contract**

Replace the contents of `src/kernel/memory-store.ts` with:

```ts
import type { DecisionMessageConsumption, MissionId, MissionSnapshot } from './types.js'

/** Result of the atomic Start persistence operation. */
export type StartAcceptance =
  | { readonly kind: 'accepted' | 'replayed'; readonly snapshot: MissionSnapshot }
  | { readonly kind: 'repository_busy'; readonly snapshot: MissionSnapshot }

/** Result of one expected-revision Mission update. */
export type MissionUpdate =
  | { readonly kind: 'updated'; readonly snapshot: MissionSnapshot }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'revision_conflict'; readonly snapshot: MissionSnapshot }
  | { readonly kind: 'decision_message_consumed'; readonly snapshot: MissionSnapshot }

/** A Mission replacement that also consumes one Decision Message (ADR 0098). */
export interface MissionChange {
  readonly snapshot: MissionSnapshot
  readonly consumes: DecisionMessageConsumption
}

/**
 * Separate a replacement from its declared consumption, refusing a consumption
 * that does not name the updated Mission and its expected revision.
 */
export function resolveMissionChange(
  missionId: MissionId,
  expectedRevision: number,
  result: MissionSnapshot | MissionChange,
): { readonly snapshot: MissionSnapshot; readonly consumes?: DecisionMessageConsumption } {
  if (!('consumes' in result)) return { snapshot: result }
  if (result.consumes.missionId !== missionId || result.consumes.missionRevision !== expectedRevision) {
    throw new Error('A Decision Message consumption must name the updated Mission and its expected revision')
  }
  return result
}

/** Minimal Mission persistence seam exercised by the Kernel. */
export interface MissionStore {
  /**
   * Atomically accept or replay one Start invocation.
   * @param idempotencyKey - host tool-call identity.
   * @param canonicalRoot - repository uniqueness key.
   * @param createSnapshot - invoked only when the key and repository are available.
   * @returns the accepted, replayed, or conflicting Mission.
   */
  acceptStart(
    idempotencyKey: string,
    canonicalRoot: string,
    createSnapshot: () => MissionSnapshot,
  ): Promise<StartAcceptance>

  /**
   * Read one Mission revision.
   * @param missionId - Mission to read.
   * @returns the snapshot when present.
   */
  get(missionId: MissionId | string): Promise<MissionSnapshot | undefined>

  /** Enumerate durable non-terminal Missions for explicit startup recovery. */
  listNonTerminal(): Promise<readonly MissionSnapshot[]>

  /**
   * Atomically update one Mission when its revision matches.
   * @param missionId - Mission to update.
   * @param expectedRevision - caller-observed revision.
   * @param update - pure replacement function invoked only after the match; it may
   *   also declare the Decision Message it consumes.
   * @returns update, not-found, conflict, or already-consumed facts.
   */
  update(
    missionId: MissionId,
    expectedRevision: number,
    update: (current: MissionSnapshot) => MissionSnapshot | MissionChange,
  ): Promise<MissionUpdate>
}

class InMemoryMissionStore implements MissionStore {
  private readonly missions = new Map<string, MissionSnapshot>()
  private readonly starts = new Map<string, MissionId>()
  private readonly consumed = new Map<string, DecisionMessageConsumption>()

  acceptStart(
    idempotencyKey: string,
    canonicalRoot: string,
    createSnapshot: () => MissionSnapshot,
  ): Promise<StartAcceptance> {
    const acceptedId = this.starts.get(idempotencyKey)
    if (acceptedId !== undefined) {
      return Promise.resolve({ kind: 'replayed', snapshot: this.missions.get(acceptedId)! })
    }

    const active = [...this.missions.values()].find(snapshot =>
      snapshot.repository.canonicalRoot === canonicalRoot
      && snapshot.status !== 'APPROVED'
      && snapshot.status !== 'CANCELLED')
    if (active !== undefined) return Promise.resolve({ kind: 'repository_busy', snapshot: active })

    const snapshot = createSnapshot()
    this.missions.set(snapshot.missionId, snapshot)
    this.starts.set(idempotencyKey, snapshot.missionId)
    return Promise.resolve({ kind: 'accepted', snapshot })
  }

  get(missionId: MissionId | string): Promise<MissionSnapshot | undefined> {
    return Promise.resolve(this.missions.get(missionId))
  }

  listNonTerminal(): Promise<readonly MissionSnapshot[]> {
    return Promise.resolve([...this.missions.values()]
      .filter(snapshot => snapshot.status !== 'APPROVED' && snapshot.status !== 'CANCELLED')
      .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt)
        || left.missionId.localeCompare(right.missionId)))
  }

  async update(
    missionId: MissionId,
    expectedRevision: number,
    update: (current: MissionSnapshot) => MissionSnapshot | MissionChange,
  ): Promise<MissionUpdate> {
    const current = this.missions.get(missionId)
    if (current === undefined) return { kind: 'not_found' }
    if (current.revision !== expectedRevision) return { kind: 'revision_conflict', snapshot: current }
    const { snapshot: next, consumes } = resolveMissionChange(missionId, expectedRevision, update(current))
    if (consumes !== undefined && this.consumed.has(consumes.messageId)) {
      return { kind: 'decision_message_consumed', snapshot: current }
    }
    this.missions.set(missionId, next)
    if (consumes !== undefined) this.consumed.set(consumes.messageId, consumes)
    return { kind: 'updated', snapshot: next }
  }
}

/**
 * Create the deterministic in-memory MissionStore Adapter used by Kernel tests.
 * @returns an empty MissionStore.
 */
export function createInMemoryMissionStore(): MissionStore {
  return new InMemoryMissionStore()
}
```

- [ ] **Step 5: Map the new update result in the Kernel**

In `src/kernel/index.ts`, replace `function updateError(…) { … }` (about lines 450-466) with:

```ts
function updateError(
  result: Exclude<Awaited<ReturnType<MissionStore['update']>>, { readonly kind: 'updated' }>,
  missionId: MissionId,
): never {
  if (result.kind === 'not_found') {
    throw new MissionError('mission_not_found', `Mission '${missionId}' was not found`)
  }
  if (result.kind === 'decision_message_consumed') {
    throw new MissionError('decision_authority_denied', 'Decision Message was already used', {
      missionId: result.snapshot.missionId,
      status: result.snapshot.status,
      currentRevision: result.snapshot.revision,
    })
  }
  throw new MissionError(
    'revision_conflict',
    `Mission '${missionId}' is at revision ${result.snapshot.revision}`,
    {
      missionId: result.snapshot.missionId,
      status: result.snapshot.status,
      currentRevision: result.snapshot.revision,
    },
  )
}
```

Replace line 111, `export type { MissionStore } from './memory-store.js'`, with:

```ts
export type { MissionChange, MissionStore, MissionUpdate } from './memory-store.js'
```

Add `decisionMessageConsumption,` to the design-ledger import block (lines 6-17), keeping it alphabetical after `DESIGN_CLOSURE_REVISIT,`:

```ts
import {
  DESIGN_CLOSURE_CONFIRM,
  DESIGN_CLOSURE_REVISIT,
  decisionMessageConsumption,
  designBudgetViolation,
  designClosed,
  designFrontier,
  emptyDesignLedger,
  frontierDigest,
  protocolVersionOf,
  uncoveredUserDecisions,
  validateDesignDrafts,
} from './design-ledger.js'
```

- [ ] **Step 6: Declare the consumption in `decide`**

In the `decide` branch of `src/kernel/index.ts`, find `const resolvedAt = options.now()` (about line 1666) and add this line directly after it:

```ts
          const consumes = decisionMessageConsumption(current.missionId, proof, resolvedAt)
```

Then replace the three `return` statements at the end of the same callback, which currently start at about line 1700 (`if (remaining > 0) {`) and end before `})`. The new code is:

```ts
          const remaining = frontier.length - chosen.size
          if (remaining > 0) {
            return {
              snapshot: {
                ...decided,
                blocked: {
                  ...blocked,
                  reason: { code: 'design_decision_required' as const, detail: `${remaining} design decision(s) await the user` },
                },
              },
              consumes,
            }
          }
          if (
            blocked.workspaceFingerprint !== undefined
            && command.observedWorkspaceFingerprint !== blocked.workspaceFingerprint
          ) {
            return {
              snapshot: {
                ...decided,
                blocked: {
                  ...blocked,
                  reason: {
                    code: 'workspace_changed' as const,
                    detail: 'The workspace changed while the Mission waited for design decisions',
                  },
                  blockedAt: resolvedAt,
                },
              },
              consumes,
            }
          }
          const { blocked: _answered, ...unblocked } = decided
          return {
            snapshot: {
              ...unblocked,
              status: blocked.resumeStatus,
              writeLease: activateWriteLease(current, authority, resolvedAt),
            },
            consumes,
          }
```

Leave the existing in-Ledger check (`if (ledger.resolutions.some(resolution => resolution.authority.messageId === proof.messageId))`) unchanged. It stays the first rejection for reuse within one Mission. The `if (result.kind !== 'updated') return updateError(result, command.missionId)` line after the callback also stays unchanged.

If TypeScript cannot infer the callback's union return type, add `satisfies MissionChange` after each returned object literal and import `type MissionChange` from `./memory-store.js`.

- [ ] **Step 7: Run the tests to verify they pass**

Run: `pnpm vitest run tests/decision-message-consumption.spec.ts tests/kernel-design-ledger.spec.ts tests/service-decide.spec.ts tests/decision-authority.spec.ts && pnpm typecheck`
Expected: PASS for every listed file, and typecheck exits 0.

- [ ] **Step 8: Run the full suite and lint**

Run: `pnpm lint && pnpm test`
Expected: lint exits 0, and all 42 files pass.

- [ ] **Step 9: Commit**

```bash
git add src/kernel/memory-store.ts src/kernel/index.ts tests/fixtures/design-decision.ts tests/decision-message-consumption.spec.ts
git commit -m "feat(design): consume each Decision Message once in the Mission Store (ADR 0098)" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: SQLite schema 3, transactional consumption, and migration

**Files:**
- Modify: `src/adapters/sqlite-mission-store.ts`
- Modify: `tests/decision-message-consumption.spec.ts` (SQLite factory and a cross-connection test)
- Modify: `tests/sqlite-mission-store.spec.ts` (v1 assertions, plus v2 backfill and conflict tests)

**Interfaces:**
- Consumes: `MissionChange`, `MissionUpdate` and `resolveMissionChange()` from `src/kernel/memory-store.ts`; `decisionMessageConsumptions()` from `src/kernel/design-ledger.ts`; `DecisionMessageConsumption` from `src/kernel/types.ts`.
- Produces:
  - `MISSION_STORE_SCHEMA_VERSION = 3`
  - `SqliteMissionStoreInspection` gains `readonly decisionMessages: readonly DecisionMessageConsumption[]`
  - `SqliteMissionStore.update` honors `MissionChange`

- [ ] **Step 1: Add the SQLite factory and the cross-connection test**

In `tests/decision-message-consumption.spec.ts`, add these imports above the existing `vitest` import:

```ts
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
```

Change the `vitest` import to `import { afterEach, describe, expect, it } from 'vitest'`, and add:

```ts
import { openSqliteMissionStore } from '../src/adapters/sqlite-mission-store.ts'
```

Directly above `const storeFactories`, add:

```ts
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
```

Replace the `storeFactories` declaration with:

```ts
const storeFactories: [string, () => Promise<OpenedStore>][] = [
  ['in-memory', async () => ({ store: createInMemoryMissionStore(), close: async () => {} })],
  ['SQLite', async () => {
    const store = await openSqliteMissionStore({ path: await temporaryDatabase() })
    return { store, close: () => store.close() }
  }],
]
```

Append:

```ts
describe('SQLite Store: Decision Message consumption across connections', () => {
  it('lets exactly one connection consume a message and keeps it consumed after restart', async () => {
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
```

- [ ] **Step 2: Add the migration tests**

In `tests/sqlite-mission-store.spec.ts`, add to the imports:

```ts
import {
  DECIDED_AT,
  decideAll,
  designPolicy,
  missionIds,
  rangeDecision,
  repositoryAt,
  scopeDecision,
  startBlockedOnDecision,
} from './fixtures/design-decision.ts'
```

In the existing test `backs up and transactionally migrates a v1 snapshot to the released lease epoch`, after the `user_version` assertion and before `reopened.close()`, add:

```ts
    expect(reopened.prepare('SELECT count(*) AS count FROM decision_messages').get()).toMatchObject({ count: 0 })
```

Inside `describe('SqliteMissionStore', …)`, before its closing `})`, add:

```ts
  const repositoryA = repositoryAt('D:/migration-a')
  const repositoryB = repositoryAt('D:/migration-b')

  function decisionKernel(store: Awaited<ReturnType<typeof openSqliteMissionStore>>, ...ids: readonly string[]) {
    return createControlPlaneKernel({
      store,
      nextMissionId: missionIds(...ids),
      now: () => DECIDED_AT,
      resolveEffectivePolicy: () => designPolicy,
    })
  }

  function downgradeToSchema2(path: string): void {
    const db = new DatabaseSync(path)
    db.exec('DROP TABLE decision_messages')
    db.exec('PRAGMA user_version = 2')
    db.close()
  }

  it('backs up a v2 store and backfills one consumption per answered message', async () => {
    const path = await temporaryDatabase()
    const original = await openSqliteMissionStore({ path })
    const kernel = decisionKernel(original, 'mission-a', 'mission-b')
    const missionA = await startBlockedOnDecision(kernel, repositoryA, {
      idempotencyKey: 'start-a',
      decisions: [scopeDecision, rangeDecision],
    })
    const missionB = await startBlockedOnDecision(kernel, repositoryB, { idempotencyKey: 'start-b' })
    await decideAll(kernel, repositoryA, missionA, 'message-a')
    const answeredRevision = (await original.get(missionA))!.designLedger!.resolutions[0]!.authority.missionRevision
    await original.close()
    downgradeToSchema2(path)

    const migrated = await openSqliteMissionStore({ path })
    const migratedKernel = decisionKernel(migrated)
    await expect(decideAll(migratedKernel, repositoryB, missionB, 'message-a'))
      .rejects.toMatchObject({ code: 'decision_authority_denied' })
    await expect(decideAll(migratedKernel, repositoryB, missionB, 'message-b'))
      .resolves.toMatchObject({ status: 'ANALYZING' })
    await migrated.close()

    const files = await readdir(dirname(path))
    expect(files.some(file => file.startsWith('control-plane.sqlite.v2.backup-'))).toBe(true)
    const db = new DatabaseSync(path, { readOnly: true })
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 3 })
    expect(db.prepare(`
      SELECT message_id, mission_id, session_id, mission_revision, consumed_at
      FROM decision_messages
      ORDER BY message_id
    `).all()).toEqual([
      {
        message_id: 'message-a',
        mission_id: missionA,
        session_id: 'session-root',
        mission_revision: answeredRevision,
        consumed_at: DECIDED_AT,
      },
      {
        message_id: 'message-b',
        mission_id: missionB,
        session_id: 'session-root',
        mission_revision: expect.any(Number),
        consumed_at: DECIDED_AT,
      },
    ])
    db.close()
  })

  it('refuses to migrate a v2 store whose two Missions consumed one Decision Message', async () => {
    const path = await temporaryDatabase()
    const original = await openSqliteMissionStore({ path })
    const kernel = decisionKernel(original, 'mission-a', 'mission-b')
    const missionA = await startBlockedOnDecision(kernel, repositoryA, { idempotencyKey: 'start-a' })
    const missionB = await startBlockedOnDecision(kernel, repositoryB, { idempotencyKey: 'start-b' })
    await decideAll(kernel, repositoryA, missionA, 'message-a')
    await decideAll(kernel, repositoryB, missionB, 'message-b')
    await original.close()
    downgradeToSchema2(path)
    const tamper = new DatabaseSync(path)
    const row = tamper.prepare('SELECT snapshot_json FROM missions WHERE mission_id = ?').get(missionB) as {
      readonly snapshot_json: string
    }
    const reused = row.snapshot_json.replaceAll('"message-b"', '"message-a"')
    tamper.prepare('UPDATE missions SET snapshot_json = ? WHERE mission_id = ?').run(reused, missionB)
    tamper.close()

    await expect(openSqliteMissionStore({ path })).rejects.toMatchObject({ code: 'corrupt_store' })

    const files = await readdir(dirname(path))
    expect(files.some(file => file.startsWith('control-plane.sqlite.v2.backup-'))).toBe(true)
    const db = new DatabaseSync(path, { readOnly: true })
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 2 })
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'decision_messages'").all()).toEqual([])
    expect((db.prepare('SELECT snapshot_json FROM missions WHERE mission_id = ?').get(missionB) as {
      readonly snapshot_json: string
    }).snapshot_json).toBe(reused)
    db.close()
  })
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `pnpm vitest run tests/decision-message-consumption.spec.ts tests/sqlite-mission-store.spec.ts`
Expected: FAIL. The SQLite store has no `decision_messages` table, stores the `MissionChange` wrapper as the snapshot, and the v1 test finds no `decision_messages` table.

- [ ] **Step 4: Implement schema 3 in the SQLite Store**

Make these edits in `src/adapters/sqlite-mission-store.ts`.

1. Replace the imports (lines 1-10) with:

```ts
import { mkdir, open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { backup, DatabaseSync, type StatementSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { decisionMessageConsumptions } from '../kernel/design-ledger.js'
import {
  resolveMissionChange,
  type MissionChange,
  type MissionStore,
  type MissionUpdate,
  type StartAcceptance,
} from '../kernel/memory-store.js'
import type { DecisionMessageConsumption, MissionId, MissionSnapshot } from '../kernel/types.js'
```

2. Change `export const MISSION_STORE_SCHEMA_VERSION = 2` to:

```ts
export const MISSION_STORE_SCHEMA_VERSION = 3
```

3. In `SqliteMissionStoreInspection`, add after `snapshots`:

```ts
  readonly decisionMessages: readonly DecisionMessageConsumption[]
```

4. After `interface MissionRow { … }`, add:

```ts
interface DecisionMessageRow {
  readonly message_id: string
  readonly mission_id: string
  readonly session_id: string
  readonly message_digest: string
  readonly frontier_digest: string
  readonly mission_revision: number
  readonly consumed_at: string
}
```

5. Replace the whole `const SCHEMA_SQL = \`…\`` constant with the block below. Copy the `missions` and `starts` text exactly from the old constant, because older stores are validated against it:

```ts
/** Tables shared by schema 1, 2 and 3. */
const MISSION_TABLES_SQL = `
  CREATE TABLE missions (
    mission_id      TEXT PRIMARY KEY,
    canonical_root  TEXT NOT NULL,
    revision        INTEGER NOT NULL CHECK (revision >= 1),
    status          TEXT NOT NULL,
    snapshot_json   TEXT NOT NULL,
    updated_at      TEXT NOT NULL
  ) STRICT;

  CREATE UNIQUE INDEX missions_one_active_per_repository
    ON missions (canonical_root)
    WHERE status NOT IN ('APPROVED', 'CANCELLED');

  CREATE TABLE starts (
    idempotency_key TEXT PRIMARY KEY,
    mission_id      TEXT NOT NULL REFERENCES missions(mission_id)
  ) STRICT;
`

/** Store-wide single use of Decision Messages, added in schema 3 (ADR 0098). */
const DECISION_MESSAGES_SQL = `
  CREATE TABLE decision_messages (
    message_id       TEXT PRIMARY KEY,
    mission_id       TEXT NOT NULL REFERENCES missions(mission_id),
    session_id       TEXT NOT NULL,
    message_digest   TEXT NOT NULL,
    frontier_digest  TEXT NOT NULL,
    mission_revision INTEGER NOT NULL CHECK (mission_revision >= 1),
    consumed_at      TEXT NOT NULL
  ) STRICT;
`

const SCHEMA_SQL = `${MISSION_TABLES_SQL}${DECISION_MESSAGES_SQL}`

const INSERT_DECISION_MESSAGE_SQL = `
  INSERT INTO decision_messages (
    message_id, mission_id, session_id, message_digest, frontier_digest, mission_revision, consumed_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?)
`

function insertDecisionMessage(statement: StatementSync, consumption: DecisionMessageConsumption): void {
  statement.run(
    consumption.messageId,
    consumption.missionId,
    consumption.sessionId,
    consumption.messageDigest,
    consumption.frontierDigest,
    consumption.missionRevision,
    consumption.consumedAt,
  )
}

function decodeDecisionMessage(row: DecisionMessageRow): DecisionMessageConsumption {
  return {
    messageId: row.message_id,
    missionId: row.mission_id as MissionId,
    sessionId: row.session_id,
    messageDigest: row.message_digest,
    frontierDigest: row.frontier_digest,
    missionRevision: row.mission_revision,
    consumedAt: row.consumed_at,
  }
}
```

6. Replace `let canonicalSchema …`, `function expectedSchema() …` and `function validateSchema(…) …` with:

```ts
const canonicalSchemas = new Map<number, readonly unknown[]>()

/** The normalized schema of one on-disk version; schemas 1 and 2 share their tables. */
function expectedSchema(version: number): readonly unknown[] {
  let schema = canonicalSchemas.get(version)
  if (schema === undefined) {
    const reference = new DatabaseSync(':memory:')
    try {
      reference.exec(version === MISSION_STORE_SCHEMA_VERSION ? SCHEMA_SQL : MISSION_TABLES_SQL)
      schema = normalizedSchema(reference)
    } finally {
      reference.close()
    }
    canonicalSchemas.set(version, schema)
  }
  return schema
}

function validateSchema(db: DatabaseSync, path: string, version = MISSION_STORE_SCHEMA_VERSION): void {
  const actual = JSON.stringify(normalizedSchema(db))
  const expected = JSON.stringify(expectedSchema(version))
  if (actual !== expected) {
    throw new MissionStoreFormatError(
      'corrupt_store',
      `Mission database at "${path}" does not contain the required schema`,
    )
  }
}
```

7. In `preflightExistingDatabase`, change `validateSchema(db, path)` to `validateSchema(db, path, version)`.

8. In `migrateIfRequired`, replace everything from `await backup(db, backupPath(path, onDisk))` to the end of the function with:

```ts
  await backup(db, backupPath(path, onDisk))
  if (onDisk !== 1 && onDisk !== 2) {
    throw new MissionStoreFormatError(
      'unsupported_format',
      `Mission database migration from schema ${onDisk} is not available in this build`,
    )
  }
  const applicationId = integerField(db.prepare('PRAGMA application_id').get(), 'application_id')
  if (applicationId !== MISSION_STORE_APPLICATION_ID) {
    throw new MissionStoreFormatError('corrupt_store', `Mission database at "${path}" has a foreign application id`)
  }
  validateSchema(db, path, onDisk)
  beginImmediate(db)
  try {
    const rows = db.prepare(`
      SELECT mission_id, canonical_root, revision, status, snapshot_json
      FROM missions
      ORDER BY mission_id
    `).all() as unknown as MissionRow[]
    const update = db.prepare('UPDATE missions SET snapshot_json = ? WHERE mission_id = ?')
    const snapshots = rows.map((row) => {
      const decoded = decodeSnapshot(row, path)
      if (onDisk !== 1) return decoded
      const legacy = decoded as MissionSnapshot & { readonly writeLease?: unknown }
      if (legacy.writeLease !== undefined || typeof legacy.updatedAt !== 'string') {
        throw new MissionStoreFormatError(
          'corrupt_store',
          `Mission '${legacy.missionId}' cannot be migrated from schema 1`,
        )
      }
      const migrated = {
        ...legacy,
        writeLease: {
          fencingToken: 0,
          releasedAt: legacy.updatedAt,
        },
      } satisfies MissionSnapshot
      update.run(JSON.stringify(migrated), legacy.missionId)
      return migrated
    })
    let consumptions: readonly DecisionMessageConsumption[]
    try {
      consumptions = decisionMessageConsumptions(snapshots)
    } catch (error) {
      throw new MissionStoreFormatError(
        'corrupt_store',
        `Mission database at "${path}" has conflicting Decision Message consumptions`,
        { cause: error },
      )
    }
    db.exec(DECISION_MESSAGES_SQL)
    const insert = db.prepare(INSERT_DECISION_MESSAGE_SQL)
    for (const consumption of consumptions) insertDecisionMessage(insert, consumption)
    db.exec(`PRAGMA user_version = ${MISSION_STORE_SCHEMA_VERSION}`)
    db.exec('COMMIT')
  } catch (error) {
    rollbackQuietly(db)
    throw error
  }
}
```

9. In `SqliteMissionStore.update`, change the callback parameter type to `(current: MissionSnapshot) => MissionSnapshot | MissionChange`. Replace the section from `const next = update(current)` through the `if (result.changes !== 1)` line with:

```ts
      const { snapshot: next, consumes } = resolveMissionChange(missionId, expectedRevision, update(current))
      if (next.missionId !== current.missionId || next.revision !== current.revision + 1) {
        throw new Error('Mission update must preserve identity and increment revision exactly once')
      }
      if (consumes !== undefined) {
        const consumed = this.db.prepare('SELECT 1 AS consumed FROM decision_messages WHERE message_id = ?')
          .get(consumes.messageId)
        if (consumed !== undefined) {
          this.db.exec('COMMIT')
          return { kind: 'decision_message_consumed', snapshot: current }
        }
        insertDecisionMessage(this.db.prepare(INSERT_DECISION_MESSAGE_SQL), consumes)
      }
      const result = this.db.prepare(`
        UPDATE missions
        SET canonical_root = ?, revision = ?, status = ?, snapshot_json = ?, updated_at = ?
        WHERE mission_id = ? AND revision = ?
      `).run(
        next.repository.canonicalRoot,
        next.revision,
        next.status,
        JSON.stringify(next),
        next.updatedAt,
        missionId,
        expectedRevision,
      )
      if (result.changes !== 1) throw new Error('Mission compare-and-swap lost its write reservation')
```

10. In `inspectSqliteMissionStore`, after the `rows` query, add:

```ts
    const decisionMessages = db.prepare(`
      SELECT message_id, mission_id, session_id, message_digest, frontier_digest, mission_revision, consumed_at
      FROM decision_messages
      ORDER BY consumed_at, message_id
    `).all() as unknown as DecisionMessageRow[]
```

Then add this property to the returned object, after `snapshots`:

```ts
      decisionMessages: decisionMessages.map(decodeDecisionMessage),
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `pnpm vitest run tests/decision-message-consumption.spec.ts tests/sqlite-mission-store.spec.ts tests/adr-0042-read-only-safe-mode.spec.ts && pnpm typecheck`
Expected: PASS, and typecheck exits 0. `tests/doctor.spec.ts` still expects `schemaVersion: 2`; Task 4 updates it.

- [ ] **Step 6: Run the full suite and lint**

Run: `pnpm lint && pnpm test`
Expected: lint exits 0. The only failure is `tests/doctor.spec.ts > validates a current store without changing bytes or directory entries`, which expects `schemaVersion: 2`. Every other file passes. Task 4 fixes that test.

- [ ] **Step 7: Commit**

```bash
git add src/adapters/sqlite-mission-store.ts tests/decision-message-consumption.spec.ts tests/sqlite-mission-store.spec.ts
git commit -m "feat(store): record Decision Message consumption in SQLite schema 3 (ADR 0098)" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: Doctor consistency check

**Files:**
- Modify: `src/doctor.ts`
- Modify: `tests/doctor.spec.ts`
- Modify: `README.md` (doctor description in Chinese at line 131 and English at line 278)

**Interfaces:**
- Consumes: `ledgerDecisionMessageConsumptions()` and `sameDecisionMessageConsumption()` from Task 1; `SqliteMissionStoreInspection.decisionMessages` from Task 3.
- Produces:
  - `ControlPlaneDoctorReport.decisionMessages: { consumed: number }`
  - `DoctorIssue.messageId?: string`
  - The issue codes `decision_message_consumption_missing`, `decision_message_consumption_mismatch` and `orphan_decision_message_consumption`

- [ ] **Step 1: Write the failing doctor tests**

In `tests/doctor.spec.ts`, add `import { DatabaseSync } from 'node:sqlite'` after the `node:os` import. Extend the kernel import with `type MissionId`, and add:

```ts
import {
  DECIDED_AT,
  decideAll,
  designPolicy,
  startBlockedOnDecision,
} from './fixtures/design-decision.ts'
```

In the existing test `validates a current store without changing bytes or directory entries`, change the expected `database` and add the new report section:

```ts
      database: { exists: true, schemaVersion: 3, quickCheck: 'ok' },
      decisionMessages: { consumed: 0 },
```

Inside `describe('read-only control-plane doctor', …)`, before its closing `})`, add:

```ts
  async function decidedHome(): Promise<{ readonly home: string; readonly path: string; readonly missionId: MissionId }> {
    const home = await temporaryHome()
    const path = join(home, 'control-plane', 'control-plane.sqlite')
    const store = await openSqliteMissionStore({ path })
    const kernel = createControlPlaneKernel({
      store,
      nextMissionId: () => 'mission-doctor-decided',
      now: () => DECIDED_AT,
      resolveEffectivePolicy: () => designPolicy,
    })
    const evidenceStore = createFilesystemEvidenceStore({
      root: join(home, 'control-plane', 'missions'),
      nextRecordId: () => 'doctor-design-round',
      now: () => DECIDED_AT,
    })
    const missionId = await startBlockedOnDecision(kernel, repository, {
      idempotencyKey: 'doctor-decided-start',
      designEvidence: id => evidenceStore.publish({
        missionId: id,
        attempt: 1,
        kind: 'design-round',
        schemaVersion: 1,
        payload: { schemaVersion: 1, fixture: 'doctor-design-round' },
      }),
    })
    await decideAll(kernel, repository, missionId, 'message-doctor')
    await store.close()
    return { home, path, missionId }
  }

  it('accepts consumption records that match every Design Ledger', async () => {
    const { home } = await decidedHome()
    await expect(inspectControlPlane({ dshHome: home })).resolves.toMatchObject({
      ok: true,
      decisionMessages: { consumed: 1 },
      evidence: { indexed: 1, valid: 1, missing: 0, corrupt: 0 },
      issues: [],
    })
  })

  it.each([
    ['missing', 'DELETE FROM decision_messages', 'decision_message_consumption_missing'],
    [
      'mismatched',
      `UPDATE decision_messages SET frontier_digest = 'sha256:${'0'.repeat(64)}'`,
      'decision_message_consumption_mismatch',
    ],
    [
      'orphan',
      `INSERT INTO decision_messages VALUES ('message-orphan', 'mission-doctor-decided', 'session-root',
        'sha256:${'9'.repeat(64)}', 'sha256:${'8'.repeat(64)}', 1, '${DECIDED_AT}')`,
      'orphan_decision_message_consumption',
    ],
  ])('reports a %s consumption record without repairing it', async (_case, tamperSql, code) => {
    const { home, path, missionId } = await decidedHome()
    const tamper = new DatabaseSync(path)
    tamper.exec(tamperSql)
    tamper.close()
    const before = await readFile(path)

    const report = await inspectControlPlane({ dshHome: home })

    expect(report).toMatchObject({ ok: false, issues: [expect.objectContaining({ code, missionId })] })
    expect(digest(await readFile(path))).toBe(digest(before))
  })

  it('reports a schema 2 store as requiring migration without migrating it', async () => {
    const { home, path } = await decidedHome()
    const downgrade = new DatabaseSync(path)
    downgrade.exec('DROP TABLE decision_messages')
    downgrade.exec('PRAGMA user_version = 2')
    downgrade.close()
    const before = await readFile(path)
    const entries = (await readdir(join(home, 'control-plane'))).sort()

    await expect(inspectControlPlane({ dshHome: home })).resolves.toMatchObject({
      ok: false,
      issues: [{ code: 'unsupported_database_format' }],
    })
    expect(digest(await readFile(path))).toBe(digest(before))
    expect((await readdir(join(home, 'control-plane'))).sort()).toEqual(entries)
  })
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm vitest run tests/doctor.spec.ts`
Expected: FAIL. The report has no `decisionMessages`, and the tampered stores still report `ok: true`.

- [ ] **Step 3: Implement the doctor check**

In `src/doctor.ts`:

1. Replace `import type { MissionSnapshot } from './kernel/types.js'` with:

```ts
import {
  ledgerDecisionMessageConsumptions,
  sameDecisionMessageConsumption,
} from './kernel/design-ledger.js'
import type { DecisionMessageConsumption, MissionSnapshot } from './kernel/types.js'
```

2. Add `readonly messageId?: string` as the last field of `DoctorIssue`.

3. Add this field to `ControlPlaneDoctorReport` after `evidence`:

```ts
  readonly decisionMessages: {
    readonly consumed: number
  }
```

4. Add `decisionMessages: { consumed: 0 },` after the `evidence: { … }` line in each of the three early `return { ok: false, … }` objects inside `inspectControlPlane`.

5. Add this function above `inspectControlPlane`:

```ts
/** Compare consumption records with every Design Ledger in both directions (ADR 0098). */
function decisionMessageIssues(
  snapshots: readonly MissionSnapshot[],
  recorded: readonly DecisionMessageConsumption[],
): DoctorIssue[] {
  const issues: DoctorIssue[] = []
  const expected = new Map<string, DecisionMessageConsumption>()
  for (const snapshot of snapshots) {
    let derived: readonly DecisionMessageConsumption[]
    try {
      derived = ledgerDecisionMessageConsumptions(snapshot)
    } catch {
      issues.push({
        code: 'decision_message_consumption_mismatch',
        detail: 'Resolutions of one Decision Message disagree within the Mission Ledger.',
        missionId: snapshot.missionId,
      })
      continue
    }
    for (const consumption of derived) {
      if (expected.has(consumption.messageId)) {
        issues.push({
          code: 'decision_message_consumption_mismatch',
          detail: 'One Decision Message resolves questions in more than one Mission.',
          missionId: consumption.missionId,
          messageId: consumption.messageId,
        })
        continue
      }
      expected.set(consumption.messageId, consumption)
    }
  }
  const byMessage = new Map(recorded.map(record => [record.messageId, record]))
  for (const consumption of expected.values()) {
    const record = byMessage.get(consumption.messageId)
    if (record === undefined) {
      issues.push({
        code: 'decision_message_consumption_missing',
        detail: 'A Decision Resolution has no consumption record.',
        missionId: consumption.missionId,
        messageId: consumption.messageId,
      })
    } else if (!sameDecisionMessageConsumption(record, consumption)) {
      issues.push({
        code: 'decision_message_consumption_mismatch',
        detail: 'A consumption record disagrees with its Mission Ledger.',
        missionId: consumption.missionId,
        messageId: consumption.messageId,
      })
    }
  }
  for (const record of recorded) {
    if (!expected.has(record.messageId)) {
      issues.push({
        code: 'orphan_decision_message_consumption',
        detail: 'No Decision Resolution explains a consumption record.',
        missionId: record.missionId,
        messageId: record.messageId,
      })
    }
  }
  return issues
}
```

6. In `inspectControlPlane`, directly after the `for (const snapshot of inspection.snapshots) { … }` loop ends and before the final `return`, add:

```ts
  issues.push(...decisionMessageIssues(inspection.snapshots, inspection.decisionMessages))
```

7. In the final returned report, add after `evidence: { indexed, valid, missing, corrupt },`:

```ts
    decisionMessages: { consumed: inspection.decisionMessages.length },
```

- [ ] **Step 4: Update the README doctor description**

In `README.md`, replace the Chinese line:

```text
安装包提供不修改状态的 doctor 命令，用于检查 SQLite 身份、Schema、Lease、Evidence 引用和摘要绑定：
```

with:

```text
安装包提供不修改状态的 doctor 命令，用于检查 SQLite 身份、Schema、Lease、Evidence 引用、摘要绑定，以及回答消息的消费记录与每个 Design Ledger 是否一致：
```

Replace the English line:

```text
The doctor checks SQLite identity, schema, leases, Evidence references, and digest bindings without creating, repairing, migrating, clearing, or deleting state. Exit codes are <code>0</code> (pass), <code>1</code> (issue found), and <code>2</code> (invocation failure).
```

with:

```text
The doctor checks SQLite identity, schema, leases, Evidence references, digest bindings, and that Decision Message consumption records match every Design Ledger, without creating, repairing, migrating, clearing, or deleting state. Exit codes are <code>0</code> (pass), <code>1</code> (issue found), and <code>2</code> (invocation failure).
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `pnpm vitest run tests/doctor.spec.ts && pnpm typecheck && pnpm lint && pnpm test`
Expected: PASS. The full suite is green with 42 files.

- [ ] **Step 6: Commit**

```bash
git add src/doctor.ts tests/doctor.spec.ts README.md
git commit -m "feat(doctor): check Decision Message consumption against every Ledger (ADR 0098)" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Documentation and full verification

**Files:**
- Modify: `README.md` (consumption statement in Chinese at line 127 and English at line 270)
- Modify: `CHANGELOG.md` (top of `## [Unreleased]`)
- Modify: `CONTEXT.md` (new term after **Decision Message**)

**Interfaces:**
- Consumes: the behavior delivered by Tasks 1-4.
- Produces: documentation only.

- [ ] **Step 1: Update the README consumption statement**

Replace the Chinese line:

```text
当前消息消费只在同一 Mission 内判重；跨 Mission 单次消费、可验证的已展示问题记录和宿主用户身份解析尚未实现。Session 来源记录不代表已验证的多用户身份。
```

with:

```text
每条回答消息在整个 Mission Store 中只能使用一次：消费记录与回答在同一事务中写入，用于另一个 Mission 时会被拒绝，且不透露那个 Mission（ADR 0098）。可验证的已展示问题记录和宿主用户身份解析尚未实现。Session 来源记录不代表已验证的多用户身份。
```

Replace the English line:

```text
Message consumption currently prevents reuse within one Mission. Atomic cross-Mission consumption, a trusted presentation record, and host Principal resolution remain unimplemented. Session provenance does not establish verified multi-user identity.
```

with:

```text
Each Decision Message can be used once across the whole Mission Store: its consumption commits in the same transaction as the answer, and reuse for another Mission is refused without revealing that Mission (ADR 0098). A trusted presentation record and host Principal resolution remain unimplemented. Session provenance does not establish verified multi-user identity.
```

- [ ] **Step 2: Add the CHANGELOG entries**

In `CHANGELOG.md`, insert directly after the line `## [Unreleased]` and its following blank line:

```markdown
- **Decision Message consumption (ADR 0098):** a Decision Message can be
  consumed once across the whole Mission Store, not only within one Mission.
  `decide` declares the consumption, and the Store writes it in the same
  transaction as the answer. Reuse for another Mission is refused with
  `decision_authority_denied` without revealing that Mission.
- The Mission Store moves to SQLite schema 3. Opening a schema 1 or 2 Store
  backs it up, then backfills one record per answered message. A message
  answered in two Missions counts as corruption: migration rolls back and the
  plugin stays in Safe Mode. The upgrade is one-way; 0.2.2 cannot open a
  schema 3 Store until the backup is restored.
- `dsh-control-plane doctor` compares the consumption records with every
  Design Ledger and reports missing, mismatched, and orphan records.
```

- [ ] **Step 3: Add the glossary term**

In `CONTEXT.md`, directly after the **Decision Message** entry (its `_Avoid_:` line), insert:

```markdown

**Decision Message Consumption**:
The append-only Mission Store record that one Decision Message was used, binding its Mission, Session, message digest, Frontier Digest, and Mission Revision so that the message can never authorize a resolution in another Mission.
_Avoid_: Ledger scan, per-Session cache, idempotency key
```

- [ ] **Step 4: Run the complete Control Plane release gate**

Run: `pnpm release:check`
Expected: exit 0. Lint, typecheck, 42 test files, build, `pack:dry-run`, and `pack:profile-smoke` all pass. Record the final test count.

- [ ] **Step 5: Verify the dual-plugin integration without changing Security Assurance**

Run: `cd "../DSH  Security Assurance" && pnpm test:dual-plugin-e2e`
Expected: exit 0. It reported 4 suites and 36 tests on 2026-10-01. Security Assurance links the freshly built Control Plane `lib/` through its devDependency. If anything fails, stop and report it; do not edit Security Assurance.

- [ ] **Step 6: Check the working tree and commit**

Run: `git status --short` and `git diff --check`
Expected: only `README.md`, `CHANGELOG.md` and `CONTEXT.md` are modified, apart from the pre-existing untracked `graphify-out/memory/*` files and this plan.

```bash
git add README.md CHANGELOG.md CONTEXT.md
git commit -m "docs: record single-use Decision Message consumption (ADR 0098)" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
