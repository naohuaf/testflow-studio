import type { AutomationStep, AutomationStepAction } from '../types'

export interface NormalizedOracleItem {
  step: number | null
  /** Explicit kind from payload; empty string when not explicitly specified. */
  kind: string
  expected: string
  target: string
  role: string
  polarity: string
  forbidden: string[]
  description: string
  extraEntries: Array<[string, string]>
  wasString: boolean
}

export interface ParsedCaseOracle {
  hasOracle: boolean
  summary: string
  polarity: string
  items: NormalizedOracleItem[]
}

const WRAPPER_ARRAY_KEYS = [
  'steps',
  'oracle_steps',
  'expectations',
  'items',
  'checks',
  'assertions',
  'oracles',
] as const

const CASE_ORACLE_KEYS = [
  'oracle_steps',
  'expected_oracle',
  'expected_oracles',
  'oracles',
] as const

const STEP_ORACLE_KEYS = ['oracle', 'expected_oracle'] as const

const KNOWN_ITEM_KEYS = new Set([
  'step',
  'step_index',
  'step_no',
  'step_num',
  'index',
  'kind',
  'type',
  'op',
  'assertion',
  'check',
  'action',
  'matcher',
  'text',
  'expected',
  'value',
  'contains',
  'url_contains',
  'url',
  'pattern',
  'message',
  'assertion_text',
  'content',
  'must_contain',
  'keywords',
  'selector',
  'target',
  'element',
  'locator',
  'scope',
  'field',
  'label',
  'accessible_label',
  'role',
  'aria_role',
  'accessible_role',
  'polarity',
  'intent',
  'direction',
  'negative',
  'negated',
  'neg',
  'should_fail',
  'expect_error',
  'must_not_contain',
  'not_contains',
  'forbidden',
  'exclude',
  'description',
  'desc',
  'note',
  'summary',
  'reason',
  'raw_text',
])

const TARGET_ONLY_ASSERT_KIND_RE =
  /^(?:assert_visible|visible|element_visible|exists|not_visible|hidden|absent|not_exists)$/i

const ORACLE_KIND_LABELS: Record<string, string> = {
  assert_text: '文本包含',
  text: '文本包含',
  text_contains: '文本包含',
  contains: '文本包含',
  contains_text: '文本包含',
  message: '提示文本',
  text_equals: '文本精确匹配',
  equals: '精确匹配',
  exact_text: '文本精确匹配',
  not_contains: '不包含文本',
  text_not_contains: '不包含文本',
  absent_text: '不包含文本',
  forbid_text: '禁止文本',
  assert_visible: '元素可见',
  visible: '元素可见',
  element_visible: '元素可见',
  exists: '元素存在',
  not_visible: '元素不可见',
  hidden: '元素隐藏',
  absent: '元素不存在',
  not_exists: '元素不存在',
  assert_url_contains: 'URL 包含',
  url: 'URL 校验',
  url_contains: 'URL 包含',
  route: '路由跳转',
  redirect: '页面跳转',
  navigation: '页面导航',
  url_not_contains: 'URL 不包含',
  stay_on_page: '停留当前页',
  no_redirect: '不跳转页面',
  error: '错误提示',
  error_message: '错误提示',
  validation_error: '校验提示',
  alert: '告警提示',
  value: '字段值',
  field_value: '字段值',
  input_value: '输入值',
  state: '状态校验',
  status: '状态校验',
  count: '数量校验',
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function firstNonEmptyStr(...values: unknown[]): string {
  for (const val of values) {
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed) return trimmed
    }
  }
  return ''
}

function toStringList(value: unknown): string[] {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed ? [trimmed] : []
  }
  if (Array.isArray(value)) {
    const out: string[] = []
    for (const item of value) {
      if (typeof item === 'string' && item.trim()) {
        out.push(item.trim())
      }
    }
    return out
  }
  return []
}

