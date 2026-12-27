import { Fragment, useMemo, useState } from 'react'
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  FileSpreadsheet,
  Plus,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react'
import type {
  AssertionOp,
  AssertionValueType,
  CaseAssertion,
  CaseExtractRule,
  ExtractSource,
  TestCaseItem,
} from '../types'
import { isCaseMockGenerated } from '../utils/llmDiagnosis'
import { ImportCasesModal } from './ImportCasesModal'

interface ReviewModalProps {
  instruction: string
  targetUrl: string
  initialCases: TestCaseItem[]
  isMockGenerated?: boolean
  onSubmit: (approved: boolean, editedCases: TestCaseItem[], comment: string) => Promise<void>
  onClose: () => void
}

const CATEGORY_OPTIONS = ['functional', 'boundary', 'negative', 'security', 'performance', 'ui']
const METHOD_OPTIONS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
const PRIORITY_OPTIONS = ['P0', 'P1', 'P2', 'P3']
const ASSERTION_OP_OPTIONS: Array<{ value: AssertionOp; label: string }> = [
  { value: 'exists', label: 'exists (存在)' },
  { value: 'type', label: 'type (类型)' },
  { value: 'equals', label: 'equals (严格相等)' },
  { value: 'contains', label: 'contains (包含)' },
]
const ASSERTION_TYPE_OPTIONS: AssertionValueType[] = [
  'string',
  'number',
  'boolean',
  'object',
  'array',
  'null',
]
const EXTRACT_SOURCE_OPTIONS: Array<{ value: ExtractSource; label: string }> = [
  { value: 'json', label: 'json (JSON 响应)' },
  { value: 'header', label: 'header (响应头)' },
]
const EXTRACT_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const EXTRACT_JSON_PATH_RE = /^(?:\$|[^.$\[\]\s]+|\[\d+\])(?:\.[^.$\[\]\s]+|\[\d+\])*$/
const MAX_EXTRACT_RULES = 20

let nextKeySeq = 1
function makeKey(prefix: string): string {
  nextKeySeq += 1
  return `${prefix}_${nextKeySeq}`
}

interface AssertionDraftRow {
  _key: string
  path: string
  op: AssertionOp
  expectedText: string
}

interface ExtractDraftRow {
  _key: string
  var: string
  source: ExtractSource
  path: string
}

interface ReviewCaseRow {
  _key: string
  item: TestCaseItem
  isMock: boolean
  expanded: boolean
  payloadText: string
  headersText: string
  assertionRows: AssertionDraftRow[]
  extractRows: ExtractDraftRow[]
}

interface JsonParseResult<T> {
  ok: boolean
  value: T
  error: string | null
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePayloadJson(text: string): JsonParseResult<unknown | null> {
  const trimmed = text.trim()
  if (!trimmed) {
    return { ok: true, value: null, error: null }
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return { ok: true, value: parsed, error: null }
  } catch (err) {
    return {
      ok: false,
      value: null,
      error: `Payload JSON 解析失败：${(err as Error).message}`,
    }
  }
}

function parseHeadersJson(text: string): JsonParseResult<Record<string, unknown> | null> {
  const trimmed = text.trim()
  if (!trimmed) {
    return { ok: true, value: null, error: null }
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed === null) {
      return { ok: true, value: null, error: null }
    }
    if (!isPlainObject(parsed)) {
      return {
        ok: false,
        value: null,
        error: 'Headers 必须是 JSON 对象（例如 {"Authorization": "Bearer ..."}）或留空',
      }
    }
    return { ok: true, value: parsed, error: null }
  } catch (err) {
    return {
      ok: false,
      value: null,
      error: `Headers JSON 解析失败：${(err as Error).message}`,
    }
  }
}

function formatExpectedForInput(op: AssertionOp, expected: unknown): string {
  if (op === 'exists') return ''
  if (op === 'type') {
    const s = typeof expected === 'string' ? expected : 'string'
    return (ASSERTION_TYPE_OPTIONS as string[]).includes(s) ? s : 'string'
  }
  if (expected === undefined) return ''
  if (typeof expected === 'string') {
    const trimmed = expected.trim()
    const looksLikeJsonLiteral =
      trimmed === 'true' ||
      trimmed === 'false' ||
      trimmed === 'null' ||
      (trimmed !== '' && !Number.isNaN(Number(trimmed))) ||
      trimmed.startsWith('"') ||
      trimmed.startsWith('{') ||
      trimmed.startsWith('[')
    return looksLikeJsonLiteral ? JSON.stringify(expected) : expected
  }
  return JSON.stringify(expected)
}

function parseExpectedInput(op: AssertionOp, text: string): {
  value: unknown
  inferredType: AssertionValueType
  invalid?: boolean
} {
  if (op === 'type') {
    const normalized = (ASSERTION_TYPE_OPTIONS as string[]).includes(text) ? text : 'string'
    return { value: normalized, inferredType: 'string' }
  }
  const trimmed = text.trim()
  if (!trimmed) {
    return { value: text, inferredType: 'string' }
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return { value: parsed, inferredType: detectValueType(parsed) }
  } catch {
    const invalid = ['{', '[', '"'].includes(trimmed[0])
    return { value: text, inferredType: 'string', invalid }
  }
}

function detectValueType(val: unknown): AssertionValueType {
  if (val === null) return 'null'
  if (Array.isArray(val)) return 'array'
  if (typeof val === 'boolean') return 'boolean'
  if (typeof val === 'number') return 'number'
  if (typeof val === 'object') return 'object'
  return 'string'
}

function normalizeOp(raw: unknown): AssertionOp {
  if (raw === 'exists' || raw === 'type' || raw === 'equals' || raw === 'contains') {
    return raw
  }
  return 'equals'
}

