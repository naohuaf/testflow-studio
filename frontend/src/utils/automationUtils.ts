import type {
  ApiExecutionCaseResult,
  AutomationHealingEvent,
  AutomationStep,
  FailureCategory,
  FunctionalAutomationStatus,
  FunctionalCase,
} from '../types'

export const AUTOMATION_SAFETY_WARNING =
  'fill 值仅用于测试账号与测试密码，不要填真实个人密码；自动化会按步骤真实操作被测页面，请在测试环境使用'

export const AUTOMATION_GENERATED_REVIEW_HINT = '生成后请审核选择器与账号再运行'

export const AUTOMATION_HEALING_HONEST_NOTE =
  '自愈只修复脚本（选择器/等待/断言形式），不会掩盖真实产品问题'

export type GeneratedStepsSourceKind = 'grounded' | 'ungrounded'

export interface GeneratedStepsBadgeInfo {
  label: string
  detailTitle: string
  badgeClass: string
}

export interface GeneratedStepsSourceInfo {
  kind: GeneratedStepsSourceKind
  label: string
  detailTitle: string
  badgeClass: string
  usedMock: boolean
  mockBadge: GeneratedStepsBadgeInfo | null
  summaryLabel: string
}

export function getGeneratedStepsSourceInfo(params: {
  grounded: boolean
  used_mock: boolean
  snapshot_elements?: number
}): GeneratedStepsSourceInfo {
  const usedMock = Boolean(params.used_mock)
  const mockBadge: GeneratedStepsBadgeInfo | null = usedMock
    ? {
        label: 'Mock 生成',
        detailTitle: '当前在 Mock 模式下生成的自动化步骤（未调用云端模型）',
        badgeClass: 'border-slate-700 bg-slate-800 text-slate-300',
      }
    : null

  if (params.grounded) {
    const elemCount =
      typeof params.snapshot_elements === 'number' && params.snapshot_elements > 0
        ? params.snapshot_elements
        : null
    const label = '已根据页面元素生成'
    return {
      kind: 'grounded',
      label,
      detailTitle: elemCount
        ? `已读取被测页面 ${elemCount} 个交互元素并生成步骤`
        : '已读取被测页面元素并生成步骤',
      badgeClass: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
      usedMock,
      mockBadge,
      summaryLabel: usedMock ? `Mock 生成 · ${label}` : label,
    }
  }

  const label = '未能读取页面，仅按用例文本生成'
  return {
    kind: 'ungrounded',
    label,
    detailTitle: '未能成功抓取被测页面元素，步骤仅依据用例文本推理生成，请重点核对选择器',
    badgeClass: 'border-amber-500/40 bg-amber-500/15 text-amber-200',
    usedMock,
    mockBadge,
    summaryLabel: usedMock ? `Mock 生成 · ${label}` : label,
  }
}

export const AUTOMATION_HEADED_STORAGE_KEY = 'testflow-studio-automation-headed'

export function readStoredAutomationHeaded(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(AUTOMATION_HEADED_STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

export function saveStoredAutomationHeaded(headed: boolean): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(AUTOMATION_HEADED_STORAGE_KEY, headed ? 'true' : 'false')
  } catch {
    // Ignore storage errors (e.g. private mode or quota exceeded)
  }
}

export const SUPPORTED_AUTOMATION_ACTIONS = [
  'goto',
  'click',
  'fill',
  'select',
  'assert_text',
  'assert_visible',
  'assert_url_contains',
  'wait_ms',
] as const

export function getCaseAutomationSteps(steps: AutomationStep[] | null | undefined): AutomationStep[] {
  return Array.isArray(steps) ? steps : []
}

