import { useCallback, useEffect, useLayoutEffect, useRef, useMemo, useState } from 'react'
import {
  AlertCircle,
  Bug,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  FileSpreadsheet,
  History,
  KeyRound,
  Loader2,
  Maximize2,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  TrendingDown,
  TrendingUp,
} from 'lucide-react'
import { ApiError, api, downloadFile } from '../api'
import type {
  ApiExecutionCaseResult,
  ApiExecutorOutput,
  AssertionResult,
  DefectDraft,
  RunReport,
  ScreenshotArtifact,
  WorkflowRun,
} from '../types'
import {
  getApiCaseHealingEvents,
  resolveApiFailureTaxonomy,
} from '../utils/automationUtils'
import {
  extractFailedAiGenNodes,
  formatLLMErrorKind,
  isCaseMockGenerated,
  isNodeMockGenerated,
  isRunMockGenerated,
} from '../utils/llmDiagnosis'
import {
  executionStatusBadgeClass,
  executionStatusLabel,
  extractNodeVerdict,
  resolveRunVerdict,
  verdictBadgeClass,
  verdictLabel,
} from '../utils/verdict'
import {
  FailureCategoryBadge,
  FailureDiagnosisPanel,
  HealingEventsPanel,
  HealingSummaryBadge,
} from './FailureTaxonomy'
import { extractScreenshotsFromRun } from './ScreenshotLightbox'

interface RunReportPanelProps {
  workflowId?: string
  activeRun: WorkflowRun | null
  refreshTrigger: number
  running?: boolean
  onRerunWithMock?: (targetWorkflowId?: string) => void | Promise<void>
  onOpenSettings?: () => void
  onPreviewScreenshot: (artifact: ScreenshotArtifact) => void
  onNotify: (msg: string) => void
}