function parseStepNumber(obj: Record<string, unknown>): number | null {
  for (const key of ['step', 'step_index', 'step_no', 'step_num', 'index']) {
    const raw = obj[key]
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) {
      return raw
    }
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
      const n = Number.parseInt(raw.trim(), 10)
      if (n >= 1) return n
    }
  }
  return null
}

function parsePolarity(obj: Record<string, unknown>): string {
  const explicit = firstNonEmptyStr(obj.polarity, obj.intent, obj.direction).toLowerCase()
  if (explicit) {
    if (/^(neg|negative|fail|error|invalid|reject|forbid|异常|负向)/.test(explicit)) {
      return 'negative'
    }
    if (/^(pos|positive|pass|success|valid|allow|正常|正向)/.test(explicit)) {
      return 'positive'
    }
    return explicit
  }
  if (
    obj.negative === true ||
    obj.negated === true ||
    obj.neg === true ||
    obj.should_fail === true ||
    obj.expect_error === true
  ) {
    return 'negative'
  }
  return ''
}

function formatExtraScalar(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && !Number.isNaN(value)) return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) {
    const items = value
      .map((item) => formatExtraScalar(item))
      .filter((s) => s.length > 0)
    return items.join('、')
  }
  if (isRecord(value)) {
    try {
      const json = JSON.stringify(value)
      return json === '{}' ? '' : json
    } catch {
      return ''
    }
  }
  return ''
}

function collectExtraEntries(obj: Record<string, unknown>): Array<[string, string]> {
  const out: Array<[string, string]> = []
  for (const [key, val] of Object.entries(obj)) {
    if (KNOWN_ITEM_KEYS.has(key) || val === null || val === undefined) continue
    const formatted = formatExtraScalar(val)
    if (formatted) {
      out.push([key, formatted])
    }
  }
  return out
}

function normalizeSingleOracleItem(raw: unknown): NormalizedOracleItem | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    return {
      step: null,
      kind: '',
      expected: trimmed,
      target: '',
      role: '',
      polarity: '',
      forbidden: [],
      description: '',
      extraEntries: [],
      wasString: true,
    }
  }

  if (!isRecord(raw)) return null

  const step = parseStepNumber(raw)
  const explicitKind = firstNonEmptyStr(
    raw.kind,
    raw.type,
    raw.op,
    raw.assertion,
    raw.check,
    raw.action,
    raw.matcher,
  )
  const mustContain = toStringList(raw.must_contain)
  const keywords = toStringList(raw.keywords)
  const expectedFromScalars = firstNonEmptyStr(
    raw.text,
    raw.expected,
    raw.value,
    raw.contains,
    raw.url_contains,
    raw.url,
    raw.pattern,
    raw.message,
    raw.assertion_text,
    raw.content,
  )
  const expected =
    expectedFromScalars ||
    (mustContain.length > 0
      ? mustContain.join('；')
      : keywords.length > 0
        ? keywords.join('；')
        : '')

  const target = firstNonEmptyStr(
    raw.selector,
    raw.target,
    raw.element,
    raw.locator,
    raw.scope,
    raw.field,
    raw.label,
    raw.accessible_label,
  )
  const role = firstNonEmptyStr(raw.role, raw.aria_role, raw.accessible_role)
  const polarity = parsePolarity(raw)
  const forbidden = Array.from(
    new Set([
      ...toStringList(raw.must_not_contain),
      ...toStringList(raw.not_contains),
      ...toStringList(raw.forbidden),
      ...toStringList(raw.exclude),
    ]),
  )

  const description = firstNonEmptyStr(
    raw.description,
    raw.desc,
    raw.note,
    raw.summary,
    raw.reason,
    raw.raw_text,
  )

  // Require real assertion content to avoid false oracle display on empty or metadata-only objects
  const hasRealAssertion =
    expected.length > 0 ||
    forbidden.length > 0 ||
    (target.length > 0 && TARGET_ONLY_ASSERT_KIND_RE.test(explicitKind))
  if (!hasRealAssertion) return null

  const inferredKind =
    explicitKind || (firstNonEmptyStr(raw.url, raw.url_contains) ? 'url_contains' : '')

  return {
    step,
    kind: inferredKind,
    expected,
    target,
    role,
    polarity,
    forbidden,
    description: description !== expected ? description : '',
    extraEntries: collectExtraEntries(raw),
    wasString: false,
  }
}