export function normalizeHealingEvents(
  events: unknown,
): AutomationHealingEvent[] {
  if (!Array.isArray(events)) return []
  const out: AutomationHealingEvent[] = []
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue
    const e = ev as Record<string, unknown>
    const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
    const num = (v: unknown) =>
      typeof v === 'number' && !Number.isNaN(v) ? v : undefined
    const evidence =
      typeof e.evidence === 'string'
        ? e.evidence.trim() || undefined
        : e.evidence && typeof e.evidence === 'object' && !Array.isArray(e.evidence)
          ? (e.evidence as Record<string, unknown>)
          : undefined
    out.push({
      step: typeof e.step === 'number' ? e.step : 0,
      kind: str(e.kind) || 'retry',
      old: typeof e.old === 'string' ? e.old : '',
      new: typeof e.new === 'string' ? e.new : '',
      reason: typeof e.reason === 'string' ? e.reason : '',
      phase: str(e.phase) || undefined,
      timing: str(e.timing) || undefined,
      source: str(e.source) || undefined,
      strategy: str(e.strategy) || undefined,
      method: str(e.method) || undefined,
      match_type: str(e.match_type) || undefined,
      matcher: str(e.matcher) || undefined,
      matched_by: str(e.matched_by) || undefined,
      evidence,
      label: str(e.label) || undefined,
      role: str(e.role) || undefined,
      text: str(e.text) || undefined,
      accessible_label: str(e.accessible_label) || undefined,
      accessible_role: str(e.accessible_role) || undefined,
      accessible_text: str(e.accessible_text) || undefined,
      confidence: num(e.confidence),
      score: num(e.score),
      used_llm: typeof e.used_llm === 'boolean' ? e.used_llm : undefined,
    })
  }
  return out
}

export function getCaseHealingEvents(
  events: AutomationHealingEvent[] | null | undefined,
): AutomationHealingEvent[] {
  return normalizeHealingEvents(events)
}

export function getCaseHealedSteps(steps: AutomationStep[] | null | undefined): AutomationStep[] {
  return Array.isArray(steps) ? steps : []
}

export const PRE_REPAIR_RE =
  /pre[-_\s]?(?:run|repair|check|validat|heal|exec|flight)|before[-_\s]?run|static[-_\s]?validat|dry[-_\s]?run|运行前|预修复|静态校验|选择器预检|预检|前置修复/i

export function isPreRepairText(value: string | null | undefined): boolean {
  const raw = (value ?? '').trim()
  if (!raw) return false
  return PRE_REPAIR_RE.test(raw)
}

export function isPreRepairEvent(event: AutomationHealingEvent): boolean {
  return (
    isPreRepairText(event.phase) ||
    isPreRepairText(event.timing) ||
    isPreRepairText(event.source) ||
    isPreRepairText(event.kind) ||
    isPreRepairText(event.reason)
  )
}

export interface HealingEventPhaseChip {
  label: '运行前' | '运行中'
  isPreRun: boolean
}

export function getHealingEventPhaseChip(
  event: AutomationHealingEvent,
): HealingEventPhaseChip | null {
  const phaseTag = (event.phase ?? '').trim()
  const timingTag = (event.timing ?? '').trim()
  const sourceTag = (event.source ?? '').trim()
  const hasExplicitPhase = Boolean(phaseTag || timingTag || sourceTag)

  if (
    isPreRepairText(phaseTag) ||
    isPreRepairText(timingTag) ||
    isPreRepairText(sourceTag)
  ) {
    return { label: '运行前', isPreRun: true }
  }
  if (hasExplicitPhase) {
    return { label: '运行中', isPreRun: false }
  }
  return null
}

export interface HealingEventsSummary {
  total: number
  preRepairCount: number
  runtimeCount: number
  label: string
  title: string
}

export function summarizeHealingEvents(
  events: AutomationHealingEvent[] | null | undefined,
): HealingEventsSummary {
  const list = normalizeHealingEvents(events)
  let preRepairCount = 0
  let runtimeCount = 0
  for (const ev of list) {
    if (isPreRepairEvent(ev)) {
      preRepairCount += 1
    } else {
      runtimeCount += 1
    }
  }
  const total = list.length
  if (total === 0) {
    return { total: 0, preRepairCount: 0, runtimeCount: 0, label: '', title: '' }
  }
  if (preRepairCount > 0 && runtimeCount > 0) {
    return {
      total,
      preRepairCount,
      runtimeCount,
      label: `运行前修复 ${preRepairCount} 处 · 运行中自愈 ${runtimeCount} 处`,
      title: '本次执行包含运行前静态修复与运行中脚本自愈',
    }
  }
  if (preRepairCount > 0) {
    return {
      total,
      preRepairCount,
      runtimeCount,
      label: `运行前修复 ${preRepairCount} 处`,
      title: '本次执行前对脚本进行了静态校验与修复',
    }
  }
  return {
    total,
    preRepairCount,
    runtimeCount,
    label: `已自愈 ${runtimeCount} 处`,
    title: '本次自动化执行中自动修复了脚本偏差',
  }
}