function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '-'
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`
  const mins = Math.floor(ms / 60_000)
  const secs = ((ms % 60_000) / 1000).toFixed(1)
  return `${mins}m ${secs}s`
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '-'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

function formatEvidenceValue(value: unknown): string {
  if (value === undefined) return '—'
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function formatEvidenceBlock(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return ''
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2)
      } catch {
        return value
      }
    }
    return value
  }
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function hasRecordEntries(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length > 0
}

/**
 * Normalize pass_rate / delta whether backend emits 0..1 ratio or 0..100 percentage.
 */
function normalizePassRates(report: RunReport): {
  passRatePct: number | null
  prevPassRatePct: number | null
  deltaPct: number | null
} {
  const { total, passed, pass_rate } = report.cases
  if (total === 0) {
    return {
      passRatePct: null,
      prevPassRatePct:
        report.previous?.pass_rate !== null && report.previous?.pass_rate !== undefined
          ? Math.round(
              (report.previous.pass_rate > 0 && report.previous.pass_rate <= 1
                ? report.previous.pass_rate * 100
                : report.previous.pass_rate) * 10,
            ) / 10
          : null,
      deltaPct: null,
    }
  }

  let isRatio = false
  if (pass_rate !== null && pass_rate !== undefined) {
    if (total > 0 && passed > 0) {
      const ratio = passed / total
      const pct = ratio * 100
      if (Math.abs(pass_rate - ratio) < Math.abs(pass_rate - pct)) {
        isRatio = true
      }
    } else if (pass_rate > 0 && pass_rate <= 1) {
      isRatio = true
    }
  }
  const scale = isRatio ? 100 : 1
  const round1 = (v: number) => Math.round(v * 10) / 10

  return {
    passRatePct: pass_rate !== null && pass_rate !== undefined ? round1(pass_rate * scale) : null,
    prevPassRatePct:
      report.previous?.pass_rate !== null && report.previous?.pass_rate !== undefined
        ? round1(report.previous.pass_rate * scale)
        : null,
    deltaPct:
      report.previous?.pass_rate_delta !== null && report.previous?.pass_rate_delta !== undefined
        ? round1(report.previous.pass_rate_delta * scale)
        : null,
  }
}

interface EnvironmentAttributionEntry {
  name: string
  base_url: string
  label: string
}

interface AggregatedEnvironmentAttribution {
  entries: EnvironmentAttributionEntry[]
  isMixed: boolean
  summaryText: string
  tooltipText: string
}

interface AggregatedExecutorOutput extends ApiExecutorOutput {
  environmentAttribution: AggregatedEnvironmentAttribution | null
}

function buildEnvironmentAttribution(
  outputs: ApiExecutorOutput[],
): AggregatedEnvironmentAttribution | null {
  const seen = new Set<string>()
  const namedEnvs: Array<{ name: string; base_url: string }> = []
  let hasDefaultTarget = false

  for (const o of outputs) {
    const env = o.environment
    const name = typeof env?.name === 'string' ? env.name.trim() : ''
    const base_url = typeof env?.base_url === 'string' ? env.base_url.trim() : ''
    if (name || base_url) {
      const key = `${name}\0${base_url}`
      if (!seen.has(key)) {
        seen.add(key)
        namedEnvs.push({ name, base_url })
      }
    } else {
      hasDefaultTarget = true
    }
  }

  if (namedEnvs.length === 0) return null

  const nameCounts = new Map<string, number>()
  for (const env of namedEnvs) {
    if (!env.name) continue
    nameCounts.set(env.name, (nameCounts.get(env.name) || 0) + 1)
  }

  const entries: EnvironmentAttributionEntry[] = namedEnvs.map((env) => ({
    name: env.name,
    base_url: env.base_url,
    label: env.name
      ? (nameCounts.get(env.name) || 0) > 1 && env.base_url
        ? `${env.name} (${env.base_url})`
        : env.name
      : env.base_url,
  }))

  if (hasDefaultTarget) {
    entries.push({ name: '默认目标', base_url: '', label: '默认目标' })
  }

  const isMixed = entries.length > 1
  const summaryText = isMixed
    ? `多环境：${entries.map((e) => e.label).join(' / ')}`
    : `环境：${entries[0].label}`
  const tooltipText = entries
    .map((e) => (e.name && e.base_url ? `${e.name} (${e.base_url})` : e.label))
    .join('\n')

  return { entries, isMixed, summaryText, tooltipText }
}

function aggregateExecutors(run: WorkflowRun): AggregatedExecutorOutput | undefined {
  const outputs = Object.values(run.node_states ?? {})
    .filter(s => s.node_type === 'api_executor' && s.output)
    .map(s => s.output as unknown as ApiExecutorOutput)
  if (!outputs.length) return undefined
  const results = outputs.flatMap(o => Array.isArray(o.results) ? o.results : [])
  const total = outputs.reduce((n, o) => n + (o.total ?? o.results?.length ?? 0), 0)
  const failed = outputs.reduce((n, o) => n + (o.failed ?? 0), 0)
  const passed = outputs.reduce((n, o) => n + (o.passed ?? 0), 0)
  const skipped = outputs.reduce((n, o) => {
    if (typeof o.skipped === 'number') return n + o.skipped
    if (Array.isArray(o.results)) {
      return n + o.results.filter(r => r.status === 'skipped').length
    }
    return n
  }, 0)
  const environment = outputs.find(o => o.environment)?.environment ?? null
  const environmentAttribution = buildEnvironmentAttribution(outputs)
  const verdict = failed || outputs.some(o => o.verdict === 'fail') ? 'fail'
    : outputs.some(o => o.verdict === 'no_cases' || o.total === 0) ? 'no_cases' : undefined
  return {
    total,
    failed,
    passed,
    skipped,
    environment,
    environmentAttribution,
    results,
    verdict,
    pass_rate: total ? passed / total : null,
  }
}

function buildFallbackReport(run: WorkflowRun): RunReport {
  const states = Object.values(run.node_states || {})
  const counts = {
    total: states.length,
    success: 0,
    failed: 0,
    skipped: 0,
    paused: 0,
    running: 0,
    pending: 0,
  }
  let totalDuration = 0
  let hasDuration = false

  for (const s of states) {
    if (s.status === 'success') counts.success += 1
    else if (s.status === 'failed') counts.failed += 1
    else if (s.status === 'skipped') counts.skipped += 1
    else if (s.status === 'paused_for_review') counts.paused += 1
    else if (s.status === 'running') counts.running += 1
    else counts.pending += 1

    if (typeof s.duration_ms === 'number') {
      totalDuration += s.duration_ms
      hasDuration = true
    }
  }

  const execOut = aggregateExecutors(run)
  const totalCases = typeof execOut?.total === 'number' ? execOut.total : 0
  const passedCases = typeof execOut?.passed === 'number' ? execOut.passed : 0
  const failedCases = typeof execOut?.failed === 'number' ? execOut.failed : 0
  const passRate =
    totalCases > 0
      ? typeof execOut?.pass_rate === 'number'
        ? execOut.pass_rate
        : Math.round((passedCases / totalCases) * 1000) / 10
      : null

  return {
    run_id: run.run_id,
    workflow_id: run.workflow_id,
    status: run.status,
    verdict: resolveRunVerdict(run),
    created_at: run.created_at,
    finished_at: run.finished_at,
    duration_ms: hasDuration ? totalDuration : null,
    nodes: counts,
    cases: {
      total: totalCases,
      passed: passedCases,
      failed: failedCases,
      pass_rate: passRate,
    },
    node_details: states.map((s) => ({
      node_id: s.node_id,
      label: s.label,
      status: s.status,
      duration_ms: s.duration_ms ?? null,
    })),
    previous: null,
  }
}

function extractLegacyDrafts(run: WorkflowRun | null): DefectDraft[] {
  if (!run?.node_states) return []
  const bugReports = Object.values(run.node_states)
    .filter(s => s.node_type === 'ai_bug_triage')
    .flatMap(s => Array.isArray(s.output?.bug_reports) ? s.output.bug_reports : [])

  return bugReports.map((item) => {
    const b = item as Record<string, unknown>
    const steps = Array.isArray(b.repro_steps)
      ? (b.repro_steps as string[]).map((st, idx) => `${idx + 1}. ${st}`).join('\n')
      : ''
    const rootCause = String(b.suspected_root_cause || '')
    const descLines = [
      'h3. 复现步骤',
      steps || '（待补充）',
      '',
      'h3. 疑似根因',
      rootCause || '（待排查）',
    ]
    return {
      title: String(b.bug_title || '未命名缺陷草稿'),
      priority: String(b.severity || 'P1'),
      labels: ['testflow-draft'],
      description_jira: descLines.join('\n'),
    }
  })
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // fall through to textarea fallback
    }
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch {
    return false
  }
}

export function RunReportPanel({
  workflowId,
  activeRun,
  refreshTrigger,
  running = false,
  onRerunWithMock,
  onOpenSettings,
  onPreviewScreenshot,
  onNotify,
}: RunReportPanelProps) {
  const [runs, setRuns] = useState<WorkflowRun[]>([])
  const [runsLoading, setRunsLoading] = useState(false)
  const [runsError, setRunsError] = useState<string | null>(null)
  const [filterByWorkflow, setFilterByWorkflow] = useState(false)

  const [selectedRunId, setSelectedRunId] = useState<string | null>(activeRun?.run_id ?? null)
  const [selectedRunDetail, setSelectedRunDetail] = useState<WorkflowRun | null>(activeRun)

  const [summary, setReport] = useState<RunReport | null>(null)
  const [reportLoading, setReportLoading] = useState(false)
  const [reportNotice, setReportNotice] = useState<string | null>(null)
  const [reportError, setReportError] = useState<string | null>(null)

  const [drafts, setDrafts] = useState<DefectDraft[]>([])
  const [draftsLoading, setDraftsLoading] = useState(false)
  const [draftsNotice, setDraftsNotice] = useState<string | null>(null)
  const [draftsError, setDraftsError] = useState<string | null>(null)

  const [downloadingKey, setDownloadingKey] = useState<string | null>(null)
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null)
  const [expandedCases, setExpandedCases] = useState<Record<string, boolean>>({})
  const [copiedCurlKey, setCopiedCurlKey] = useState<string | null>(null)

  const listGeneration = useRef(0)
  const loadRuns = useCallback(async () => {
    const request = ++listGeneration.current
    setRunsLoading(true)
    setRunsError(null)
    try {
      const list = await api.listRuns(filterByWorkflow ? workflowId : undefined)
      if (request !== listGeneration.current) return
      setRuns(list)
      setSelectedRunId((prev) => {
        if (prev && list.some((r) => r.run_id === prev)) return prev
        if (activeRun?.run_id && list.some((r) => r.run_id === activeRun.run_id)) {
          return activeRun.run_id
        }
        return list[0]?.run_id ?? activeRun?.run_id ?? null
      })
    } catch (err) {
      if (request !== listGeneration.current) return
      setRunsError(`加载运行历史失败：${(err as Error).message}`)
    } finally {
      if (request === listGeneration.current) setRunsLoading(false)
    }
  }, [activeRun?.run_id, filterByWorkflow, workflowId])

  useEffect(() => {
    void loadRuns()
  }, [loadRuns, refreshTrigger])

  // Auto-select latest active run when it updates
  useEffect(() => {
    if (activeRun?.run_id) {
      setSelectedRunId(activeRun.run_id)
    }
  }, [activeRun?.run_id, activeRun?.status, activeRun?.verdict])

  const generation = useRef(0)
  const loadRunDetails = useCallback(
    async (runId: string) => {
      const request = ++generation.current
      setSelectedRunDetail(null)
      setReport(null)
      setDrafts([])
      setCopiedIdx(null)
      setCopiedCurlKey(null)
      setReportLoading(true)
      setDraftsLoading(true)
      setReportError(null)
      setReportNotice(null)
      setDraftsError(null)
      setDraftsNotice(null)

      // 1. Fetch raw run snapshot
      let runSnapshot: WorkflowRun | null =
        activeRun?.run_id === runId ? activeRun : runs.find((r) => r.run_id === runId) ?? null
      try {
        runSnapshot = await api.getRun(runId)
      } catch {
        // Keep the matching local snapshot when the detail endpoint is unavailable.
      }
      if (request !== generation.current) return
      setSelectedRunDetail(runSnapshot)

      // 2. Fetch /report and /defect-drafts in parallel, handling 404/errors independently
      const [reportRes, draftsRes] = await Promise.allSettled([
        api.getRunReport(runId),
        api.getDefectDrafts(runId),
      ])

      if (request !== generation.current) return
      if (reportRes.status === 'fulfilled') {
        setReport(reportRes.value)
      } else {
        const err = reportRes.reason
        if (err instanceof ApiError && err.status === 404) {
          setReportNotice('后端暂未启用 /report 接口，已基于运行快照计算基础报告。')
          setReport(runSnapshot ? buildFallbackReport(runSnapshot) : null)
        } else {
          setReportError(`加载运行报告失败：${(err as Error).message}`)
          setReport(runSnapshot ? buildFallbackReport(runSnapshot) : null)
        }
      }
      setReportLoading(false)

      if (draftsRes.status === 'fulfilled') {
        setDrafts(Array.isArray(draftsRes.value) ? draftsRes.value : [])
      } else {
        const err = draftsRes.reason
        const fallbackDrafts = extractLegacyDrafts(runSnapshot)
        if (err instanceof ApiError && err.status === 404) {
          setDraftsNotice(
            fallbackDrafts.length > 0
              ? '后端暂未启用 /defect-drafts 接口，已回退展示 AI 归因草稿。'
              : '后端暂未启用 /defect-drafts 接口。',
          )
          setDrafts(fallbackDrafts)
        } else {
          setDraftsError(`加载缺陷草稿失败：${(err as Error).message}`)
          setDrafts(fallbackDrafts)
        }
      }
      setDraftsLoading(false)
    },
    [activeRun, runs],
  )

  useLayoutEffect(() => {
    if (!selectedRunId) {
      setReport(null)
      setDrafts([])
      setSelectedRunDetail(null)
      return
    }
    void loadRunDetails(selectedRunId)
    return () => { generation.current++ }
  }, [selectedRunId, refreshTrigger, loadRunDetails])

  const screenshots = useMemo(
    () => extractScreenshotsFromRun(selectedRunDetail),
    [selectedRunDetail],
  )

  const legacyOutputs = useMemo(() => {
    if (!selectedRunDetail?.node_states) return null
    const states = Object.values(selectedRunDetail.node_states)
    const gates = states.filter(s => s.node_type === 'ai_bug_triage' && s.output?.gate_status)
    const console_errors = states.filter(s => s.node_type === 'ui_playwright_executor')
      .flatMap(s => Array.isArray(s.output?.console_errors) ? s.output.console_errors : [])
    return { gates, exec: aggregateExecutors(selectedRunDetail), ui: { console_errors } }
  }, [selectedRunDetail])

  const report = useMemo(() => {
    const exec = legacyOutputs?.exec
    if (!summary || !exec) return summary
    const { total, passed, failed, pass_rate } = exec
    return { ...summary, cases: { total, passed, failed, pass_rate } }
  }, [summary, legacyOutputs])

  const selectedRunVerdict = useMemo(
    () => resolveRunVerdict(selectedRunDetail, report?.verdict),
    [selectedRunDetail, report?.verdict],
  )

  const failedAiGenNodes = useMemo(
    () => extractFailedAiGenNodes(selectedRunDetail),
    [selectedRunDetail],
  )

  const hasLlmFailureForMockFallback = useMemo(
    () => failedAiGenNodes.some((item) => item.canMockFallback),
    [failedAiGenNodes],
  )

  const isHistoricalOtherWorkflow = Boolean(
    workflowId && selectedRunDetail?.workflow_id && selectedRunDetail.workflow_id !== workflowId,
  )

  const selectedRunIsMock = useMemo(
    () => isRunMockGenerated(selectedRunDetail),
    [selectedRunDetail],
  )

  const isNoCases = report?.cases.total === 0 &&
    (legacyOutputs?.exec !== undefined || report.status === 'success' || report.status === 'failed')
  const normalizedRates = useMemo(() => (report ? normalizePassRates(report) : null), [report])

  const caseResults = useMemo<ApiExecutionCaseResult[]>(() => {
    const raw = legacyOutputs?.exec?.results
    return Array.isArray(raw) ? raw : []
  }, [legacyOutputs?.exec])

  const environmentAttribution = legacyOutputs?.exec?.environmentAttribution ?? null
  const skippedCaseCount = useMemo(() => {
    if (typeof legacyOutputs?.exec?.skipped === 'number') {
      return legacyOutputs.exec.skipped
    }
    return caseResults.filter((r) => r.status === 'skipped').length
  }, [legacyOutputs?.exec?.skipped, caseResults])

  const toggleCaseExpanded = (caseKey: string) => {
    setExpandedCases((prev) => ({ ...prev, [caseKey]: !prev[caseKey] }))
  }

  const setAllCasesExpanded = (expanded: boolean) => {
    if (!selectedRunId) return
    const next: Record<string, boolean> = {}
    caseResults.forEach((r, idx) => {
      next[`${selectedRunId}:${r.id || idx}:${idx}`] = expanded
    })
    setExpandedCases(next)
  }

  const handleCopyCurl = async (curl: string, caseKey: string) => {
    const ok = await copyTextToClipboard(curl)
    if (ok) {
      setCopiedCurlKey(caseKey)
      onNotify('已复制脱敏 cURL 命令到剪贴板')
      setTimeout(() => setCopiedCurlKey((prev) => (prev === caseKey ? null : prev)), 2000)
    } else {
      onNotify('复制 cURL 失败，请手动选中文本复制')
    }
  }

  const handleDownload = async (kind: 'xlsx' | 'pytest') => {
    if (!selectedRunId) return
    setDownloadingKey(kind)
    try {
      if (kind === 'xlsx') {
        await downloadFile(
          `/api/runs/${selectedRunId}/export/cases.xlsx`,
          `cases_${selectedRunId}.xlsx`,
        )
        onNotify('已开始下载 cases.xlsx')
      } else {
        await downloadFile(
          `/api/runs/${selectedRunId}/export/pytest`,
          `test_${selectedRunId}.py`,
        )
        onNotify('已开始下载 pytest 脚本')
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        onNotify(
          kind === 'xlsx'
            ? '后端暂未提供 cases.xlsx 导出接口 (404)'
            : '未找到该运行的 pytest 导出结果 (404)',
        )
      } else {
        onNotify(`下载失败：${(err as Error).message}`)
      }
    } finally {
      setDownloadingKey(null)
    }
  }

  const handleCopyDraft = async (draft: DefectDraft, idx: number) => {
    const formatted = [
      `Summary: ${draft.title}`,
      `Priority: ${draft.priority}`,
      draft.labels?.length ? `Labels: ${draft.labels.join(', ')}` : null,
      '',
      draft.description_jira,
    ]
      .filter((line) => line !== null)
      .join('\n')

    const ok = await copyTextToClipboard(formatted)
    if (ok) {
      setCopiedIdx(idx)
      onNotify('已复制 Jira 缺陷草稿到剪贴板')
      setTimeout(() => setCopiedIdx((prev) => (prev === idx ? null : prev)), 2000)
    } else {
      onNotify('复制失败，请手动选中文本复制')
    }
  }

  const renderGateBanner = () => {
    const exec = legacyOutputs?.exec
    const gates = legacyOutputs?.gates ?? []
    if (gates.length) {
      const total = exec?.total ?? report?.cases.total ?? 0
      const failed = exec?.failed ?? report?.cases.failed ?? 0
      const passed = Math.max(0, total - failed)
      const isPass = selectedRunVerdict === 'pass' && total > 0 && !failed &&
        gates.every(g => extractNodeVerdict(g).verdict === 'pass')
      if (!selectedRunVerdict) return null
      const reasonText = gates.map(g => {
        const info = extractNodeVerdict(g)
        return `${g.label || g.node_id}：${info.summary}`
      }).join(' · ')

      if (isPass) {
        return (
          <div className="flex items-start gap-2.5 rounded-xl border border-emerald-500/40 bg-emerald-950/30 p-3 text-emerald-300">
            <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">质量门禁：PASS</span>
                <span className="rounded-full border border-emerald-500/40 bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-200">
                  结论：通过
                </span>
              </div>
              <div className="mt-1 text-[11px] opacity-90">
                {reasonText}（通过 {passed}/{total}）
              </div>
            </div>
          </div>
        )
      }

      return (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border-2 border-rose-500 bg-rose-950/50 p-3.5 text-rose-100"
        >
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-bold text-rose-100">质量门禁：BLOCK</span>
              <span className="rounded-full bg-rose-500 px-2 py-0.5 text-[10px] font-bold text-white">
                拦截
              </span>
              {isNoCases && (
                <span className="rounded-full border border-amber-500/50 bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
                  未执行
                </span>
              )}
            </div>
            <div className="mt-1 text-xs font-medium text-rose-200">{reasonText}</div>
            {!isNoCases && total > 0 && (
              <div className="mt-1 text-[11px] text-rose-300">
                接口用例：通过 {passed} / 共 {total}（失败 {failed}）
              </div>
            )}
          </div>
        </div>
      )
    }

    if (isNoCases) {
      return (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/50 bg-amber-950/30 p-3 text-amber-200">
          <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
          <div>
            <div className="flex items-center gap-2 font-semibold">
              <span>测试结论：未执行</span>
              <span className="rounded-full border border-amber-500/40 bg-amber-500/20 px-2 py-0.5 text-[10px]">
                未执行
              </span>
            </div>
            <div className="mt-0.5 text-[11px] opacity-90">未执行任何接口用例，无通过率</div>
          </div>
        </div>
      )
    }

    if (exec?.verdict === 'fail' || (exec && exec.failed > 0)) {
      return (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border-2 border-rose-500 bg-rose-950/50 p-3 text-rose-100"
        >
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
          <div>
            <div className="flex items-center gap-2 font-bold">
              <span>接口执行结论：拦截</span>
              <span className="rounded-full bg-rose-500 px-2 py-0.5 text-[10px] font-bold text-white">
                拦截
              </span>
            </div>
            <div className="mt-0.5 text-[11px] text-rose-200">
              存在 {exec.failed} 条失败用例（共 {exec.total} 条）
            </div>
          </div>
        </div>
      )
    }

    return null
  }

  return (
    <div className="space-y-4">
      {/* Run History Selector */}
      <section className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-semibold text-slate-200">
            <History className="h-3.5 w-3.5 text-indigo-400" />
            <span>运行历史 ({runs.length})</span>
          </div>
          <div className="flex items-center gap-2">
            {workflowId && (
              <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-slate-400">
                <input
                  type="checkbox"
                  checked={filterByWorkflow}
                  onChange={(e) => setFilterByWorkflow(e.target.checked)}
                  className="h-3.5 w-3.5 rounded accent-indigo-500"
                />
                仅当前流
              </label>
            )}
            <button
              type="button"
              onClick={() => void loadRuns()}
              disabled={runsLoading}
              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${runsLoading ? 'animate-spin' : ''}`} />
              刷新
            </button>
          </div>
        </div>

        {runsError && (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-950/30 px-2.5 py-2 text-[11px] text-rose-200">
            <span>{runsError}</span>
            <button
              type="button"
              onClick={() => void loadRuns()}
              className="shrink-0 underline hover:text-white"
            >
              重试
            </button>
          </div>
        )}

        {runsLoading && runs.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-4 text-slate-400">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-400" />
            正在加载运行历史...
          </div>
        ) : runs.length === 0 ? (
          <div className="py-4 text-center text-slate-500">
            暂无历史运行记录，点击右上角「运行测试工作流」开始首次测试
          </div>
        ) : (
          <div className="max-h-44 space-y-1.5 overflow-y-auto pr-0.5">
            {runs.map((r) => {
              const isSelected = r.run_id === selectedRunId
              const runVerdict = resolveRunVerdict(r)
              const runIsMock = isRunMockGenerated(r)
              return (
                <button
                  key={r.run_id}
                  type="button"
                  onClick={() => setSelectedRunId(r.run_id)}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-left transition ${
                    isSelected
                      ? 'border-indigo-500/70 bg-indigo-500/15 text-slate-100'
                      : 'border-slate-800 bg-slate-900/60 text-slate-300 hover:border-slate-700 hover:bg-slate-900'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono text-[11px] font-semibold">
                        {r.run_id.slice(0, 12)}
                      </span>
                      {runIsMock && (
                        <span className="shrink-0 rounded-full border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200">
                          Mock
                        </span>
                      )}
                      <span className="truncate text-[11px] text-slate-400">
                        {r.workflow_name || r.workflow_id}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[10px] text-slate-500">
                      {formatDateTime(r.created_at)}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                    <span
                      title="工作流执行状态"
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${executionStatusBadgeClass(
                        r.status,
                        runVerdict,
                      )}`}
                    >
                      执行:{executionStatusLabel(r.status)}
                    </span>
                    {runVerdict && (
                      <span
                        title="测试结论"
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${verdictBadgeClass(
                          runVerdict,
                        )}`}
                      >
                        结论:{verdictLabel(runVerdict)}
                      </span>
                    )}
                  </div>
                </button>
              )
            })}
          </div>
        )}
      </section>

      {/* Selected Run Report */}
      {!selectedRunId ? (
        <div className="rounded-xl border border-slate-800 bg-slate-950/40 p-6 text-center text-slate-500">
          请从上方选择一条运行记录以查看测试报告与缺陷草稿
        </div>
      ) : (
        <>
          {/* Actions & Header */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/70 p-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-mono text-xs font-semibold text-slate-100">
                  Run {selectedRunId.slice(0, 12)}
                </span>
                {report && (
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${executionStatusBadgeClass(
                      report.status,
                      selectedRunVerdict,
                    )}`}
                  >
                    执行状态：{executionStatusLabel(report.status)}
                  </span>
                )}
                {selectedRunVerdict && (
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${verdictBadgeClass(
                      selectedRunVerdict,
                    )}`}
                  >
                    测试结论：{verdictLabel(selectedRunVerdict)}
                  </span>
                )}
                {selectedRunIsMock && (
                  <span
                    title="本次运行的测试用例由本地 Mock 模式生成（未调用云端模型）"
                    className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-200"
                  >
                    Mock 生成
                  </span>
                )}
                {environmentAttribution && (
                  <span
                    title={environmentAttribution.tooltipText}
                    className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                      environmentAttribution.isMixed
                        ? 'border-amber-500/40 bg-amber-500/15 text-amber-200'
                        : 'border-indigo-500/40 bg-indigo-500/15 text-indigo-200'
                    }`}
                  >
                    {environmentAttribution.summaryText}
                  </span>
                )}
              </div>
              <div className="mt-1 text-[11px] text-slate-400">
                开始：{formatDateTime(report?.created_at || selectedRunDetail?.created_at)}
                {report?.finished_at ? ` · 结束：${formatDateTime(report.finished_at)}` : ''}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={downloadingKey === 'xlsx'}
                onClick={() => void handleDownload('xlsx')}
                className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-950/40 px-2.5 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-900/50 disabled:opacity-50"
              >
                {downloadingKey === 'xlsx' ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <FileSpreadsheet className="h-3 w-3" />
                )}
                下载 cases.xlsx
              </button>
              <button
                type="button"
                disabled={downloadingKey === 'pytest'}
                onClick={() => void handleDownload('pytest')}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                {downloadingKey === 'pytest' ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Download className="h-3 w-3" />
                )}
                下载 pytest
              </button>
              <button
                type="button"
                onClick={() => void loadRunDetails(selectedRunId)}
                disabled={reportLoading}
                className="rounded-lg border border-slate-700 bg-slate-900 p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                title="重新加载当前报告"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${reportLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {reportNotice && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-950/20 px-3 py-2 text-[11px] text-amber-200">
              {reportNotice}
            </div>
          )}

          {reportError && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-[11px] text-rose-200">
              <div className="flex items-center gap-1.5">
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                <span>{reportError}</span>
              </div>
              <button
                type="button"
                onClick={() => void loadRunDetails(selectedRunId)}
                className="shrink-0 underline hover:text-white"
              >
                重试
              </button>
            </div>
          )}

          {/* Report Stats */}
          {reportLoading && !report ? (
            <div className="flex items-center justify-center gap-2 py-6 text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
              正在加载测试报告...
            </div>
          ) : report ? (
            <div className="space-y-4">
              {/* Gate Banner (no threshold wording, BLOCK clearly red, empty set shows 未执行) */}
              {renderGateBanner()}

              {/* AI Case Generation Failure Diagnosis + Explicit Mock Rerun CTA (LLM failures only) */}
              {failedAiGenNodes.length > 0 && (
                <section
                  role="alert"
                  className="space-y-2.5 rounded-xl border border-rose-500/50 bg-rose-950/35 p-3.5 text-rose-100"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-semibold text-rose-100">
                      <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
                      <span>
                        {hasLlmFailureForMockFallback
                          ? 'AI 用例生成失败诊断'
                          : 'AI 用例生成节点执行失败'}
                      </span>
                    </div>
                    {hasLlmFailureForMockFallback && (
                      <span className="rounded-full border border-rose-500/45 bg-rose-500/20 px-2 py-0.5 text-[10px] font-medium text-rose-200">
                        未自动降级 Mock
                      </span>
                    )}
                  </div>

                  <div className="space-y-2">
                    {failedAiGenNodes.map((item) => {
                      const itemKindLabel = formatLLMErrorKind(item.llmErrorKind)
                      return (
                        <div
                          key={item.nodeId}
                          className="rounded-lg border border-rose-500/35 bg-slate-950/70 p-2.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-semibold text-rose-200">
                                {item.label}{' '}
                                <span className="font-mono font-normal text-slate-400">
                                  ({item.nodeId})
                                </span>
                              </span>
                              {itemKindLabel && (
                                <span className="rounded border border-rose-500/45 bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-medium text-rose-200">
                                  {itemKindLabel}
                                </span>
                              )}
                            </div>
                            {item.durationMs !== null && (
                              <span className="font-mono text-[10px] text-slate-400">
                                {formatDuration(item.durationMs)}
                              </span>
                            )}
                          </div>
                          <div className="mt-1.5 whitespace-pre-wrap break-words text-xs leading-relaxed text-rose-200">
                            {item.diagnosis}
                          </div>
                        </div>
                      )
                    })}
                  </div>

                  {hasLlmFailureForMockFallback && (
                    <>
                      <div className="text-[11px] leading-relaxed text-rose-200/90">
                        正常执行不会静默回退为 Mock。可先检查模型配置并测试连接，或手动点击下方按钮改用 Mock 生成重跑。注意：
                        {isHistoricalOtherWorkflow
                          ? '重跑将使用该工作流当前最新保存配置执行（不回放历史快照，也不会修改已保存的模型配置）。'
                          : '重跑将保存并使用当前画布最新配置执行（不回放历史快照，也不会修改已保存的模型配置）。'}
                      </div>

                      <div className="flex flex-wrap items-center gap-2 pt-0.5">
                        {onRerunWithMock && (
                          <button
                            type="button"
                            disabled={running}
                            onClick={() => void onRerunWithMock(selectedRunDetail?.workflow_id)}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {running ? (
                              <>
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                正在重跑...
                              </>
                            ) : (
                              <>
                                <RotateCcw className="h-3.5 w-3.5" />
                                改用 Mock 生成重跑
                              </>
                            )}
                          </button>
                        )}
                        {onOpenSettings && (
                          <button
                            type="button"
                            onClick={onOpenSettings}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
                          >
                            <KeyRound className="h-3.5 w-3.5 text-indigo-400" />
                            检查模型配置
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </section>
              )}

              {/* KPI Grid */}
              <div className="grid grid-cols-2 gap-2.5">
                {/* Case Pass Rate / Empty Set */}
                <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                  <div className="text-[11px] text-slate-400">
                    {isNoCases ? '接口用例执行' : '用例通过率'}
                  </div>
                  {isNoCases ? (
                    <>
                      <div className="mt-1 flex items-center gap-2">
                        <span className="text-base font-bold text-amber-300">未执行</span>
                        <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-200">
                          0 条
                        </span>
                      </div>
                      <div className="mt-1 text-[11px] text-slate-400">
                        未执行任何接口用例，无通过率
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="mt-1 flex items-baseline gap-2">
                        <span
                          className={`font-mono text-lg font-bold ${
                            report.cases.failed > 0 ? 'text-rose-300' : 'text-slate-100'
                          }`}
                        >
                          {normalizedRates?.passRatePct !== null &&
                          normalizedRates?.passRatePct !== undefined
                            ? `${normalizedRates.passRatePct}%`
                            : '-'}
                        </span>
                        <span className="text-[11px] text-slate-400">
                          {report.cases.passed}/{report.cases.total}
                        </span>
                      </div>
                      <div className="mt-1 text-[11px]">
                        <span className="text-emerald-400">通过 {report.cases.passed}</span>
                        <span className="mx-1.5 text-slate-600">·</span>
                        <span
                          className={report.cases.failed > 0 ? 'text-rose-400' : 'text-slate-400'}
                        >
                          失败 {report.cases.failed}
                        </span>
                        {skippedCaseCount > 0 && (
                          <span className="ml-1 text-amber-300">（含跳过 {skippedCaseCount}）</span>
                        )}
                      </div>
                    </>
                  )}
                </div>

                {/* Previous-Run Delta */}
                <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                  <div className="text-[11px] text-slate-400">对比上次运行</div>
                  {isNoCases ? (
                    <div className="mt-2 text-[11px] text-slate-500">当前未执行，无通过率对比</div>
                  ) : report.previous ? (
                    <>
                      <div className="mt-1 flex items-center gap-1.5">
                        {normalizedRates?.deltaPct !== null &&
                        normalizedRates?.deltaPct !== undefined ? (
                          <>
                            {normalizedRates.deltaPct > 0 ? (
                              <TrendingUp className="h-4 w-4 text-emerald-400" />
                            ) : normalizedRates.deltaPct < 0 ? (
                              <TrendingDown className="h-4 w-4 text-rose-400" />
                            ) : null}
                            <span
                              className={`font-mono text-base font-bold ${
                                normalizedRates.deltaPct > 0
                                  ? 'text-emerald-300'
                                  : normalizedRates.deltaPct < 0
                                    ? 'text-rose-300'
                                    : 'text-slate-300'
                              }`}
                            >
                              {normalizedRates.deltaPct > 0 ? '+' : ''}
                              {normalizedRates.deltaPct}%
                            </span>
                          </>
                        ) : (
                          <span className="font-mono text-base font-bold text-slate-400">-</span>
                        )}
                      </div>
                      <div className="mt-1 truncate font-mono text-[10px] text-slate-400">
                        上次 {report.previous.run_id.slice(0, 8)} (
                        {normalizedRates?.prevPassRatePct !== null &&
                        normalizedRates?.prevPassRatePct !== undefined
                          ? `${normalizedRates.prevPassRatePct}%`
                          : '未执行'}
                        )
                      </div>
                    </>
                  ) : (
                    <div className="mt-2 text-[11px] text-slate-500">无历史运行对比</div>
                  )}
                </div>

                {/* Duration */}
                <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                  <div className="flex items-center gap-1 text-[11px] text-slate-400">
                    <Clock className="h-3 w-3" /> 执行总耗时
                  </div>
                  <div className="mt-1 font-mono text-base font-bold text-slate-100">
                    {formatDuration(report.duration_ms)}
                  </div>
                </div>

                {/* Node Counts */}
                <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                  <div className="text-[11px] text-slate-400">节点状态 ({report.nodes.total})</div>
                  <div className="mt-1.5 flex flex-wrap gap-1 text-[10px]">
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 text-slate-200">
                      完成 {report.nodes.success}
                    </span>
                    <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-rose-300">
                      失败 {report.nodes.failed}
                    </span>
                    {report.nodes.paused > 0 && (
                      <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-300">
                        暂停 {report.nodes.paused}
                      </span>
                    )}
                    {report.nodes.running > 0 && (
                      <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-sky-300">
                        运行 {report.nodes.running}
                      </span>
                    )}
                    {report.nodes.skipped > 0 && (
                      <span className="rounded bg-slate-800 px-1.5 py-0.5 text-slate-400">
                        跳过 {report.nodes.skipped}
                      </span>
                    )}
                    {report.nodes.pending > 0 && (
                      <span className="rounded bg-slate-800 px-1.5 py-0.5 text-slate-400">
                        待行 {report.nodes.pending}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* API Execution Case Details with Per-Case Evidence Expansion */}
              {(legacyOutputs?.exec !== undefined || caseResults.length > 0) && (
                <section className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-slate-200">
                        接口用例执行明细 ({caseResults.length})
                      </span>
                      {(selectedRunIsMock || caseResults.some((r) => isCaseMockGenerated(r))) && (
                        <span
                          title="以下接口用例由本地 Mock 模式生成"
                          className="rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-200"
                        >
                          Mock 生成用例
                        </span>
                      )}
                      {environmentAttribution &&
                        (!environmentAttribution.isMixed ? (
                          <span
                            title={environmentAttribution.tooltipText}
                            className="inline-flex items-center gap-1 rounded-md border border-indigo-500/30 bg-indigo-500/10 px-2 py-0.5 text-[11px] text-indigo-200"
                          >
                            <span className="font-medium">
                              环境：{environmentAttribution.entries[0].name || '默认'}
                            </span>
                            {environmentAttribution.entries[0].base_url && (
                              <span className="max-w-[220px] truncate font-mono text-[10px] text-slate-400">
                                {environmentAttribution.entries[0].base_url}
                              </span>
                            )}
                          </span>
                        ) : (
                          <div
                            title={environmentAttribution.tooltipText}
                            className="flex flex-wrap items-center gap-1"
                          >
                            <span className="rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-200">
                              多环境（{environmentAttribution.entries.length}）
                            </span>
                            {environmentAttribution.entries.map((env, envIdx) => (
                              <span
                                key={`${env.name}-${env.base_url}-${envIdx}`}
                                title={env.base_url || env.label}
                                className="inline-flex items-center gap-1 rounded-md border border-indigo-500/30 bg-indigo-500/10 px-2 py-0.5 text-[11px] text-indigo-200"
                              >
                                <span className="font-medium">{env.label}</span>
                                {env.base_url && env.name && (
                                  <span className="max-w-[160px] truncate font-mono text-[10px] text-slate-400">
                                    {env.base_url}
                                  </span>
                                )}
                              </span>
                            ))}
                          </div>
                        ))}
                    </div>
                    {caseResults.length > 0 && (
                      <div className="flex items-center gap-1.5 text-[11px]">
                        <button
                          type="button"
                          onClick={() => setAllCasesExpanded(true)}
                          className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-slate-300 hover:bg-slate-800"
                        >
                          全部展开
                        </button>
                        <button
                          type="button"
                          onClick={() => setAllCasesExpanded(false)}
                          className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-slate-300 hover:bg-slate-800"
                        >
                          全部收起
                        </button>
                      </div>
                    )}
                  </div>

                  {caseResults.length === 0 ? (
                    <div className="rounded-xl border border-amber-500/40 bg-amber-950/20 px-3 py-4 text-center text-xs text-amber-200">
                      未执行任何接口用例（0 条启用用例）
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {caseResults.map((r, idx) => {
                        const caseKey = `${selectedRunId}:${r.id || idx}:${idx}`
                        const isExpanded = Boolean(expandedCases[caseKey])
                        const caseStatus: 'passed' | 'failed' | 'skipped' =
                          r.status === 'skipped'
                            ? 'skipped'
                            : r.status === 'passed'
                              ? 'passed'
                              : r.status === 'failed'
                                ? 'failed'
                                : r.passed
                                  ? 'passed'
                                  : 'failed'
                        const isPassed = caseStatus === 'passed'
                        const isSkipped = caseStatus === 'skipped'
                        const scenarioName =
                          typeof r.scenario === 'string' ? r.scenario.trim() : ''
                        const assertions: AssertionResult[] = Array.isArray(r.assertions)
                          ? r.assertions
                          : []
                        const passedAssertions = assertions.filter((a) => a.passed).length
                        const statusMatched =
                          r.actual_status !== null &&
                          r.actual_status !== undefined &&
                          r.actual_status === r.expected_status

                        const reqEv = r.request_evidence
                        const respEv = r.response_evidence
                        const respBodyText =
                          respEv && respEv.body !== undefined && respEv.body !== null
                            ? formatEvidenceBlock(respEv.body)
                            : ''
                        const extractedEntries = hasRecordEntries(r.extracted_vars)
                          ? Object.entries(r.extracted_vars)
                          : []
                        const apiFailureTaxonomy = caseStatus === 'failed'
                          ? resolveApiFailureTaxonomy(r)
                          : null
                        const apiHealingEvents = getApiCaseHealingEvents(r)

                        return (
                          <div
                            key={caseKey}
                            className={`rounded-xl border transition ${
                              isPassed
                                ? 'border-slate-800 bg-slate-950/70'
                                : isSkipped
                                  ? 'border-amber-500/40 bg-amber-950/20'
                                  : 'border-rose-500/45 bg-rose-950/15'
                            }`}
                          >
                            {/* Case Summary Row (click to expand evidence) */}
                            <button
                              type="button"
                              onClick={() => toggleCaseExpanded(caseKey)}
                              aria-expanded={isExpanded}
                              className="flex w-full items-start gap-2 p-2.5 text-left hover:bg-slate-900/40"
                            >
                              <span className="mt-0.5 shrink-0 text-slate-400">
                                {isExpanded ? (
                                  <ChevronDown className="h-4 w-4" />
                                ) : (
                                  <ChevronRight className="h-4 w-4" />
                                )}
                              </span>
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                    <span className="truncate font-medium text-slate-100">
                                      {String(r.id || `Case-${idx + 1}`)} · {String(r.title || '')}
                                    </span>
                                    {(selectedRunIsMock || isCaseMockGenerated(r)) && (
                                      <span className="shrink-0 rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200">
                                        Mock
                                      </span>
                                    )}
                                    {scenarioName && (
                                      <span className="shrink-0 rounded border border-sky-500/35 bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-300">
                                        场景：{scenarioName}
                                      </span>
                                    )}
                                    {caseStatus === 'failed' && apiFailureTaxonomy?.category && (
                                      <FailureCategoryBadge
                                        category={apiFailureTaxonomy.category}
                                      />
                                    )}
                                    {apiHealingEvents.length > 0 && (
                                      <HealingSummaryBadge events={apiHealingEvents} />
                                    )}
                                  </div>
                                  <div className="flex shrink-0 items-center gap-1.5">
                                    {assertions.length > 0 && (
                                      <span
                                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                                          passedAssertions === assertions.length
                                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                                            : 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                                        }`}
                                      >
                                        断言 {passedAssertions}/{assertions.length}
                                      </span>
                                    )}
                                    <span
                                      className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                                        isPassed
                                          ? 'bg-emerald-500/20 text-emerald-300'
                                          : isSkipped
                                            ? 'border border-amber-500/40 bg-amber-500/15 text-amber-300'
                                            : 'bg-rose-500/25 text-rose-200'
                                      }`}
                                    >
                                      {isPassed ? 'PASS' : isSkipped ? 'SKIPPED' : 'FAIL'}
                                    </span>
                                  </div>
                                </div>

                                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-slate-400">
                                  <span className="text-indigo-300">{String(r.method)}</span>
                                  <span className="break-all text-slate-300">
                                    {reqEv?.url ||
                                      (r.status
                                        ? r.url || '未发送请求'
                                        : '旧版 URL 未核实脱敏，已隐藏')}
                                  </span>
                                  {isSkipped ? (
                                    <span className="text-amber-300">已跳过（零请求）</span>
                                  ) : (
                                    <>
                                      <span>
                                        → HTTP{' '}
                                        <span
                                          className={
                                            statusMatched ? 'text-emerald-300' : 'text-rose-300'
                                          }
                                        >
                                          {r.actual_status ?? 'ERR'}
                                        </span>{' '}
                                        (期望 {r.expected_status})
                                      </span>
                                      <span>({r.duration_ms}ms)</span>
                                    </>
                                  )}
                                </div>

                                {extractedEntries.length > 0 && (
                                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                    <span className="text-[10px] font-medium text-slate-400">
                                      提取变量：
                                    </span>
                                    {extractedEntries.map(([varKey, varVal]) => (
                                      <span
                                        key={varKey}
                                        className="inline-flex items-center gap-1 rounded border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 font-mono text-[10px] text-indigo-200"
                                      >
                                        <span className="text-indigo-300">{varKey}</span>
                                        <span className="text-slate-500">=</span>
                                        <span className="max-w-[180px] truncate">
                                          {formatEvidenceValue(varVal)}
                                        </span>
                                      </span>
                                    ))}
                                  </div>
                                )}

                                {isSkipped && r.error && (
                                  <div className="mt-1.5 flex items-start gap-1.5 rounded-md border border-amber-500/35 bg-amber-950/30 px-2 py-1 text-[11px] text-amber-200">
                                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                                    <span className="break-words">{r.error}</span>
                                  </div>
                                )}

                                {!isPassed && !isSkipped && r.error && (
                                  <div className="mt-1.5 flex items-start gap-1.5 rounded-md border border-rose-500/30 bg-rose-950/35 px-2 py-1 text-[11px] text-rose-200">
                                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                                    <span className="break-words">
                                      {reqEv || r.status
                                        ? r.error
                                        : '旧版错误详情未核实脱敏，已隐藏'}
                                    </span>
                                  </div>
                                )}
                              </div>
                            </button>

                            {/* Failure Taxonomy & Suggestion Panel (outside summary button, visible without expanding) */}
                            {caseStatus === 'failed' && apiFailureTaxonomy?.hasAny && (
                              <div className="px-2.5 pb-2.5">
                                <FailureDiagnosisPanel
                                  category={apiFailureTaxonomy.category}
                                  diagnosis={apiFailureTaxonomy.diagnosis}
                                  suggestion={apiFailureTaxonomy.suggestion}
                                />
                              </div>
                            )}

                            {/* Healing / Pre-repair Events Panel (outside summary button, visible when present) */}
                            {apiHealingEvents.length > 0 && (
                              <div className="px-2.5 pb-2.5">
                                <HealingEventsPanel
                                  events={apiHealingEvents}
                                  keyPrefix={caseKey}
                                />
                              </div>
                            )}

                            {/* Expanded Evidence Body */}
                            {isExpanded && (
                              <div className="space-y-3 border-t border-slate-800/80 px-3 py-3 text-[11px]">
                                {/* Toolbar + Copy cURL */}
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="text-[10px] text-slate-400">
                                    {isSkipped
                                      ? '该用例因上游失败被跳过（零请求发出）'
                                      : reqEv && respEv
                                        ? '证据面板（敏感字段已脱敏为 ***）'
                                        : r.status
                                          ? '证据面板（请求未发出或无响应）'
                                          : '证据面板（未核实脱敏的旧版内容已隐藏）'}
                                  </span>
                                  {r.curl ? (
                                    <button
                                      type="button"
                                      onClick={() => void handleCopyCurl(r.curl!, caseKey)}
                                      className="inline-flex items-center gap-1 rounded-lg border border-indigo-500/40 bg-indigo-500/15 px-2.5 py-1 text-[11px] font-medium text-indigo-200 hover:bg-indigo-500/25"
                                    >
                                      {copiedCurlKey === caseKey ? (
                                        <>
                                          <Check className="h-3.5 w-3.5 text-emerald-400" />
                                          已复制 cURL
                                        </>
                                      ) : (
                                        <>
                                          <Copy className="h-3.5 w-3.5" />
                                          复制 cURL
                                        </>
                                      )}
                                    </button>
                                  ) : (
                                    <span className="text-[10px] text-slate-500">
                                      当前记录未包含 cURL 命令
                                    </span>
                                  )}
                                </div>

                                {/* Extracted Variables Detail */}
                                {extractedEntries.length > 0 && (
                                  <div className="space-y-1.5">
                                    <div className="font-semibold text-slate-300">
                                      提取变量（已脱敏）
                                    </div>
                                    <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-slate-800 bg-slate-950/80 p-2 font-mono text-[10px] text-slate-300">
                                      {formatEvidenceBlock(r.extracted_vars)}
                                    </pre>
                                  </div>
                                )}

                                {/* Assertions Detail (Expected vs Actual) */}
                                <div className="space-y-1.5">
                                  <div className="font-semibold text-slate-300">
                                    断言明细（期望 vs 实际）
                                  </div>
                                  {isSkipped ? (
                                    <div className="rounded-lg border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-[11px] text-amber-200">
                                      该用例因上游失败跳过，未发送请求，未执行状态码与字段断言。
                                    </div>
                                  ) : (
                                    <>
                                      <div className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-900/60">
                                        <table className="w-full border-collapse text-left text-[11px]">
                                          <thead className="border-b border-slate-800 bg-slate-900 text-[10px] text-slate-400">
                                            <tr>
                                              <th className="px-2 py-1.5 font-medium">结果</th>
                                              <th className="px-2 py-1.5 font-medium">路径 / 算子</th>
                                              <th className="px-2 py-1.5 font-medium">期望值</th>
                                              <th className="px-2 py-1.5 font-medium">实际值</th>
                                              <th className="px-2 py-1.5 font-medium">说明</th>
                                            </tr>
                                          </thead>
                                          <tbody className="divide-y divide-slate-800/70">
                                            {/* Status code row */}
                                            <tr>
                                              <td className="whitespace-nowrap px-2 py-1.5">
                                                <span
                                                  className={`inline-block rounded px-1.5 py-0.5 font-mono text-[10px] ${
                                                    statusMatched
                                                      ? 'bg-emerald-500/20 text-emerald-300'
                                                      : 'bg-rose-500/25 text-rose-200'
                                                  }`}
                                                >
                                                  {statusMatched ? '通过' : '失败'}
                                                </span>
                                              </td>
                                              <td className="whitespace-nowrap px-2 py-1.5 font-mono text-slate-200">
                                                HTTP status
                                              </td>
                                              <td className="px-2 py-1.5 font-mono text-slate-200">
                                                {r.expected_status}
                                              </td>
                                              <td className="px-2 py-1.5 font-mono text-slate-200">
                                                {r.actual_status ?? '无响应'}
                                              </td>
                                              <td
                                                className={`px-2 py-1.5 ${
                                                  statusMatched ? 'text-slate-400' : 'text-rose-300'
                                                }`}
                                              >
                                                {statusMatched
                                                  ? '状态码匹配'
                                                  : `状态码不匹配：期望 ${r.expected_status}，实际 ${r.actual_status ?? '无响应'}`}
                                              </td>
                                            </tr>

                                            {/* Field assertions */}
                                            {assertions.map((a, aIdx) => (
                                              <tr
                                                key={`${a.path}-${a.op}-${aIdx}`}
                                                className={a.passed ? '' : 'bg-rose-950/25'}
                                              >
                                                <td className="whitespace-nowrap px-2 py-1.5">
                                                  <span
                                                    className={`inline-block rounded px-1.5 py-0.5 font-mono text-[10px] ${
                                                      a.passed
                                                        ? 'bg-emerald-500/20 text-emerald-300'
                                                        : 'bg-rose-500/25 text-rose-200'
                                                    }`}
                                                  >
                                                    {a.passed ? '通过' : '失败'}
                                                  </span>
                                                </td>
                                                <td className="px-2 py-1.5 font-mono">
                                                  <div className="text-slate-100">{a.path}</div>
                                                  <span className="rounded bg-slate-800 px-1 py-0.5 text-[10px] text-indigo-300">
                                                    {a.op}
                                                  </span>
                                                </td>
                                                <td className="max-w-[140px] break-all px-2 py-1.5 font-mono text-slate-200">
                                                  {a.op === 'exists'
                                                    ? '路径存在'
                                                    : formatEvidenceValue(a.expected)}
                                                </td>
                                                <td className="max-w-[140px] break-all px-2 py-1.5 font-mono text-slate-200">
                                                  {formatEvidenceValue(a.actual)}
                                                </td>
                                                <td
                                                  className={`px-2 py-1.5 ${
                                                    a.passed ? 'text-slate-400' : 'text-rose-200'
                                                  }`}
                                                >
                                                  {a.message}
                                                </td>
                                              </tr>
                                            ))}
                                          </tbody>
                                        </table>
                                      </div>
                                      {assertions.length === 0 && (
                                        <div className="text-[10px] text-slate-500">
                                          未配置字段断言（仅校验 HTTP 状态码）
                                        </div>
                                      )}
                                    </>
                                  )}
                                </div>

                                {/* Masked Request Evidence */}
                                <div className="space-y-1.5">
                                  <div className="font-semibold text-slate-300">
                                    {reqEv ? '请求证据（已脱敏）' : '请求证据不可用'}
                                  </div>
                                  <div className="space-y-1.5 rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
                                    <div className="break-all font-mono text-slate-200">
                                      <span className="mr-1.5 font-semibold text-indigo-300">
                                        {reqEv?.method || r.method}
                                      </span>
                                      <span>{reqEv?.url || '未提供已脱敏 URL'}</span>
                                    </div>
                                    {hasRecordEntries(reqEv?.headers) && (
                                      <div>
                                        <div className="mb-0.5 text-[10px] text-slate-400">
                                          Request Headers
                                        </div>
                                        <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded border border-slate-800 bg-slate-950/80 p-2 font-mono text-[10px] text-slate-300">
                                          {formatEvidenceBlock(reqEv.headers)}
                                        </pre>
                                      </div>
                                    )}
                                    {reqEv && reqEv.payload !== null && reqEv.payload !== undefined && (
                                      <div>
                                        <div className="mb-0.5 text-[10px] text-slate-400">
                                          Request Payload
                                        </div>
                                        <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded border border-slate-800 bg-slate-950/80 p-2 font-mono text-[10px] text-slate-300">
                                          {JSON.stringify(reqEv.payload, null, 2)}
                                        </pre>
                                      </div>
                                    )}
                                    {!hasRecordEntries(reqEv?.headers) &&
                                      (reqEv?.payload === null || reqEv?.payload === undefined) && (
                                        <div className="text-[10px] text-slate-500">
                                          无自定义请求头与请求体
                                        </div>
                                      )}
                                  </div>
                                </div>

                                {/* Masked Response Evidence */}
                                <div className="space-y-1.5">
                                  <div className="font-semibold text-slate-300">
                                    {respEv ? '响应证据（已脱敏）' : '响应证据不可用'}
                                  </div>
                                  <div className="space-y-1.5 rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
                                    <div className="font-mono text-slate-200">
                                      Status:{' '}
                                      <span
                                        className={
                                          statusMatched ? 'text-emerald-300' : 'text-rose-300'
                                        }
                                      >
                                        {respEv?.status ?? r.actual_status ?? '无响应'}
                                      </span>
                                    </div>
                                    {hasRecordEntries(respEv?.headers) && (
                                      <div>
                                        <div className="mb-0.5 text-[10px] text-slate-400">
                                          Response Headers
                                        </div>
                                        <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded border border-slate-800 bg-slate-950/80 p-2 font-mono text-[10px] text-slate-300">
                                          {formatEvidenceBlock(respEv.headers)}
                                        </pre>
                                      </div>
                                    )}
                                    <div>
                                      <div className="mb-0.5 text-[10px] text-slate-400">
                                        Response Body
                                      </div>
                                      {respBodyText ? (
                                        <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all rounded border border-slate-800 bg-slate-950/80 p-2 font-mono text-[10px] leading-relaxed text-slate-300">
                                          {respBodyText}
                                        </pre>
                                      ) : (
                                        <div className="text-[10px] text-slate-500">
                                          （空响应体）
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                </div>

                                {/* cURL Command Preview */}
                                {r.curl && (
                                  <div className="space-y-1">
                                    <div className="flex items-center gap-1 text-[10px] font-medium text-slate-400">
                                      <Terminal className="h-3 w-3" />
                                      cURL（脱敏可复现）
                                    </div>
                                    <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-slate-800 bg-slate-950/80 p-2 font-mono text-[10px] text-slate-300">
                                      {r.curl}
                                    </pre>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </section>
              )}

              {/* Node Detail Table */}
              <section>
                <div className="mb-2 font-semibold text-slate-300">节点执行明细</div>
                {report.node_details.length === 0 ? (
                  <div className="rounded-lg border border-slate-800 bg-slate-950/50 py-4 text-center text-slate-500">
                    暂无节点执行明细
                  </div>
                ) : (
                  <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950/70">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead className="border-b border-slate-800 bg-slate-900/90 text-[11px] text-slate-400">
                        <tr>
                          <th className="px-3 py-2 font-medium">节点</th>
                          <th className="px-3 py-2 font-medium">执行状态 / 结论</th>
                          <th className="px-3 py-2 text-right font-medium">耗时</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/70">
                        {report.node_details.map((nd) => {
                          const nodeState = selectedRunDetail?.node_states?.[nd.node_id]
                          const nodeVerdictInfo = extractNodeVerdict(nodeState)
                          const nodeIsMock = isNodeMockGenerated(nodeState)
                          return (
                            <tr key={nd.node_id} className="hover:bg-slate-900/50">
                              <td className="px-3 py-2">
                                <div className="font-medium text-slate-200">
                                  {nd.label || nd.node_id}
                                </div>
                                {nd.label && (
                                  <div className="font-mono text-[10px] text-slate-500">
                                    {nd.node_id}
                                  </div>
                                )}
                                {nodeState?.error && (
                                  <div className="mt-1 whitespace-pre-wrap break-words text-[11px] leading-snug text-rose-300">
                                    {nodeState.error}
                                  </div>
                                )}
                              </td>
                              <td className="px-3 py-2">
                                <div className="flex flex-wrap items-center gap-1">
                                  <span
                                    className={`inline-block rounded-full border px-2 py-0.5 text-[10px] ${executionStatusBadgeClass(
                                      nd.status,
                                      nodeVerdictInfo.verdict,
                                    )}`}
                                  >
                                    {executionStatusLabel(nd.status)}
                                  </span>
                                  {nodeIsMock && (
                                    <span className="inline-block rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-200">
                                      Mock 生成
                                    </span>
                                  )}
                                  {nodeVerdictInfo.verdict && (
                                    <span
                                      className={`inline-block rounded-full border px-2 py-0.5 text-[10px] ${verdictBadgeClass(
                                        nodeVerdictInfo.verdict,
                                      )}`}
                                    >
                                      {verdictLabel(nodeVerdictInfo.verdict)}
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-[11px] text-slate-300">
                                {formatDuration(nd.duration_ms)}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* Screenshot / Artifact Previews (click to enlarge) */}
              {screenshots.length > 0 && (
                <section>
                  <div className="mb-2 flex items-center justify-between">
                    <span className="font-semibold text-slate-300">
                      页面截图与执行产物（点击放大）
                    </span>
                    <span className="text-[11px] text-slate-500">{screenshots.length} 项</span>
                  </div>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    {screenshots.map((art) => (
                      <button
                        key={art.url}
                        type="button"
                        onClick={() => onPreviewScreenshot(art)}
                        className="group relative overflow-hidden rounded-xl border border-slate-700 bg-slate-950 text-left transition hover:border-indigo-400"
                      >
                        <img
                          src={art.url}
                          alt={art.label}
                          className="h-32 w-full object-cover transition group-hover:scale-[1.02]"
                        />
                        <div className="flex items-center justify-between gap-2 bg-slate-900/90 px-2.5 py-1.5">
                          <span className="truncate text-[11px] text-slate-200">{art.label}</span>
                          <Maximize2 className="h-3.5 w-3.5 shrink-0 text-slate-400 group-hover:text-indigo-300" />
                        </div>
                      </button>
                    ))}
                  </div>
                  {Array.isArray(legacyOutputs?.ui?.console_errors) &&
                    legacyOutputs.ui.console_errors.length > 0 && (
                      <div className="mt-2 rounded-lg bg-rose-950/40 p-2 font-mono text-[10px] text-rose-300">
                        Console Errors: {(legacyOutputs.ui.console_errors as string[]).join(' | ')}
                      </div>
                    )}
                </section>
              )}

              {/* Defect Drafts (Jira) */}
              <section className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-semibold text-rose-300">
                    <Bug className="h-4 w-4" />
                    <span>Jira 缺陷草稿 ({drafts.length})</span>
                  </div>
                  <span className="rounded-full border border-amber-500/40 bg-amber-950/40 px-2 py-0.5 text-[10px] font-medium text-amber-200">
                    草稿，需人工确认后提交 Jira
                  </span>
                </div>

                {draftsNotice && (
                  <div className="rounded-lg border border-amber-500/30 bg-amber-950/20 px-3 py-1.5 text-[11px] text-amber-200">
                    {draftsNotice}
                  </div>
                )}

                {draftsError && (
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 py-2 text-[11px] text-rose-200">
                    <span>{draftsError}</span>
                    <button
                      type="button"
                      onClick={() => void loadRunDetails(selectedRunId)}
                      className="shrink-0 underline hover:text-white"
                    >
                      重试
                    </button>
                  </div>
                )}

                {draftsLoading ? (
                  <div className="flex items-center gap-2 py-4 text-slate-400">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-400" />
                    正在加载缺陷草稿...
                  </div>
                ) : drafts.length === 0 ? (
                  <div className="rounded-xl border border-slate-800 bg-slate-950/50 py-5 text-center text-slate-500">
                    {isNoCases
                      ? '本次运行未执行用例，无缺陷草稿'
                      : '本次运行无失败缺陷，暂无 Jira 缺陷草稿'}
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {drafts.map((draft, idx) => (
                      <div
                        key={`${draft.title}-${idx}`}
                        className="space-y-2 rounded-xl border border-rose-500/30 bg-rose-950/15 p-3"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="rounded bg-rose-500/25 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-rose-200">
                                {draft.priority || 'P1'}
                              </span>
                              <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-200">
                                草稿，需人工确认后提交 Jira
                              </span>
                            </div>
                            <div className="font-semibold text-rose-100">{draft.title}</div>
                          </div>

                          <button
                            type="button"
                            onClick={() => void handleCopyDraft(draft, idx)}
                            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-800"
                          >
                            {copiedIdx === idx ? (
                              <>
                                <Check className="h-3.5 w-3.5 text-emerald-400" />
                                已复制
                              </>
                            ) : (
                              <>
                                <Copy className="h-3.5 w-3.5" />
                                复制草稿
                              </>
                            )}
                          </button>
                        </div>

                        {Array.isArray(draft.labels) && draft.labels.length > 0 && (
                          <div className="flex flex-wrap gap-1">
                            {draft.labels.map((lbl, li) => (
                              <span
                                key={`${lbl}-${li}`}
                                className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300"
                              >
                                #{lbl}
                              </span>
                            ))}
                          </div>
                        )}

                        <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg border border-slate-800 bg-slate-950/80 p-2.5 font-mono text-[11px] leading-relaxed text-slate-300">
                          {draft.description_jira}
                        </pre>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}
