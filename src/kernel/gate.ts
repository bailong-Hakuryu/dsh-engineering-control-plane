import type { GateDecision, GateInput } from './types.js'

const VERIFICATION_CATEGORIES = ['functional', 'negative', 'regression', 'security'] as const
const PASSING_VERIFICATION_OUTCOMES = new Set(['passed', 'not_applicable'])
const KNOWN_ASSURANCE_OUTCOMES = new Set(['satisfied', 'failed', 'indeterminate'])
const KNOWN_REVIEWER_SEVERITIES = new Set(['blocking', 'non_blocking'])

/**
 * Evaluate normalized, digest-bound facts without performing I/O.
 * Uses strict allowlists so missing, empty, or unrecognized inputs fail closed.
 * @param input - Evidence facts for one Mission Attempt.
 * @returns the deterministic Gate decision.
 */
export function evaluateGate(input: GateInput): GateDecision {
  const indeterminate: GateDecision['reasons'][number][] = []

  if (input.requiredEvidence.length === 0) {
    indeterminate.push({ code: 'evidence_missing', source: 'required_evidence' })
  } else {
    for (const item of input.requiredEvidence) {
      if (item.state !== 'valid') {
        indeterminate.push({ code: `evidence_${String(item.state)}`, source: item.kind })
      }
    }
  }

  if (input.verifications.length === 0) {
    indeterminate.push({ code: 'verification_missing', source: 'verifications' })
  } else {
    const seenCategories = new Set<string>()
    for (const item of input.verifications) {
      if (seenCategories.has(item.category)) {
        indeterminate.push({ code: 'verification_duplicate', source: item.category })
        continue
      }
      seenCategories.add(item.category)
      if (!PASSING_VERIFICATION_OUTCOMES.has(item.outcome) && item.outcome !== 'failed') {
        indeterminate.push({ code: `verification_${String(item.outcome)}`, source: item.category })
      }
    }
    for (const category of VERIFICATION_CATEGORIES) {
      if (!seenCategories.has(category)) {
        indeterminate.push({ code: 'verification_missing', source: category })
      }
    }
  }

  for (const source of input.workspacePolicyViolations) {
    indeterminate.push({ code: 'workspace_policy_violation', source })
  }

  for (const item of input.assuranceResults) {
    if (!KNOWN_ASSURANCE_OUTCOMES.has(item.outcome)) {
      indeterminate.push({ code: 'assurance_invalid', source: item.requirementId })
    } else if (item.outcome === 'indeterminate') {
      indeterminate.push({ code: 'assurance_indeterminate', source: item.requirementId })
    }
  }

  for (const item of input.reviewerFindings) {
    if (!KNOWN_REVIEWER_SEVERITIES.has(item.severity)) {
      indeterminate.push({ code: 'reviewer_finding_invalid', source: item.code })
    }
  }

  if (!Number.isSafeInteger(input.implementationSecretCount) || input.implementationSecretCount < 0) {
    indeterminate.push({ code: 'implementation_secret_count_invalid', source: 'implementation' })
  }

  if (indeterminate.length > 0) return { kind: 'blocked', reasons: indeterminate }

  const verificationFailures = input.verifications
    .filter(item => item.outcome === 'failed')
    .map(item => ({ code: 'verification_failed', source: item.category }))
  const reviewFailures = input.reviewerFindings
    .filter(item => item.severity === 'blocking')
    .map(item => ({ code: 'reviewer_blocking_finding', source: item.code }))
  const implementationFailures = input.implementationSecretCount > 0
    ? [{ code: 'implementation_secret', source: 'implementation' }]
    : []
  const assuranceFailures = input.assuranceResults
    .filter(item => item.outcome === 'failed')
    .map(item => ({ code: 'assurance_failed', source: item.requirementId }))
  const failed = [
    ...verificationFailures,
    ...reviewFailures,
    ...implementationFailures,
    ...assuranceFailures,
  ]
  if (failed.length > 0) return { kind: 'rework_required', reasons: failed }
  return { kind: 'approved', reasons: [] }
}
