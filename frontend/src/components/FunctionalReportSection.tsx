import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Bug,
  Check,
  CheckCircle2,
  Copy,
  FileSpreadsheet,
  Globe,
  Loader2,
  Pencil,
  PlayCircle,
  RefreshCw,
  ShieldAlert,
  Upload,
} from 'lucide-react'
import { api, downloadFile } from '../api'
import type {
  FunctionalCase,
  FunctionalDefectDraft,
  FunctionalSession,
  FunctionalSessionDetail,
  FunctionalStats,
} from '../types'
import { extractTargetInfo, getTargetSignature } from '../utils/targetUtils'
import {
  extractCaseStepOracles,
  formatStepOracleSummaryZh,
  parseCaseOracle,
} from '../utils/oracleUtils'
import { formatTestDataLines, hasTestData } from '../utils/testDataUtils'
import { SafeTargetUrlLink } from './FunctionalTargetFields'
import { OracleExpectationsDisplay } from './OracleExpectationsDisplay'

interface FunctionalReportSectionProps {
  session: FunctionalSession
  cases: FunctionalCase[]
  stats: FunctionalStats
  refreshSignal?: number
  targetDirty?: boolean
  targetSaving?: boolean
  onEditTarget: () => void
  onConfirmReplaceReview: () => boolean
  onSessionRefreshed: (sessionId: string, detail: FunctionalSessionDetail) => void
  onStatsRefreshed: (sessionId: string, stats: FunctionalStats) => void
  onGoExecute: () => void
  onNotify: (msg: string) => void
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fallback to hidden textarea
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

export function FunctionalReportSection({
  session,
  cases,
  stats,
  refreshSignal = 0,
  targetDirty = false,
  targetSaving = false,
  onEditTarget,
  onConfirmReplaceReview,
  onSessionRefreshed,
  onStatsRefreshed,
  onGoExecute,
  onNotify,
}: FunctionalReportSectionProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const activeSessionIdRef = useRef(session.id)
  const loadSeqRef = useRef(0)
  const importSeqRef = useRef(0)
  const exportSeqRef = useRef(0)
  const importDiscardConfirmedRef = useRef(false)
  const isMountedRef = useRef(true)

  activeSessionIdRef.current = session.id

  const [drafts, setDrafts] = useState<FunctionalDefectDraft[]>([])
  const [draftsMeta, setDraftsMeta] = useState<{
    sessionId: string
    targetSignature: string
    dataSignature: string
  } | null>(null)
  const [loading, setLoading] = useState(false)
  const [draftsError, setDraftsError] = useState<string | null>(null)
  const [statsError, setStatsError] = useState<string | null>(null)

  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)

  const [importing, setImporting] = useState(false)
  const [importError, setImportError] = useState<string | null>(null)

  const [copiedId, setCopiedId] = useState<string | null>(null)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  // Reset per-session transient state and invalidate in-flight report requests on session switch
  useEffect(() => {
    loadSeqRef.current += 1
    importSeqRef.current += 1
    exportSeqRef.current += 1
    importDiscardConfirmedRef.current = false
    setDrafts([])
    setDraftsMeta(null)
    setLoading(false)
    setDraftsError(null)
    setStatsError(null)
    setExporting(false)
    setExportError(null)
    setImporting(false)
    setImportError(null)
    setCopiedId(null)
  }, [session.id])

  const failedCases = useMemo(
    () => cases.filter((c) => c.enabled && c.result === '失败'),
    [cases],
  )
  const anyFailedHasTestData = useMemo(
    () => failedCases.some((fc) => hasTestData(fc.test_data)),
    [failedCases],
  )

  const sessionTarget = useMemo(() => extractTargetInfo(session), [session])
  const reportTarget = useMemo(
    () => (stats.target ? extractTargetInfo(stats.target) : sessionTarget),
    [sessionTarget, stats.target],
  )

  const targetSignature = useMemo(() => getTargetSignature(sessionTarget), [sessionTarget])
  const casesSignature = useMemo(
    () =>
      JSON.stringify(
        cases.map((c) => [
          c.id,
          c.enabled ? 1 : 0,
          c.result,
          c.actual,
          c.note,
          c.title,
          c.module,
          c.test_point,
          c.priority,
          c.case_type,
          c.test_data ?? {},
          c.expected,
          extractCaseStepOracles(c.automation_steps).map((o) => [
            o.stepNum,
            o.action,
            o.item.expected,
            o.item.target,
          ]),
          c.automation_status,
          c.automation_run_at,
          c.automation_error,
          c.automation_failed_step,
          c.automation_screenshot_url,
        ]),
      ),
    [cases],
  )
  const reportDataSignature = `${targetSignature}\u0000${casesSignature}\u0000${refreshSignal}`
  const activeTargetSignatureRef = useRef(targetSignature)
  const activeDataSignatureRef = useRef(reportDataSignature)
  activeTargetSignatureRef.current = targetSignature
  activeDataSignatureRef.current = reportDataSignature