function normalizeInitialCase(c: TestCaseItem, idx: number): TestCaseItem {
  const stepsText = Array.isArray(c.steps) ? c.steps.join('\n') : (c.steps ?? '')
  const rawStatus: unknown = c.expected_status
  const parsedStatus =
    rawStatus === undefined || rawStatus === null || rawStatus === '' ? NaN : Number(rawStatus)
  const rawHeaders = isPlainObject(c.headers) ? c.headers : null
  const rawAssertions = Array.isArray(c.assertions)
    ? c.assertions
        .filter((a): a is CaseAssertion => Boolean(a && typeof a === 'object'))
        .map((a) => ({
          path: String(a.path ?? ''),
          op: normalizeOp(a.op),
          ...(normalizeOp(a.op) === 'exists' ? {} : { expected: a.expected }),
        }))
    : []

  const rawExtract: CaseExtractRule[] = Array.isArray(c.extract)
    ? c.extract
        .filter((e): e is CaseExtractRule => Boolean(e && typeof e === 'object'))
        .map((e) => ({
          var: String(e.var ?? ''),
          source: e.source === 'header' ? 'header' : 'json',
          path: String(e.path ?? ''),
        }))
    : []

  return {
    ...c,
    id: c.id || `TC${String(idx + 1).padStart(3, '0')}`,
    title: c.title || '',
    category: c.category || 'functional',
    priority: c.priority || 'P1',
    scenario: typeof c.scenario === 'string' ? c.scenario : '',
    method: (c.method || 'GET').toUpperCase(),
    path: c.path || '/',
    payload: c.payload ?? null,
    headers: rawHeaders,
    assertions: rawAssertions,
    extract: rawExtract,
    expected_status: Number.isFinite(parsedStatus) ? parsedStatus : 200,
    steps: stepsText,
    enabled: c.enabled ?? true,
  }
}

function createReviewRow(c: TestCaseItem, idx: number, batchMock = false): ReviewCaseRow {
  const normalized = normalizeInitialCase(c, idx)
  const payloadText =
    normalized.payload !== null && normalized.payload !== undefined
      ? JSON.stringify(normalized.payload, null, 2)
      : ''
  const headersText =
    normalized.headers !== null && normalized.headers !== undefined && Object.keys(normalized.headers).length > 0
      ? JSON.stringify(normalized.headers, null, 2)
      : ''
  const assertionRows: AssertionDraftRow[] = (normalized.assertions || []).map((a) => ({
    _key: makeKey('asrt'),
    path: a.path,
    op: a.op,
    expectedText: formatExpectedForInput(a.op, a.expected),
  }))
  const extractRows: ExtractDraftRow[] = (normalized.extract || []).map((e) => ({
    _key: makeKey('ext'),
    var: e.var,
    source: e.source,
    path: e.path,
  }))

  return {
    _key: makeKey('case'),
    item: normalized,
    isMock: batchMock || isCaseMockGenerated(c),
    expanded: false,
    payloadText,
    headersText,
    assertionRows,
    extractRows,
  }
}

interface RowValidation {
  payload: JsonParseResult<unknown | null>
  headers: JsonParseResult<Record<string, unknown> | null>
  assertionErrors: string[]
  extractErrors: string[]
  hasError: boolean
  firstError: string | null
}

function getExtractVarError(varName: string, seenVars: Set<string>): string | null {
  if (!varName) return '变量名 var 不能为空'
  if (!EXTRACT_VAR_RE.test(varName)) {
    return `变量名「${varName}」格式非法（仅支持字母/数字/下划线且不能以数字开头）`
  }
  if (varName === 'password') {
    return '变量名不能使用保留名 password（Vault 凭据占位符）'
  }
  if (seenVars.has(varName)) {
    return `变量名「${varName}」在当前用例内重复`
  }
  return null
}

function getExtractPathError(source: ExtractSource, path: string): string | null {
  const trimmed = path.trim()
  if (!trimmed) {
    return 'path 不能为空'
  }
  if (source === 'json' && !EXTRACT_JSON_PATH_RE.test(trimmed)) {
    return `JSON 路径「${trimmed}」格式非法（仅支持点路径与非负下标及 $ 根节点，如 token、data.items[0].id、$）`
  }
  return null
}

function validateRow(row: ReviewCaseRow): RowValidation {
  const payload = parsePayloadJson(row.payloadText)
  const headers = parseHeadersJson(row.headersText)
  const assertionErrors: string[] = []
  row.assertionRows.forEach((a, idx) => {
    if (a.op !== 'exists' && parseExpectedInput(a.op, a.expectedText).invalid) {
      assertionErrors.push(`第 ${idx + 1} 条断言的 expected 不是有效 JSON，字符串请用双引号包裹并转义`)
    }
    if (!a.path.trim()) {
      assertionErrors.push(`第 ${idx + 1} 条断言的 path 不能为空`)
    }
  })

  const extractErrors: string[] = []
  if (row.extractRows.length > MAX_EXTRACT_RULES) {
    extractErrors.push(`变量提取规则最多 ${MAX_EXTRACT_RULES} 条`)
  }
  const seenVars = new Set<string>()
  row.extractRows.forEach((ex, idx) => {
    const varName = ex.var.trim()
    const varErr = getExtractVarError(varName, seenVars)
    if (varErr) {
      extractErrors.push(`第 ${idx + 1} 条变量提取：${varErr}`)
    } else {
      seenVars.add(varName)
    }
    if (ex.source !== 'json' && ex.source !== 'header') {
      extractErrors.push(`第 ${idx + 1} 条变量提取的 source 必须为 json 或 header`)
    }
    const pathErr = getExtractPathError(ex.source, ex.path)
    if (pathErr) {
      extractErrors.push(`第 ${idx + 1} 条变量提取：${pathErr}`)
    }
  })

  const firstError =
    payload.error || headers.error || assertionErrors[0] || extractErrors[0] || null
  return {
    payload,
    headers,
    assertionErrors,
    extractErrors,
    hasError: Boolean(firstError),
    firstError,
  }
}

