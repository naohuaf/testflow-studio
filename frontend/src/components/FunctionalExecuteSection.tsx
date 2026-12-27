import { useEffect, useMemo, useState } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpFromLine,
  BarChart3,
  Bot,
  Camera,
  Check,
  CheckCircle2,
  Clock,
  Database,
  Eye,
  Globe,
  ImageOff,
  Loader2,
  Pencil,
  Play,
  Save,
  Search,
  Sparkles,
  Square,
  Wrench,
  X,
  XCircle,
} from 'lucide-react'
import {
  isAutomationStepsDraftDirty,
  type AutomationRepairModalState,
  type AutomationStepsDraft,
  type CaseConfirmedState,
  type CaseEditableState,
  type CaseGeneratedStepsMeta,
  type CaseSaveFeedback,
  type SaveAutomationStepsResult,
  type SessionStepsGenSummary,
  type StepGenerationError,
} from '../hooks/useFunctionalExecution'
import type {
  AutomationStep,
  FunctionalAutomationStatus,
  FunctionalCase,
  FunctionalExecutionResult,
  FunctionalSession,
  FunctionalStats,
  ScreenshotArtifact,
  StepGenProgress,
} from '../types'
import {
  AUTOMATION_GENERATED_REVIEW_HINT,
  AUTOMATION_HEALING_HONEST_NOTE,
  formatAutomationDuration,
  formatAutomationRunAt,
  formatAutomationStepZh,
  getCaseAutomationStatus,
  getCaseAutomationSteps,
  getCaseHealedSteps,
  getCaseHealingEvents,
  resolveFunctionalFailureTaxonomy,
} from '../utils/automationUtils'
import {
  STEP_CONSISTENCY_WARNING_TEXT,
  checkAutomationStepConsistency,
} from '../utils/stepConsistency'
import { getOracleSearchText, parseCaseOracle } from '../utils/oracleUtils'
import { extractTargetInfo, hasAnyTargetInfo } from '../utils/targetUtils'
import { getTestDataEntries, getTestDataSearchText } from '../utils/testDataUtils'
import { AutomationRepairModal } from './AutomationRepairModal'
import { AutomationStepsPanel } from './AutomationStepsPanel'
import {
  FailureCategoryBadge,
  FailureDiagnosisPanel,
  HealingEventsList,
  HealingSummaryBadge,
} from './FailureTaxonomy'
import { SafeTargetUrlLink } from './FunctionalTargetFields'
import { OracleExpectationsDisplay } from './OracleExpectationsDisplay'
import { ScreenshotLightbox } from './ScreenshotLightbox'

interface FunctionalExecuteSectionProps {
  sessionId: string
  session: FunctionalSession
  cases: FunctionalCase[]
  stats: FunctionalStats
  reviewDirty: boolean
  reviewSaving?: boolean
  targetDirty?: boolean
  targetSaving?: boolean
  headedMode: boolean
  confirmedMap: Record<string, CaseConfirmedState>
  drafts: Record<string, CaseEditableState>
  feedback: Record<string, CaseSaveFeedback>
  stepsDrafts: Record<string, AutomationStepsDraft>
  automationErrors: Record<string, string>
  healedStepsSaveErrors: Record<string, string>
  sessionAutomationError: string | null
  sessionAutomationRunning: boolean
  sessionAutomationCancelling: boolean
  runningCaseAutomationIds: Record<string, boolean>
  savingManualCaseIds: Record<string, boolean>
  savingStepsCaseIds: Record<string, boolean>
  savingHealedStepsCaseIds: Record<string, boolean>
  sessionStepsGenerating: boolean
  sessionStepGenProgress: StepGenProgress | null
  generatingCaseStepsIds: Record<string, boolean>
  caseGeneratedMeta: Record<string, CaseGeneratedStepsMeta>
  caseStepGenErrors: Record<string, StepGenerationError>
  sessionStepGenError: StepGenerationError | null
  sessionStepGenSummary: SessionStepsGenSummary | null
  backfillingStepsCaseIds: Record<string, boolean>
  repairModal: AutomationRepairModalState | null
  onToggleHeadedMode: (headed: boolean) => void
  onEnqueueCaseSave: (tc: FunctionalCase) => void
  onResultClick: (tc: FunctionalCase, nextResult: FunctionalExecutionResult) => void
  onFieldChange: (tc: FunctionalCase, field: 'actual' | 'note', value: string) => void
  onFieldBlur: (tc: FunctionalCase) => void
  onStartEditSteps: (caseId: string, savedSteps: AutomationStep[]) => void
  onChangeStepsDraft: (caseId: string, jsonText: string) => void
  onCancelEditSteps: (caseId: string) => void
  onSaveAutomationSteps: (
    tc: FunctionalCase,
    nextSteps: AutomationStep[],
  ) => Promise<SaveAutomationStepsResult>
  onSaveHealedSteps: (tc: FunctionalCase) => Promise<void>
  onBackfillCaseSteps: (tc: FunctionalCase) => Promise<void>
  onRunCaseAutomation: (tc: FunctionalCase) => Promise<void>
  onRunSessionAutomation: () => Promise<void>
  onCancelAutomation: () => Promise<void>
  onGenerateCaseSteps: (tc: FunctionalCase) => Promise<void>
  onGenerateSessionSteps: () => Promise<void>
  onCancelSessionSteps: () => Promise<void>
  onOpenRepairPreview: (tc: FunctionalCase) => Promise<void>
  onRetryRepairPreview: () => Promise<void>
  onConfirmRepairAndRerun: () => Promise<void>
  onCloseRepairModal: () => void
  onClearHealedStepsSaveError: (caseId: string) => void
  onClearSessionAutomationError: () => void
  onClearCaseStepGenError: (caseId: string) => void
  onClearSessionStepGenError: () => void
  onClearSessionStepGenSummary: () => void
  onEditTarget: () => void
  onGoReview: () => void
  onGoReport: () => void
}

const RESULT_OPTIONS: FunctionalExecutionResult[] = ['未执行', '通过', '失败', '阻塞']

function resultButtonClass(opt: FunctionalExecutionResult, active: boolean): string {
  if (!active) {
    return 'border-slate-700 bg-slate-900 text-slate-400 hover:border-slate-600 hover:text-slate-200'
  }
  switch (opt) {
    case '通过':
      return 'border-emerald-500/70 bg-emerald-500/20 text-emerald-200 font-semibold'
    case '失败':
      return 'border-rose-500/70 bg-rose-500/20 text-rose-200 font-semibold'
    case '阻塞':
      return 'border-amber-500/70 bg-amber-500/20 text-amber-200 font-semibold'
    default:
      return 'border-slate-500 bg-slate-700/70 text-slate-100 font-semibold'
  }
}

function priorityBadgeClass(priority: string): string {
  if (priority === 'P0') return 'border-rose-500/40 bg-rose-500/15 text-rose-300'
  if (priority === 'P1') return 'border-amber-500/40 bg-amber-500/15 text-amber-300'
  return 'border-sky-500/40 bg-sky-500/15 text-sky-300'
}

function automationBadgeClass(
  status: FunctionalAutomationStatus,
  running: boolean,
): string {
  if (running) {
    return 'border-sky-500/50 bg-sky-500/15 text-sky-200'
  }
  switch (status) {
    case '通过':
      return 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
    case '失败':
      return 'border-rose-500/40 bg-rose-500/15 text-rose-300'
    default:
      return 'border-slate-700 bg-slate-800/80 text-slate-400'
  }
}