  const draftsFresh =
    draftsMeta !== null &&
    draftsMeta.sessionId === session.id &&
    draftsMeta.targetSignature === targetSignature &&
    draftsMeta.dataSignature === reportDataSignature
  const visibleDrafts = draftsFresh ? drafts : []

  const loadReportData = useCallback(async () => {
    const targetSessionId = session.id
    const requestTargetSignature = activeTargetSignatureRef.current
    const requestDataSignature = activeDataSignatureRef.current
    const seq = ++loadSeqRef.current
    setLoading(true)
    setDraftsError(null)
    setStatsError(null)

    const [statsRes, draftsRes] = await Promise.allSettled([
      api.getFunctionalStats(targetSessionId),
      api.getFunctionalDefectDrafts(targetSessionId),
    ])

    // Validate mount / request seq / session id / target & cases signature BEFORE any state write or callback
    if (
      !isMountedRef.current ||
      loadSeqRef.current !== seq ||
      activeSessionIdRef.current !== targetSessionId ||
      activeTargetSignatureRef.current !== requestTargetSignature ||
      activeDataSignatureRef.current !== requestDataSignature
    ) {
      return
    }

    if (statsRes.status === 'fulfilled') {
      onStatsRefreshed(targetSessionId, statsRes.value)
    } else {
      setStatsError((statsRes.reason as Error).message || '加载统计数据失败')
    }

    if (draftsRes.status === 'fulfilled') {
      setDrafts(Array.isArray(draftsRes.value) ? draftsRes.value : [])
      setDraftsMeta({
        sessionId: targetSessionId,
        targetSignature: requestTargetSignature,
        dataSignature: requestDataSignature,
      })
    } else {
      setDraftsError((draftsRes.reason as Error).message || '加载缺陷草稿失败')
      setDrafts([])
      setDraftsMeta(null)
    }

    setLoading(false)
  }, [onStatsRefreshed, session.id])

  // Immediately invalidate stale defect drafts when session, target, or cases/automation updates, then refresh
  useEffect(() => {
    setDrafts([])
    setDraftsMeta(null)
    setDraftsError(null)
    setCopiedId(null)
    void loadReportData()
  }, [loadReportData, reportDataSignature])