export function getApiCaseHealingEvents(
  result: Pick<ApiExecutionCaseResult, 'healing_events' | 'repair_events'> | null | undefined,
): AutomationHealingEvent[] {
  if (!result) return []
  const healing = normalizeHealingEvents(result.healing_events)
  const repair = normalizeHealingEvents(result.repair_events)
  if (healing.length === 0) return repair
  if (repair.length === 0) return healing

  const seen = new Set<string>()
  const merged: AutomationHealingEvent[] = []
  for (const ev of [...repair, ...healing]) {
    const key = [
      ev.step ?? '',
      (ev.kind ?? '').trim(),
      (ev.phase ?? '').trim(),
      (ev.timing ?? '').trim(),
      (ev.source ?? '').trim(),
      (ev.old ?? '').trim(),
      (ev.new ?? '').trim(),
      (ev.reason ?? '').trim(),
    ].join('\0')
    if (!seen.has(key)) {
      seen.add(key)
      merged.push(ev)
    }
  }
  return merged
}

export const SEMANTIC_RENAME_HEAL_RE =
  /semantic|rename|synonym|alias|语义|重命名|同义/i

export const EXPLICIT_ABSENT_SELECTOR_HEAL_RE =
  /absent[-_\s]?selector|missing[-_\s]?selector|no[-_\s]?selector|empty[-_\s]?selector|缺失选择器|无选择器|空选择器/i

export const LABEL_EVIDENCE_HEAL_RE =
  /label[-_\s]?(?:heal|evidence|match|fallback)|role[-_\s]?label|accessible[-_\s]?(?:label|name|role)|标签证据|无障碍标签|角色标签/i

export const ABSENT_SELECTOR_HEAL_RE = EXPLICIT_ABSENT_SELECTOR_HEAL_RE

export const LLM_FALLBACK_HEAL_RE =
  /\bllm\b|llm[-_\s]?(?:fallback|heal|repair|match|selector)|模型兜底|大模型/i

export const NON_LLM_HEAL_RE =
  /\b(?:no|non|without)[-_\s]?llm\b|未使用\s*llm|非\s*llm|仅规则/i

function healingEventTagText(event: AutomationHealingEvent): string {
  return [
    event.kind,
    event.strategy,
    event.method,
    event.match_type,
    event.matcher,
    event.matched_by,
    event.source,
    event.reason,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' ')
}

export function isSemanticRenameHealingEvent(event: AutomationHealingEvent): boolean {
  return SEMANTIC_RENAME_HEAL_RE.test(healingEventTagText(event))
}

export function isAbsentSelectorHealingEvent(event: AutomationHealingEvent): boolean {
  const oldTrim = (event.old ?? '').trim()
  if (oldTrim) return false
  const newTrim = (event.new ?? '').trim()
  const combined = healingEventTagText(event)
  if (EXPLICIT_ABSENT_SELECTOR_HEAL_RE.test(combined)) return true
  if (LABEL_EVIDENCE_HEAL_RE.test(combined) && Boolean(newTrim)) return true
  const kindLower = (event.kind ?? '').trim().toLowerCase()
  const isSelectorLike = /selector|locator|element|label|role|选择器/.test(kindLower)
  return isSelectorLike && Boolean(newTrim)
}

export function isLlmFallbackHealingEvent(event: AutomationHealingEvent): boolean {
  if (event.used_llm === false) return false
  if (event.used_llm === true) return true
  const strategyText = [
    event.strategy,
    event.method,
    event.match_type,
    event.matcher,
    event.matched_by,
    event.source,
    event.kind,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' ')
  if (!strategyText || NON_LLM_HEAL_RE.test(strategyText)) return false
  return LLM_FALLBACK_HEAL_RE.test(strategyText)
}

export interface HealingEventEvidence {
  label: string
  role: string
  text: string
  detail: string
}