function tryParseJsonString(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed === 'null' || trimmed === 'false' || trimmed === 'true') {
    return null
  }
  if (
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
  ) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return trimmed
    }
  }
  return trimmed
}

function parseOracleValue(rawValue: unknown): ParsedCaseOracle {
  const empty: ParsedCaseOracle = {
    hasOracle: false,
    summary: '',
    polarity: '',
    items: [],
  }

  if (rawValue === null || rawValue === undefined || typeof rawValue === 'boolean') {
    return empty
  }

  const parsed = tryParseJsonString(rawValue)
  if (parsed === null || parsed === undefined || typeof parsed === 'boolean') {
    return empty
  }

  if (typeof parsed === 'string') {
    const item = normalizeSingleOracleItem(parsed)
    return {
      hasOracle: Boolean(item),
      summary: '',
      polarity: '',
      items: item ? [item] : [],
    }
  }

  if (Array.isArray(parsed)) {
    const items = parsed
      .map(normalizeSingleOracleItem)
      .filter((item): item is NormalizedOracleItem => item !== null)
    return {
      hasOracle: items.length > 0,
      summary: '',
      polarity: '',
      items,
    }
  }

  if (isRecord(parsed)) {
    for (const key of WRAPPER_ARRAY_KEYS) {
      if (Array.isArray(parsed[key])) {
        const items = (parsed[key] as unknown[])
          .map(normalizeSingleOracleItem)
          .filter((item): item is NormalizedOracleItem => item !== null)
        if (items.length === 0) return empty
        return {
          hasOracle: true,
          summary: firstNonEmptyStr(parsed.summary, parsed.description, parsed.note),
          polarity: parsePolarity(parsed),
          items,
        }
      }
    }

    const singleItem = normalizeSingleOracleItem(parsed)
    return {
      hasOracle: Boolean(singleItem),
      summary: '',
      polarity: singleItem?.polarity ?? '',
      items: singleItem ? [singleItem] : [],
    }
  }

  return empty
}

/**
 * Tolerant, read-only parser for optional case-level oracle payloads.
 * Checks all supported aliases in priority order without short-circuiting on empty/null fields.
 */
export function parseCaseOracle(source: unknown): ParsedCaseOracle {
  const empty: ParsedCaseOracle = {
    hasOracle: false,
    summary: '',
    polarity: '',
    items: [],
  }
  if (!isRecord(source)) return empty

  for (const key of CASE_ORACLE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue
    const parsed = parseOracleValue(source[key])
    if (parsed.hasOracle) {
      return parsed
    }
  }

  return empty
}

/**
 * Read-only parser for per-step oracle (backend contract: step.oracle = { text: ... }
 * on assert_text / assert_url_contains steps; tolerantly falls back to step.expected_oracle).
 */
export function parseStepOracle(
  step: AutomationStep | null | undefined,
): NormalizedOracleItem[] {
  if (!isRecord(step)) return []
  for (const key of STEP_ORACLE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(step, key)) continue
    const parsed = parseOracleValue(step[key])
    if (parsed.items.length > 0) {
      return parsed.items
    }
  }
  return []
}

export function extractCaseStepOracles(
  steps: AutomationStep[] | null | undefined,
): Array<{ stepNum: number; action: AutomationStepAction; item: NormalizedOracleItem }> {
  if (!Array.isArray(steps) || steps.length === 0) return []
  const out: Array<{
    stepNum: number
    action: AutomationStepAction
    item: NormalizedOracleItem
  }> = []
  steps.forEach((step, idx) => {
    const items = parseStepOracle(step)
    for (const item of items) {
      out.push({ stepNum: idx + 1, action: step.action, item })
    }
  })
  return out
}

