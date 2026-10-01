import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { buildWebClient } from '../scripts/build-web-client.mjs'
import { en, zh } from '../src/web-client/locales.ts'
import {
  MISSION_TOOL_CARD_NAMES,
  missionToolCard,
  type CardLabel,
  type ToolCardModel,
} from '../src/web-client/model.ts'

const MISSION_ID = 'mission-4f3a9c21-0b7e-4d2a-9f11-6c2d8e5a7b10'

function running(name: string, args: unknown) {
  return {
    callId: `call-${name}`,
    name,
    argsRaw: typeof args === 'string' ? args : JSON.stringify(args),
    turn: 1,
    step: 1,
    time: 0,
    subCalls: [],
  }
}

function settled(name: string, args: unknown, output: unknown, isError = false) {
  return {
    kind: 'tool-result' as const,
    seq: 1,
    time: 0,
    callId: `call-${name}`,
    call: { name, argsRaw: JSON.stringify(args) },
    callTime: 0,
    content: [{ type: 'text', text: typeof output === 'string' ? output : JSON.stringify(output) }],
    isError,
    subCalls: [],
  }
}

function text(label: CardLabel): string {
  if ('literal' in label) return label.literal
  if ('join' in label) return label.join.map(text).join(label.separator ?? ' · ')
  return zh[label.key].replace(/\{(\w+)\}/gu, (_m, name: string) => {
    const value = label.values?.[name]
    return value === undefined ? `{${name}}` : typeof value === 'object' ? text(value) : String(value)
  })
}

const summaryText = (model: ToolCardModel) => model.summary.map(text).join(' · ')
const chipTexts = (model: ToolCardModel) => model.chips.map(chip => `${text(chip.label)}:${chip.tone}`)
const fieldTexts = (model: ToolCardModel) => model.fields.map(field => [text(field.label), text(field.value)])

function status(overrides: Record<string, unknown> = {}) {
  return {
    missionId: MISSION_ID,
    revision: 7,
    status: 'BLOCKED',
    attempt: 2,
    effectivePolicyDigest: 'sha256:policy',
    repository: { canonicalRoot: 'D:/work/app', branch: 'mission/readme', head: '0123456789abcdef0123' },
    writeLease: { fencingToken: 4, active: false },
    blocked: { code: 'needs_input', resumeStatus: 'IMPLEMENTING', blockedAt: '2026-09-26T00:00:00Z' },
    gate: null,
    assuranceResults: [
      { requirementId: 'security', attempt: 1, outcome: 'indeterminate', assessmentIds: [], reasonCodes: [] },
    ],
    roleRuns: [
      { runId: 'r1', attempt: 1, role: 'planner', state: 'completed', evidenceRecordIds: [] },
      { runId: 'r2', attempt: 2, role: 'developer', state: 'failed', evidenceRecordIds: [] },
    ],
    evidence: [],
    roleRunsTruncated: false,
    evidenceTruncated: false,
    assuranceResultsTruncated: false,
    legalNextActions: ['mission_status', 'mission_resume', 'mission_cancel'],
    ...overrides,
  }
}

