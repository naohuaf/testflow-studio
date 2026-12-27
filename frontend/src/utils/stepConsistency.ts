import type { AutomationStep, FunctionalCase } from '../types'
import {
  getCaseAutomationSteps,
  isPasswordLikeSelector,
  isPasswordPlaceholderExact,
} from './automationUtils'

export const STEP_CONSISTENCY_WARNING_TEXT =
  '自动化步骤与用例描述可能不一致，请核对账号/地址'

export type StepConsistencyReason = 'password_mismatch' | 'origin_mismatch'

export interface StepConsistencyResult {
  hasWarning: boolean
  reasons: StepConsistencyReason[]
}

const ASCII_ALNUM_RE = /[A-Za-z0-9]/

function containsExactBoundedValue(haystack: string, needle: string): boolean {
  if (!needle) return true
  let startIndex = 0
  while (startIndex <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, startIndex)
    if (idx === -1) return false
    const beforeChar = idx > 0 ? haystack[idx - 1] : ''
    const afterChar = idx + needle.length < haystack.length ? haystack[idx + needle.length] : ''
    const boundedBefore = !beforeChar || !ASCII_ALNUM_RE.test(beforeChar)
    const boundedAfter = !afterChar || !ASCII_ALNUM_RE.test(afterChar)
    if (boundedBefore && boundedAfter) {
      return true
    }
    startIndex = idx + 1
  }
  return false
}

function parseHttpOrigin(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim()
  if (!trimmed || !/^https?:\/\/[^/\s?#]+/i.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.hostname) return null
    return parsed.origin.toLowerCase()
  } catch {
    return null
  }
}

function resolveGotoOrigin(step: AutomationStep): string | null {
  return parseHttpOrigin(step.url) ?? parseHttpOrigin(step.path)
}

/**
 * Pure frontend heuristic checking whether a case's automation steps may be
 * out of sync with the case description or session target config:
 * 1. A `fill` step with a password-like selector (`password` / `pwd` / `密码`,
 *    case-insensitive) has a non-empty raw value that matches neither the
 *    session's configured `test_password`, nor `{{password}}`, nor appears
 *    verbatim (with non-alphanumeric boundaries) in `precondition + steps + expected`.
 * 2. A `goto` step navigates to an absolute `http(s)` URL (in `url` or `path`)
 *    whose origin differs from `sessionTargetUrl`.
 */
export function checkAutomationStepConsistency(
  testCase: Pick<FunctionalCase, 'precondition' | 'steps' | 'expected' | 'automation_steps'> & {
    test_data?: Record<string, string> | null
  },
  sessionTargetUrl?: string | null,
  sessionTestPassword?: string | null,
): StepConsistencyResult {
  const steps = getCaseAutomationSteps(testCase.automation_steps)
  if (steps.length === 0) {
    return { hasWarning: false, reasons: [] }
  }

  const testDataValues =
    testCase.test_data && typeof testCase.test_data === 'object'
      ? Object.values(testCase.test_data).filter((v): v is string => typeof v === 'string')
      : []
  const caseText = [
    testCase.precondition ?? '',
    ...testDataValues,
    testCase.steps ?? '',
    testCase.expected ?? '',
  ].join('\n')
  const sessionOrigin = parseHttpOrigin(sessionTargetUrl)

  let passwordMismatch = false
  let originMismatch = false

  for (const step of steps) {
    if (!step || typeof step !== 'object') continue

    if (!passwordMismatch && step.action === 'fill') {
      const selector = typeof step.selector === 'string' ? step.selector : ''
      const rawValue = typeof step.value === 'string' ? step.value : ''
      const matchesSessionPassword =
        typeof sessionTestPassword === 'string' &&
        sessionTestPassword.length > 0 &&
        rawValue === sessionTestPassword
      if (
        rawValue.length > 0 &&
        isPasswordLikeSelector(selector) &&
        !matchesSessionPassword &&
        !isPasswordPlaceholderExact(rawValue) &&
        !containsExactBoundedValue(caseText, rawValue)
      ) {
        passwordMismatch = true
      }
    }

    if (!originMismatch && step.action === 'goto' && sessionOrigin) {
      const gotoOrigin = resolveGotoOrigin(step)
      if (gotoOrigin && gotoOrigin !== sessionOrigin) {
        originMismatch = true
      }
    }

    if (passwordMismatch && originMismatch) break
  }

  const reasons: StepConsistencyReason[] = []
  if (passwordMismatch) reasons.push('password_mismatch')
  if (originMismatch) reasons.push('origin_mismatch')

  return {
    hasWarning: reasons.length > 0,
    reasons,
  }
}

export function hasAutomationStepConsistencyWarning(
  testCase: Pick<FunctionalCase, 'precondition' | 'steps' | 'expected' | 'automation_steps'> & {
    test_data?: Record<string, string> | null
  },
  sessionTargetUrl?: string | null,
  sessionTestPassword?: string | null,
): boolean {
  return checkAutomationStepConsistency(testCase, sessionTargetUrl, sessionTestPassword).hasWarning
}