export function formatOracleKindZh(kind: string | null | undefined): string {
  const raw = (kind ?? '').trim()
  if (!raw) return '预期校验'
  const lower = raw.toLowerCase().replace(/[\s-]+/g, '_')
  if (ORACLE_KIND_LABELS[lower]) {
    return ORACLE_KIND_LABELS[lower]
  }
  if (/not_contain|forbid|absent_text|不包含|禁止/.test(lower)) return '不包含文本'
  if (/not_vis|hidden|不可见|隐藏/.test(lower)) return '元素不可见'
  if (/url|route|redirect|nav|跳转|地址/.test(lower)) return 'URL 校验'
  if (/error|alert|invalid|错误|异常提示/.test(lower)) return '错误提示'
  if (/visible|exist|可见|存在/.test(lower)) return '元素可见'
  if (/text|contain|message|文本|提示/.test(lower)) return '文本包含'
  if (/state|status|状态/.test(lower)) return '状态校验'
  return raw
}

export function formatOraclePolarityZh(polarity: string | null | undefined): {
  label: string
  tone: 'positive' | 'negative' | 'neutral'
} | null {
  const raw = (polarity ?? '').trim().toLowerCase()
  if (!raw) return null
  if (raw === 'negative' || /neg|fail|error|异常|负向/.test(raw)) {
    return { label: '负向预期', tone: 'negative' }
  }
  if (raw === 'positive' || /pos|pass|success|正常|正向/.test(raw)) {
    return { label: '正向预期', tone: 'positive' }
  }
  return { label: polarity!.trim(), tone: 'neutral' }
}

export function formatStepOracleSummaryZh(
  item: NormalizedOracleItem,
  stepAction?: AutomationStepAction,
): string {
  const parts: string[] = []
  if (item.step !== null) {
    parts.push(`第 ${item.step} 步`)
  }
  if (item.kind) {
    parts.push(formatOracleKindZh(item.kind))
  } else if (stepAction === 'assert_url_contains') {
    parts.push('URL 包含')
  }
  if (item.target) {
    parts.push(item.target)
  }
  if (item.expected) {
    parts.push(`「${item.expected}」`)
  }
  if (item.forbidden.length > 0) {
    parts.push(`禁止「${item.forbidden.join('、')}」`)
  }
  if (item.extraEntries.length > 0) {
    parts.push(item.extraEntries.map(([k, v]) => `${k}=${v}`).join(' · '))
  }
  return parts.join(' ')
}

export function formatStepOracleTooltipZh(
  item: NormalizedOracleItem,
  stepAction?: AutomationStepAction,
): string {
  const summary = formatStepOracleSummaryZh(item, stepAction)
  const details = [summary]
  const pol = formatOraclePolarityZh(item.polarity)
  if (pol) details.push(pol.label)
  if (item.description) details.push(item.description)
  return `步骤级预期（可在「编辑步骤 JSON」中修改）：${details.filter(Boolean).join(' · ')}`
}

export function getOracleSearchText(source: unknown): string {
  if (!isRecord(source)) return ''
  const parts: string[] = []

  if (Array.isArray(source.automation_steps)) {
    const stepOracles = extractCaseStepOracles(source.automation_steps as AutomationStep[])
    for (const entry of stepOracles) {
      const item = entry.item
      if (item.expected) parts.push(item.expected)
      if (item.target) parts.push(item.target)
      if (item.kind) parts.push(item.kind)
      if (item.description) parts.push(item.description)
      if (item.forbidden.length > 0) parts.push(item.forbidden.join(' '))
    }
  }

  const parsed = parseCaseOracle(source)
  if (parsed.hasOracle) {
    if (parsed.summary) parts.push(parsed.summary)
    for (const item of parsed.items) {
      if (item.expected) parts.push(item.expected)
      if (item.target) parts.push(item.target)
      if (item.kind) parts.push(item.kind)
      if (item.description) parts.push(item.description)
      if (item.forbidden.length > 0) parts.push(item.forbidden.join(' '))
    }
  }

  return parts.join(' ').toLowerCase()
}