describe('Mission tool card view models', () => {
  it('covers every Mission model tool', () => {
    expect([...MISSION_TOOL_CARD_NAMES].sort()).toEqual([
      'mission_cancel',
      'mission_decide',
      'mission_resume',
      'mission_rework',
      'mission_start',
      'mission_status',
    ])
  })

  it('shows the objective while a Mission start is running and its receipt once accepted', () => {
    const args = { objective: 'Add a README section describing the install script' }
    const pending = missionToolCard('mission_start', running('mission_start', args))
    expect(pending.state).toBe('running')
    expect(summaryText(pending)).toBe('Add a README section describing the install script')

    const accepted = missionToolCard('mission_start', settled('mission_start', args, {
      missionId: MISSION_ID, revision: 1, status: 'CREATED', attempt: 1, acceptedAt: '2026-09-26T00:00:00Z',
    }))
    expect(summaryText(accepted)).toBe('Add a README section describing the install script · 已接受 mission-4f3a9c21')
    expect(chipTexts(accepted)).toEqual(['已创建:info'])
  })

  it('explains a blocked Mission with its reason, roles, assurance, and next actions', () => {
    const model = missionToolCard('mission_status', settled('mission_status', { missionId: MISSION_ID }, status()))
    expect(summaryText(model)).toBe('mission/readme · 第 2 次尝试')
    expect(chipTexts(model)).toEqual(['已阻塞:warning', '需要补充信息:warning'])
    expect(fieldTexts(model)).toEqual([
      ['Mission', MISSION_ID],
      ['修订', '7'],
      ['分支', 'mission/readme @ 01234567'],
      ['角色', '规划 · 已完成 / 开发 · 失败'],
      ['保障', 'security · 无法判定'],
      ['可执行操作', '查看状态 · 恢复 · 取消'],
    ])
  })

  it("names the Provider's own assessment behind an assurance result", () => {
    const model = missionToolCard('mission_status', settled('mission_status', { missionId: MISSION_ID }, status({
      status: 'REWORK_REQUIRED',
      blocked: null,
      assuranceResults: [{
        requirementId: 'external-provider:dsh/security-assurance@0.1.0-rc.15',
        attempt: 1,
        outcome: 'failed',
        assessmentIds: [`${MISSION_ID}:assurance:1:1:assessment:1`],
        reasonCodes: ['eligible_submission'],
        externalAssessmentIds: ['asm-c9918fdc-9880-4c9b-b5c4-f07f6f1d430b'],
      }],
    })))
    expect(fieldTexts(model)).toContainEqual([
      '保障',
      'external-provider:dsh/security-assurance@0.1.0-rc.15 · 未满足 · asm-c9918fdc-9880-4c9b-b5c4-f07f6f1d430b',
    ])
  })

  it('reports the review gate without inventing a blocked reason', () => {
    const model = missionToolCard('mission_status', settled('mission_status', { missionId: MISSION_ID }, status({
      status: 'APPROVED',
      blocked: null,
      gate: { kind: 'approved', reasons: [] },
      legalNextActions: ['mission_status'],
    })))
    expect(chipTexts(model)).toEqual(['已通过:success', '门禁通过:success'])
  })

  it('summarizes resume, rework, and cancel receipts', () => {
    for (const name of ['mission_resume', 'mission_rework', 'mission_cancel'] as const) {
      const model = missionToolCard(name, settled(name, { missionId: MISSION_ID, expectedRevision: 7 }, {
        missionId: MISSION_ID, revision: 8, status: name === 'mission_cancel' ? 'CANCELLED' : 'IMPLEMENTING', attempt: 3, acceptedAt: 'x',
      }))
      expect(summaryText(model)).toBe('mission-4f3a9c21 · 修订 8')
    }
    const cancelled = missionToolCard('mission_cancel', settled('mission_cancel', { missionId: MISSION_ID }, {
      missionId: MISSION_ID, revision: 8, status: 'CANCELLED', attempt: 3, acceptedAt: 'x',
    }))
    expect(chipTexts(cancelled)).toEqual(['已取消:neutral'])
  })

  it('surfaces errors and survives truncated or foreign payloads', () => {
    const failed = missionToolCard('mission_status', settled('mission_status', { missionId: MISSION_ID }, 'Mission not found\nstack', true))
    expect(failed.state).toBe('error')
    expect(failed.errorText).toBe('Mission not found')
    expect(failed.chips).toEqual([])

    expect(missionToolCard('mission_start', running('mission_start', '{"objec')).summary).toEqual([])
    const foreign = missionToolCard('mission_status', settled('mission_status', {}, { roleRuns: 'x', legalNextActions: 7 }))
    expect(foreign.fields).toEqual([])
    expect(missionToolCard('mission_status', undefined).state).toBe('running')
  })

  it('lists open design questions with their options, recommendation, and reply syntax', () => {
    const model = missionToolCard('mission_status', settled('mission_status', { missionId: MISSION_ID }, status({
      attempt: 1,
      blocked: { code: 'design_decision_required', resumeStatus: 'ANALYZING', blockedAt: '2026-09-29T00:00:00Z' },
      assuranceResults: [],
      roleRuns: [{ runId: 'r1', attempt: 1, role: 'planner', assignment: 'design', state: 'completed', evidenceRecordIds: [] }],
      legalNextActions: ['mission_status', 'mission_decide', 'mission_cancel'],
      design: {
        closed: false,
        frontier: [{
          decisionId: 'D1',
          kind: 'user_decision',
          category: 'scope',
          question: 'Remove the postinstall script?',
          options: [{ optionId: 'A', label: 'Remove it' }, { optionId: 'B', label: 'Keep it', consequence: 'Installs fail.' }],
          recommendedOptionId: 'A',
          recommendationRationale: 'It runs a deleted file.',
        }],
        replySyntax: 'Reply in chat with D1=A',
        resolved: [{ decisionId: 'D2', question: 'Reject port 0?', optionId: 'B', label: 'Accept 0', acceptedRecommendation: false }],
        resolvedTruncated: false,
      },
    })))

    expect(chipTexts(model)).toEqual(['已阻塞:warning', '等待设计决定:warning'])
    expect(fieldTexts(model)).toEqual([
      ['Mission', MISSION_ID],
      ['修订', '7'],
      ['分支', 'mission/readme @ 01234567'],
      ['角色', '规划 · 设计 · 已完成'],
      ['D1', 'Remove the postinstall script? · A. Remove it · B. Keep it · Installs fail. · 推荐 A · It runs a deleted file.'],
      ['回复方式', '在对话中回复 D1=A，或回复“全部接受”采用全部推荐答案'],
      ['已决定', 'D2=B'],
      ['可执行操作', '查看状态 · 回答设计问题 · 取消'],
    ])
  })

  it('renders all questions and their consequences and recommendation rationales above 32 questions', () => {
    const frontier = Array.from({ length: 33 }, (_, index) => ({
      decisionId: `D${index + 1}`,
      kind: 'user_decision',
      category: 'scope',
      question: `Question ${index + 1}?`,
      options: [
        { optionId: 'A', label: `Keep ${index + 1}`, consequence: `Preserve ${index + 1}.` },
        { optionId: 'B', label: `Change ${index + 1}`, consequence: `Remove ${index + 1}.` },
      ],
      recommendedOptionId: 'A',
      recommendationRationale: `Keep the requested behavior ${index + 1}.`,
    }))
    const model = missionToolCard('mission_status', settled('mission_status', { missionId: MISSION_ID }, status({
      design: { closed: false, frontier, resolved: [], resolvedTruncated: false },
      legalNextActions: ['mission_status', 'mission_decide', 'mission_cancel'],
    })))
    const questions = fieldTexts(model).filter(([name]) => /^D\d+$/u.test(name!))

    expect(questions).toEqual(frontier.map(question => [
      question.decisionId,
      `${question.question} · A. ${question.options[0]!.label} · ${question.options[0]!.consequence}`
      + ` · B. ${question.options[1]!.label} · ${question.options[1]!.consequence}`
      + ` · 推荐 A · ${question.recommendationRationale}`,
    ]))
    expect(fieldTexts(model).find(([name]) => name === '回复方式')?.[1]).toContain('D33=A')
  })

  it('localizes the Design Closure question and every design block reason', () => {
    const closure = missionToolCard('mission_status', settled('mission_status', { missionId: MISSION_ID }, status({
      blocked: { code: 'design_decision_required', resumeStatus: 'ANALYZING', blockedAt: 'x' },
      roleRuns: [],
      assuranceResults: [],
      legalNextActions: ['mission_status', 'mission_decide', 'mission_cancel'],
      design: {
        closed: false,
        frontier: [{
          decisionId: 'D3',
          kind: 'design_closure',
          category: 'governance',
          question: 'Confirm D1, D2 as the binding design of this Mission and continue to planning?',
          options: [{ optionId: 'A', label: 'Confirm' }, { optionId: 'B', label: 'Revisit' }],
          recommendedOptionId: 'A',
          recommendationRationale: 'Complete.',
        }],
        resolved: [],
        resolvedTruncated: false,
      },
    })))
    expect(fieldTexts(closure)).toContainEqual([
      'D3',
      '确认设计收口 · Confirm D1, D2 as the binding design of this Mission and continue to planning?'
      + ' · A. 确认设计并进入规划 · Confirm · B. 重新审视：再做一轮设计 · Revisit · 推荐 A · Complete.',
    ])

    for (const [code, chip] of [
      ['design_budget_exhausted', '设计预算已用尽:danger'],
      ['workspace_changed', '工作区已变化:warning'],
    ]) {
      const model = missionToolCard('mission_status', settled('mission_status', { missionId: MISSION_ID }, status({
        blocked: { code, resumeStatus: 'ANALYZING', blockedAt: 'x' },
      })))
      expect(chipTexts(model)).toContain(chip)
    }
  })

  it('shows the answers a mission_decide call recorded', () => {
    const args = { missionId: MISSION_ID, expectedRevision: 7, resolutions: [{ decisionId: 'D1', optionId: 'A' }, { decisionId: 'D2', optionId: 'B' }] }
    expect(summaryText(missionToolCard('mission_decide', running('mission_decide', args)))).toBe('D1=A D2=B')
    const decided = missionToolCard('mission_decide', settled('mission_decide', args, {
      missionId: MISSION_ID, revision: 8, status: 'ANALYZING', attempt: 1, acceptedAt: 'x',
    }))
    expect(text(decided.title)).toBe('记录设计决定')
    expect(summaryText(decided)).toBe('D1=A D2=B · mission-4f3a9c21 · 修订 8')
    expect(chipTexts(decided)).toEqual(['分析中:info'])
  })

  it('ships identical Chinese and English dictionaries', () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  })
})