export function extractHealingEventEvidence(
  event: AutomationHealingEvent,
): HealingEventEvidence | null {
  const evObj =
    event.evidence && typeof event.evidence === 'object' && !Array.isArray(event.evidence)
      ? event.evidence
      : null
  const pickStr = (...vals: unknown[]): string => {
    for (const v of vals) {
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
    return ''
  }

  const label = pickStr(
    event.accessible_label,
    event.label,
    evObj?.accessible_label,
    evObj?.aria_label,
    evObj?.label,
    evObj?.accessible_name,
  )
  const role = pickStr(
    event.accessible_role,
    event.role,
    evObj?.accessible_role,
    evObj?.aria_role,
    evObj?.role,
  )
  const rawText = pickStr(
    event.accessible_text,
    event.text,
    evObj?.accessible_text,
    evObj?.element_text,
    evObj?.text,
  )
  const text = rawText && rawText !== label ? rawText : ''
  const detail =
    typeof event.evidence === 'string'
      ? event.evidence.trim()
      : pickStr(evObj?.detail, evObj?.summary, evObj?.reason, evObj?.matched_by)

  if (!label && !role && !text && !detail) return null
  return { label, role, text, detail }
}

export function formatHealingConfidence(event: AutomationHealingEvent): string | null {
  for (const candidate of [event.confidence, event.score]) {
    if (typeof candidate !== 'number' || Number.isNaN(candidate) || candidate <= 0) {
      continue
    }
    if (candidate <= 1) return `${Math.round(candidate * 100)}%`
    if (candidate <= 100) return `${Math.round(candidate)}%`
  }
  return null
}

export function formatHealingEventKindZh(
  kind: string | null | undefined,
  event?: Pick<AutomationHealingEvent, 'old'>,
): string {
  const raw = (kind ?? '').trim()
  if (!raw) return '重试'
  if (isPreRepairText(raw)) {
    return '运行前修复'
  }
  const oldNonEmpty = typeof event?.old === 'string' && event.old.trim().length > 0
  if (
    raw === '选择器修复' ||
    raw === '语义选择器自愈' ||
    raw === '等待重试' ||
    raw === '断言修复' ||
    raw === '重试'
  ) {
    return raw
  }
  if (raw === '缺失选择器自愈') {
    return oldNonEmpty ? '选择器修复' : raw
  }
  const lower = raw.toLowerCase()
  if (SEMANTIC_RENAME_HEAL_RE.test(lower)) {
    return '语义选择器自愈'
  }
  if (!oldNonEmpty && EXPLICIT_ABSENT_SELECTOR_HEAL_RE.test(lower)) {
    return '缺失选择器自愈'
  }
  if (/selector|locator|element|label|role|选择器|元素定位/.test(lower)) {
    return '选择器修复'
  }
  if (/oracle|assert|断言|预期/.test(lower)) {
    return '断言修复'
  }
  if (/wait|timeout|等待|超时/.test(lower)) {
    return '等待重试'
  }
  if (/retry|重试/.test(lower)) {
    return '重试'
  }
  return raw
}

export interface StepAccessibleMeta {
  role: string
  label: string
  text: string
  placeholder: string
}

const ACCESSIBLE_ROLE_ZH: Record<string, string> = {
  button: '按钮',
  textbox: '输入框',
  searchbox: '搜索框',
  link: '链接',
  combobox: '下拉框',
  listbox: '列表框',
  checkbox: '复选框',
  radio: '单选框',
  switch: '开关',
  tab: '标签页',
  menuitem: '菜单项',
  alert: '提示',
  dialog: '弹窗',
  heading: '标题',
}

export function formatAccessibleRoleZh(role: string): string {
  const trimmed = role.trim()
  if (!trimmed) return ''
  const zh = ACCESSIBLE_ROLE_ZH[trimmed.toLowerCase()]
  return zh ? `${zh} (${trimmed})` : trimmed
}

export function extractStepAccessibleMeta(
  step: AutomationStep | null | undefined,
): StepAccessibleMeta | null {
  if (!step || typeof step !== 'object') return null
  const containers = [step.meta, step.metadata, step.target_meta, step.element].filter(
    (c): c is Record<string, unknown> =>
      Boolean(c) && typeof c === 'object' && !Array.isArray(c),
  )

  const pickFromStepAndMeta = (keys: string[]): string => {
    const rec = step as unknown as Record<string, unknown>
    for (const k of keys) {
      const v = rec[k]
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
    for (const box of containers) {
      for (const k of keys) {
        const v = box[k]
        if (typeof v === 'string' && v.trim()) return v.trim()
      }
    }
    return ''
  }

  const role = pickFromStepAndMeta([
    'accessible_role',
    'aria_role',
    'element_role',
    'target_role',
    'role',
  ])
  const label = pickFromStepAndMeta([
    'accessible_label',
    'aria_label',
    'element_label',
    'target_label',
    'accessible_name',
    'label',
  ])

  const isAssertionTextAction =
    step.action === 'assert_text' || step.action === 'assert_url_contains'
  const rawText = pickFromStepAndMeta(
    isAssertionTextAction
      ? ['accessible_text', 'element_text', 'target_text', 'control_text']
      : ['accessible_text', 'element_text', 'target_text', 'control_text', 'text'],
  )
  const text = rawText && rawText !== label ? rawText : ''

  const rawPlaceholder = pickFromStepAndMeta(['placeholder'])
  const placeholder =
    rawPlaceholder && rawPlaceholder !== label && rawPlaceholder !== text
      ? rawPlaceholder
      : ''

  if (!role && !label && !text && !placeholder) return null
  return { role, label, text, placeholder }
}

export const FAILURE_CATEGORIES: readonly FailureCategory[] = [
  '数据问题',
  '产品问题',
  '脚本问题',
  '环境问题',
  '未知问题',
]

export function getFailureCategoryBadgeClass(category: string | null | undefined): string {
  const normalized = (category ?? '').trim()
  switch (normalized) {
    case '数据问题':
      return 'border-amber-500/40 bg-amber-500/15 text-amber-200'
    case '产品问题':
      return 'border-rose-500/40 bg-rose-500/20 text-rose-200'
    case '脚本问题':
      return 'border-indigo-500/40 bg-indigo-500/15 text-indigo-200'
    case '环境问题':
      return 'border-sky-500/40 bg-sky-500/15 text-sky-200'
    case '未知问题':
    default:
      return 'border-slate-700 bg-slate-800 text-slate-300'
  }
}

export interface ResolvedFailureTaxonomy {
  category: string
  diagnosis: string
  secondaryDiagnosis: string
  suggestion: string
  failureKind: string
  hasAny: boolean
}

function firstNonEmptyString(...values: Array<string | null | undefined>): string {
  for (const val of values) {
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed) return trimmed
    }
  }
  return ''
}