  const handleExportExcel = async () => {
    const targetSessionId = session.id
    const seq = ++exportSeqRef.current
    setExporting(true)
    setExportError(null)
    try {
      const safeName = (session.title || targetSessionId).replace(/[\\/:*?"<>|]/g, '_').slice(0, 40)
      await downloadFile(api.exportFunctionalCasesUrl(targetSessionId), `${safeName}_cases.xlsx`)
      if (
        !isMountedRef.current ||
        exportSeqRef.current !== seq ||
        activeSessionIdRef.current !== targetSessionId
      ) {
        return
      }
      onNotify('已开始下载 Excel 用例与执行报告')
    } catch (err) {
      if (
        !isMountedRef.current ||
        exportSeqRef.current !== seq ||
        activeSessionIdRef.current !== targetSessionId
      ) {
        return
      }
      const msg = (err as Error).message || '导出失败'
      setExportError(msg)
      onNotify(`导出 Excel 失败：${msg}`)
    } finally {
      if (
        isMountedRef.current &&
        exportSeqRef.current === seq &&
        activeSessionIdRef.current === targetSessionId
      ) {
        setExporting(false)
      }
    }
  }

  const handleTriggerImport = () => {
    if (!onConfirmReplaceReview()) return
    importDiscardConfirmedRef.current = true
    fileInputRef.current?.click()
  }

  const handleImportFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    const alreadyConfirmed = importDiscardConfirmedRef.current
    importDiscardConfirmedRef.current = false
    if (!file) return
    if (!alreadyConfirmed && !onConfirmReplaceReview()) return

    const targetSessionId = session.id
    const seq = ++importSeqRef.current
    setImporting(true)
    setImportError(null)
    try {
      const updatedDetail = await api.importFunctionalCases(targetSessionId, file)
      onSessionRefreshed(targetSessionId, updatedDetail)
      if (
        !isMountedRef.current ||
        importSeqRef.current !== seq ||
        activeSessionIdRef.current !== targetSessionId
      ) {
        return
      }
      onNotify(`导入成功，当前任务共 ${updatedDetail.cases.length} 条用例`)
      void loadReportData()
    } catch (err) {
      if (
        !isMountedRef.current ||
        importSeqRef.current !== seq ||
        activeSessionIdRef.current !== targetSessionId
      ) {
        return
      }
      const msg = (err as Error).message || '导入失败'
      setImportError(msg)
      onNotify(`导入失败：${msg}`)
    } finally {
      if (
        isMountedRef.current &&
        importSeqRef.current === seq &&
        activeSessionIdRef.current === targetSessionId
      ) {
        setImporting(false)
      }
    }
  }

  const handleCopyDraft = async (draft: FunctionalDefectDraft) => {
    if (loading || !draftsFresh) return
    const text = `标题：${draft.title}\n\n${draft.body}`
    const ok = await copyTextToClipboard(text)
    if (ok) {
      setCopiedId(draft.case_id)
      onNotify('已复制缺陷草稿（请人工确认后再提交 Jira）')
      setTimeout(() => {
        setCopiedId((prev) => (prev === draft.case_id ? null : prev))
      }, 2000)
    } else {
      onNotify('复制失败，请手动选中草稿文本复制')
    }
  }

  return (
    <div className="space-y-4">
      {/* Import / Export / Refresh bar */}
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/60 p-4">
        <div>
          <h3 className="text-sm font-semibold text-slate-100">测试统计与交付导出</h3>
          <p className="mt-0.5 text-[11px] text-slate-400">
            支持导出中文表头 Excel 交付归档，或从 Excel / CSV 追加导入用例（最大 5MB / 2000 行）
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept=".xlsx,.csv"
            aria-label="选择要导入的 Excel 或 CSV 用例文件"
            onChange={(e) => void handleImportFileChange(e)}
            className="hidden"
          />

          <button
            type="button"
            disabled={importing}
            onClick={handleTriggerImport}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            {importing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-400" />
            ) : (
              <Upload className="h-3.5 w-3.5 text-indigo-400" />
            )}
            {importing ? '导入中...' : 'Excel / CSV 导入'}
          </button>

          <button
            type="button"
            disabled={exporting}
            onClick={() => void handleExportExcel()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
          >
            {exporting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <FileSpreadsheet className="h-3.5 w-3.5" />
            )}
            {exporting ? '导出中...' : 'Excel 导出'}
          </button>

          <button
            type="button"
            disabled={loading}
            onClick={() => void loadReportData()}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-50"
            title="刷新统计与缺陷草稿"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </button>
        </div>
      </section>

      {/* Import / Export / Stats errors */}
      {(importError || exportError || statsError) && (
        <div className="space-y-2">
          {importError && (
            <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <span>导入失败：{importError}</span>
            </div>
          )}
          {exportError && (
            <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <span>导出失败：{exportError}</span>
            </div>
          )}
          {statsError && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
              <div className="flex items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
                <span>刷新统计失败：{statsError}</span>
              </div>
              <button
                type="button"
                onClick={() => void loadReportData()}
                className="underline hover:text-white"
              >
                重试
              </button>
            </div>
          )}
        </div>
      )}