describe('Mission web client bundle', () => {
  it('builds a loader factory that registers every Mission card and requires only React', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'dsh-cp-web-client-'))
    const outFile = join(outDir, 'client.js')
    await buildWebClient({ outFile })
    const source = await readFile(outFile, 'utf8')

    const registrations: { id: string; factory: (require: (id: string) => unknown) => Record<string, unknown> }[] = []
    runInNewContext(source, { window: { __ModuleLoader__: { load: (entry: never) => registrations.push(entry) } } })
    expect(registrations.map(entry => entry.id)).toEqual(['dsh-engineering-control-plane'])

    const requested: string[] = []
    const react = { createElement: () => null, useState: <S>(value: S) => [value, () => {}] }
    const exports = registrations[0]!.factory((id) => {
      requested.push(id)
      if (id === 'react') return react
      throw new Error(`unexpected module request ${id}`)
    })
    expect(requested).toEqual(['react'])
    expect(exports['inject']).toEqual(['slots', 'locale'])

    const views: string[] = []
    const locales: string[] = []
    const effects: (() => unknown)[] = []
    ;(exports['apply'] as (ctx: unknown) => void)({
      effect: (execute: () => unknown) => { effects.push(execute) },
      slots: {
        inject: (_name: string, register: () => unknown) => register(),
        register: (options: { name: string; key: string; locale: string }) => {
          views.push(`${options.name}:${options.key}:${options.locale}`)
          return () => {}
        },
      },
      locale: { register: (namespace: string) => { locales.push(namespace); return () => {} } },
    })
    for (const effect of effects) effect()
    expect(views.sort()).toEqual([...MISSION_TOOL_CARD_NAMES].sort().map(
      name => `tool.call.toolview:${name}:dsh-engineering-control-plane.mission-cards`,
    ))
    expect(locales).toEqual(['dsh-engineering-control-plane.mission-cards'])
  })
})