export function FunctionalExecuteSection({
  sessionId,
  session,
  cases,
  stats,
  reviewDirty,
  reviewSaving = false,
  targetDirty = false,
  targetSaving = false,
  headedMode,
  confirmedMap,
  drafts,
  feedback,
  stepsDrafts,
  automationErrors,
  healedStepsSaveErrors,
  sessionAutomationError,
  sessionAutomationRunning,
  sessionAutomationCancelling,
  runningCaseAutomationIds,
  savingManualCaseIds,
  savingStepsCaseIds,
  savingHealedStepsCaseIds,
  sessionStepsGenerating,
  sessionStepGenProgress,
  generatingCaseStepsIds,
  caseGeneratedMeta,
  caseStepGenErrors,
  sessionStepGenError,
  sessionStepGenSummary,
  backfillingStepsCaseIds,
  repairModal,
  onToggleHeadedMode,
  onEnqueueCaseSave,
  onResultClick,
  onFieldChange,
  onFieldBlur,
  onStartEditSteps,
  onChangeStepsDraft,
  onCancelEditSteps,
  onSaveAutomationSteps,
  onSaveHealedSteps,
  onBackfillCaseSteps,
  onRunCaseAutomation,
  onRunSessionAutomation,
  onCancelAutomation,
  onGenerateCaseSteps,
  onGenerateSessionSteps,
  onCancelSessionSteps,
  onOpenRepairPreview,
  onRetryRepairPreview,
  onConfirmRepairAndRerun,
  onCloseRepairModal,
  onClearHealedStepsSaveError,
  onClearSessionAutomationError,
  onClearCaseStepGenError,
  onClearSessionStepGenError,
  onClearSessionStepGenSummary,
  onEditTarget,
  onGoReview,
  onGoReport,
}: FunctionalExecuteSectionProps) {
  const [resultFilter, setResultFilter] = useState<'ALL' | FunctionalExecutionResult>('ALL')
  const [moduleFilter, setModuleFilter] = useState<string>('ALL')
  const [searchText, setSearchText] = useState('')
  const [showDisabled, setShowDisabled] = useState(false)
  const [lightboxArtifact, setLightboxArtifact] = useState<ScreenshotArtifact | null>(null)
  const [brokenScreenshots, setBrokenScreenshots] = useState<Record<string, boolean>>({})

  // Reset purely-local UI overlays when switching session
  useEffect(() => {
    setLightboxArtifact(null)
    setBrokenScreenshots({})
  }, [sessionId])

  // Close lightbox if the case's screenshot was cleared/reset (e.g., after editing steps)
  useEffect(() => {
    if (!lightboxArtifact) return
    const target = cases.find((c) => c.id === lightboxArtifact.nodeId)
    if (!target || (target.automation_screenshot_url || '').trim() !== lightboxArtifact.url) {
      setLightboxArtifact(null)
    }
  }, [cases, lightboxArtifact])

  const modules = useMemo(() => {
    const set = new Set<string>()
    for (const c of cases) {
      if (c.module) set.add(c.module)
    }
    return Array.from(set)
  }, [cases])

  const disabledCount = useMemo(() => cases.filter((c) => !c.enabled).length, [cases])

  const getConfirmedState = (tc: FunctionalCase): CaseConfirmedState => {
    return (
      confirmedMap[tc.id] ?? {
        result: tc.result,
        actual: tc.actual,
        note: tc.note,
      }
    )
  }

  const getEffectiveDraft = (tc: FunctionalCase): CaseEditableState => {
    if (drafts[tc.id]) return drafts[tc.id]
    const conf = getConfirmedState(tc)
    return {
      result: conf.result,
      actual: conf.actual,
      note: conf.note,
      rev: { result: 0, actual: 0, note: 0 },
    }
  }

  const filteredCases = useMemo(() => {
    const q = searchText.trim().toLowerCase()
    return cases.filter((tc) => {
      if (!showDisabled && !tc.enabled) return false
      const eff = drafts[tc.id] ?? confirmedMap[tc.id] ?? tc
      if (resultFilter !== 'ALL' && eff.result !== resultFilter) return false
      if (moduleFilter !== 'ALL' && tc.module !== moduleFilter) return false
      if (!q) return true
      return (
        tc.title.toLowerCase().includes(q) ||
        tc.module.toLowerCase().includes(q) ||
        tc.test_point.toLowerCase().includes(q) ||
        eff.actual.toLowerCase().includes(q) ||
        eff.note.toLowerCase().includes(q) ||
        getTestDataSearchText(tc.test_data).includes(q) ||
        getOracleSearchText(tc).includes(q)
      )
    })
  }, [cases, confirmedMap, drafts, moduleFilter, resultFilter, searchText, showDisabled])

  const targetInfo = useMemo(() => extractTargetInfo(session), [session])
  const hasTarget = useMemo(() => hasAnyTargetInfo(targetInfo), [targetInfo])
  const hasTargetUrl = Boolean(targetInfo.target_url.trim())

  const enabledCases = useMemo(() => cases.filter((c) => c.enabled), [cases])

  const runnableEnabledCases = useMemo(
    () =>
      enabledCases.filter(
        (c) => getCaseAutomationSteps(c.automation_steps).length > 0,
      ),
    [enabledCases],
  )
  const missingStepsEnabledCases = useMemo(
    () =>
      enabledCases.filter(
        (c) => getCaseAutomationSteps(c.automation_steps).length === 0,
      ),
    [enabledCases],
  )
  const automationPassedCount = useMemo(
    () =>
      enabledCases.filter(
        (c) => getCaseAutomationStatus(c.automation_status) === '通过',
      ).length,
    [enabledCases],
  )
  const automationFailedCount = useMemo(
    () =>
      enabledCases.filter(
        (c) => getCaseAutomationStatus(c.automation_status) === '失败',
      ).length,
    [enabledCases],
  )

  const dirtyStepsEnabledCount = useMemo(
    () =>
      enabledCases.filter((c) =>
        isAutomationStepsDraftDirty(stepsDrafts[c.id], getCaseAutomationSteps(c.automation_steps)),
      ).length,
    [enabledCases, stepsDrafts],
  )

  const failedManualSaveCount = useMemo(
    () =>
      cases.filter(
        (c) => feedback[c.id]?.status === 'error' && !savingManualCaseIds[c.id],
      ).length,
    [cases, feedback, savingManualCaseIds],
  )

  const anyCaseRunning = Object.keys(runningCaseAutomationIds).length > 0
  const anyStepsSaving = Object.keys(savingStepsCaseIds).length > 0
  const anyHealedStepsSaving = Object.keys(savingHealedStepsCaseIds).length > 0
  const anyManualSaving = Object.keys(savingManualCaseIds).length > 0
  const anyCaseGenerating = Object.keys(generatingCaseStepsIds).length > 0
  const anyBackfillingSteps = Object.keys(backfillingStepsCaseIds).length > 0

  const canGenerateSessionSteps =
    missingStepsEnabledCases.length > 0 &&
    !sessionStepsGenerating &&
    !anyCaseGenerating &&
    !sessionAutomationRunning &&
    !anyCaseRunning &&
    !anyStepsSaving &&
    !anyHealedStepsSaving &&
    !anyManualSaving &&
    !anyBackfillingSteps &&
    dirtyStepsEnabledCount === 0 &&
    !targetSaving

  const canRunSessionAutomation =
    runnableEnabledCases.length > 0 &&
    !sessionAutomationRunning &&
    !anyCaseRunning &&
    !sessionStepsGenerating &&
    !anyCaseGenerating &&
    !anyStepsSaving &&
    !anyHealedStepsSaving &&
    !anyManualSaving &&
    !anyBackfillingSteps &&
    dirtyStepsEnabledCount === 0 &&
    failedManualSaveCount === 0 &&
    !targetSaving

  const enabledTotal = stats.enabled
  const execPct = enabledTotal > 0 ? Math.round((stats.executed / enabledTotal) * 100) : 0
  const passedPct = enabledTotal > 0 ? (stats.passed / enabledTotal) * 100 : 0
  const failedPct = enabledTotal > 0 ? (stats.failed / enabledTotal) * 100 : 0
  const blockedPct = enabledTotal > 0 ? (stats.blocked / enabledTotal) * 100 : 0

  const hasSessionAlerts =
    dirtyStepsEnabledCount > 0 ||
    failedManualSaveCount > 0 ||
    (!hasTargetUrl && enabledCases.length > 0) ||
    Boolean(sessionStepGenSummary) ||
    Boolean(sessionStepGenError) ||
    Boolean(sessionAutomationError)

  return (
    <div>
      {/* Sticky execution progress header & automation toolbar — flush to top & edges */}
      <section className="tf-sticky-header sticky top-0 z-20 border-b border-slate-800 bg-slate-900 px-5 py-3">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
            <span className="text-sm font-semibold text-slate-100">
              执行进度：{stats.executed} / {stats.enabled}（{execPct}%）
            </span>
            <span className="text-emerald-300">通过 {stats.passed}</span>
            <span className="text-rose-300">失败 {stats.failed}</span>
            <span className="text-amber-300">阻塞 {stats.blocked}</span>
            <span className="text-slate-400">未执行 {stats.unexecuted}</span>
            <span className="rounded-full bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-slate-200">
              通过率：{stats.pass_rate !== null ? `${stats.pass_rate}%` : '-'}
            </span>
            <span className="inline-flex items-center gap-1 rounded-full border border-slate-700 bg-slate-950/70 px-2 py-0.5 text-[11px] text-slate-300">
              <Bot className="h-3 w-3 text-indigo-400" />
              可执行自动化 {runnableEnabledCases.length} 条
              {(automationPassedCount > 0 || automationFailedCount > 0) && (
                <span className="ml-1 font-mono text-[10px] text-slate-400">
                  （通过 {automationPassedCount} / 失败 {automationFailedCount}）
                </span>
              )}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!canGenerateSessionSteps}
              onClick={() => void onGenerateSessionSteps()}
              title={
                enabledCases.length === 0
                  ? '当前没有已启用的用例'
                  : missingStepsEnabledCases.length === 0
                    ? '所有已启用用例均已有自动化步骤（批量生成仅填充无步骤的用例，不覆盖已有步骤；如需重新生成请使用单条用例的「AI 生成步骤」）'
                    : sessionStepsGenerating
                      ? '正在为缺少步骤的已启用用例批量生成自动化步骤...'
                      : anyCaseGenerating
                        ? '请等待单条用例 AI 生成步骤完成'
                        : sessionAutomationRunning || anyCaseRunning
                          ? '请等待自动化执行完成'
                          : anyStepsSaving || anyHealedStepsSaving
                            ? '请等待自动化步骤保存完成'
                            : anyBackfillingSteps
                              ? '请等待用例步骤回填完成'
                              : anyManualSaving
                                ? '请等待执行记录保存完成'
                              : dirtyStepsEnabledCount > 0
                                ? `有 ${dirtyStepsEnabledCount} 条用例的自动化步骤尚未保存，请先保存或取消编辑后再批量生成`
                                : !hasTargetUrl
                                  ? '尚未填写被测网页地址，点击后将由服务端校验提示'
                                  : `为 ${missingStepsEnabledCases.length} 条尚无步骤的已启用用例生成并保存自动化步骤（不覆盖已有步骤，不会自动运行）`
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/50 bg-indigo-500/20 px-3 py-1.5 text-xs font-medium text-indigo-100 hover:bg-indigo-500/30 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {sessionStepsGenerating ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {sessionStepGenProgress
                    ? `批量生成中 ${sessionStepGenProgress.completed}/${sessionStepGenProgress.total}`
                    : '批量生成步骤中...'}
                </>
              ) : (
                <>
                  <Sparkles className="h-3.5 w-3.5" />
                  为全部用例生成步骤
                  {missingStepsEnabledCases.length > 0 && (
                    <span className="rounded border border-indigo-500/35 bg-indigo-500/10 px-1.5 py-0.5 font-mono text-[10px]">
                      {missingStepsEnabledCases.length}
                    </span>
                  )}
                </>
              )}
            </button>

            {/* Prominent headed browser toggle next to run-all automation */}
            <label
              htmlFor="automation-headed-toggle"
              title={
                headedMode
                  ? '已开启：运行自动化时会弹出可见浏览器窗口，点击切换为后台无头运行'
                  : '开启后运行自动化会弹出浏览器窗口，可实时观看操作过程'
              }
              className={`inline-flex cursor-pointer select-none items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                headedMode
                  ? 'border-sky-500/50 bg-sky-500/15 text-sky-100 hover:bg-sky-500/20'
                  : 'border-indigo-500/40 bg-slate-950/70 text-slate-200 hover:border-indigo-500/60 hover:bg-slate-800/80'
              }`}
            >
              <Eye
                className={`h-3.5 w-3.5 shrink-0 ${
                  headedMode ? 'text-sky-300' : 'text-indigo-400'
                }`}
              />
              <span>显示浏览器窗口</span>
              <span className="relative inline-flex h-5 w-9 shrink-0 items-center">
                <input
                  id="automation-headed-toggle"
                  type="checkbox"
                  role="switch"
                  checked={headedMode}
                  onChange={(e) => onToggleHeadedMode(e.target.checked)}
                  aria-describedby="automation-headed-hint"
                  className="peer sr-only"
                />
                <span
                  aria-hidden="true"
                  data-state={headedMode ? 'on' : 'off'}
                  className={`tf-toggle-track h-5 w-9 rounded-full border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-indigo-400/70 ${
                    headedMode
                      ? 'border-indigo-500 bg-indigo-500'
                      : 'border-slate-700 bg-slate-700/70'
                  }`}
                />
                <span
                  aria-hidden="true"
                  data-state={headedMode ? 'on' : 'off'}
                  className={`tf-toggle-thumb pointer-events-none absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${
                    headedMode ? 'translate-x-4' : 'translate-x-0'
                  }`}
                />
              </span>
              <span
                className={`rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none ${
                  headedMode
                    ? 'border-sky-500/40 bg-sky-500/25 text-sky-200'
                    : 'border-slate-700 bg-slate-800 text-slate-400'
                }`}
              >
                {headedMode ? '已开启' : '已关闭'}
              </span>
            </label>

            <button
              type="button"
              disabled={
                sessionAutomationRunning
                  ? sessionAutomationCancelling
                  : !canRunSessionAutomation
              }
              onClick={() =>
                void (sessionAutomationRunning
                  ? onCancelAutomation()
                  : onRunSessionAutomation())
              }
              title={
                sessionAutomationRunning
                  ? sessionAutomationCancelling
                    ? '正在停止执行，等待当前步骤结束...'
                    : '点击停止全部自动执行（已完成的用例结果会保留，未执行的保持未执行）'
                  : runnableEnabledCases.length === 0
                    ? '当前没有已启用且配置了自动化步骤的用例'
                    : anyCaseRunning
                      ? '请等待单条自动化执行完成'
                      : sessionStepsGenerating || anyCaseGenerating
                        ? '请等待 AI 生成自动化步骤完成'
                        : anyStepsSaving || anyHealedStepsSaving
                          ? '请等待自动化步骤保存完成'
                          : anyBackfillingSteps
                            ? '请等待用例步骤回填完成'
                            : anyManualSaving
                              ? '请等待执行记录保存完成'
                              : dirtyStepsEnabledCount > 0
                                ? `有 ${dirtyStepsEnabledCount} 条用例的自动化步骤尚未保存，请先保存或取消编辑`
                                : failedManualSaveCount > 0
                                  ? `有 ${failedManualSaveCount} 条用例的执行记录保存失败，请先修正并保存`
                                  : !hasTargetUrl
                                    ? '尚未填写被测网页地址，点击后将由服务端校验'
                                    : `顺序自动执行 ${runnableEnabledCases.length} 条已启用的自动化用例`
              }
              className={
                sessionAutomationRunning
                  ? 'inline-flex items-center gap-1.5 rounded-lg border border-rose-500/60 bg-rose-500/20 px-3 py-1.5 text-xs font-medium text-rose-100 hover:bg-rose-500/30 disabled:cursor-not-allowed disabled:opacity-50'
                  : 'inline-flex items-center gap-1.5 rounded-lg border border-sky-500/50 bg-sky-500/20 px-3 py-1.5 text-xs font-medium text-sky-100 hover:bg-sky-500/30 disabled:cursor-not-allowed disabled:opacity-50'
              }
            >
              {sessionAutomationRunning ? (
                sessionAutomationCancelling ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    正在停止...
                  </>
                ) : (
                  <>
                    <Square className="h-3.5 w-3.5 fill-current" />
                    停止执行
                  </>
                )
              ) : (
                <>
                  <Bot className="h-3.5 w-3.5" />
                  全部自动执行
                  {runnableEnabledCases.length > 0 && (
                    <span className="rounded bg-sky-500/25 px-1.5 py-0.5 font-mono text-[10px]">
                      {runnableEnabledCases.length}
                    </span>
                  )}
                </>
              )}
            </button>

            <button
              type="button"
              onClick={onGoReport}
              className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/40 bg-indigo-500/15 px-3 py-1.5 text-xs font-medium text-indigo-200 hover:bg-indigo-500/25"
            >
              <BarChart3 className="h-3.5 w-3.5" />
              查看报告与缺陷草稿
            </button>
          </div>
        </div>

        {/* Segmented progress bar */}
        <div className="mt-2 flex h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
          {passedPct > 0 && (
            <div
              className="h-full bg-emerald-500 transition-all duration-300"
              style={{ width: `${passedPct}%` }}
              title={`通过 ${stats.passed}`}
            />
          )}
          {failedPct > 0 && (
            <div
              className="h-full bg-rose-500 transition-all duration-300"
              style={{ width: `${failedPct}%` }}
              title={`失败 ${stats.failed}`}
            />
          )}
          {blockedPct > 0 && (
            <div
              className="h-full bg-amber-500 transition-all duration-300"
              style={{ width: `${blockedPct}%` }}
              title={`阻塞 ${stats.blocked}`}
            />
          )}
        </div>

        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span
            id="automation-headed-hint"
            className={headedMode ? 'text-sky-300' : 'text-slate-400'}
          >
            {headedMode
              ? '已开启「显示浏览器窗口」：运行单条或全部自动化时会弹出浏览器窗口，可实时观看操作过程'
              : '开启「显示浏览器窗口」后，运行单条或全部自动化会弹出浏览器窗口，可实时观看操作过程'}
          </span>
        </div>

        {/* Batch step generation live progress & cancel bar */}
        {sessionStepsGenerating && sessionStepGenProgress && (
          <div
            role="status"
            aria-live="polite"
            className="mt-2.5 rounded-lg border border-indigo-500/40 bg-indigo-950/20 px-3 py-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-indigo-100">
                <span className="inline-flex shrink-0 items-center gap-1.5 font-medium tabular-nums">
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-indigo-400" />
                  <span>
                    批量生成中 {sessionStepGenProgress.completed}/{sessionStepGenProgress.total}
                  </span>
                </span>
                <span className="shrink-0 text-indigo-300" aria-hidden="true">
                  ·
                </span>
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-indigo-200">
                  已用 {Math.max(0, Math.floor(sessionStepGenProgress.elapsedMs / 1000))}s
                </span>
                <span className="shrink-0 text-indigo-300" aria-hidden="true">
                  ·
                </span>
                <span
                  className="min-w-0 max-w-full flex-1 basis-40 truncate text-indigo-200"
                  title={sessionStepGenProgress.currentTitle || '准备中...'}
                >
                  最近完成：{sessionStepGenProgress.currentTitle || '准备中...'}
                </span>
              </div>

              <button
                type="button"
                disabled={!sessionStepGenProgress.jobId || sessionStepGenProgress.cancelling}
                onClick={() => void onCancelSessionSteps()}
                title={
                  sessionStepGenProgress.cancelling
                    ? '正在取消批量生成，等待当前用例结束...'
                    : !sessionStepGenProgress.jobId
                      ? '任务初始化中或即将完成，暂不可取消'
                      : '取消剩余用例的批量生成（已生成的用例将会保留）'
                }
                className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-md border border-rose-500/50 bg-rose-500/20 px-2.5 py-1 text-[11px] font-medium text-rose-100 hover:bg-rose-500/30 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {sessionStepGenProgress.cancelling ? (
                  <>
                    <Loader2 className="h-3 w-3 animate-spin" />
                    取消中...
                  </>
                ) : (
                  <>
                    <X className="h-3 w-3" />
                    取消
                  </>
                )}
              </button>
            </div>

            <div
              role="progressbar"
              aria-valuenow={sessionStepGenProgress.completed}
              aria-valuemin={0}
              aria-valuemax={sessionStepGenProgress.total}
              className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-800"
            >
              <div
                className="h-full rounded-full bg-indigo-500 transition-all duration-300"
                style={{
                  width: `${
                    sessionStepGenProgress.total > 0
                      ? Math.min(
                          100,
                          Math.round(
                            (sessionStepGenProgress.completed / sessionStepGenProgress.total) *
                              100,
                          ),
                        )
                      : 0
                  }%`,
                }}
              />
            </div>
          </div>
        )}
      </section>

      <div className="space-y-4 p-5">
      {/* Bound Target Object quick-access bar */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/60 px-4 py-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-slate-200">
              <Globe className="h-3.5 w-3.5 text-indigo-400" />
              被测对象
            </span>

            {hasTarget ? (
              <>
                {targetInfo.system_name && (
                  <span className="rounded bg-slate-800 px-2 py-0.5 font-medium text-slate-100">
                    {targetInfo.system_name}
                  </span>
                )}
                {targetInfo.environment && (
                  <span className="rounded border border-indigo-500/35 bg-indigo-500/15 px-2 py-0.5 text-indigo-200">
                    {targetInfo.environment}
                  </span>
                )}
                {targetInfo.version_build && (
                  <span className="rounded bg-slate-800/80 px-2 py-0.5 font-mono text-[11px] text-slate-300">
                    {targetInfo.version_build}
                  </span>
                )}
                {targetInfo.browser_device && (
                  <span className="text-slate-400">设备：{targetInfo.browser_device}</span>
                )}
                {targetInfo.test_account && (
                  <span className="text-slate-400">账号：{targetInfo.test_account}</span>
                )}
                {targetInfo.test_password && (
                  <span className="text-slate-400">密码：{targetInfo.test_password}</span>
                )}
              </>
            ) : (
              <span className="text-slate-500">
                尚未绑定被测系统或网页地址，点击右侧可随时补充
              </span>
            )}
          </div>

          <button
            type="button"
            disabled={targetSaving}
            onClick={onEditTarget}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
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

        {targetInfo.target_url && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-slate-800/80 pt-2 text-[11px]">
            <span className="text-slate-400">被测网页：</span>
            <SafeTargetUrlLink url={targetInfo.target_url} />
          </div>
        )}
      </section>

      {/* Dirty warning if Step 2 has unsaved changes */}
      {reviewDirty && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-950/30 px-4 py-2.5 text-xs text-amber-200">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
            <span>
              「测试点与用例审核」中有未保存的修改，当前展示的是已保存的用例列表。建议先保存审核结果。
            </span>
          </div>
          <button
            type="button"
            onClick={onGoReview}
            className="rounded-md border border-amber-400/50 bg-amber-500/20 px-2.5 py-1 text-[11px] font-medium text-amber-100 hover:bg-amber-500/30"
          >
            返回审核表
          </button>
        </div>
      )}

      {/* Non-sticky execution warnings & batch generation/run alerts */}
      {hasSessionAlerts && (
        <section className="space-y-2.5 rounded-xl border border-slate-800 bg-slate-900/60 p-3">
          {/* Unsaved steps draft warning for run-all */}
          {dirtyStepsEnabledCount > 0 && (
            <div className="flex items-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-[11px] text-amber-200">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
              <span>
                有 {dirtyStepsEnabledCount} 条已启用用例的自动化步骤尚未保存，请先保存或取消编辑后再批量生成或运行自动化。
              </span>
            </div>
          )}

          {/* Failed manual save warning for run-all */}
          {failedManualSaveCount > 0 && (
            <div className="flex items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-950/25 px-3 py-2 text-[11px] text-rose-200">
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
              <span>
                有 {failedManualSaveCount} 条用例的执行记录保存失败（已保留未保存文本），请先修正并保存后再运行全部自动化。
              </span>
            </div>
          )}

          {/* Target URL missing hint for AI step generation & automation */}
          {!hasTargetUrl && enabledCases.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-[11px] text-amber-200">
              <div className="flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                <span>
                  尚未填写被测网页地址（target_url），AI 生成自动化步骤或运行浏览器自动化前请先在「被测对象」中配置目标 URL。
                </span>
              </div>
              <button
                type="button"
                disabled={targetSaving}
                onClick={onEditTarget}
                className="rounded border border-amber-400/50 bg-amber-500/20 px-2 py-0.5 text-[11px] font-medium text-amber-100 hover:bg-amber-500/30 disabled:opacity-50"
              >
                去填写网页地址
              </button>
            </div>
          )}

          {/* Session-level batch step generation summary */}
          {sessionStepGenSummary && (
            <div
              className={`space-y-2 rounded-lg border px-3 py-2.5 text-xs text-slate-200 ${
                sessionStepGenSummary.generated === 0 && sessionStepGenSummary.failed > 0
                  ? 'border-rose-500/40 bg-rose-950/20'
                  : sessionStepGenSummary.cancelled
                    ? 'border-amber-500/40 bg-amber-950/20'
                    : 'border-indigo-500/40 bg-indigo-950/20'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1.5 font-semibold ${
                        sessionStepGenSummary.generated === 0 && sessionStepGenSummary.failed > 0
                          ? 'text-rose-100'
                          : sessionStepGenSummary.cancelled
                            ? 'text-amber-100'
                            : 'text-indigo-100'
                      }`}
                    >
                      {sessionStepGenSummary.generated === 0 && sessionStepGenSummary.failed > 0 ? (
                        <AlertCircle className="h-3.5 w-3.5 text-rose-400" />
                      ) : sessionStepGenSummary.cancelled ? (
                        <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />
                      ) : (
                        <Sparkles className="h-3.5 w-3.5 text-indigo-400" />
                      )}
                      {sessionStepGenSummary.cancelled ? (
                        <>
                          已取消批量生成：已生成并保存 {sessionStepGenSummary.generated} 条，未开始{' '}
                          {sessionStepGenSummary.cancelledSkipped} 条已跳过
                          {sessionStepGenSummary.failed > 0 && (
                            <span className="text-rose-300">
                              ，失败 {sessionStepGenSummary.failed} 条
                            </span>
                          )}
                        </>
                      ) : (
                        <>
                          批量生成步骤完成：已生成 {sessionStepGenSummary.generated} 条，跳过{' '}
                          {sessionStepGenSummary.skipped} 条
                          {sessionStepGenSummary.failed > 0 && (
                            <span className="text-rose-300">
                              ，失败 {sessionStepGenSummary.failed} 条
                            </span>
                          )}
                        </>
                      )}
                    </span>
                    {sessionStepGenSummary.groundedCount > 0 && (
                      <span className="rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                        已根据页面元素生成 {sessionStepGenSummary.groundedCount} 条
                      </span>
                    )}
                    {sessionStepGenSummary.ungroundedCount > 0 && (
                      <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-200">
                        未能读取页面，仅按用例文本生成 {sessionStepGenSummary.ungroundedCount} 条
                      </span>
                    )}
                    {sessionStepGenSummary.mockCount > 0 && (
                      <span className="rounded-full border border-slate-700 bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-300">
                        Mock 生成 {sessionStepGenSummary.mockCount} 条
                      </span>
                    )}
                  </div>

                  {sessionStepGenSummary.generated > 0 ? (
                    <div
                      className={`text-[11px] ${
                        sessionStepGenSummary.cancelled ? 'text-amber-200' : 'text-indigo-200'
                      }`}
                    >
                      {sessionStepGenSummary.failed > 0 || sessionStepGenSummary.cancelled
                        ? `已生成的 ${sessionStepGenSummary.generated} 条步骤已保存但未自动执行，${AUTOMATION_GENERATED_REVIEW_HINT}。`
                        : `步骤已保存但未自动执行，${AUTOMATION_GENERATED_REVIEW_HINT}。`}
                    </div>
                  ) : sessionStepGenSummary.failed > 0 ? (
                    <div className="text-[11px] text-rose-200">
                      本次未生成或保存任何新步骤，请查看下方失败原因后重试。
                    </div>
                  ) : sessionStepGenSummary.cancelled ? (
                    <div className="text-[11px] text-amber-200">
                      取消前未生成新步骤，未开始的用例均已跳过。
                    </div>
                  ) : (
                    <div className="text-[11px] text-slate-300">
                      本次未生成新步骤（目标用例均已跳过）。
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={onClearSessionStepGenSummary}
                  className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-white"
                  aria-label="关闭批量生成汇总"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              {sessionStepGenSummary.warnings.length > 0 && (
                <div className="rounded-md border border-amber-500/35 bg-amber-950/25 px-2.5 py-2 text-[11px] text-amber-200">
                  <div className="mb-1 flex items-center gap-1.5 font-medium text-amber-100">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                    <span>生成提示（共 {sessionStepGenSummary.warnings.length} 条）</span>
                  </div>
                  <ul className="list-disc space-y-0.5 pl-4 leading-relaxed">
                    {sessionStepGenSummary.warnings.slice(0, 4).map((item, idx) => (
                      <li key={`${item.caseId}-bw-${idx}`} className="break-words">
                        <span className="font-medium text-amber-100">[{item.caseTitle}]</span>{' '}
                        {item.text}
                      </li>
                    ))}
                  </ul>
                  {sessionStepGenSummary.warnings.length > 4 && (
                    <div className="mt-1 text-[10px] text-amber-300">
                      另有 {sessionStepGenSummary.warnings.length - 4} 条提示，请展开对应用例的自动化步骤面板查看
                    </div>
                  )}
                </div>
              )}

              {sessionStepGenSummary.errors.length > 0 && (
                <div className="rounded-md border border-rose-500/35 bg-rose-950/30 px-2.5 py-2 text-[11px] text-rose-200">
                  <div className="mb-1 flex items-center gap-1.5 font-medium text-rose-100">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                    <span>
                      {sessionStepGenSummary.generated > 0
                        ? `部分用例生成失败（${sessionStepGenSummary.errors.length} 条）`
                        : `用例生成失败（${sessionStepGenSummary.errors.length} 条）`}
                    </span>
                  </div>
                  <ul className="list-disc space-y-0.5 pl-4 leading-relaxed">
                    {sessionStepGenSummary.errors.slice(0, 3).map((item, idx) => (
                      <li key={`${item.caseId}-be-${idx}`} className="break-words">
                        <span className="font-medium text-rose-100">[{item.caseTitle}]</span>{' '}
                        {item.text}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {/* Session-level batch step generation error */}
          {sessionStepGenError && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <span className="leading-relaxed">
                  批量生成步骤失败：{sessionStepGenError.message}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                {sessionStepGenError.isMissingTargetUrl && (
                  <button
                    type="button"
                    disabled={targetSaving}
                    onClick={onEditTarget}
                    className="rounded border border-rose-400/40 bg-rose-500/20 px-2 py-0.5 text-[11px] font-medium text-rose-100 hover:bg-rose-500/30 disabled:opacity-50"
                  >
                    去填写网页地址
                  </button>
                )}
                <button
                  type="button"
                  onClick={onClearSessionStepGenError}
                  className="shrink-0 rounded p-0.5 text-rose-300 hover:bg-rose-900/60 hover:text-white"
                  aria-label="关闭批量生成错误提示"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Session-level automation error */}
          {sessionAutomationError && (
            <div className="flex items-start justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <span className="leading-relaxed">
                  全部自动执行失败：{sessionAutomationError}
                </span>
              </div>
              <button
                type="button"
                onClick={onClearSessionAutomationError}
                className="shrink-0 rounded p-0.5 text-rose-300 hover:bg-rose-900/60 hover:text-white"
                aria-label="关闭自动化错误提示"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </section>
      )}

      {/* Filter toolbar */}
      <section className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/60 px-3.5 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="按执行状态筛选">
          {(['ALL', ...RESULT_OPTIONS] as const).map((opt) => (
            <button
              key={opt}
              type="button"
              aria-pressed={resultFilter === opt}
              onClick={() => setResultFilter(opt)}
              className={`rounded-md border px-2.5 py-1 text-[11px] transition ${
                resultFilter === opt
                  ? 'border-indigo-500 bg-indigo-500/20 font-medium text-indigo-200'
                  : 'border-slate-800 bg-slate-950/60 text-slate-400 hover:text-slate-200'
              }`}
            >
              {opt === 'ALL' ? '全部状态' : opt}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {modules.length > 1 && (
            <select
              value={moduleFilter}
              onChange={(e) => setModuleFilter(e.target.value)}
              aria-label="按模块筛选"
              className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-xs text-slate-200 focus:border-indigo-500 focus:outline-none"
            >
              <option value="ALL">全部模块</option>
              {modules.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          )}

          <div className="relative w-52">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              aria-label="搜索执行用例"
              placeholder="搜索用例标题/实际结果..."
              className="w-full rounded-md border border-slate-800 bg-slate-950 py-1 pl-8 pr-2.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          {disabledCount > 0 && (
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-400">
              <input
                type="checkbox"
                checked={showDisabled}
                onChange={(e) => setShowDisabled(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-indigo-500"
              />
              显示已停用 ({disabledCount})
            </label>
          )}
        </div>
      </section>

      {/* Case execution cards */}
      {cases.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900/40 py-12 text-center text-xs text-slate-500">
          当前任务暂无可执行用例，请先在「测试点与用例审核」中添加并保存用例
        </div>
      ) : filteredCases.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900/40 py-10 text-center text-xs text-slate-500">
          没有符合当前筛选条件的测试用例
        </div>
      ) : (
        <div className="space-y-3">
          {filteredCases.map((tc, index) => {
            const confirmed = getConfirmedState(tc)
            const draft = getEffectiveDraft(tc)
            const fb = feedback[tc.id] ?? { status: 'idle' }
            const hasPendingTextEdit =
              draft.actual !== confirmed.actual || draft.note !== confirmed.note
            const actualFieldId = `exec-actual-${tc.id}`
            const noteFieldId = `exec-note-${tc.id}`

            const automationSteps = getCaseAutomationSteps(tc.automation_steps)
            const hasAutomationSteps = automationSteps.length > 0
            const automationStatus = getCaseAutomationStatus(tc.automation_status)
            const isAutomationFailed = automationStatus === '失败'
            const healingEvents = getCaseHealingEvents(tc.automation_healing_events)
            const healedSteps = getCaseHealedSteps(tc.automation_healed_steps)
            const failureTaxonomy = isAutomationFailed
              ? resolveFunctionalFailureTaxonomy(tc)
              : null
            const durationLabel = formatAutomationDuration(tc.automation_duration_ms)
            const runAtLabel = formatAutomationRunAt(tc.automation_run_at)
            const isCaseRunning = Boolean(runningCaseAutomationIds[tc.id])
            const isOtherCaseRunning = anyCaseRunning && !isCaseRunning
            const isAutomationBusy = sessionAutomationRunning || isCaseRunning
            const isCaseGeneratingSteps = Boolean(generatingCaseStepsIds[tc.id])
            const isStepGenBusy = sessionStepsGenerating || isCaseGeneratingSteps
            const isSavingSteps = Boolean(savingStepsCaseIds[tc.id])
            const isSavingHealedSteps = Boolean(savingHealedStepsCaseIds[tc.id])
            const isSavingManual = Boolean(savingManualCaseIds[tc.id])
            const isBackfillingSteps = Boolean(backfillingStepsCaseIds[tc.id])
            const isRepairModalOpenForCase = Boolean(repairModal && repairModal.caseId === tc.id)
            const isAnyRepairModalOpen = Boolean(repairModal)
            const isRepairingThisCase = Boolean(
              isRepairModalOpenForCase &&
                repairModal &&
                (repairModal.phase === 'loading' ||
                  repairModal.phase === 'applying' ||
                  repairModal.phase === 'rerunning'),
            )
            const manualControlsLocked = isAutomationBusy || isSavingSteps || isSavingHealedSteps
            const stepsDraft = stepsDrafts[tc.id]
            const hasUnsavedStepsDraft = isAutomationStepsDraftDirty(stepsDraft, automationSteps)
            const stepConsistency = checkAutomationStepConsistency(
              tc,
              session.target_url,
              session.test_password,
            )
            const hasManualSaveError = fb.status === 'error' && !isSavingManual
            const caseRunError = automationErrors[tc.id]
            const caseHealedSaveError = healedStepsSaveErrors[tc.id]
            const parsedOracle = parseCaseOracle(tc)
            const testDataEntries = getTestDataEntries(tc.test_data)
            const generatedMeta = caseGeneratedMeta[tc.id]
            const caseStepGenError = caseStepGenErrors[tc.id]
            const screenshotUrl = (tc.automation_screenshot_url || '').trim()
            const screenshotBrokenKey = `${tc.id}::${screenshotUrl}::${tc.automation_run_at || ''}`
            const isScreenshotBroken = Boolean(brokenScreenshots[screenshotBrokenKey])

            // Only attribute a failed step when automationStatus === '失败' and step index is in range (Finding 6)
            const failedStepIndex =
              automationStatus === '失败' &&
              typeof tc.automation_failed_step === 'number' &&
              tc.automation_failed_step >= 1 &&
              tc.automation_failed_step <= automationSteps.length
                ? tc.automation_failed_step
                : null
            const failedStepSummary =
              failedStepIndex && automationSteps[failedStepIndex - 1]
                ? formatAutomationStepZh(automationSteps[failedStepIndex - 1])
                : null
            const showAutomationSummaryBlock =
              automationStatus !== '未运行' ||
              Boolean(screenshotUrl) ||
              Boolean(tc.automation_error) ||
              Boolean(caseRunError) ||
              Boolean(caseHealedSaveError) ||
              healingEvents.length > 0 ||
              healedSteps.length > 0

            const singleRunDisabled =
              !tc.enabled ||
              !hasAutomationSteps ||
              hasUnsavedStepsDraft ||
              isAutomationBusy ||
              isOtherCaseRunning ||
              isStepGenBusy ||
              isSavingSteps ||
              isSavingHealedSteps ||
              isSavingManual ||
              isBackfillingSteps ||
              hasManualSaveError ||
              targetSaving

            const saveHealedDisabled =
              healedSteps.length === 0 ||
              hasUnsavedStepsDraft ||
              isSavingHealedSteps ||
              isAutomationBusy ||
              isStepGenBusy ||
              isSavingSteps ||
              isSavingManual ||
              isBackfillingSteps ||
              isRepairingThisCase ||
              targetSaving ||
              reviewSaving

            const saveHealedTitle = reviewSaving
              ? '审核表正在保存，请等待保存完成后再保存修复后的步骤'
              : hasUnsavedStepsDraft
                ? '自动化步骤有未保存修改，请先保存或取消编辑后再保存修复后的步骤'
                : isSavingHealedSteps
                  ? '正在保存修复后的步骤...'
                  : isAutomationBusy
                    ? '自动化执行中，请稍候'
                    : '将运行期自愈修复后的步骤持久化保存为用例自动化步骤（将重置执行证据以便重新运行）'

            const repairButtonDisabled =
              !tc.enabled ||
              !hasAutomationSteps ||
              hasUnsavedStepsDraft ||
              hasManualSaveError ||
              isAutomationBusy ||
              isOtherCaseRunning ||
              isStepGenBusy ||
              isSavingSteps ||
              isSavingHealedSteps ||
              isSavingManual ||
              isBackfillingSteps ||
              isRepairModalOpenForCase ||
              isAnyRepairModalOpen ||
              targetSaving ||
              reviewSaving

            const repairButtonTitle = !tc.enabled
              ? '用例已停用，启用后才可修复并重跑'
              : reviewSaving
                ? '审核表正在保存，请等待保存完成后再修复并重跑'
                : hasUnsavedStepsDraft
                  ? '自动化步骤有未保存修改，请先保存或取消编辑后再修复'
                  : hasManualSaveError
                    ? '执行记录保存失败，请先修正并保存后再修复并重跑'
                    : isRepairingThisCase
                      ? '正在分析或应用 AI 修复方案...'
                      : isRepairModalOpenForCase
                        ? '当前用例的 AI 修复预览弹窗已打开'
                        : isAnyRepairModalOpen
                          ? '已有 AI 修复预览弹窗打开，请先关闭后再操作'
                          : isAutomationBusy
                            ? '自动化执行中，请稍候'
                            : isOtherCaseRunning
                              ? '当前任务有其他用例正在运行自动化，请等待完成或先停止后再操作'
                              : '预览 AI 对失败脚本的修复方案，确认后再应用并重跑'

            const backfillDisabled =
              !hasAutomationSteps ||
              hasUnsavedStepsDraft ||
              isAutomationBusy ||
              isStepGenBusy ||
              isSavingSteps ||
              isSavingHealedSteps ||
              isSavingManual ||
              isBackfillingSteps ||
              targetSaving ||
              reviewDirty ||
              reviewSaving

            const backfillTitle = reviewSaving
              ? '审核表正在保存，请等待保存完成后再回填'
              : reviewDirty
                ? '审核表有未保存修改，请先保存或撤销后再回填'
                : hasUnsavedStepsDraft
                  ? '自动化步骤有未保存修改，请先保存或取消编辑后再回填'
                  : isStepGenBusy
                    ? '正在 AI 生成自动化步骤，请稍候'
                    : isBackfillingSteps
                      ? '正在回填用例步骤...'
                      : '根据当前自动化步骤生成可读操作步骤并覆盖用例步骤（需确认）'

            const singleRunTitle = isCaseRunning
              ? sessionAutomationCancelling
                ? '正在停止执行，等待当前步骤结束...'
                : '点击停止当前用例自动化执行（结果不会保存）'
              : !tc.enabled
                ? '用例已停用，启用后才可运行自动化'
                : hasUnsavedStepsDraft
                  ? '自动化步骤有未保存修改，请先保存或取消编辑后再运行'
                  : !hasAutomationSteps
                    ? '暂无自动化步骤，请点击下方「AI 生成步骤」或「编辑步骤 JSON」添加步骤'
                    : hasManualSaveError
                      ? '执行记录保存失败，请先修正并保存后再运行自动化'
                      : sessionAutomationRunning
                        ? '全部自动执行运行中，请稍候'
                        : isOtherCaseRunning
                          ? '当前任务有其他用例正在运行自动化，请等待完成或先停止后再运行'
                          : sessionStepsGenerating
                          ? '正在批量生成自动化步骤，请稍候'
                          : isCaseGeneratingSteps
                            ? '当前用例正在 AI 生成步骤...'
                            : isSavingSteps || isSavingHealedSteps
                              ? '自动化步骤保存中...'
                              : isBackfillingSteps
                                ? '正在回填用例步骤...'
                                : isSavingManual
                                  ? '执行记录保存中...'
                                  : !hasTargetUrl
                                    ? '尚未填写被测网页地址，点击后将由服务端校验提示'
                                    : '在浏览器中自动执行当前用例步骤'

            const caseGenerateDisabled =
              isAutomationBusy ||
              isStepGenBusy ||
              isSavingSteps ||
              isSavingHealedSteps ||
              isSavingManual ||
              isBackfillingSteps ||
              targetSaving

            const caseGenerateDisabledTitle = sessionAutomationRunning
              ? '全部自动执行运行中，请稍候'
              : isCaseRunning
                ? '当前用例正在运行自动化，请稍候'
                : sessionStepsGenerating
                  ? '批量生成步骤进行中，请稍候'
                  : isCaseGeneratingSteps
                    ? '当前用例正在 AI 生成步骤...'
                    : isSavingSteps || isSavingHealedSteps
                      ? '自动化步骤保存中...'
                      : isBackfillingSteps
                        ? '正在回填用例步骤...'
                        : isSavingManual
                          ? '执行记录保存中...'
                          : targetSaving
                            ? '正在保存被测对象...'
                            : undefined

            return (
              <article
                key={tc.id}
                className={`rounded-xl border bg-slate-900/70 p-4 transition ${
                  !tc.enabled
                    ? 'border-slate-800 opacity-60'
                    : draft.result === '失败'
                      ? 'border-rose-500/40'
                      : draft.result === '通过'
                        ? 'border-emerald-500/30'
                        : draft.result === '阻塞'
                          ? 'border-amber-500/40'
                          : 'border-slate-800'
                }`}
              >
                {/* Card Header */}
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      <span className="font-mono text-slate-500">#{index + 1}</span>
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium ${priorityBadgeClass(
                          tc.priority,
                        )}`}
                      >
                        {tc.priority}
                      </span>
                      <span className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                        {tc.case_type}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium ${automationBadgeClass(
                          automationStatus,
                          isCaseRunning,
                        )}`}
                        title={
                          runAtLabel
                            ? `最近自动化运行：${runAtLabel}`
                            : '浏览器自动化执行状态'
                        }
                      >
                        {isCaseRunning ? (
                          <>
                            <Loader2 className="h-2.5 w-2.5 animate-spin" />
                            {sessionAutomationCancelling ? '自动化：正在停止...' : '自动化：运行中...'}
                          </>
                        ) : (
                          <>
                            <Bot className="h-2.5 w-2.5" />
                            自动化：{automationStatus}
                            {durationLabel ? ` · ${durationLabel}` : ''}
                          </>
                        )}
                      </span>
                      {isAutomationFailed && failureTaxonomy?.category && (
                        <FailureCategoryBadge category={failureTaxonomy.category} />
                      )}
                      {healingEvents.length > 0 && (
                        <HealingSummaryBadge events={healingEvents} />
                      )}
                      <span className="text-indigo-300">{tc.module || '未分类模块'}</span>
                      <span className="text-slate-600">/</span>
                      <span className="text-slate-400">{tc.test_point || '未命名测试点'}</span>
                      {!tc.enabled && (
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                          已停用（不计入统计）
                        </span>
                      )}
                    </div>
                    <h4 className="mt-1.5 text-sm font-semibold text-slate-100">
                      {tc.title || '未命名用例'}
                    </h4>
                  </div>

                  {/* Automation Run Button + Manual Result Segmented Control + Save Status */}
                  <div className="flex flex-col items-end gap-1.5">
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={
                            isCaseRunning ? sessionAutomationCancelling : singleRunDisabled
                          }
                          onClick={() =>
                            void (isCaseRunning
                              ? onCancelAutomation()
                              : onRunCaseAutomation(tc))
                          }
                          title={singleRunTitle}
                          className={
                            isCaseRunning
                              ? 'inline-flex items-center gap-1.5 rounded-lg border border-rose-500/60 bg-rose-500/20 px-2.5 py-1 text-xs font-medium text-rose-100 hover:bg-rose-500/30 disabled:cursor-not-allowed disabled:opacity-50'
                              : 'inline-flex items-center gap-1.5 rounded-lg border border-sky-500/45 bg-sky-500/15 px-2.5 py-1 text-xs font-medium text-sky-200 hover:bg-sky-500/25 disabled:cursor-not-allowed disabled:opacity-45'
                          }
                        >
                          {isCaseRunning ? (
                            sessionAutomationCancelling ? (
                              <>
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                正在停止...
                              </>
                            ) : (
                              <>
                                <Square className="h-3 w-3 fill-current" />
                                停止
                              </>
                            )
                          ) : (
                            <>
                              <Play className="h-3 w-3" />
                              运行自动化
                            </>
                          )}
                        </button>
                        {!tc.enabled ? (
                          <span className="text-[10px] text-slate-500">用例已停用</span>
                        ) : hasUnsavedStepsDraft ? (
                          <span className="text-[10px] text-amber-300">步骤未保存</span>
                        ) : !hasAutomationSteps ? (
                          <span className="text-[10px] text-slate-500">无自动化步骤</span>
                        ) : hasManualSaveError ? (
                          <span className="text-[10px] text-rose-300">请先修复保存失败的记录</span>
                        ) : null}
                      </div>

                      <div
                        className="inline-flex rounded-lg border border-slate-800 bg-slate-950 p-0.5"
                        role="group"
                        aria-label={`用例「${tc.title || `#${index + 1}`}」执行结果`}
                      >
                        {RESULT_OPTIONS.map((opt) => (
                          <button
                            key={opt}
                            type="button"
                            disabled={manualControlsLocked}
                            aria-pressed={draft.result === opt}
                            onClick={() => onResultClick(tc, opt)}
                            className={`rounded-md border px-2.5 py-1 text-xs transition disabled:cursor-not-allowed disabled:opacity-50 ${resultButtonClass(
                              opt,
                              draft.result === opt,
                            )}`}
                          >
                            {opt}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="flex h-4 items-center gap-1.5 text-[11px]">
                      {isAutomationBusy && (
                        <span className="inline-flex items-center gap-1 text-sky-300">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          {sessionAutomationCancelling
                            ? '正在停止执行...'
                            : isCaseRunning
                              ? '正在执行浏览器自动化...'
                              : '全部自动执行中...'}
                        </span>
                      )}
                      {!isAutomationBusy && isCaseGeneratingSteps && (
                        <span className="inline-flex items-center gap-1 text-indigo-300">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          AI 生成步骤中...
                        </span>
                      )}
                      {!isAutomationBusy && !isCaseGeneratingSteps && (isSavingSteps || isSavingHealedSteps) && (
                        <span className="inline-flex items-center gap-1 text-sky-300">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          {isSavingHealedSteps ? '保存修复步骤中...' : '自动化步骤保存中...'}
                        </span>
                      )}
                      {!isAutomationBusy && !isCaseGeneratingSteps && !isSavingSteps && !isSavingHealedSteps && (fb.status === 'saving' || isSavingManual) && (
                        <span className="inline-flex items-center gap-1 text-sky-300">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          保存中...
                        </span>
                      )}
                      {!isAutomationBusy && !isCaseGeneratingSteps && !isSavingSteps && !isSavingHealedSteps && !isSavingManual && fb.status === 'saved' && (
                        <span className="inline-flex items-center gap-1 text-emerald-300">
                          <CheckCircle2 className="h-3 w-3" />
                          已保存
                        </span>
                      )}
                      {!manualControlsLocked &&
                        !isSavingManual &&
                        hasPendingTextEdit &&
                        fb.status !== 'saving' && (
                          <button
                            type="button"
                            onClick={() => onEnqueueCaseSave(tc)}
                            className="inline-flex items-center gap-1 rounded bg-indigo-500/20 px-1.5 py-0.5 text-[10px] font-medium text-indigo-200 hover:bg-indigo-500/30"
                          >
                            <Save className="h-2.5 w-2.5" />
                            保存记录
                          </button>
                        )}
                    </div>
                  </div>
                </div>

                {/* Automation Result & Screenshot Panel */}
                {showAutomationSummaryBlock && (
                  <div className="mt-3 flex flex-wrap items-start justify-between gap-3 rounded-lg border border-slate-800/90 bg-slate-950/75 p-3 text-xs">
                    <div className="min-w-0 flex-1 space-y-2">
                      {caseRunError && (
                        <div className="flex items-start gap-2 rounded-md border border-rose-500/40 bg-rose-950/40 px-2.5 py-1.5 text-rose-200">
                          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                          <span className="break-all leading-relaxed">
                            无法运行自动化：{caseRunError}
                          </span>
                        </div>
                      )}

                      {(automationStatus === '失败' || Boolean(tc.automation_error)) && (
                        <div className="space-y-2 rounded-md border border-rose-500/35 bg-rose-950/30 px-2.5 py-2 text-rose-200">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5 font-medium text-rose-200">
                              <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                              <span>
                                自动化执行失败
                                {failedStepIndex !== null ? `：第 ${failedStepIndex} 步` : ''}
                                {failedStepSummary ? `（${failedStepSummary}）` : ''}
                              </span>
                            </div>

                            {automationStatus === '失败' && hasAutomationSteps && (
                              <button
                                type="button"
                                disabled={repairButtonDisabled}
                                onClick={() => void onOpenRepairPreview(tc)}
                                title={repairButtonTitle}
                                className="inline-flex items-center gap-1 rounded-md border border-indigo-500/50 bg-indigo-500/20 px-2.5 py-1 text-[11px] font-medium text-indigo-100 hover:bg-indigo-500/30 disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                {isRepairingThisCase ? (
                                  <>
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                    AI 修复中...
                                  </>
                                ) : (
                                  <>
                                    <Sparkles className="h-3 w-3" />
                                    AI 修复并重跑
                                  </>
                                )}
                              </button>
                            )}
                          </div>

                          {/* Diagnosis & Taxonomy Panel (shown alongside raw error when failed) */}
                          {isAutomationFailed && failureTaxonomy?.hasAny && (
                            <FailureDiagnosisPanel
                              category={failureTaxonomy.category}
                              failureKind={failureTaxonomy.failureKind}
                              diagnosis={failureTaxonomy.diagnosis}
                              secondaryDiagnosis={failureTaxonomy.secondaryDiagnosis}
                              suggestion={failureTaxonomy.suggestion}
                            />
                          )}

                          {/* Raw Error (always kept available) */}
                          {tc.automation_error && (
                            <div className="whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-rose-200/90">
                              失败原因（原始错误）：{tc.automation_error}
                            </div>
                          )}
                        </div>
                      )}

                      {automationStatus === '通过' && !caseRunError && (
                        <div className="flex flex-wrap items-center gap-2 text-emerald-300">
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                          <span className="font-medium">
                            自动化执行通过
                            {durationLabel ? `（耗时 ${durationLabel}）` : ''}
                          </span>
                          <span className="text-[11px] text-slate-400">
                            （仍可通过上方「通过 / 失败 / 阻塞」手动覆盖结果）
                          </span>
                        </div>
                      )}

                      {/* Auto-Healing Events & Save Healed Steps */}
                      {(healingEvents.length > 0 ||
                        healedSteps.length > 0 ||
                        Boolean(caseHealedSaveError)) && (
                        <div className="space-y-2 rounded-md border border-indigo-500/35 bg-indigo-950/20 px-2.5 py-2 text-xs">
                          {(healingEvents.length > 0 || healedSteps.length > 0) && (
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                {healingEvents.length > 0 ? (
                                  <HealingSummaryBadge events={healingEvents} variant="pill" />
                                ) : (
                                  <span className="inline-flex items-center gap-1 font-semibold text-indigo-100">
                                    <Wrench className="h-3 w-3 text-indigo-400" />
                                    检测到可保存的自愈步骤（{healedSteps.length} 步）
                                  </span>
                                )}
                                <span className="text-[11px] text-slate-400">
                                  {AUTOMATION_HEALING_HONEST_NOTE}
                                </span>
                              </div>

                              {healedSteps.length > 0 && (
                                <button
                                  type="button"
                                  disabled={saveHealedDisabled}
                                  onClick={() => void onSaveHealedSteps(tc)}
                                  title={saveHealedTitle}
                                  className="inline-flex items-center gap-1 rounded-md border border-indigo-500/50 bg-indigo-500/20 px-2.5 py-1 text-[11px] font-medium text-indigo-100 hover:bg-indigo-500/30 disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                  {isSavingHealedSteps ? (
                                    <>
                                      <Loader2 className="h-3 w-3 animate-spin" />
                                      保存中...
                                    </>
                                  ) : (
                                    <>
                                      <Save className="h-3 w-3" />
                                      保存修复后的步骤
                                    </>
                                  )}
                                </button>
                              )}
                            </div>
                          )}

                          {caseHealedSaveError && (
                            <div
                              role="alert"
                              className="flex items-start justify-between gap-2 rounded-md border border-rose-500/40 bg-rose-950/40 px-2.5 py-1.5 text-rose-200"
                            >
                              <div className="flex min-w-0 items-start gap-2">
                                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                                <span className="break-all leading-relaxed">
                                  保存修复后的步骤失败：{caseHealedSaveError}
                                </span>
                              </div>
                              <button
                                type="button"
                                onClick={() => onClearHealedStepsSaveError(tc.id)}
                                aria-label="关闭保存修复步骤错误提示"
                                className="shrink-0 rounded p-0.5 text-rose-300 hover:bg-rose-900/60 hover:text-white"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            </div>
                          )}

                          {healingEvents.length > 0 && (
                            <HealingEventsList events={healingEvents} keyPrefix={tc.id} />
                          )}
                        </div>
                      )}

                      {runAtLabel && (
                        <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                          <Clock className="h-3 w-3 text-slate-500" />
                          <span>最近自动化运行：{runAtLabel}</span>
                        </div>
                      )}
                    </div>

                    {screenshotUrl && (
                      <div className="shrink-0">
                        <button
                          type="button"
                          onClick={() =>
                            setLightboxArtifact({
                              url: screenshotUrl,
                              label: `${tc.title || `用例 #${index + 1}`} - 自动化截图`,
                              nodeId: tc.id,
                            })
                          }
                          className="group relative block overflow-hidden rounded-lg border border-slate-700 bg-slate-900 text-left transition hover:border-indigo-400"
                          title="点击放大查看自动化截图"
                        >
                          {isScreenshotBroken ? (
                            <div className="flex h-20 w-36 flex-col items-center justify-center gap-1 px-2 text-center text-[10px] text-slate-400">
                              <ImageOff className="h-4 w-4 text-slate-500" />
                              <span>截图预览不可用</span>
                            </div>
                          ) : (
                            <img
                              src={screenshotUrl}
                              alt={`${tc.title || '用例'} 自动化截图`}
                              onError={() =>
                                setBrokenScreenshots((prev) => ({
                                  ...prev,
                                  [screenshotBrokenKey]: true,
                                }))
                              }
                              className="h-20 w-36 object-cover transition group-hover:scale-105"
                            />
                          )}
                          <div className="flex items-center justify-center gap-1 bg-slate-950/85 px-2 py-1 text-[10px] text-slate-300 group-hover:text-indigo-200">
                            <Camera className="h-3 w-3" />
                            <span>查看截图</span>
                          </div>
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* Non-blocking Step Consistency Warning */}
                {stepConsistency.hasWarning && (
                  <div
                    role="status"
                    className="mt-3 flex items-center gap-2 rounded-lg border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-xs text-amber-200"
                  >
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                    <span>{STEP_CONSISTENCY_WARNING_TEXT}</span>
                  </div>
                )}

                {/* Test Data (shown only when present) */}
                {testDataEntries.length > 0 && (
                  <div className="mt-3 rounded-lg border border-slate-800/80 bg-slate-950/60 px-3 py-2.5 text-xs">
                    <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-slate-400">
                      <Database className="h-3.5 w-3.5 text-indigo-400" />
                      <span>测试数据 ({testDataEntries.length})</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {testDataEntries.map(([key, val]) => (
                        <span
                          key={key}
                          className="inline-flex max-w-full items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px]"
                        >
                          <span className="text-indigo-300">{key}</span>
                          <span className="text-slate-500">=</span>
                          <span className="break-all text-slate-100">
                            {val === '' ? (
                              <span className="italic text-slate-500">（空）</span>
                            ) : (
                              val
                            )}
                          </span>
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {/* Case Details (Precondition / Steps / Expected) */}
                <div className="mt-3 grid grid-cols-1 gap-3 rounded-lg border border-slate-800/80 bg-slate-950/60 p-3 text-xs md:grid-cols-3">
                  <div>
                    <div className="mb-1 text-[11px] font-medium text-slate-400">前置条件</div>
                    <div className="whitespace-pre-wrap leading-relaxed text-slate-300">
                      {tc.precondition || '无'}
                    </div>
                  </div>
                  <div>
                    <div className="mb-1 flex flex-wrap items-center justify-between gap-1.5">
                      <span className="text-[11px] font-medium text-slate-400">操作步骤</span>
                      {hasAutomationSteps && (
                        <button
                          type="button"
                          disabled={backfillDisabled}
                          onClick={() => void onBackfillCaseSteps(tc)}
                          title={backfillTitle}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] font-medium text-slate-300 hover:border-indigo-500/50 hover:bg-slate-800 hover:text-indigo-200 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {isBackfillingSteps ? (
                            <>
                              <Loader2 className="h-3 w-3 animate-spin" />
                              回填中...
                            </>
                          ) : (
                            <>
                              <ArrowUpFromLine className="h-3 w-3" />
                              用自动化步骤回填用例步骤
                            </>
                          )}
                        </button>
                      )}
                    </div>
                    <div className="whitespace-pre-wrap leading-relaxed text-slate-200">
                      {tc.steps || '（未填写步骤）'}
                    </div>
                  </div>
                  <div>
                    <div className="mb-1 text-[11px] font-medium text-slate-400">预期结果</div>
                    <div className="whitespace-pre-wrap leading-relaxed text-emerald-200/90">
                      {tc.expected || '（未填写预期结果）'}
                    </div>
                    <OracleExpectationsDisplay parsed={parsedOracle} />
                  </div>
                </div>

                {/* Collapsible Automation Steps Viewer / JSON Editor (lifted draft survives filter & step switch) */}
                <AutomationStepsPanel
                  key={`${sessionId}::${tc.id}`}
                  caseId={tc.id}
                  steps={automationSteps}
                  automationStatus={automationStatus}
                  failedStep={failedStepIndex}
                  healingEvents={healingEvents}
                  disabled={
                    isAutomationBusy ||
                    isSavingManual ||
                    isSavingHealedSteps ||
                    sessionStepsGenerating ||
                    isBackfillingSteps
                  }
                  saving={isSavingSteps}
                  generating={isCaseGeneratingSteps}
                  generateDisabled={caseGenerateDisabled}
                  generateDisabledTitle={caseGenerateDisabledTitle}
                  hasTargetUrl={hasTargetUrl}
                  draft={stepsDraft}
                  generatedMeta={generatedMeta}
                  generateError={caseStepGenError}
                  onStartEdit={() => onStartEditSteps(tc.id, automationSteps)}
                  onChangeDraft={(text) => onChangeStepsDraft(tc.id, text)}
                  onCancelEdit={() => onCancelEditSteps(tc.id)}
                  onSaveSteps={(nextSteps) => onSaveAutomationSteps(tc, nextSteps)}
                  onGenerateSteps={() => onGenerateCaseSteps(tc)}
                  onClearGenerateError={() => onClearCaseStepGenError(tc.id)}
                  onEditTarget={onEditTarget}
                />

                {/* Actual Result + Note Inputs */}
                <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div>
                    <label
                      htmlFor={actualFieldId}
                      className="mb-1 block text-[11px] font-medium text-slate-400"
                    >
                      实际结果（失焦自动保存）
                    </label>
                    <textarea
                      id={actualFieldId}
                      rows={2}
                      disabled={manualControlsLocked}
                      value={draft.actual}
                      onChange={(e) => onFieldChange(tc, 'actual', e.target.value)}
                      onBlur={() => onFieldBlur(tc)}
                      placeholder="记录实际测试现象、页面提示、接口返回或异常表现..."
                      className="w-full resize-y rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs leading-relaxed text-slate-100 placeholder:text-slate-600 focus:border-indigo-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                    />
                  </div>
                  <div>
                    <div className="mb-1 flex items-center justify-between">
                      <label
                        htmlFor={noteFieldId}
                        className="text-[11px] font-medium text-slate-400"
                      >
                        备注 / 环境说明（失焦自动保存）
                      </label>
                      {!manualControlsLocked && !isSavingManual && hasPendingTextEdit && (
                        <button
                          type="button"
                          onClick={() => onEnqueueCaseSave(tc)}
                          className="inline-flex items-center gap-1 text-[11px] text-indigo-300 hover:text-indigo-200"
                        >
                          <Check className="h-3 w-3" />
                          立即保存
                        </button>
                      )}
                    </div>
                    <textarea
                      id={noteFieldId}
                      rows={2}
                      disabled={manualControlsLocked}
                      value={draft.note}
                      onChange={(e) => onFieldChange(tc, 'note', e.target.value)}
                      onBlur={() => onFieldBlur(tc)}
                      placeholder="例如：测试环境、测试账号、关联单号、阻塞原因等..."
                      className="w-full resize-y rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs leading-relaxed text-slate-100 placeholder:text-slate-600 focus:border-indigo-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                    />
                  </div>
                </div>

                {/* Per-case error banner */}
                {fb.status === 'error' && fb.error && (
                  <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-1.5 text-xs text-rose-200">
                    <div className="flex items-center gap-2">
                      <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                      <span>
                        {fb.rolledBackResult
                          ? `保存失败（执行结果已恢复为上次保存值，未保存文本已保留）：${fb.error}`
                          : `保存失败（未保存文本已保留）：${fb.error}`}
                      </span>
                    </div>
                    {!manualControlsLocked && !isSavingManual && hasPendingTextEdit && (
                      <button
                        type="button"
                        onClick={() => onEnqueueCaseSave(tc)}
                        className="rounded bg-rose-500/20 px-2 py-0.5 text-[11px] font-medium text-rose-100 hover:bg-rose-500/30"
                      >
                        重试保存
                      </button>
                    )}
                  </div>
                )}
              </article>
            )
          })}
        </div>
      )}

      </div>

      {/* AI Repair Preview Modal */}
      <AutomationRepairModal
        modal={repairModal}
        headedMode={headedMode}
        reviewSaving={reviewSaving}
        cancellingAutomation={sessionAutomationCancelling}
        onConfirm={onConfirmRepairAndRerun}
        onCancelRerun={onCancelAutomation}
        onRetryPreview={onRetryRepairPreview}
        onClose={onCloseRepairModal}
      />

      {/* Existing Screenshot Lightbox */}
      <ScreenshotLightbox
        artifact={lightboxArtifact}
        onClose={() => setLightboxArtifact(null)}
      />
    </div>
  )
}