export function resolveFunctionalFailureTaxonomy(
  tc: Pick<
    FunctionalCase,
    | 'failure_category'
    | 'automation_failure_category'
    | 'failure_diagnosis'
    | 'automation_diagnosis'
    | 'failure_suggestion'
    | 'automation_failure_suggestion'
    | 'automation_failure_kind'
  >,
): ResolvedFailureTaxonomy {
  const category = firstNonEmptyString(tc.failure_category, tc.automation_failure_category)
  const primaryDiag = firstNonEmptyString(tc.failure_diagnosis)
  const legacyDiag = firstNonEmptyString(tc.automation_diagnosis)
  const diagnosis = primaryDiag || legacyDiag
  const secondaryDiagnosis =
    primaryDiag && legacyDiag && primaryDiag !== legacyDiag ? legacyDiag : ''
  const suggestion = firstNonEmptyString(
    tc.failure_suggestion,
    tc.automation_failure_suggestion,
  )
  const failureKind = firstNonEmptyString(tc.automation_failure_kind)

  return {
    category,
    diagnosis,
    secondaryDiagnosis,
    suggestion,
    failureKind,
    hasAny: Boolean(category || diagnosis || suggestion),
  }
}

export function resolveApiFailureTaxonomy(
  result: Pick<
    ApiExecutionCaseResult,
    'failure_category' | 'failure_diagnosis' | 'failure_suggestion'
  >,
): ResolvedFailureTaxonomy {
  const category = firstNonEmptyString(result.failure_category)
  const diagnosis = firstNonEmptyString(result.failure_diagnosis)
  const suggestion = firstNonEmptyString(result.failure_suggestion)

  return {
    category,
    diagnosis,
    secondaryDiagnosis: '',
    suggestion,
    failureKind: '',
    hasAny: Boolean(category || diagnosis || suggestion),
  }
}