function materializeCase(row: ReviewCaseRow, validation: RowValidation): TestCaseItem {
  const assertions: CaseAssertion[] = row.assertionRows.map((a) => {
    const path = a.path.trim()
    if (a.op === 'exists') {
      return { path, op: 'exists' }
    }
    const { value } = parseExpectedInput(a.op, a.expectedText)
    return { path, op: a.op, expected: value }
  })
  const extract: CaseExtractRule[] = row.extractRows.map((ex) => ({
    var: ex.var.trim(),
    source: ex.source,
    path: ex.path.trim(),
  }))
  return {
    ...row.item,
    scenario: (row.item.scenario ?? '').trim(),
    payload: validation.payload.value,
    headers: validation.headers.value,
    assertions,
    extract,
  }
}

export function ReviewModal({
  instruction,
  targetUrl,
  initialCases,
  isMockGenerated = false,
  onSubmit,
  onClose,
}: ReviewModalProps) {
  const [rows, setRows] = useState<ReviewCaseRow[]>(() =>
    initialCases.map((c, idx) => createReviewRow(c, idx, isMockGenerated)),
  )
  const [comment, setComment] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [showImport, setShowImport] = useState(false)

  const hasMockCases = useMemo(
    () => isMockGenerated || rows.some((r) => r.isMock),
    [isMockGenerated, rows],
  )

  const validations = useMemo(() => rows.map((row) => validateRow(row)), [rows])
  const invalidRowCount = useMemo(
    () => validations.filter((v) => v.hasError).length,
    [validations],
  )

  const enabledCount = useMemo(() => rows.filter((r) => r.item.enabled).length, [rows])
  const allSelected = rows.length > 0 && enabledCount === rows.length

  const updateRow = (index: number, updater: (row: ReviewCaseRow) => ReviewCaseRow) => {
    setRows((prev) => prev.map((row, i) => (i === index ? updater(row) : row)))
  }

  const updateCaseItem = (index: number, patch: Partial<TestCaseItem>) => {
    updateRow(index, (row) => ({ ...row, item: { ...row.item, ...patch } }))
  }

  const toggleExpanded = (index: number) => {
    updateRow(index, (row) => ({ ...row, expanded: !row.expanded }))
  }

  const toggleAll = (enabled: boolean) => {
    setRows((prev) => prev.map((row) => ({ ...row, item: { ...row.item, enabled } })))
  }

  const addCase = () => {
    const nextIdx = rows.length
    const newCase: TestCaseItem = {
      id: `TC${String(nextIdx + 1).padStart(3, '0')}`,
      title: '新增自定义校验用例',
      priority: 'P1',
      category: 'functional',
      scenario: '',
      method: 'GET',
      path: '/posts/1',
      payload: null,
      headers: null,
      assertions: [],
      extract: [],
      expected_status: 200,
      assertion_hint: 'HTTP 200',
      steps: '1. 发送 GET /posts/1 请求\n2. 校验返回状态码与关键字段',
      expected: 'HTTP 200',
      enabled: true,
    }
    setRows((prev) => [...prev, createReviewRow(newCase, nextIdx)])
  }

  const removeCase = (index: number) => {
    setRows((prev) => prev.filter((_, i) => i !== index))
  }

  const addAssertionRow = (caseIndex: number) => {
    updateRow(caseIndex, (row) => ({
      ...row,
      expanded: true,
      assertionRows: [
        ...row.assertionRows,
        { _key: makeKey('asrt'), path: '', op: 'equals', expectedText: '' },
      ],
    }))
  }

  const updateAssertionRow = (
    caseIndex: number,
    assertionIndex: number,
    patch: Partial<AssertionDraftRow>,
  ) => {
    updateRow(caseIndex, (row) => ({
      ...row,
      assertionRows: row.assertionRows.map((a, ai) => {
        if (ai !== assertionIndex) return a
        const next = { ...a, ...patch }
        if (patch.op === 'type' && !(ASSERTION_TYPE_OPTIONS as string[]).includes(next.expectedText)) {
          next.expectedText = 'string'
        } else if (patch.op === 'exists') {
          next.expectedText = ''
        }
        return next
      }),
    }))
  }

  const removeAssertionRow = (caseIndex: number, assertionIndex: number) => {
    updateRow(caseIndex, (row) => ({
      ...row,
      assertionRows: row.assertionRows.filter((_, ai) => ai !== assertionIndex),
    }))
  }

  const addExtractRow = (caseIndex: number) => {
    updateRow(caseIndex, (row) => {
      if (row.extractRows.length >= MAX_EXTRACT_RULES) return row
      return {
        ...row,
        expanded: true,
        extractRows: [
          ...row.extractRows,
          { _key: makeKey('ext'), var: '', source: 'json', path: '' },
        ],
      }
    })
  }

  const updateExtractRow = (
    caseIndex: number,
    extractIndex: number,
    patch: Partial<ExtractDraftRow>,
  ) => {
    updateRow(caseIndex, (row) => ({
      ...row,
      extractRows: row.extractRows.map((ex, ei) => (ei === extractIndex ? { ...ex, ...patch } : ex)),
    }))
  }

  const removeExtractRow = (caseIndex: number, extractIndex: number) => {
    updateRow(caseIndex, (row) => ({
      ...row,
      extractRows: row.extractRows.filter((_, ei) => ei !== extractIndex),
    }))
  }

  const formatJsonField = (caseIndex: number, field: 'payloadText' | 'headersText') => {
    const row = rows[caseIndex]
    if (!row) return
    const raw = row[field].trim()
    if (!raw) return
    try {
      const parsed: unknown = JSON.parse(raw)
      updateRow(caseIndex, (r) => ({ ...r, [field]: JSON.stringify(parsed, null, 2) }))
    } catch {
      // Leave invalid text untouched so inline error remains visible
    }
  }

  const handleAction = async (approved: boolean) => {
    setSubmitError(null)

    if (approved) {
      const errorMessages: string[] = []
      const badIndices = new Set<number>()

      rows.forEach((row, idx) => {
        const v = validations[idx]
        if (v.hasError) {
          badIndices.add(idx)
          const label = row.item.id || `第 ${idx + 1} 条`
          if (v.payload.error) errorMessages.push(`${label}: ${v.payload.error}`)
          if (v.headers.error) errorMessages.push(`${label}: ${v.headers.error}`)
          v.assertionErrors.forEach((msg) => errorMessages.push(`${label}: ${msg}`))
          v.extractErrors.forEach((msg) => errorMessages.push(`${label}: ${msg}`))
        }
      })

      if (errorMessages.length > 0) {
        setRows((prev) =>
          prev.map((row, idx) => (badIndices.has(idx) ? { ...row, expanded: true } : row)),
        )
        setSubmitError(`无法批准放行，请先修正以下配置错误：${errorMessages.join('；')}`)
        return
      }
    }

    const fullCases = rows.map((row, idx) => {
      const v = validations[idx]
      if (v.hasError) {
        return row.item
      }
      return materializeCase(row, v)
    })

    setSubmitting(true)
    try {
      await onSubmit(approved, fullCases, comment)
    } catch (err) {
      setSubmitError(`提交审核结果失败：${(err as Error).message}`)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-3 backdrop-blur-sm">
      <div className="flex max-h-[92vh] w-full max-w-7xl flex-col rounded-2xl border border-amber-500/40 bg-slate-900 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-amber-300">
                测试用例人工审核表 (Human-in-the-loop)
              </h2>
              {hasMockCases && (
                <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-200">
                  Mock 生成用例
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-slate-400">
              {instruction} · 目标站点：
              <span className="font-mono text-slate-300">{targetUrl || '(未设置)'}</span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {hasMockCases && (
          <div className="flex items-start gap-2 border-b border-amber-500/30 bg-amber-950/25 px-5 py-2 text-xs text-amber-200">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
            <span>
              当前用例包含本地 Mock 模式生成的结果（非云端大模型生成），请审核确认或按需补充后再放行执行。
            </span>
          </div>
        )}

        {/* Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 bg-slate-900/70 px-5 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <span className="rounded-full bg-indigo-500/15 px-2.5 py-1 font-medium text-indigo-200">
              已启用 <span className="font-mono font-bold text-white">{enabledCount}</span> / 共{' '}
              <span className="font-mono font-bold text-white">{rows.length}</span> 条用例
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => toggleAll(true)}
                disabled={rows.length === 0 || allSelected}
                className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-700 disabled:opacity-40"
              >
                全选
              </button>
              <button
                type="button"
                onClick={() => toggleAll(false)}
                disabled={enabledCount === 0}
                className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-700 disabled:opacity-40"
              >
                全不选
              </button>
            </div>
            {invalidRowCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full border border-rose-500/50 bg-rose-500/20 px-2.5 py-0.5 text-[11px] font-medium text-rose-200">
                <AlertCircle className="h-3.5 w-3.5" />
                {invalidRowCount} 条用例配置存在错误
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowImport(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700"
            >
              <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-400" /> 从 Excel/CSV 追加
            </button>
            <button
              type="button"
              onClick={addCase}
              className="inline-flex items-center gap-1 rounded-lg border border-indigo-500/50 bg-indigo-500/20 px-2.5 py-1 text-xs font-medium text-indigo-200 hover:bg-indigo-500/30"
            >
              <Plus className="h-3.5 w-3.5" /> 新增用例
            </button>
          </div>
        </div>

        {/* Editable Table */}
        <div className="flex-1 overflow-auto p-4">
          {submitError && (
            <div
              role="alert"
              className="mb-3 flex items-start gap-2 rounded-lg border border-rose-500/50 bg-rose-950/40 px-3 py-2 text-xs text-rose-200"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <span className="leading-relaxed">{submitError}</span>
            </div>
          )}

          {rows.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-slate-700 bg-slate-950/40 py-12 text-xs text-slate-400">
              <div>当前没有待审核的测试用例</div>
              <button
                type="button"
                onClick={addCase}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-500 px-3 py-1.5 font-medium text-white hover:bg-indigo-400"
              >
                <Plus className="h-3.5 w-3.5" /> 添加第一条用例
              </button>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950/60">
              <table className="w-full min-w-[1120px] border-collapse text-left text-xs">
                <thead className="sticky top-0 z-10 bg-slate-900 text-[11px] text-slate-400">
                  <tr className="border-b border-slate-800">
                    <th className="w-28 px-2.5 py-2.5 font-medium">
                      <label className="inline-flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          onChange={(e) => toggleAll(e.target.checked)}
                          className="h-4 w-4 rounded accent-indigo-500"
                          title="全选/全不选"
                        />
                        <span>启用 / ID</span>
                      </label>
                    </th>
                    <th className="w-44 px-2.5 py-2.5 font-medium">用例标题</th>
                    <th className="w-60 px-2.5 py-2.5 font-medium">分类 / 接口方法与路径</th>
                    <th className="w-20 px-2.5 py-2.5 font-medium">优先级</th>
                    <th className="w-52 px-2.5 py-2.5 font-medium">测试步骤</th>
                    <th className="w-56 px-2.5 py-2.5 font-medium">预期结果 / 状态码</th>
                    <th className="w-28 px-2.5 py-2.5 font-medium">高级配置</th>
                    <th className="w-12 px-2.5 py-2.5 text-center font-medium">删</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {rows.map((row, idx) => {
                    const tc = row.item
                    const validation = validations[idx]
                    const stepsValue = Array.isArray(tc.steps) ? tc.steps.join('\n') : (tc.steps ?? '')
                    const expectedValue = tc.expected ?? tc.assertion_hint ?? ''
                    const headerCount =
                      validation.headers.ok && validation.headers.value
                        ? Object.keys(validation.headers.value).length
                        : 0
                    const hasPayload = row.payloadText.trim().length > 0
                    const assertionCount = row.assertionRows.length
                    const extractCount = row.extractRows.length
                    const scenarioLabel = (tc.scenario ?? '').trim()

                    return (
                      <Fragment key={row._key}>
                        <tr
                          className={`align-top transition ${
                            validation.hasError
                              ? 'bg-rose-950/20'
                              : tc.enabled
                                ? 'hover:bg-slate-900/50'
                                : 'bg-slate-950/30 opacity-50'
                          }`}
                        >
                          {/* Enabled + ID */}
                          <td className="px-2.5 py-2.5">
                            <div className="space-y-1.5">
                              <div className="flex items-center gap-2">
                                <input
                                  type="checkbox"
                                  checked={tc.enabled}
                                  onChange={(e) => updateCaseItem(idx, { enabled: e.target.checked })}
                                  className="h-4 w-4 shrink-0 rounded accent-indigo-500"
                                />
                                <input
                                  value={tc.id}
                                  onChange={(e) => updateCaseItem(idx, { id: e.target.value })}
                                  className="w-16 rounded border border-slate-800 bg-slate-900 px-1.5 py-1 font-mono text-[11px] text-slate-300 focus:border-indigo-500 focus:outline-none"
                                />
                              </div>
                              {row.isMock && (
                                <span className="inline-block rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200">
                                  Mock 生成
                                </span>
                              )}
                            </div>
                          </td>

                          {/* Title */}
                          <td className="px-2.5 py-2.5">
                            <textarea
                              rows={2}
                              value={tc.title}
                              onChange={(e) => updateCaseItem(idx, { title: e.target.value })}
                              placeholder="用例标题"
                              className="w-full resize-y rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 text-slate-100 focus:border-indigo-500 focus:outline-none"
                            />
                          </td>

                          {/* Category / Method + Path */}
                          <td className="px-2.5 py-2.5">
                            <div className="space-y-1.5">
                              <div className="flex items-center gap-1.5">
                                <select
                                  value={tc.method}
                                  onChange={(e) => updateCaseItem(idx, { method: e.target.value })}
                                  className="w-20 shrink-0 rounded-lg border border-slate-700 bg-slate-900 px-1.5 py-1 font-mono text-[11px] text-indigo-300 focus:border-indigo-500 focus:outline-none"
                                >
                                  {METHOD_OPTIONS.map((m) => (
                                    <option key={m} value={m}>
                                      {m}
                                    </option>
                                  ))}
                                </select>
                                <input
                                  value={tc.path}
                                  onChange={(e) => updateCaseItem(idx, { path: e.target.value })}
                                  placeholder="/api/path"
                                  className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-[11px] text-slate-200 focus:border-indigo-500 focus:outline-none"
                                />
                              </div>
                              <input
                                list="test-case-categories"
                                value={tc.category}
                                onChange={(e) => updateCaseItem(idx, { category: e.target.value })}
                                placeholder="分类，如 functional / negative"
                                className="w-full rounded-lg border border-slate-800 bg-slate-900/80 px-2 py-1 text-[11px] text-slate-300 focus:border-indigo-500 focus:outline-none"
                              />
                            </div>
                          </td>

                          {/* Priority */}
                          <td className="px-2.5 py-2.5">
                            <select
                              value={PRIORITY_OPTIONS.includes(tc.priority) ? tc.priority : 'P1'}
                              onChange={(e) => updateCaseItem(idx, { priority: e.target.value })}
                              className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 font-mono text-amber-300 focus:border-indigo-500 focus:outline-none"
                            >
                              {PRIORITY_OPTIONS.map((p) => (
                                <option key={p} value={p}>
                                  {p}
                                </option>
                              ))}
                            </select>
                          </td>

                          {/* Steps */}
                          <td className="px-2.5 py-2.5">
                            <textarea
                              rows={2}
                              value={stepsValue}
                              onChange={(e) => updateCaseItem(idx, { steps: e.target.value })}
                              placeholder="填写操作步骤（选填，支持多行）"
                              className="w-full resize-y rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 text-slate-200 focus:border-indigo-500 focus:outline-none"
                            />
                          </td>

                          {/* Expected + Expected Status */}
                          <td className="px-2.5 py-2.5">
                            <div className="space-y-1.5">
                              <input
                                value={expectedValue}
                                onChange={(e) =>
                                  updateCaseItem(idx, {
                                    expected: e.target.value,
                                    assertion_hint: e.target.value,
                                  })
                                }
                                placeholder="预期结果 / 断言说明"
                                className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-slate-200 focus:border-indigo-500 focus:outline-none"
                              />
                              <div className="flex items-center gap-1.5">
                                <span className="text-[11px] text-slate-500">HTTP 状态码</span>
                                <input
                                  type="number"
                                  value={tc.expected_status}
                                  onChange={(e) =>
                                    updateCaseItem(idx, {
                                      expected_status: Number(e.target.value) || 200,
                                    })
                                  }
                                  className="w-20 rounded-lg border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-emerald-300 focus:border-indigo-500 focus:outline-none"
                                />
                              </div>
                            </div>
                          </td>

                          {/* Advanced Collapsible Trigger */}
                          <td className="px-2.5 py-2.5">
                            <button
                              type="button"
                              onClick={() => toggleExpanded(idx)}
                              aria-expanded={row.expanded}
                              className={`inline-flex w-full items-center justify-between gap-1 rounded-lg border px-2 py-1.5 text-[11px] font-medium transition ${
                                validation.hasError
                                  ? 'border-rose-500/60 bg-rose-500/20 text-rose-200'
                                  : row.expanded
                                    ? 'border-indigo-500/50 bg-indigo-500/15 text-indigo-200'
                                    : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
                              }`}
                            >
                              <span className="inline-flex items-center gap-1">
                                <SlidersHorizontal className="h-3 w-3" />
                                高级
                              </span>
                              {row.expanded ? (
                                <ChevronDown className="h-3.5 w-3.5" />
                              ) : (
                                <ChevronRight className="h-3.5 w-3.5" />
                              )}
                            </button>
                            <div className="mt-1.5 flex flex-wrap gap-1 text-[10px]">
                              {validation.hasError && (
                                <span className="rounded bg-rose-500/20 px-1.5 py-0.5 text-rose-300">
                                  配置有误
                                </span>
                              )}
                              {hasPayload && (
                                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300">
                                  Payload
                                </span>
                              )}
                              {headerCount > 0 && (
                                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300">
                                  Headers({headerCount})
                                </span>
                              )}
                              {assertionCount > 0 && (
                                <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-indigo-300">
                                  断言({assertionCount})
                                </span>
                              )}
                              {scenarioLabel && (
                                <span
                                  className="max-w-[108px] truncate rounded bg-sky-500/15 px-1.5 py-0.5 text-sky-300"
                                  title={`场景：${scenarioLabel}`}
                                >
                                  场景:{scenarioLabel}
                                </span>
                              )}
                              {extractCount > 0 && (
                                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-300">
                                  提取({extractCount})
                                </span>
                              )}
                            </div>
                          </td>

                          {/* Delete */}
                          <td className="px-2.5 py-2.5 text-center">
                            <button
                              type="button"
                              onClick={() => removeCase(idx)}
                              className="rounded p-1.5 text-slate-500 hover:bg-rose-950 hover:text-rose-400"
                              title="删除此行"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </td>
                        </tr>

                        {/* Collapsible Advanced Editor Row */}
                        {row.expanded && (
                          <tr className="bg-slate-900/40">
                            <td colSpan={8} className="px-4 py-3.5">
                              <div className="space-y-3.5 rounded-xl border border-slate-800 bg-slate-950/70 p-3.5">
                                <p className="text-xs text-slate-300">
                                  凭据显示为 ***。保留 *** 将沿用原值，输入新值将替换原值，删除键将移除该字段；支持在路径、Headers、Payload 中使用{' '}
                                  <span className="font-mono text-indigo-300">{'{{var}}'}</span> 与{' '}
                                  <span className="font-mono text-indigo-300">{'{{password}}'}</span> 占位符。
                                </p>

                                {/* Scenario Input */}
                                <div className="space-y-1">
                                  <label className="block text-[11px] font-semibold text-slate-300">
                                    所属场景 scenario（选填；同名场景按列表顺序串行并共享变量与 Cookie，留空则独立执行）
                                  </label>
                                  <input
                                    value={tc.scenario ?? ''}
                                    onChange={(e) => updateCaseItem(idx, { scenario: e.target.value })}
                                    placeholder="例如：预订全链路（留空表示独立用例）"
                                    className="w-full max-w-md rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                                  />
                                </div>

                                <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
                                  {/* Payload JSON */}
                                  <div className="space-y-1.5">
                                    <div className="flex items-center justify-between">
                                      <label className="text-[11px] font-semibold text-slate-300">
                                        Payload JSON（请求体，留空表示 null）
                                      </label>
                                      <button
                                        type="button"
                                        onClick={() => formatJsonField(idx, 'payloadText')}
                                        disabled={!row.payloadText.trim() || !validation.payload.ok}
                                        className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-300 hover:bg-slate-800 disabled:opacity-40"
                                      >
                                        格式化
                                      </button>
                                    </div>
                                    <textarea
                                      rows={4}
                                      value={row.payloadText}
                                      onChange={(e) =>
                                        updateRow(idx, (r) => ({ ...r, payloadText: e.target.value }))
                                      }
                                      placeholder='例如：{"title": "demo", "amount": 100}'
                                      spellCheck={false}
                                      className={`w-full resize-y rounded-lg border bg-slate-900 p-2 font-mono text-[11px] leading-relaxed text-slate-100 focus:outline-none ${
                                        validation.payload.ok
                                          ? 'border-slate-700 focus:border-indigo-500'
                                          : 'border-rose-500 focus:border-rose-400'
                                      }`}
                                    />
                                    {validation.payload.error && (
                                      <div className="flex items-center gap-1 text-[11px] text-rose-300">
                                        <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                                        <span>{validation.payload.error}</span>
                                      </div>
                                    )}
                                  </div>

                                  {/* Headers JSON */}
                                  <div className="space-y-1.5">
                                    <div className="flex items-center justify-between">
                                      <label className="text-[11px] font-semibold text-slate-300">
                                        Headers JSON（请求头对象，留空表示 null）
                                      </label>
                                      <button
                                        type="button"
                                        onClick={() => formatJsonField(idx, 'headersText')}
                                        disabled={!row.headersText.trim() || !validation.headers.ok}
                                        className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-300 hover:bg-slate-800 disabled:opacity-40"
                                      >
                                        格式化
                                      </button>
                                    </div>
                                    <textarea
                                      rows={4}
                                      value={row.headersText}
                                      onChange={(e) =>
                                        updateRow(idx, (r) => ({ ...r, headersText: e.target.value }))
                                      }
                                      placeholder='例如：{"X-Request-Id": "req-001", "Authorization": "Bearer ..."}'
                                      spellCheck={false}
                                      className={`w-full resize-y rounded-lg border bg-slate-900 p-2 font-mono text-[11px] leading-relaxed text-slate-100 focus:outline-none ${
                                        validation.headers.ok
                                          ? 'border-slate-700 focus:border-indigo-500'
                                          : 'border-rose-500 focus:border-rose-400'
                                      }`}
                                    />
                                    {validation.headers.error && (
                                      <div className="flex items-center gap-1 text-[11px] text-rose-300">
                                        <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                                        <span>{validation.headers.error}</span>
                                      </div>
                                    )}
                                  </div>
                                </div>

                                {/* Assertions Editor */}
                                <div className="space-y-2 border-t border-slate-800 pt-3">
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div>
                                      <span className="text-[11px] font-semibold text-slate-200">
                                        业务字段断言 ({row.assertionRows.length})
                                      </span>
                                      <span className="ml-2 text-[10px] text-slate-400">
                                        path 支持点路径与下标（如 data.items[0].price、code、$）；equals
                                        严格区分类型（1 与 &quot;1&quot; 不等）
                                      </span>
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => addAssertionRow(idx)}
                                      className="inline-flex items-center gap-1 rounded-lg border border-indigo-500/40 bg-indigo-500/15 px-2.5 py-1 text-[11px] font-medium text-indigo-200 hover:bg-indigo-500/25"
                                    >
                                      <Plus className="h-3 w-3" /> 添加断言
                                    </button>
                                  </div>

                                  {row.assertionRows.length === 0 ? (
                                    <div className="rounded-lg border border-dashed border-slate-800 bg-slate-900/40 px-3 py-2.5 text-[11px] text-slate-500">
                                      当前未配置字段断言（仅校验 HTTP 状态码 {tc.expected_status}），可点击右上角「添加断言」新增 JSON 字段校验。
                                    </div>
                                  ) : (
                                    <div className="space-y-1.5">
                                      {row.assertionRows.map((aRow, aIdx) => {
                                        const pathEmpty = !aRow.path.trim()
                                        const parsedExp =
                                          aRow.op === 'equals' || aRow.op === 'contains'
                                            ? parseExpectedInput(aRow.op, aRow.expectedText)
                                            : null
                                        return (
                                          <div
                                            key={aRow._key}
                                            className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-800 bg-slate-900/70 p-2"
                                          >
                                            <input
                                              value={aRow.path}
                                              onChange={(e) =>
                                                updateAssertionRow(idx, aIdx, {
                                                  path: e.target.value,
                                                })
                                              }
                                              placeholder="字段路径，如 data.items[0].price 或 $"
                                              className={`min-w-[200px] flex-1 rounded-md border bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-100 focus:outline-none ${
                                                pathEmpty
                                                  ? 'border-rose-500/70 focus:border-rose-400'
                                                  : 'border-slate-700 focus:border-indigo-500'
                                              }`}
                                            />

                                            <select
                                              value={aRow.op}
                                              onChange={(e) =>
                                                updateAssertionRow(idx, aIdx, {
                                                  op: e.target.value as AssertionOp,
                                                })
                                              }
                                              className="w-40 shrink-0 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-indigo-300 focus:border-indigo-500 focus:outline-none"
                                            >
                                              {ASSERTION_OP_OPTIONS.map((opt) => (
                                                <option key={opt.value} value={opt.value}>
                                                  {opt.label}
                                                </option>
                                              ))}
                                            </select>

                                            {aRow.op === 'exists' ? (
                                              <div className="min-w-[200px] flex-1 rounded-md border border-slate-800 bg-slate-950/40 px-2.5 py-1 text-[11px] text-slate-500">
                                                无需期望值（校验路径存在）
                                              </div>
                                            ) : aRow.op === 'type' ? (
                                              <select
                                                value={aRow.expectedText}
                                                onChange={(e) =>
                                                  updateAssertionRow(idx, aIdx, {
                                                    expectedText: e.target.value,
                                                  })
                                                }
                                                className="min-w-[200px] flex-1 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-emerald-300 focus:border-indigo-500 focus:outline-none"
                                              >
                                                {ASSERTION_TYPE_OPTIONS.map((t) => (
                                                  <option key={t} value={t}>
                                                    {t}
                                                  </option>
                                                ))}
                                              </select>
                                            ) : (
                                              <div className="flex min-w-[220px] flex-1 items-center gap-1.5">
                                                <input
                                                  value={aRow.expectedText}
                                                  onChange={(e) =>
                                                    updateAssertionRow(idx, aIdx, {
                                                      expectedText: e.target.value,
                                                    })
                                                  }
                                                  placeholder='期望值，如 100、true、"1" 或子串'
                                                  className="min-w-0 flex-1 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-100 focus:border-indigo-500 focus:outline-none"
                                                />
                                                {parsedExp && (
                                                  <span
                                                    className="shrink-0 rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300"
                                                    title={`将按 ${parsedExp.inferredType} 类型传递`}
                                                  >
                                                    {parsedExp.inferredType}
                                                  </span>
                                                )}
                                              </div>
                                            )}

                                            <button
                                              type="button"
                                              onClick={() => removeAssertionRow(idx, aIdx)}
                                              className="rounded p-1 text-slate-500 hover:bg-rose-950 hover:text-rose-400"
                                              title="删除此断言"
                                            >
                                              <Trash2 className="h-3.5 w-3.5" />
                                            </button>
                                          </div>
                                        )
                                      })}
                                    </div>
                                  )}

                                  {validation.assertionErrors.length > 0 && (
                                    <div className="flex items-center gap-1 text-[11px] text-rose-300">
                                      <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                                      <span>{validation.assertionErrors.join('；')}</span>
                                    </div>
                                  )}
                                </div>

                                {/* Variable Extract Editor */}
                                <div className="space-y-2 border-t border-slate-800 pt-3">
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div>
                                      <span className="text-[11px] font-semibold text-slate-200">
                                        变量提取 extract ({row.extractRows.length}/{MAX_EXTRACT_RULES})
                                      </span>
                                      <span className="ml-2 text-[10px] text-slate-400">
                                        从响应提取变量供同场景下游用例通过 {'{{var}}'} 引用；var 须符合 [A-Za-z_][A-Za-z0-9_]* 且禁止使用保留名 password
                                      </span>
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => addExtractRow(idx)}
                                      disabled={row.extractRows.length >= MAX_EXTRACT_RULES}
                                      className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-40"
                                    >
                                      <Plus className="h-3 w-3" /> 添加提取
                                    </button>
                                  </div>

                                  {row.extractRows.length === 0 ? (
                                    <div className="rounded-lg border border-dashed border-slate-800 bg-slate-900/40 px-3 py-2.5 text-[11px] text-slate-500">
                                      当前未配置变量提取，可点击右上角「添加提取」从 JSON 响应或响应头提取变量（如 token、booking_id）。
                                    </div>
                                  ) : (
                                    <div className="space-y-1.5">
                                      {row.extractRows.map((eRow, eIdx) => {
                                        const trimmedVar = eRow.var.trim()
                                        const priorVars = new Set(
                                          row.extractRows
                                            .slice(0, eIdx)
                                            .map((prev) => prev.var.trim())
                                            .filter(Boolean),
                                        )
                                        const varInvalid = Boolean(
                                          getExtractVarError(trimmedVar, priorVars),
                                        )
                                        const pathInvalid = Boolean(
                                          getExtractPathError(eRow.source, eRow.path),
                                        )

                                        return (
                                          <div
                                            key={eRow._key}
                                            className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-800 bg-slate-900/70 p-2"
                                          >
                                            <input
                                              value={eRow.var}
                                              onChange={(e) =>
                                                updateExtractRow(idx, eIdx, { var: e.target.value })
                                              }
                                              placeholder="变量名 var，如 token / booking_id"
                                              className={`w-44 shrink-0 rounded-md border bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-100 focus:outline-none ${
                                                varInvalid
                                                  ? 'border-rose-500/70 focus:border-rose-400'
                                                  : 'border-slate-700 focus:border-indigo-500'
                                              }`}
                                            />

                                            <select
                                              value={eRow.source}
                                              onChange={(e) =>
                                                updateExtractRow(idx, eIdx, {
                                                  source: e.target.value as ExtractSource,
                                                })
                                              }
                                              className="w-40 shrink-0 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-emerald-300 focus:border-indigo-500 focus:outline-none"
                                            >
                                              {EXTRACT_SOURCE_OPTIONS.map((opt) => (
                                                <option key={opt.value} value={opt.value}>
                                                  {opt.label}
                                                </option>
                                              ))}
                                            </select>

                                            <input
                                              value={eRow.path}
                                              onChange={(e) =>
                                                updateExtractRow(idx, eIdx, {
                                                  path: e.target.value,
                                                })
                                              }
                                              placeholder={
                                                eRow.source === 'header'
                                                  ? '响应头名，如 X-Auth-Token'
                                                  : 'JSON 路径，如 token、bookingid、data.items[0].id、$'
                                              }
                                              className={`min-w-[200px] flex-1 rounded-md border bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-100 focus:outline-none ${
                                                pathInvalid
                                                  ? 'border-rose-500/70 focus:border-rose-400'
                                                  : 'border-slate-700 focus:border-indigo-500'
                                              }`}
                                            />

                                            <button
                                              type="button"
                                              onClick={() => removeExtractRow(idx, eIdx)}
                                              className="rounded p-1 text-slate-500 hover:bg-rose-950 hover:text-rose-400"
                                              title="删除此提取规则"
                                            >
                                              <Trash2 className="h-3.5 w-3.5" />
                                            </button>
                                          </div>
                                        )
                                      })}
                                    </div>
                                  )}

                                  {validation.extractErrors.length > 0 && (
                                    <div className="flex items-center gap-1 text-[11px] text-rose-300">
                                      <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                                      <span>{validation.extractErrors.join('；')}</span>
                                    </div>
                                  )}
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
              <datalist id="test-case-categories">
                {CATEGORY_OPTIONS.map((cat) => (
                  <option key={cat} value={cat} />
                ))}
              </datalist>
            </div>
          )}

          {/* Review Comment */}
          <div className="mt-4">
            <label className="mb-1 block text-xs text-slate-400">审核备注（可选）</label>
            <input
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder="例如：补充了 404 边界用例，确认放行执行"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
          </div>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 px-5 py-3.5">
          <span className="text-[11px] text-slate-400">
            提示：仅勾选“启用”的用例会被下游执行器执行（当前 {enabledCount} 条）；若全部取消勾选，门禁将判定未执行并拦截
          </span>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              disabled={submitting}
              onClick={() => handleAction(false)}
              className="rounded-lg border border-rose-500/40 bg-rose-950/50 px-4 py-2 text-xs font-medium text-rose-300 hover:bg-rose-900/60 disabled:opacity-50"
            >
              拒绝并终止工作流
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => handleAction(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
            >
              <Check className="h-4 w-4" />
              {submitting ? '提交中...' : '批准并继续执行'}
            </button>
          </div>
        </div>
      </div>

      {showImport && (
        <ImportCasesModal
          onClose={() => setShowImport(false)}
          onAppendToReview={(newCases) => {
            setRows((prev) => [
              ...prev,
              ...newCases.map((c, offset) => createReviewRow(c, prev.length + offset)),
            ])
          }}
          appendButtonLabel="追加到审核表"
        />
      )}
    </div>
  )
}
