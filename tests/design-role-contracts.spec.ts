import { describe, expect, it } from 'vitest'
import {
  ROLE_CONTRACT_SCHEMAS,
  validateContractOutput,
} from '../src/runner/role-contracts.ts'

const decision = {
  subjectKey: 'scope.postinstall',
  category: 'scope',
  question: 'Remove the package.json postinstall script that runs a deleted file?',
  options: [
    { optionId: 'A', label: 'Remove it in this Mission' },
    { optionId: 'B', label: 'Keep it', consequence: 'Every install keeps failing.' },
  ],
  recommendedOptionId: 'A',
  recommendationRationale: 'The script references a file that no longer exists.',
}

describe('Design Protocol Role contracts', () => {
  it('accepts a Planner design pass that is ready or that asks structured User Decisions', () => {
    expect(validateContractOutput('planner-design', {
      schemaVersion: 1,
      outcome: 'design_ready',
      summary: 'The objective leaves no user choice open.',
      decisions: [],
      plannerChoices: [{ subjectKey: 'impl.parser', choice: 'Use Number.parseInt', rationale: 'Matches existing code.' }],
      observations: ['src/cli.ts parses the port with Number()'],
    })).toEqual({
      schemaVersion: 1,
      outcome: 'design_ready',
      summary: 'The objective leaves no user choice open.',
      decisions: [],
      plannerChoices: [{ subjectKey: 'impl.parser', choice: 'Use Number.parseInt', rationale: 'Matches existing code.' }],
      observations: ['src/cli.ts parses the port with Number()'],
    })
    expect(validateContractOutput('planner-design', {
      schemaVersion: 1,
      outcome: 'needs_decision',
      summary: 'Fixing install requires an out-of-scope change.',
      decisions: [decision],
      plannerChoices: [],
      observations: [],
    })).toMatchObject({ outcome: 'needs_decision', decisions: [decision] })
  })

  it('rejects outcomes that disagree with their questions and malformed questions', () => {
    const base = { schemaVersion: 1, summary: 'x', plannerChoices: [], observations: [] }
    expect(() => validateContractOutput('planner-design', { ...base, outcome: 'needs_decision', decisions: [] }))
      .toThrow('needs_decision requires at least one decision')
    expect(() => validateContractOutput('planner-design', { ...base, outcome: 'design_ready', decisions: [decision] }))
      .toThrow('design_ready must not ask decisions')
    expect(() => validateContractOutput('planner-design', {
      ...base,
      outcome: 'needs_decision',
      decisions: [{ ...decision, options: [decision.options[0]] }],
    })).toThrow('between 2 and 6 options')
    expect(() => validateContractOutput('planner-design', {
      ...base,
      outcome: 'needs_decision',
      decisions: [{ ...decision, recommendedOptionId: 'C' }],
    })).toThrow('recommendedOptionId is not an option')
    expect(() => validateContractOutput('planner-design', {
      ...base,
      outcome: 'needs_decision',
      decisions: [{ ...decision, approved: true }],
    })).toThrow("unknown field 'approved'")
    expect(() => validateContractOutput('planner-design', { ...base, outcome: 'design_ready', decisions: [], approval: 'yes' }))
      .toThrow("unknown field 'approval'")
  })

  it('accepts an independent design-completeness review that is complete or finds missing decisions', () => {
    expect(validateContractOutput('design-review', {
      schemaVersion: 1,
      outcome: 'complete',
      summary: 'Every consequential choice is decided.',
      decisions: [],
      findings: [{ code: 'naming', severity: 'non_blocking' }],
    })).toMatchObject({ outcome: 'complete', decisions: [], findings: [{ code: 'naming' }] })
    expect(validateContractOutput('design-review', {
      schemaVersion: 1,
      outcome: 'needs_decision',
      summary: 'The postinstall scope question was never asked.',
      decisions: [decision],
      findings: [],
    })).toMatchObject({ outcome: 'needs_decision', decisions: [decision] })
    expect(() => validateContractOutput('design-review', {
      schemaVersion: 1,
      outcome: 'complete',
      summary: 'x',
      decisions: [decision],
      findings: [],
    })).toThrow('complete must not ask decisions')
  })

  it('lets a v2 Planner ask decisions instead of planning, but never both', () => {
    const plan = {
      schemaVersion: 1,
      outcome: 'planned',
      summary: 'Fix parsePort.',
      steps: [{ id: 'step-1', objective: 'Reject invalid ports', acceptanceSignals: ['tests pass'] }],
      risks: [],
      verificationFocus: ['negative'],
    }
    expect(validateContractOutput('planner-v2', plan)).toEqual(plan)
    expect(validateContractOutput('planner-v2', { ...plan, decisions: [], plannerChoices: [] })).toEqual(plan)
    expect(validateContractOutput('planner-v2', {
      ...plan,
      outcome: 'needs_decision',
      steps: [],
      decisions: [decision],
    })).toEqual({
      schemaVersion: 1,
      outcome: 'needs_decision',
      summary: 'Fix parsePort.',
      decisions: [decision],
      plannerChoices: [],
    })
    expect(() => validateContractOutput('planner-v2', { ...plan, decisions: [decision] }))
      .toThrow('only needs_decision may ask decisions')
    expect(() => validateContractOutput('planner', { ...plan, outcome: 'needs_decision', decisions: [decision] }))
      .toThrow()
  })

  it('refuses Design Closure when a complete review still carries a blocking finding', () => {
    expect(() => validateContractOutput('design-review', {
      schemaVersion: 1,
      outcome: 'complete',
      summary: 'Claims completeness despite unresolved scope.',
      decisions: [],
      findings: [{ code: 'scope_unresolved', severity: 'blocking' }],
    })).toThrow('complete must not carry blocking design findings')
  })

  it('publishes strict schemas with no approval field for every design contract', () => {
    for (const contract of ['planner-design', 'design-review', 'planner-v2'] as const) {
      const schema = ROLE_CONTRACT_SCHEMAS[contract] as {
        additionalProperties?: boolean
        properties: Record<string, unknown>
        required: string[]
      }
      expect(schema.additionalProperties).toBe(false)
      expect(Object.keys(schema.properties).some(key => /approv/iu.test(key))).toBe(false)
      expect(schema.required).toEqual(expect.arrayContaining(['schemaVersion', 'outcome', 'summary']))
    }
    expect(ROLE_CONTRACT_SCHEMAS.planner).toBe(ROLE_CONTRACT_SCHEMAS.planner)
  })
})