export function getFailureKindBadgeClass(kind: string | null | undefined): string {
  const normalized = (kind ?? '').trim()
  switch (normalized) {
    case '元素定位':
      return 'border-indigo-500/40 bg-indigo-500/15 text-indigo-200'
    case '超时':
      return 'border-amber-500/40 bg-amber-500/15 text-amber-200'
    case '断言不符':
      return 'border-rose-500/40 bg-rose-500/20 text-rose-200'
    case '导航':
    case '网络':
      return 'border-sky-500/40 bg-sky-500/15 text-sky-200'
    default:
      return 'border-slate-700 bg-slate-800 text-slate-300'
  }
}

export function getCaseAutomationStatus(
  status: FunctionalAutomationStatus | string | null | undefined,
): FunctionalAutomationStatus {
  if (status === '通过' || status === '失败' || status === '未运行') {
    return status
  }
  return '未运行'
}

export const PASSWORD_SELECTOR_RE = /password|pwd|密码/i

export const PASSWORD_PLACEHOLDER = '{{password}}'

export function isPasswordLikeSelector(selector: string | null | undefined): boolean {
  return typeof selector === 'string' && PASSWORD_SELECTOR_RE.test(selector)
}

export function isPasswordPlaceholderExact(value: string | null | undefined): boolean {
  return value === PASSWORD_PLACEHOLDER
}

export function formatAutomationStepZh(step: AutomationStep): string {
  const action = step?.action
  switch (action) {
    case 'goto': {
      const target = step.path?.trim() || step.url?.trim() || '被测页面'
      return `打开页面 ${target}`
    }
    case 'fill': {
      const sel = step.selector?.trim() || '目标输入框'
      const rawVal = step.value ?? ''
      return `填写 ${sel} = ${rawVal}`
    }
    case 'click': {
      const sel = step.selector?.trim() || '目标元素'
      return `点击 ${sel}`
    }
    case 'select': {
      const sel = step.selector?.trim() || '目标下拉框'
      const val = step.value ?? ''
      return `选择 ${sel} = ${val}`
    }
    case 'assert_text': {
      const txt = step.text ?? ''
      if (step.selector?.trim()) {
        return `断言 ${step.selector.trim()} 包含文本「${txt}」`
      }
      return `断言文本「${txt}」`
    }
    case 'assert_visible': {
      const sel = step.selector?.trim() || '目标元素'
      return `断言可见 ${sel}`
    }
    case 'assert_url_contains': {
      const fragment = step.text || step.value || step.path || step.url || ''
      return `断言地址包含「${fragment}」`
    }
    case 'wait_ms': {
      const ms = typeof step.ms === 'number' && !Number.isNaN(step.ms) ? step.ms : 0
      return `等待 ${ms} ms`
    }
    default:
      return `${String(action || '未知动作')}${step?.selector ? ` ${step.selector}` : ''}`
  }
}

export function formatAutomationStepsAsManualText(steps: AutomationStep[]): string {
  return steps
    .map((step, idx) => `${idx + 1}. ${formatAutomationStepZh(step)}`)
    .join('\n')
}

export function formatAutomationDuration(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || Number.isNaN(ms) || ms < 0) return null
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(2)}s`
}

export function formatAutomationRunAt(iso: string | null | undefined): string | null {
  const raw = (iso ?? '').trim()
  if (!raw) return null
  const d = new Date(raw)
  if (Number.isNaN(d.getTime())) return raw
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

export type ParseAutomationStepsResult =
  | { ok: true; steps: AutomationStep[] }
  | { ok: false; error: string }

export function parseAutomationStepsJson(raw: string): ParseAutomationStepsResult {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, error: '请输入有效的 JSON 步骤数组（清空请填写 []）' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return { ok: false, error: `JSON 解析错误：${detail}` }
  }

  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      error: 'JSON 顶层必须是数组，例如 [{"action": "goto", "path": "/demo/hotel"}]',
    }
  }

  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return {
        ok: false,
        error: `第 ${i + 1} 步必须是 JSON 对象（包含 action 等字段）`,
      }
    }
  }

  return { ok: true, steps: parsed as AutomationStep[] }
}