      {/* Target Object Card (6 fields) */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Globe className="h-4 w-4 text-indigo-400" />
            <h3 className="text-sm font-semibold text-slate-100">被测对象信息</h3>
            {reportTarget.environment && (
              <span className="rounded-full border border-indigo-500/35 bg-indigo-500/15 px-2 py-0.5 text-[10px] font-medium text-indigo-200">
                {reportTarget.environment}
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={targetSaving}
            onClick={onEditTarget}
            className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Pencil className="h-3 w-3" />
            {targetSaving ? '保存被测对象中...' : '编辑被测对象'}
            {targetDirty && !targetSaving && (
              <span
                className="h-1.5 w-1.5 rounded-full bg-amber-400"
                title="被测对象有未保存修改"
              />
            )}
          </button>
        </div>

        <dl className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2 lg:grid-cols-3">
          <div className="rounded-lg border border-slate-800/80 bg-slate-950/60 px-3 py-2">
            <dt className="text-[11px] text-slate-400">系统名称</dt>
            <dd className="mt-1 font-medium text-slate-100">
              {reportTarget.system_name || <span className="font-normal text-slate-500">未填写</span>}
            </dd>
          </div>

          <div className="rounded-lg border border-slate-800/80 bg-slate-950/60 px-3 py-2 sm:col-span-2 lg:col-span-2">
            <dt className="text-[11px] text-slate-400">网页地址</dt>
            <dd className="mt-1">
              <SafeTargetUrlLink url={reportTarget.target_url} />
            </dd>
          </div>

          <div className="rounded-lg border border-slate-800/80 bg-slate-950/60 px-3 py-2">
            <dt className="text-[11px] text-slate-400">测试环境</dt>
            <dd className="mt-1 text-slate-200">
              {reportTarget.environment || <span className="text-slate-500">未填写</span>}
            </dd>
          </div>

          <div className="rounded-lg border border-slate-800/80 bg-slate-950/60 px-3 py-2">
            <dt className="text-[11px] text-slate-400">版本/构建</dt>
            <dd className="mt-1 font-mono text-slate-200">
              {reportTarget.version_build || <span className="font-sans text-slate-500">未填写</span>}
            </dd>
          </div>

          <div className="rounded-lg border border-slate-800/80 bg-slate-950/60 px-3 py-2">
            <dt className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
              <span>测试账号</span>
              <span className="text-[10px] text-slate-500">仅账号名</span>
            </dt>
            <dd className="mt-1 font-mono text-slate-200">
              {reportTarget.test_account || <span className="font-sans text-slate-500">未填写</span>}
            </dd>
          </div>

          <div className="rounded-lg border border-slate-800/80 bg-slate-950/60 px-3 py-2 sm:col-span-2 lg:col-span-3">
            <dt className="text-[11px] text-slate-400">浏览器/设备</dt>
            <dd className="mt-1 text-slate-200">
              {reportTarget.browser_device || <span className="text-slate-500">未填写</span>}
            </dd>
          </div>
        </dl>
      </section>

      {/* 6 KPI Stat Cards */}
      <section className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3.5">
          <div className="text-[11px] text-slate-400">总用例</div>
          <div className="mt-1 font-mono text-2xl font-bold text-slate-100">{stats.total}</div>
          <div className="mt-0.5 text-[11px] text-slate-500">已启用 {stats.enabled}</div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3.5">
          <div className="text-[11px] text-slate-400">已执行</div>
          <div className="mt-1 font-mono text-2xl font-bold text-sky-300">{stats.executed}</div>
          <div className="mt-0.5 text-[11px] text-slate-500">未执行 {stats.unexecuted}</div>
        </div>

        <div className="rounded-xl border border-emerald-500/25 bg-emerald-950/20 p-3.5">
          <div className="text-[11px] text-emerald-300/80">通过</div>
          <div className="mt-1 font-mono text-2xl font-bold text-emerald-300">{stats.passed}</div>
          <div className="mt-0.5 text-[11px] text-emerald-400/60">Pass</div>
        </div>

        <div className="rounded-xl border border-rose-500/25 bg-rose-950/20 p-3.5">
          <div className="text-[11px] text-rose-300/80">失败</div>
          <div className="mt-1 font-mono text-2xl font-bold text-rose-300">{stats.failed}</div>
          <div className="mt-0.5 text-[11px] text-rose-400/60">Fail</div>
        </div>

        <div className="rounded-xl border border-amber-500/25 bg-amber-950/20 p-3.5">
          <div className="text-[11px] text-amber-300/80">阻塞</div>
          <div className="mt-1 font-mono text-2xl font-bold text-amber-300">{stats.blocked}</div>
          <div className="mt-0.5 text-[11px] text-amber-400/60">Blocked</div>
        </div>

        <div className="rounded-xl border border-indigo-500/30 bg-indigo-950/25 p-3.5">
          <div className="text-[11px] text-indigo-300/80">通过率</div>
          <div className="mt-1 font-mono text-2xl font-bold text-indigo-200">
            {stats.pass_rate !== null ? `${stats.pass_rate}%` : '-'}
          </div>
          <div className="mt-0.5 text-[11px] text-indigo-300/60">通过 / 已执行</div>
        </div>
      </section>

      {/* Failed Cases List */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 text-rose-400" />
            <h3 className="text-sm font-semibold text-slate-100">
              失败用例清单 ({failedCases.length})
            </h3>
          </div>
          <button
            type="button"
            onClick={onGoExecute}
            className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
          >
            <PlayCircle className="h-3 w-3" />
            返回执行记录
          </button>
        </div>

        {failedCases.length === 0 ? (
          <div className="flex items-center justify-center gap-2 rounded-lg border border-slate-800 bg-slate-950/40 py-6 text-xs text-slate-400">
            <CheckCircle2 className="h-4 w-4 text-emerald-400" />
            <span>
              {stats.executed === 0
                ? '尚未记录执行结果，请先在「执行记录」中标记用例执行情况'
                : '当前没有失败用例'}
            </span>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950/70">
            <table className="w-full min-w-[820px] border-collapse text-left text-xs">
              <thead className="border-b border-slate-800 bg-slate-900 text-[11px] text-slate-400">
                <tr>
                  <th className="px-3 py-2 font-medium">模块 / 测试点</th>
                  <th className="px-3 py-2 font-medium">优先级 / 类型</th>
                  <th className="px-3 py-2 font-medium">用例标题</th>
                  {anyFailedHasTestData && <th className="px-3 py-2 font-medium">测试数据</th>}
                  <th className="px-3 py-2 font-medium">预期结果</th>
                  <th className="px-3 py-2 font-medium">实际结果</th>
                  <th className="px-3 py-2 font-medium">备注</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {failedCases.map((fc) => (
                  <tr key={fc.id} className="align-top hover:bg-slate-900/50">
                    <td className="px-3 py-2.5">
                      <div className="font-medium text-indigo-300">{fc.module || '-'}</div>
                      <div className="text-[11px] text-slate-400">{fc.test_point || '-'}</div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5">
                      <span className="rounded border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] text-rose-300">
                        {fc.priority}
                      </span>
                      <span className="ml-1.5 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                        {fc.case_type}
                      </span>
                    </td>
                    <td className="max-w-[220px] px-3 py-2.5 font-medium text-slate-100">
                      {fc.title}
                    </td>
                    {anyFailedHasTestData && (
                      <td className="max-w-[220px] whitespace-pre-wrap break-all px-3 py-2.5 font-mono text-[11px] text-slate-300">
                        {hasTestData(fc.test_data) ? formatTestDataLines(fc.test_data) : '-'}
                      </td>
                    )}
                    <td className="max-w-[220px] whitespace-pre-wrap px-3 py-2.5 text-slate-300">
                      <div>{fc.expected || '-'}</div>
                      {(() => {
                        const stepOracles = extractCaseStepOracles(fc.automation_steps)
                        if (stepOracles.length === 0) return null
                        return (
                          <div className="mt-1.5 flex flex-wrap gap-1 text-[10px]">
                            {stepOracles.map((entry, idx) => (
                              <span
                                key={`${fc.id}-step-oracle-${entry.stepNum}-${idx}`}
                                className="rounded border border-emerald-500/30 bg-emerald-950/20 px-1.5 py-0.5 text-emerald-200"
                              >
                                步骤 {entry.stepNum} 预期：
                                {formatStepOracleSummaryZh(entry.item, entry.action)}
                              </span>
                            ))}
                          </div>
                        )
                      })()}
                      <OracleExpectationsDisplay parsed={parseCaseOracle(fc)} compact />
                    </td>
                    <td className="max-w-[240px] whitespace-pre-wrap px-3 py-2.5 text-rose-200">
                      {fc.actual || '（未填写实际结果）'}
                    </td>
                    <td className="max-w-[180px] whitespace-pre-wrap px-3 py-2.5 text-slate-400">
                      {fc.note || '-'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Defect Drafts List */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Bug className="h-4 w-4 text-rose-400" />
            <h3 className="text-sm font-semibold text-slate-100">
              缺陷单草稿 ({visibleDrafts.length})
            </h3>
            <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2.5 py-0.5 text-[11px] font-medium text-amber-200">
              <ShieldAlert className="h-3 w-3" />
              草稿，需人工确认后提交 Jira
            </span>
          </div>
        </div>

        {draftsError && (
          <div className="mb-3 flex items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
            <div className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
              <span>加载缺陷草稿失败：{draftsError}</span>
            </div>
            <button
              type="button"
              onClick={() => void loadReportData()}
              className="shrink-0 underline hover:text-white"
            >
              重试
            </button>
          </div>
        )}

        {(loading || !draftsFresh) && visibleDrafts.length === 0 && !draftsError ? (
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
            {draftsMeta !== null && !draftsFresh
              ? draftsMeta.targetSignature !== targetSignature
                ? '被测对象已更新，正在刷新缺陷单草稿...'
                : '用例执行结果已更新，正在刷新缺陷单草稿...'
              : '正在生成缺陷单草稿...'}
          </div>
        ) : visibleDrafts.length === 0 ? (
          draftsError ? null : (
            <div className="rounded-lg border border-slate-800 bg-slate-950/40 py-6 text-center text-xs text-slate-500">
              暂无缺陷单草稿（当已启用用例被标记为「失败」时，将自动生成对应的 Jira 格式草稿）
            </div>
          )
        ) : (
          <div className="space-y-3">
            {visibleDrafts.map((draft) => {
              const isCopied = copiedId === draft.case_id
              const draftTarget = draft.target
                ? extractTargetInfo(draft.target)
                : reportTarget
              const hasDraftTarget = Boolean(
                draftTarget.system_name.trim() ||
                  draftTarget.target_url.trim() ||
                  draftTarget.environment.trim() ||
                  draftTarget.version_build.trim() ||
                  draftTarget.test_account.trim() ||
                  draftTarget.browser_device.trim(),
              )
              return (
                <div
                  key={draft.case_id}
                  className="rounded-xl border border-slate-800 bg-slate-950/75 p-3.5"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200">
                          草稿，需人工确认后提交 Jira
                        </span>
                        <span className="font-mono text-[10px] text-slate-500">
                          用例 ID: {draft.case_id}
                        </span>
                      </div>
                      <h4 className="mt-1.5 text-xs font-semibold text-slate-100">
                        {draft.title}
                      </h4>
                    </div>

                    <button
                      type="button"
                      disabled={loading || !draftsFresh}
                      onClick={() => void handleCopyDraft(draft)}
                      aria-label={`复制缺陷草稿：${draft.title}`}
                      className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${
                        isCopied
                          ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-200'
                          : 'border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700'
                      }`}
                    >
                      {isCopied ? (
                        <>
                          <Check className="h-3.5 w-3.5" />
                          已复制
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          一键复制
                        </>
                      )}
                    </button>
                  </div>

                  {/* Defect Draft Target Object Preview */}
                  <div className="mt-2.5 rounded-lg border border-slate-800/80 bg-slate-900/60 px-3 py-2 text-[11px]">
                    {hasDraftTarget ? (
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-slate-300">
                        <span className="inline-flex items-center gap-1 font-medium text-indigo-300">
                          <Globe className="h-3 w-3 shrink-0" />
                          被测对象
                        </span>
                        {draftTarget.system_name && (
                          <span>
                            <span className="text-slate-500">系统：</span>
                            <span className="text-slate-100">{draftTarget.system_name}</span>
                          </span>
                        )}
                        {draftTarget.environment && (
                          <span>
                            <span className="text-slate-500">环境：</span>
                            <span className="text-indigo-200">{draftTarget.environment}</span>
                          </span>
                        )}
                        {draftTarget.version_build && (
                          <span>
                            <span className="text-slate-500">版本/构建：</span>
                            <span className="font-mono text-slate-200">
                              {draftTarget.version_build}
                            </span>
                          </span>
                        )}
                        {draftTarget.test_account && (
                          <span>
                            <span className="text-slate-500">测试账号：</span>
                            <span className="font-mono text-slate-200">
                              {draftTarget.test_account}
                            </span>
                          </span>
                        )}
                        {draftTarget.browser_device && (
                          <span>
                            <span className="text-slate-500">浏览器/设备：</span>
                            <span className="text-slate-200">{draftTarget.browser_device}</span>
                          </span>
                        )}
                        {draftTarget.target_url && (
                          <span className="inline-flex flex-wrap items-center gap-1">
                            <span className="text-slate-500">网页地址：</span>
                            <SafeTargetUrlLink url={draftTarget.target_url} />
                          </span>
                        )}
                      </div>
                    ) : (
                      <div className="flex items-center gap-1.5 text-slate-500">
                        <Globe className="h-3 w-3 shrink-0" />
                        <span>被测对象：未填写（可点击上方「编辑被测对象」补充）</span>
                      </div>
                    )}
                  </div>

                  <pre className="mt-2.5 overflow-x-auto whitespace-pre-wrap rounded-lg border border-slate-800/80 bg-slate-900/90 p-3 font-mono text-[11px] leading-relaxed text-slate-300">
                    {draft.body}
                  </pre>
                </div>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}
