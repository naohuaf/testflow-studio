import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  BarChart3,
  ClipboardCheck,
  ExternalLink,
  FileText,
  Globe,
  History,
  KeyRound,
  Loader2,
  Pencil,
  PlayCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  Sparkles,
  Trash2,
} from 'lucide-react'
import { ApiError, api } from '../api'
import {
  useFunctionalExecution,
  type ExecutionGenerationToken,
} from '../hooks/useFunctionalExecution'
import {
  extractLLMErrorKind,
  isLLMFailureKind,
  redactSensitiveText,
} from '../utils/llmDiagnosis'
import type {
  FunctionalCase,
  FunctionalCaseDraft,
  FunctionalSession,
  FunctionalSessionDetail,
  FunctionalSessionSummary,
  FunctionalStats,
  FunctionalTargetInfo,
  LLMConfig,
} from '../types'
import {
  EMPTY_TARGET_INFO,
  buildTargetPatch,
  extractTargetInfo,
  getSafeHttpUrl,
  isTargetInfoEqual,
  normalizeTargetInfo,
  validateTargetInfo,
} from '../utils/targetUtils'
import { formatTestDataLines, parseTestDataLines } from '../utils/testDataUtils'
import { FunctionalExecuteSection } from './FunctionalExecuteSection'
import { FunctionalReportSection } from './FunctionalReportSection'
import {
  FunctionalReviewSection,
  type ReviewCaseRow,
} from './FunctionalReviewSection'
import { FunctionalTargetEditorModal } from './FunctionalTargetEditorModal'
import { FunctionalTargetFields } from './FunctionalTargetFields'

interface FunctionalWorkspaceProps {
  llmConfig: LLMConfig
  onOpenSettings: () => void
  onNotify: (msg: string) => void
}

type FunctionalStep = 'input' | 'review' | 'execute' | 'report'

const EMPTY_CASES: FunctionalCase[] = []

const PRIVACY_REMINDER =
  '本地运行，请勿输入公司/客户敏感材料，云端模型会收到填写内容，可用 Mock 模式'

const DEMO_HOTEL_TITLE = '酒店预订与退改核心流程测试'
const DEMO_HOTEL_TARGET: FunctionalTargetInfo = {
  system_name: '酒店预订系统',
  target_url: 'http://127.0.0.1:8001/demo/hotel',
  environment: '本地演示',
  version_build: 'v1.0-demo',
  test_account: 'demo_guest',
  test_password: '',
  browser_device: 'Chrome',
}
const DEMO_HOTEL_REQUIREMENT = `业务背景：酒店在线预订模块支持用户查询房型、提交订单、支付确认及取消退款。

核心需求与规则：
1. 房型查询与校验：
   - 用户选择入住日期、离店日期与入住人数；离店日期必须晚于入住日期，单次预订最多 30 晚。
   - 当所选日期范围内任一晚房态库存为 0 时，显示“已售罄”且不可下单。
2. 下单与库存扣减：
   - 必填入住人姓名与 11 位有效手机号；提交订单后锁定对应日期房量，订单状态进入「待支付」。
   - 支付超时（15 分钟未支付）订单自动变为「已取消」，并立即释放锁定库存。
3. 支付与状态流转：
   - 「待支付」支付成功后转为「已确认」；入住核销后转为「已入住」；已取消订单不可再次支付或核销。
4. 取消与退款规则：
   - 入住当日 14:00 前 24 小时以上取消，全额退款；24 小时内取消扣除首晚房费并退还剩余金额；已入住订单不可线上自助取消。`

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '-'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

function casesToReviewRows(cases: FunctionalCase[]): ReviewCaseRow[] {
  return cases.map((c) => ({
    rowKey: c.id,
    testDataText: formatTestDataLines(c.test_data),
    data: {
      id: c.id,
      session_id: c.session_id,
      module: c.module,
      test_point: c.test_point,
      title: c.title,
      priority: c.priority,
      case_type: c.case_type,
      precondition: c.precondition,
      test_data: c.test_data ?? {},
      steps: c.steps,
      expected: c.expected,
      actual: c.actual,
      result: c.result,
      note: c.note,
      enabled: c.enabled,
      sort_order: c.sort_order,
    },
  }))
}

export function FunctionalWorkspace({
  llmConfig,
  onOpenSettings,
  onNotify,
}: FunctionalWorkspaceProps) {
  // Sidebar session list
  const [sessions, setSessions] = useState<FunctionalSessionSummary[]>([])
  const [sessionsLoading, setSessionsLoading] = useState(true)
  const [sessionsError, setSessionsError] = useState<string | null>(null)
  const [deletingSessionIds, setDeletingSessionIds] = useState<Record<string, boolean>>({})

  // Active session detail
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [sessionDetail, setSessionDetail] = useState<FunctionalSessionDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)

  // Stepper
  const [step, setStep] = useState<FunctionalStep>('input')

  // Step 1: Requirement Input & Target Object Binding (shared draft with edit modal)
  const [titleInput, setTitleInput] = useState('')
  const [reqInput, setReqInput] = useState('')
  const [targetInput, setTargetInput] = useState<FunctionalTargetInfo>(EMPTY_TARGET_INFO)
  const [targetDirty, setTargetDirty] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [generateError, setGenerateError] = useState<string | null>(null)
  const [generateErrorCanMockFallback, setGenerateErrorCanMockFallback] = useState(false)
  const [savingTarget, setSavingTarget] = useState(false)
  const [targetSaveError, setTargetSaveError] = useState<string | null>(null)
  const [showTargetModal, setShowTargetModal] = useState(false)

  // Step 2: Review editable state
  const [reviewRows, setReviewRows] = useState<ReviewCaseRow[]>([])
  const [reviewDirty, setReviewDirty] = useState(false)
  const [savingReview, setSavingReview] = useState(false)
  const [reviewSaveError, setReviewSaveError] = useState<string | null>(null)
  const [reviewRowErrors, setReviewRowErrors] = useState<Record<string, string>>({})

  // Step 4: Explicit refresh signal when background automation or case saves update active session
  const [reportRefreshSignal, setReportRefreshSignal] = useState(0)
  const [sessionGenerationVersion, setSessionGenerationVersion] = useState(0)

  const isMountedRef = useRef(true)
  const newRowSeqRef = useRef(0)
  const workspaceEpochRef = useRef(0)
  const sessionGenerationMapRef = useRef<Record<string, number>>({})
  const sessionsLoadSeqRef = useRef(0)
  const detailRefreshSeqRef = useRef(0)
  const reviewSaveSeqRef = useRef(0)
  const targetSaveSeqRef = useRef(0)
  const targetCommittedSeqRef = useRef(0)
  const detailLoadingRef = useRef(false)
  const reviewRevisionRef = useRef(0)
  const importBaseReviewRevRef = useRef<number | null>(null)
  const activeSessionIdRef = useRef<string | null>(null)
  const sessionDetailRef = useRef<FunctionalSessionDetail | null>(null)
  const targetInputRef = useRef<FunctionalTargetInfo>(EMPTY_TARGET_INFO)
  const targetDirtyRef = useRef(false)
  const savingTargetRef = useRef(false)
  const generatingRef = useRef(false)
  const savingReviewRef = useRef(false)
  const reviewDirtyRef = useRef(false)
  const deletingSessionIdsRef = useRef<Record<string, boolean>>({})
  const deletedSessionIdsRef = useRef<Set<string>>(new Set())

  sessionDetailRef.current = sessionDetail
  targetInputRef.current = targetInput
  targetDirtyRef.current = targetDirty
  generatingRef.current = generating
  reviewDirtyRef.current = reviewDirty

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  const bumpSessionGeneration = useCallback((sessionId: string | null | undefined) => {
    if (!sessionId) return
    sessionGenerationMapRef.current[sessionId] =
      (sessionGenerationMapRef.current[sessionId] ?? 0) + 1
    if (isMountedRef.current) {
      setSessionGenerationVersion((v) => v + 1)
    }
  }, [])

  const captureExecutionGeneration = useCallback(
    (sessionId: string): ExecutionGenerationToken => ({
      sessionId,
      workspaceEpoch: workspaceEpochRef.current,
      sessionGeneration: sessionGenerationMapRef.current[sessionId] ?? 0,
    }),
    [],
  )

  const isExecutionGenerationCurrent = useCallback(
    (token: ExecutionGenerationToken): boolean =>
      isMountedRef.current &&
      activeSessionIdRef.current === token.sessionId &&
      workspaceEpochRef.current === token.workspaceEpoch &&
      (sessionGenerationMapRef.current[token.sessionId] ?? 0) === token.sessionGeneration,
    [],
  )

  const isExecutionSessionActive = useCallback(
    (sessionId: string): boolean =>
      isMountedRef.current &&
      activeSessionIdRef.current === sessionId &&
      !generatingRef.current,
    [],
  )

  const getTargetCommittedSeq = useCallback(() => targetCommittedSeqRef.current, [])

  const getBaselineTarget = useCallback(
    (detail: FunctionalSessionDetail | null): FunctionalTargetInfo =>
      detail ? extractTargetInfo(detail.session) : EMPTY_TARGET_INFO,
    [],
  )

  const hasTargetDiff = useCallback(
    (draft: FunctionalTargetInfo, detail: FunctionalSessionDetail | null): boolean =>
      Object.keys(buildTargetPatch(getBaselineTarget(detail), draft)).length > 0,
    [getBaselineTarget],
  )

  const confirmDiscardReviewChanges = useCallback((actionLabel: string): boolean => {
    if (!reviewDirtyRef.current) return true
    return window.confirm(
      `当前审核表有未保存的修改，${actionLabel}将丢失这些未保存内容，确定继续吗？`,
    )
  }, [])

  const loadSessions = useCallback(async () => {
    const seq = ++sessionsLoadSeqRef.current
    setSessionsLoading(true)
    setSessionsError(null)
    try {
      const list = await api.listFunctionalSessions()
      if (!isMountedRef.current || sessionsLoadSeqRef.current !== seq) return
      const filtered = Array.isArray(list)
        ? list.filter((item) => !deletedSessionIdsRef.current.has(item.session.id))
        : []
      setSessions(filtered)
    } catch (err) {
      if (!isMountedRef.current || sessionsLoadSeqRef.current !== seq) return
      setSessionsError((err as Error).message || '加载测试任务列表失败')
    } finally {
      if (isMountedRef.current && sessionsLoadSeqRef.current === seq) {
        setSessionsLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    void loadSessions()
  }, [loadSessions])

  const isActiveSessionLoaded = Boolean(
    !detailLoading &&
      activeSessionId &&
      sessionDetail &&
      sessionDetail.session.id === activeSessionId,
  )

  const getVerifiedActiveSessionId = useCallback((): string | null => {
    if (detailLoadingRef.current) return null
    const activeId = activeSessionIdRef.current
    const detailId = sessionDetailRef.current?.session.id ?? null
    if (!activeId || !detailId || activeId !== detailId) return null
    return activeId
  }, [])

  const syncSidebarSessionSummary = useCallback((detail: FunctionalSessionDetail) => {
    if (deletedSessionIdsRef.current.has(detail.session.id)) return
    setSessions((prev) => {
      const nextItem: FunctionalSessionSummary = {
        session: detail.session,
        stats: detail.stats,
      }
      const idx = prev.findIndex((s) => s.session.id === detail.session.id)
      if (idx === -1) return [nextItem, ...prev]
      const copy = [...prev]
      copy[idx] = nextItem
      return copy
    })
  }, [])

  const syncSidebarStatsById = useCallback((sessionId: string, nextStats: FunctionalStats) => {
    setSessions((prev) => {
      const idx = prev.findIndex((s) => s.session.id === sessionId)
      if (idx === -1) return prev
      const copy = [...prev]
      copy[idx] = { ...copy[idx], stats: nextStats }
      return copy
    })
  }, [])

  // Execution record & step-save patch callback (generation-guarded against stale session revisits)
  const handleCasePatched = useCallback(
    (
      targetSessionId: string,
      updatedCase: FunctionalCase,
      updatedStats: FunctionalStats,
      generation: ExecutionGenerationToken,
    ) => {
      if (!isExecutionGenerationCurrent(generation)) return

      const prevCase =
        sessionDetailRef.current?.session.id === targetSessionId
          ? sessionDetailRef.current.cases.find((c) => c.id === updatedCase.id)
          : undefined
      const prevCaseSteps = prevCase?.steps

      syncSidebarStatsById(targetSessionId, updatedStats)
      setSessionDetail((prev) => {
        if (!prev || prev.session.id !== targetSessionId) return prev
        const nextCases = prev.cases.map((c) => (c.id === updatedCase.id ? updatedCase : c))
        const nextDetail = {
          ...prev,
          cases: nextCases,
          stats: updatedStats,
        }
        sessionDetailRef.current = nextDetail
        return nextDetail
      })
      setReportRefreshSignal((v) => v + 1)

      // Keep review rows' execution fields (and unmodified manual steps) synced without overwriting review edits
      setReviewRows((prev) =>
        prev.map((row) => {
          if (
            row.data.id !== updatedCase.id ||
            (row.data.session_id && row.data.session_id !== targetSessionId)
          ) {
            return row
          }
          return {
            ...row,
            data: {
              ...row.data,
              steps:
                prevCaseSteps !== undefined && row.data.steps === prevCaseSteps
                  ? updatedCase.steps
                  : row.data.steps,
              actual: updatedCase.actual,
              result: updatedCase.result,
              note: updatedCase.note,
            },
          }
        }),
      )
    },
    [isExecutionGenerationCurrent, syncSidebarStatsById],
  )

  const handleSessionAutomationCompleted = useCallback(
    (
      targetSessionId: string,
      detail: FunctionalSessionDetail,
      generation: ExecutionGenerationToken,
      targetCommittedBefore: number,
    ) => {
      if (!isExecutionGenerationCurrent(generation) || detail.session.id !== targetSessionId) {
        return
      }

      const currentDetail = sessionDetailRef.current
      const preserveTarget =
        targetCommittedSeqRef.current !== targetCommittedBefore &&
        currentDetail?.session.id === targetSessionId
      const mergedSession = preserveTarget
        ? {
            ...detail.session,
            ...extractTargetInfo(currentDetail.session),
          }
        : currentDetail && currentDetail.session.id === targetSessionId
          ? {
              ...currentDetail.session,
              updated_at: detail.session.updated_at || currentDetail.session.updated_at,
            }
          : detail.session
      const mergedStats =
        preserveTarget && currentDetail?.stats.target
          ? { ...detail.stats, target: currentDetail.stats.target }
          : detail.stats
      const mergedDetail: FunctionalSessionDetail = {
        ...detail,
        session: mergedSession,
        stats: mergedStats,
      }

      syncSidebarSessionSummary(mergedDetail)

      const updatedById = new Map(detail.cases.map((c) => [c.id, c]))

      setSessionDetail((prev) => {
        const nextDetail =
          !prev || prev.session.id !== targetSessionId
            ? mergedDetail
            : {
                ...prev,
                session: mergedSession,
                cases: detail.cases,
                stats: mergedStats,
              }
        sessionDetailRef.current = nextDetail
        return nextDetail
      })
      setReportRefreshSignal((v) => v + 1)

      // Keep review rows' execution fields synced without overwriting unsaved review edits
      setReviewRows((prev) =>
        prev.map((row) => {
          if (!row.data.id) return row
          if (row.data.session_id && row.data.session_id !== targetSessionId) return row
          const updated = updatedById.get(row.data.id)
          if (!updated) return row
          return {
            ...row,
            data: {
              ...row.data,
              actual: updated.actual,
              result: updated.result,
              note: updated.note,
            },
          }
        }),
      )
    },
    [isExecutionGenerationCurrent, syncSidebarSessionSummary],
  )

  const activeSessionCases =
    sessionDetail && sessionDetail.session.id === activeSessionId
      ? sessionDetail.cases
      : EMPTY_CASES

  const activeSessionHasTargetUrl = Boolean(
    sessionDetail &&
      sessionDetail.session.id === activeSessionId &&
      sessionDetail.session.target_url?.trim(),
  )

  const reloadActiveSessionDetail = useCallback(
    async (targetSessionId: string) => {
      if (
        !isMountedRef.current ||
        activeSessionIdRef.current !== targetSessionId ||
        generatingRef.current ||
        deletingSessionIdsRef.current[targetSessionId] ||
        deletedSessionIdsRef.current.has(targetSessionId)
      ) {
        return
      }

      const epoch = workspaceEpochRef.current
      const refreshSeq = ++detailRefreshSeqRef.current
      try {
        const freshDetail = await api.getFunctionalSession(targetSessionId)
        if (
          !isMountedRef.current ||
          workspaceEpochRef.current !== epoch ||
          detailRefreshSeqRef.current !== refreshSeq ||
          activeSessionIdRef.current !== targetSessionId ||
          generatingRef.current ||
          deletingSessionIdsRef.current[targetSessionId] ||
          deletedSessionIdsRef.current.has(targetSessionId) ||
          freshDetail.session.id !== targetSessionId
        ) {
          return
        }

        const wasLoading = detailLoadingRef.current
        if (wasLoading) {
          detailLoadingRef.current = false
          setDetailLoading(false)
        }

        const prevBaseline = getBaselineTarget(sessionDetailRef.current)
        const serverTarget = extractTargetInfo(freshDetail.session)
        const hasLocalTargetDraft =
          targetDirtyRef.current ||
          savingTargetRef.current ||
          !isTargetInfoEqual(targetInputRef.current, prevBaseline)

        sessionDetailRef.current = freshDetail
        setSessionDetail(freshDetail)
        setTitleInput(freshDetail.session.title)
        setReqInput(freshDetail.session.requirement_text)
        setDetailError(null)
        syncSidebarSessionSummary(freshDetail)
        setReportRefreshSignal((v) => v + 1)

        if (hasLocalTargetDraft) {
          const stillDirty =
            Object.keys(buildTargetPatch(serverTarget, targetInputRef.current)).length > 0
          targetDirtyRef.current = stillDirty
          setTargetDirty(stillDirty)
        } else {
          targetInputRef.current = serverTarget
          setTargetInput(serverTarget)
          targetDirtyRef.current = false
          setTargetDirty(false)
          setTargetSaveError(null)
        }

        if (reviewDirtyRef.current || savingReviewRef.current) {
          const updatedById = new Map(freshDetail.cases.map((c) => [c.id, c]))
          setReviewRows((prev) =>
            prev.map((row) => {
              if (!row.data.id) return row
              if (row.data.session_id && row.data.session_id !== targetSessionId) return row
              const updated = updatedById.get(row.data.id)
              if (!updated) return row
              return {
                ...row,
                data: {
                  ...row.data,
                  actual: updated.actual,
                  result: updated.result,
                  note: updated.note,
                },
              }
            }),
          )
        } else {
          setReviewRows(casesToReviewRows(freshDetail.cases))
          reviewDirtyRef.current = false
          setReviewDirty(false)
          setReviewSaveError(null)
          setReviewRowErrors({})
        }

        if (wasLoading) {
          setStep((prev) => (prev === 'input' ? 'review' : prev))
        }
      } catch {
        // Keep current loaded state on transient background reload failure
      }
    },
    [getBaselineTarget, syncSidebarSessionSummary],
  )

  const execution = useFunctionalExecution({
    activeSessionId,
    sessionGeneration: sessionGenerationVersion,
    cases: activeSessionCases,
    llmConfig,
    hasTargetUrl: activeSessionHasTargetUrl,
    targetSaving: savingTarget || generating,
    reviewDirty,
    reviewSaving: savingReview,
    captureGeneration: captureExecutionGeneration,
    isGenerationCurrent: isExecutionGenerationCurrent,
    isSessionActive: isExecutionSessionActive,
    getTargetCommittedSeq,
    onCasePatched: handleCasePatched,
    onSessionAutomationCompleted: handleSessionAutomationCompleted,
    onSessionStepsGenerated: handleSessionAutomationCompleted,
    onReloadActiveSession: reloadActiveSessionDetail,
    onNotify,
  })
  const {
    forceCloseRepairModal,
    hasActiveBackfill,
    hasDirtyExecutionDrafts,
    isSessionAutomationRunning,
    resetActiveSessionExecutionState,
  } = execution

  const confirmDiscardUnsavedChanges = useCallback(
    (actionLabel: string, options?: { includeTarget?: boolean }): boolean => {
      const includeTarget = options?.includeTarget ?? true
      const scopes: string[] = []
      if (reviewDirtyRef.current) scopes.push('审核表')
      if (includeTarget && targetDirtyRef.current) scopes.push('被测对象')
      if (hasDirtyExecutionDrafts()) scopes.push('执行记录/自动化步骤')
      if (scopes.length === 0) return true
      return window.confirm(
        `当前${scopes.join('、')}有未保存的修改，${actionLabel}将丢失这些未保存内容，确定继续吗？`,
      )
    },
    [hasDirtyExecutionDrafts],
  )

  const applySessionDetail = useCallback(
    (detail: FunctionalSessionDetail, options?: { preserveTargetDraft?: boolean }) => {
      detailRefreshSeqRef.current += 1
      const prevSessionId = activeSessionIdRef.current
      const prevBaseline = getBaselineTarget(sessionDetailRef.current)
      const isSameSession = prevSessionId === detail.session.id
      const serverTarget = extractTargetInfo(detail.session)
      const hasLocalTargetDraft =
        targetDirtyRef.current || !isTargetInfoEqual(targetInputRef.current, prevBaseline)
      const shouldPreserveTarget = Boolean(
        options?.preserveTargetDraft && isSameSession && hasLocalTargetDraft,
      )

      activeSessionIdRef.current = detail.session.id
      sessionDetailRef.current = detail
      setActiveSessionId(detail.session.id)
      setSessionDetail(detail)
      setTitleInput(detail.session.title)
      setReqInput(detail.session.requirement_text)

      if (shouldPreserveTarget) {
        const stillDirty = Object.keys(buildTargetPatch(serverTarget, targetInputRef.current)).length > 0
        targetDirtyRef.current = stillDirty
        setTargetDirty(stillDirty)
      } else {
        targetInputRef.current = serverTarget
        setTargetInput(serverTarget)
        targetDirtyRef.current = false
        setTargetDirty(false)
        setTargetSaveError(null)
      }

      setReviewRows(casesToReviewRows(detail.cases))
      reviewDirtyRef.current = false
      setReviewDirty(false)
      setReviewSaveError(null)
      setReviewRowErrors({})
      setDetailError(null)
      syncSidebarSessionSummary(detail)
    },
    [getBaselineTarget, syncSidebarSessionSummary],
  )

  const handleSelectSession = async (
    sessionId: string,
    options?: { force?: boolean },
  ) => {
    if (deletingSessionIdsRef.current[sessionId]) {
      return
    }
    // Reselecting the currently active session (without a load error) is a no-op
    if (!options?.force && sessionId === activeSessionIdRef.current && !detailError) {
      return
    }

    if (!confirmDiscardUnsavedChanges('切换任务')) {
      return
    }

    const prevSessionId = activeSessionIdRef.current
    const epoch = ++workspaceEpochRef.current
    const refreshSeq = ++detailRefreshSeqRef.current
    bumpSessionGeneration(prevSessionId)
    bumpSessionGeneration(sessionId)
    resetActiveSessionExecutionState()
    reviewSaveSeqRef.current += 1
    targetSaveSeqRef.current += 1
    detailLoadingRef.current = true
    activeSessionIdRef.current = sessionId
    savingReviewRef.current = false
    savingTargetRef.current = false
    generatingRef.current = false
    targetDirtyRef.current = false
    reviewDirtyRef.current = false
    setActiveSessionId(sessionId)
    setDetailLoading(true)
    setDetailError(null)
    setGenerating(false)
    setGenerateError(null)
    setGenerateErrorCanMockFallback(false)
    setSavingTarget(false)
    setTargetSaveError(null)
    setTargetDirty(false)
    setShowTargetModal(false)
    setSavingReview(false)
    setReviewDirty(false)
    setReviewSaveError(null)
    setReviewRowErrors({})

    try {
      const detail = await api.getFunctionalSession(sessionId)
      if (
        !isMountedRef.current ||
        workspaceEpochRef.current !== epoch ||
        detailRefreshSeqRef.current !== refreshSeq ||
        activeSessionIdRef.current !== sessionId
      ) {
        return
      }
      detailLoadingRef.current = false
      setDetailLoading(false)
      applySessionDetail(detail)
      setStep((prev) => (prev === 'input' ? 'review' : prev))
    } catch (err) {
      if (
        !isMountedRef.current ||
        workspaceEpochRef.current !== epoch ||
        detailRefreshSeqRef.current !== refreshSeq ||
        activeSessionIdRef.current !== sessionId
      ) {
        return
      }
      const msg = (err as Error).message || '加载测试任务详情失败'
      setDetailError(msg)
      sessionDetailRef.current = null
      setSessionDetail(null)
      targetInputRef.current = EMPTY_TARGET_INFO
      setTargetInput(EMPTY_TARGET_INFO)
      targetDirtyRef.current = false
      setTargetDirty(false)
      setReviewRows([])
      reviewDirtyRef.current = false
      setReviewDirty(false)
    } finally {
      if (
        isMountedRef.current &&
        workspaceEpochRef.current === epoch &&
        detailRefreshSeqRef.current === refreshSeq
      ) {
        detailLoadingRef.current = false
        setDetailLoading(false)
      }
    }
  }

  const resetToEmptyWorkspace = useCallback(() => {
    const prevSessionId = activeSessionIdRef.current
    workspaceEpochRef.current += 1
    detailRefreshSeqRef.current += 1
    bumpSessionGeneration(prevSessionId)
    resetActiveSessionExecutionState()
    reviewSaveSeqRef.current += 1
    targetSaveSeqRef.current += 1
    detailLoadingRef.current = false
    activeSessionIdRef.current = null
    sessionDetailRef.current = null
    savingReviewRef.current = false
    savingTargetRef.current = false
    generatingRef.current = false
    targetInputRef.current = EMPTY_TARGET_INFO
    targetDirtyRef.current = false
    reviewDirtyRef.current = false
    setActiveSessionId(null)
    setSessionDetail(null)
    setDetailLoading(false)
    setDetailError(null)
    setTitleInput('')
    setReqInput('')
    setTargetInput(EMPTY_TARGET_INFO)
    setTargetDirty(false)
    setGenerating(false)
    setGenerateError(null)
    setGenerateErrorCanMockFallback(false)
    setSavingTarget(false)
    setTargetSaveError(null)
    setShowTargetModal(false)
    setReviewRows([])
    setReviewDirty(false)
    setSavingReview(false)
    setReviewSaveError(null)
    setReviewRowErrors({})
    setStep('input')
  }, [bumpSessionGeneration, resetActiveSessionExecutionState])

  const handleNewSession = () => {
    if (!confirmDiscardUnsavedChanges('新建任务')) {
      return
    }
    resetToEmptyWorkspace()
  }

  const handleDeleteSession = useCallback(
    async (session: FunctionalSession) => {
      const sessionId = session.id
      if (deletingSessionIdsRef.current[sessionId]) {
        return
      }
      if (isSessionAutomationRunning(sessionId)) {
        onNotify('该任务正在执行自动化，请先停止执行再删除')
        return
      }

      const displayTitle = session.title || '未命名任务'
      const confirmed = window.confirm(
        `确定删除任务「${displayTitle}」吗？\n删除后用例、执行记录和截图都会被删除，无法恢复。`,
      )
      if (!confirmed) {
        return
      }

      if (deletingSessionIdsRef.current[sessionId] || isSessionAutomationRunning(sessionId)) {
        return
      }

      const nextDeleting = { ...deletingSessionIdsRef.current, [sessionId]: true }
      deletingSessionIdsRef.current = nextDeleting
      setDeletingSessionIds(nextDeleting)

      try {
        await api.deleteFunctionalSession(sessionId)
        if (!isMountedRef.current) return

        deletedSessionIdsRef.current.add(sessionId)
        sessionsLoadSeqRef.current += 1
        setSessionsLoading(false)
        bumpSessionGeneration(sessionId)
        setSessions((prev) => prev.filter((item) => item.session.id !== sessionId))

        if (activeSessionIdRef.current === sessionId) {
          resetToEmptyWorkspace()
        }

        onNotify(`已删除测试任务：${displayTitle}`)
      } catch (err) {
        if (!isMountedRef.current) return
        const msg = (err as Error).message || '删除测试任务失败'
        onNotify(`删除任务失败：${msg}`)
      } finally {
        const copy = { ...deletingSessionIdsRef.current }
        delete copy[sessionId]
        deletingSessionIdsRef.current = copy
        if (isMountedRef.current) {
          setDeletingSessionIds(copy)
        }
      }
    },
    [bumpSessionGeneration, isSessionAutomationRunning, onNotify, resetToEmptyWorkspace],
  )

  const handleFillDemo = () => {
    if (savingTargetRef.current || generatingRef.current || detailLoadingRef.current) return
    const nextTarget = { ...DEMO_HOTEL_TARGET }
    const nextDirty = hasTargetDiff(nextTarget, sessionDetailRef.current)
    setTitleInput(DEMO_HOTEL_TITLE)
    setReqInput(DEMO_HOTEL_REQUIREMENT)
    targetInputRef.current = nextTarget
    setTargetInput(nextTarget)
    targetDirtyRef.current = nextDirty
    setTargetDirty(nextDirty)
    setGenerateError(null)
    setGenerateErrorCanMockFallback(false)
    setTargetSaveError(null)
  }

  const handleTargetInputChange = useCallback(
    (patch: Partial<FunctionalTargetInfo>) => {
      if (savingTargetRef.current || generatingRef.current || detailLoadingRef.current) return
      const next = { ...targetInputRef.current, ...patch }
      const nextDirty = hasTargetDiff(next, sessionDetailRef.current)
      targetInputRef.current = next
      setTargetInput(next)
      targetDirtyRef.current = nextDirty
      setTargetDirty(nextDirty)
      setGenerateError(null)
      setGenerateErrorCanMockFallback(false)
      setTargetSaveError(null)
    },
    [hasTargetDiff],
  )

  const handleDiscardTargetChanges = useCallback(() => {
    if (savingTargetRef.current || generatingRef.current || detailLoadingRef.current) return
    const baseline = getBaselineTarget(sessionDetailRef.current)
    targetInputRef.current = baseline
    setTargetInput(baseline)
    targetDirtyRef.current = false
    setTargetDirty(false)
    setTargetSaveError(null)
  }, [getBaselineTarget])

  const handleOpenTargetModal = useCallback(() => {
    if (
      !getVerifiedActiveSessionId() ||
      savingTargetRef.current ||
      generatingRef.current
    ) {
      return
    }
    setShowTargetModal(true)
  }, [getVerifiedActiveSessionId])

  const handleSaveTarget = useCallback(async (): Promise<boolean> => {
    const targetSessionId = getVerifiedActiveSessionId()
    const currentDetail = sessionDetailRef.current
    if (
      !targetSessionId ||
      !currentDetail ||
      currentDetail.session.id !== targetSessionId ||
      savingTargetRef.current ||
      generatingRef.current
    ) {
      return false
    }

    const currentDraft = targetInputRef.current
    const validationErr = validateTargetInfo(currentDraft)
    if (validationErr) {
      setTargetSaveError(validationErr)
      return false
    }

    const baseline = extractTargetInfo(currentDetail.session)
    const patch = buildTargetPatch(baseline, currentDraft)
    if (Object.keys(patch).length === 0) {
      targetInputRef.current = baseline
      setTargetInput(baseline)
      targetDirtyRef.current = false
      setTargetDirty(false)
      setTargetSaveError(null)
      return true
    }

    const epoch = workspaceEpochRef.current
    const saveSeq = ++targetSaveSeqRef.current

    savingTargetRef.current = true
    setSavingTarget(true)
    setTargetSaveError(null)

    try {
      const updated = await api.updateFunctionalSession(targetSessionId, patch)

      // Unified request version & session validity check BEFORE any success state write
      if (
        !isMountedRef.current ||
        workspaceEpochRef.current !== epoch ||
        activeSessionIdRef.current !== targetSessionId ||
        targetSaveSeqRef.current !== saveSeq
      ) {
        return false
      }

      targetCommittedSeqRef.current += 1
      syncSidebarSessionSummary(updated)

      // Preserve reviewRows & reviewDirty so updating target info never discards unsaved review edits
      setSessionDetail((prev) => {
        const nextDetail =
          !prev || prev.session.id !== targetSessionId
            ? updated
            : {
                ...prev,
                session: updated.session,
                cases: updated.cases,
                stats: updated.stats,
              }
        sessionDetailRef.current = nextDetail
        return nextDetail
      })
      if (!reviewDirtyRef.current) {
        setReviewRows(casesToReviewRows(updated.cases))
      }

      const nextTarget = extractTargetInfo(updated.session)
      targetInputRef.current = nextTarget
      setTargetInput(nextTarget)
      targetDirtyRef.current = false
      setTargetDirty(false)
      setTargetSaveError(null)
      onNotify('被测对象已保存')
      return true
    } catch (err) {
      if (
        !isMountedRef.current ||
        workspaceEpochRef.current !== epoch ||
        activeSessionIdRef.current !== targetSessionId ||
        targetSaveSeqRef.current !== saveSeq
      ) {
        return false
      }
      // Keep targetInput & targetDirty intact on failure so user input is never lost
      const msg = (err as Error).message || '保存被测对象失败'
      setTargetSaveError(msg)
      onNotify(`保存被测对象失败：${msg}`)
      return false
    } finally {
      if (
        isMountedRef.current &&
        workspaceEpochRef.current === epoch &&
        targetSaveSeqRef.current === saveSeq
      ) {
        savingTargetRef.current = false
        setSavingTarget(false)
      }
    }
  }, [getVerifiedActiveSessionId, onNotify, syncSidebarSessionSummary])

  const handleGenerate = async (e?: React.FormEvent, options?: { forceMock?: boolean }) => {
    e?.preventDefault()
    if (
      generatingRef.current ||
      savingTargetRef.current ||
      detailLoadingRef.current
    ) {
      return
    }

    const trimmedReq = reqInput.trim()
    if (!trimmedReq) {
      setGenerateErrorCanMockFallback(false)
      setGenerateError('请先填写需求描述，或点击「一键填入示例（酒店预订）」快速体验')
      return
    }

    const targetValidationErr = validateTargetInfo(targetInput)
    if (targetValidationErr) {
      setGenerateErrorCanMockFallback(false)
      setGenerateError(targetValidationErr)
      return
    }

    if (!confirmDiscardUnsavedChanges('生成新测试任务', { includeTarget: false })) {
      return
    }

    const forceMock = Boolean(options?.forceMock)
    const effectiveLlmConfig: LLMConfig = forceMock
      ? { ...llmConfig, mock_mode: true }
      : llmConfig

    const finalTitle =
      titleInput.trim() || trimmedReq.split('\n')[0].slice(0, 28) || '未命名功能测试任务'
    const normalizedTarget = normalizeTargetInfo(targetInput)

    const prevSessionId = activeSessionIdRef.current
    const epoch = ++workspaceEpochRef.current
    bumpSessionGeneration(prevSessionId)
    resetActiveSessionExecutionState()
    reviewSaveSeqRef.current += 1
    targetSaveSeqRef.current += 1
    savingReviewRef.current = false
    savingTargetRef.current = false
    detailLoadingRef.current = false
    generatingRef.current = true
    setDetailLoading(false)
    setDetailError(null)
    setSavingTarget(false)
    setTargetSaveError(null)
    setShowTargetModal(false)
    setSavingReview(false)
    setReviewSaveError(null)
    setReviewRowErrors({})
    setGenerating(true)
    setGenerateError(null)
    setGenerateErrorCanMockFallback(false)
    try {
      const detail = await api.createFunctionalSession({
        title: finalTitle,
        requirement_text: trimmedReq,
        llm_config: effectiveLlmConfig,
        system_name: normalizedTarget.system_name,
        target_url: normalizedTarget.target_url,
        environment: normalizedTarget.environment,
        version_build: normalizedTarget.version_build,
        test_account: normalizedTarget.test_account,
        test_password: normalizedTarget.test_password,
        browser_device: normalizedTarget.browser_device,
      })
      if (!isMountedRef.current || workspaceEpochRef.current !== epoch) return
      bumpSessionGeneration(detail.session.id)
      applySessionDetail(detail)
      setStep('review')
      onNotify(
        `已生成 ${detail.test_points.length} 个测试点、${detail.cases.length} 条用例${
          detail.session.used_mock ? '（Mock 模式）' : ''
        }`,
      )
      void loadSessions()
    } catch (err) {
      if (!isMountedRef.current || workspaceEpochRef.current !== epoch) return
      const rawMsg = (err as Error).message || '生成测试点与用例失败'
      const safeMsg = redactSensitiveText(rawMsg, [llmConfig.api_key])
      const llmKind =
        (err instanceof ApiError && isLLMFailureKind(err.kind) ? err.kind : null) ??
        extractLLMErrorKind(safeMsg)
      setGenerateError(safeMsg)
      setGenerateErrorCanMockFallback(!forceMock && !llmConfig.mock_mode && llmKind !== null)
    } finally {
      if (isMountedRef.current && workspaceEpochRef.current === epoch) {
        generatingRef.current = false
        setGenerating(false)
      }
    }
  }

  // Review table handlers (blocked while PUT save is in flight)
  const handleUpdateReviewRow = (rowKey: string, patch: Partial<FunctionalCaseDraft>) => {
    if (savingReviewRef.current) return
    reviewRevisionRef.current += 1
    setReviewRows((prev) =>
      prev.map((r) => (r.rowKey === rowKey ? { ...r, data: { ...r.data, ...patch } } : r)),
    )
    setReviewDirty(true)
    setReviewSaveError(null)
  }

  const handleUpdateReviewTestDataText = (rowKey: string, text: string) => {
    if (savingReviewRef.current) return
    reviewRevisionRef.current += 1
    setReviewRows((prev) =>
      prev.map((r) => (r.rowKey === rowKey ? { ...r, testDataText: text } : r)),
    )
    setReviewRowErrors((prev) => {
      if (!prev[rowKey]) return prev
      const next = { ...prev }
      delete next[rowKey]
      return next
    })
    setReviewDirty(true)
    setReviewSaveError(null)
  }

  const handleAddReviewRow = () => {
    if (savingReviewRef.current) return
    reviewRevisionRef.current += 1
    newRowSeqRef.current += 1
    const rowKey = `new-row-${newRowSeqRef.current}`
    const lastModule = reviewRows[reviewRows.length - 1]?.data.module || '核心模块'
    const lastTestPoint = reviewRows[reviewRows.length - 1]?.data.test_point || '补充测试点'
    setReviewRows((prev) => [
      ...prev,
      {
        rowKey,
        testDataText: '',
        data: {
          id: '',
          module: lastModule,
          test_point: lastTestPoint,
          title: '',
          priority: 'P1',
          case_type: '正常',
          precondition: '',
          test_data: {},
          steps: '1. ',
          expected: '',
          enabled: true,
          sort_order: prev.length,
        },
      },
    ])
    setReviewDirty(true)
    setReviewSaveError(null)
  }

  const handleDeleteReviewRow = (rowKey: string) => {
    if (savingReviewRef.current) return
    reviewRevisionRef.current += 1
    setReviewRows((prev) => prev.filter((r) => r.rowKey !== rowKey))
    setReviewRowErrors((prev) => {
      if (!prev[rowKey]) return prev
      const next = { ...prev }
      delete next[rowKey]
      return next
    })
    setReviewDirty(true)
    setReviewSaveError(null)
  }

  const handleToggleAllReviewRows = (enabled: boolean) => {
    if (savingReviewRef.current) return
    reviewRevisionRef.current += 1
    setReviewRows((prev) => prev.map((r) => ({ ...r, data: { ...r.data, enabled } })))
    setReviewDirty(true)
    setReviewSaveError(null)
  }

  const handleDiscardReviewChanges = () => {
    if (savingReviewRef.current || !sessionDetail) return
    setReviewRows(casesToReviewRows(sessionDetail.cases))
    setReviewDirty(false)
    setReviewSaveError(null)
    setReviewRowErrors({})
  }

  const handleSaveReview = async () => {
    if (!sessionDetail || savingReviewRef.current) return
    if (hasActiveBackfill()) {
      onNotify('用例步骤正在回填，请等待回填完成后再保存审核结果')
      return
    }

    // Validate all rows' test_data lines before saving
    const nextRowErrors: Record<string, string> = {}
    const errorSummaries: string[] = []
    const parsedTestDataByRow: Record<string, Record<string, string>> = {}
    reviewRows.forEach((row, idx) => {
      const parsed = parseTestDataLines(row.testDataText)
      if (!parsed.ok) {
        nextRowErrors[row.rowKey] = parsed.error
        const rowTitle = row.data.title.trim() || `未命名用例 ${idx + 1}`
        errorSummaries.push(`第 ${idx + 1} 行「${rowTitle}」：${parsed.error}`)
      } else {
        parsedTestDataByRow[row.rowKey] = parsed.data
      }
    })
    if (errorSummaries.length > 0) {
      setReviewRowErrors(nextRowErrors)
      setReviewSaveError(errorSummaries.join('；'))
      onNotify('保存已阻止：存在格式错误的测试数据行，请修正高亮行后重试')
      return
    }

    const targetSessionId = sessionDetail.session.id
    const epoch = workspaceEpochRef.current
    const saveSeq = ++reviewSaveSeqRef.current
    const targetCommittedBefore = targetCommittedSeqRef.current

    savingReviewRef.current = true
    setSavingReview(true)
    setReviewSaveError(null)
    setReviewRowErrors({})
    try {
      // Omit actual/result/note so backend PUT preserves authoritative execution fields for surviving IDs
      const payload: FunctionalCaseDraft[] = reviewRows.map((row, idx) => ({
        id: row.data.id || '',
        module: row.data.module.trim(),
        test_point: row.data.test_point.trim(),
        title: row.data.title.trim() || `未命名用例 ${idx + 1}`,
        priority: row.data.priority,
        case_type: row.data.case_type,
        precondition: row.data.precondition,
        test_data: parsedTestDataByRow[row.rowKey] ?? {},
        steps: row.data.steps,
        expected: row.data.expected,
        enabled: row.data.enabled,
        sort_order: idx,
      }))

      const updated = await api.replaceFunctionalCases(targetSessionId, payload)
      if (
        !isMountedRef.current ||
        workspaceEpochRef.current !== epoch ||
        activeSessionIdRef.current !== targetSessionId ||
        reviewSaveSeqRef.current !== saveSeq
      ) {
        return
      }
      const currentDetail = sessionDetailRef.current
      const mergedDetail =
        targetCommittedSeqRef.current !== targetCommittedBefore &&
        currentDetail?.session.id === targetSessionId
          ? {
              ...updated,
              session: {
                ...updated.session,
                ...extractTargetInfo(currentDetail.session),
              },
              stats: currentDetail.stats.target
                ? { ...updated.stats, target: currentDetail.stats.target }
                : updated.stats,
            }
          : updated
      bumpSessionGeneration(targetSessionId)
      forceCloseRepairModal()
      applySessionDetail(mergedDetail, { preserveTargetDraft: true })
      onNotify(`审核结果已保存（共 ${updated.cases.length} 条用例）`)
    } catch (err) {
      if (
        !isMountedRef.current ||
        workspaceEpochRef.current !== epoch ||
        activeSessionIdRef.current !== targetSessionId ||
        reviewSaveSeqRef.current !== saveSeq
      ) {
        return
      }
      const msg = (err as Error).message || '保存失败'
      setReviewSaveError(msg)
      onNotify(`保存审核结果失败：${msg}`)
    } finally {
      if (
        isMountedRef.current &&
        workspaceEpochRef.current === epoch &&
        reviewSaveSeqRef.current === saveSeq
      ) {
        savingReviewRef.current = false
        setSavingReview(false)
      }
    }
  }

  const handleStatsRefreshed = useCallback(
    (targetSessionId: string, nextStats: FunctionalStats) => {
      syncSidebarStatsById(targetSessionId, nextStats)
      if (activeSessionIdRef.current !== targetSessionId) return

      setSessionDetail((prev) => {
        if (!prev || prev.session.id !== targetSessionId) return prev
        return { ...prev, stats: nextStats }
      })
    },
    [syncSidebarStatsById],
  )

  const handleSessionRefreshedFromImport = useCallback(
    (targetSessionId: string, detail: FunctionalSessionDetail) => {
      syncSidebarSessionSummary(detail)
      if (
        activeSessionIdRef.current !== targetSessionId ||
        detail.session.id !== targetSessionId
      ) {
        return
      }
      bumpSessionGeneration(targetSessionId)
      forceCloseRepairModal()
      const baseRev = importBaseReviewRevRef.current
      importBaseReviewRevRef.current = null

      // If user started new review edits while import was in flight, keep their edits intact
      if (reviewDirtyRef.current && baseRev !== null && reviewRevisionRef.current !== baseRev) {
        const prevBaseline = getBaselineTarget(sessionDetailRef.current)
        const serverTarget = extractTargetInfo(detail.session)
        const hasLocalTargetDraft =
          targetDirtyRef.current || !isTargetInfoEqual(targetInputRef.current, prevBaseline)
        sessionDetailRef.current = detail
        setSessionDetail(detail)
        if (hasLocalTargetDraft) {
          const stillDirty =
            Object.keys(buildTargetPatch(serverTarget, targetInputRef.current)).length > 0
          targetDirtyRef.current = stillDirty
          setTargetDirty(stillDirty)
        } else {
          targetInputRef.current = serverTarget
          setTargetInput(serverTarget)
          targetDirtyRef.current = false
          setTargetDirty(false)
        }
        onNotify('导入已完成；因审核表存在新编辑，已保留未保存内容（可撤销修改查看导入结果）')
        void loadSessions()
        return
      }

      reviewSaveSeqRef.current += 1
      savingReviewRef.current = false
      setSavingReview(false)
      applySessionDetail(detail, { preserveTargetDraft: true })
      void loadSessions()
    },
    [
      applySessionDetail,
      bumpSessionGeneration,
      forceCloseRepairModal,
      getBaselineTarget,
      loadSessions,
      onNotify,
      syncSidebarSessionSummary,
    ],
  )

  const handleConfirmImportReplaceReview = useCallback(() => {
    if (!confirmDiscardReviewChanges('导入用例')) return false
    importBaseReviewRevRef.current = reviewRevisionRef.current
    return true
  }, [confirmDiscardReviewChanges])

  const usingMockLabel = llmConfig.mock_mode
    ? '本地 Mock 演示模式（不发送外部请求）'
    : llmConfig.api_key.trim()
      ? `云端模型：${llmConfig.model}`
      : '未填 API Key（可能使用服务端密钥或鉴权失败）'

  const usingMockTitle = llmConfig.mock_mode
    ? '已显式开启本地 Mock 演示模式，保证不发送外部请求'
    : llmConfig.api_key.trim()
      ? `已配置 API Key，将调用云端模型 ${llmConfig.model}`
      : 'API Key 留空时可能使用服务端环境变量密钥并发送外部请求，或返回鉴权错误；仅显式开启 Mock 开关才保证本地运行'

  const stepItems: Array<{
    key: FunctionalStep
    num: string
    label: string
    icon: typeof FileText
    badge?: string
    highlightDirty?: boolean
    dirtyTitle?: string
  }> = [
    {
      key: 'input',
      num: '1',
      label: '需求输入',
      icon: FileText,
      highlightDirty: targetDirty,
      dirtyTitle: '被测对象有未保存修改',
    },
    {
      key: 'review',
      num: '2',
      label: '测试点与用例审核',
      icon: ClipboardCheck,
      badge: sessionDetail ? `${reviewRows.length}` : undefined,
      highlightDirty: reviewDirty,
      dirtyTitle: '审核表有未保存修改',
    },
    {
      key: 'execute',
      num: '3',
      label: '执行记录',
      icon: PlayCircle,
      badge: sessionDetail
        ? `${sessionDetail.stats.executed}/${sessionDetail.stats.enabled}`
        : undefined,
      highlightDirty: execution.executionDirty,
      dirtyTitle: '执行记录或自动化步骤有未保存修改',
    },
    {
      key: 'report',
      num: '4',
      label: '报告与缺陷草稿',
      icon: BarChart3,
      badge:
        sessionDetail && sessionDetail.stats.failed > 0
          ? `${sessionDetail.stats.failed} 失败`
          : undefined,
    },
  ]

  const isExecuteView =
    !detailLoading && !detailError && step === 'execute' && Boolean(sessionDetail)

  return (
    <div className="flex min-h-0 flex-1 bg-slate-950 text-slate-100">
      {/* Left Sidebar: Functional Session History */}
      <aside className="flex w-72 shrink-0 flex-col border-r border-slate-800 bg-slate-900/50">
        <div className="flex items-center justify-between gap-2 border-b border-slate-800 px-3.5 py-3">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
            <History className="h-3.5 w-3.5 text-indigo-400" />
            <span>测试任务历史 ({sessions.length})</span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void loadSessions()}
              disabled={sessionsLoading}
              className="rounded-md border border-slate-700 bg-slate-900 p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200 disabled:opacity-50"
              title="刷新任务列表"
              aria-label="刷新任务列表"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${sessionsLoading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={handleNewSession}
              className="inline-flex items-center gap-1 rounded-md bg-indigo-500 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-400"
            >
              <Plus className="h-3.5 w-3.5" />
              新建
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-2.5">
          {sessionsError && (
            <div className="mb-2.5 rounded-lg border border-rose-500/40 bg-rose-950/40 p-2.5 text-[11px] text-rose-200">
              <div className="flex items-start gap-1.5">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                <span>{sessionsError}</span>
              </div>
              <button
                type="button"
                onClick={() => void loadSessions()}
                className="mt-1.5 underline hover:text-white"
              >
                点击重试
              </button>
            </div>
          )}

          {sessionsLoading && sessions.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
              正在加载历史任务...
            </div>
          ) : sessions.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-800 bg-slate-950/40 p-4 text-center text-xs leading-relaxed text-slate-500">
              暂无历史功能测试任务
              <div className="mt-1 text-[11px] text-slate-600">
                在右侧输入需求即可生成测试点与用例
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {sessions.map(({ session, stats }) => {
                const isSelected = session.id === activeSessionId
                const displayTitle = session.title || '未命名任务'
                const isSessionAutoRunning = Boolean(
                  execution.runningAutomationSessionIds[session.id],
                )
                const isDeleting = Boolean(deletingSessionIds[session.id])
                const execPct =
                  stats.enabled > 0 ? Math.round((stats.executed / stats.enabled) * 100) : 0
                return (
                  <div key={session.id} className="group relative">
                    <button
                      type="button"
                      aria-current={isSelected ? 'true' : undefined}
                      disabled={isDeleting}
                      onClick={() => void handleSelectSession(session.id)}
                      className={`w-full rounded-xl border p-2.5 text-left transition disabled:cursor-wait disabled:opacity-60 ${
                        isSelected
                          ? 'border-indigo-500/70 bg-indigo-500/15 text-slate-100'
                          : 'border-slate-800 bg-slate-900/70 text-slate-300 hover:border-slate-700 hover:bg-slate-800/70'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2 pr-7">
                        <span className="line-clamp-2 text-xs font-medium leading-snug text-slate-100">
                          {displayTitle}
                        </span>
                        {session.used_mock && (
                          <span className="shrink-0 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                            Mock
                          </span>
                        )}
                      </div>

                      {(session.system_name || session.environment) && (
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px]">
                          {session.system_name && (
                            <span
                              className="inline-flex max-w-[140px] items-center gap-1 truncate rounded bg-slate-800/90 px-1.5 py-0.5 text-slate-300"
                              title={session.system_name}
                            >
                              <Globe className="h-2.5 w-2.5 shrink-0 text-indigo-400" />
                              <span className="truncate">{session.system_name}</span>
                            </span>
                          )}
                          {session.environment && (
                            <span
                              className="max-w-[90px] truncate rounded border border-indigo-500/30 bg-indigo-500/15 px-1.5 py-0.5 text-indigo-200"
                              title={session.environment}
                            >
                              {session.environment}
                            </span>
                          )}
                        </div>
                      )}

                      <div className="mt-1.5 flex items-center justify-between text-[10px] text-slate-400">
                        <span>
                          已执行 {stats.executed}/{stats.enabled}
                          {stats.failed > 0 ? (
                            <span className="ml-1.5 text-rose-400">失败 {stats.failed}</span>
                          ) : null}
                        </span>
                        <span className="font-mono">
                          {stats.pass_rate !== null ? `${stats.pass_rate}%` : `${execPct}%`}
                        </span>
                      </div>

                      {/* Mini progress bar */}
                      <div className="mt-1.5 flex h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                        {stats.enabled > 0 && stats.passed > 0 && (
                          <div
                            className="bg-emerald-500"
                            style={{ width: `${(stats.passed / stats.enabled) * 100}%` }}
                          />
                        )}
                        {stats.enabled > 0 && stats.failed > 0 && (
                          <div
                            className="bg-rose-500"
                            style={{ width: `${(stats.failed / stats.enabled) * 100}%` }}
                          />
                        )}
                        {stats.enabled > 0 && stats.blocked > 0 && (
                          <div
                            className="bg-amber-500"
                            style={{ width: `${(stats.blocked / stats.enabled) * 100}%` }}
                          />
                        )}
                      </div>

                      <div className="mt-1.5 text-[10px] text-slate-500">
                        {formatDateTime(session.updated_at || session.created_at)}
                      </div>
                    </button>

                    <button
                      type="button"
                      disabled={isSessionAutoRunning || isDeleting}
                      onClick={(e) => {
                        e.stopPropagation()
                        void handleDeleteSession(session)
                      }}
                      aria-label="删除任务"
                      title={
                        isSessionAutoRunning
                          ? '该任务正在执行自动化，请先停止执行再删除'
                          : isDeleting
                            ? '正在删除任务...'
                            : `删除任务：${displayTitle}`
                      }
                      className={`absolute right-2 top-2 rounded-md p-1 text-slate-400 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/60 ${
                        isSessionAutoRunning || isDeleting
                          ? 'cursor-not-allowed opacity-40'
                          : 'hover:bg-rose-950 hover:text-rose-400'
                      }`}
                    >
                      {isDeleting ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex min-h-0 flex-1 flex-col">
        {/* Stepper Header */}
        <div className="relative z-30 flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 bg-slate-900/70 px-5 py-2.5">
          <nav className="flex flex-wrap items-center gap-1.5" aria-label="功能测试流程步骤">
            {stepItems.map((item) => {
              const Icon = item.icon
              const isActive = step === item.key
              return (
                <button
                  key={item.key}
                  type="button"
                  aria-current={isActive ? 'step' : undefined}
                  onClick={() => setStep(item.key)}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                    isActive
                      ? 'border-indigo-500/70 bg-indigo-500/20 text-indigo-100'
                      : 'border-transparent bg-slate-900/40 text-slate-400 hover:border-slate-700 hover:bg-slate-800/70 hover:text-slate-200'
                  }`}
                >
                  <span
                    className={`flex h-4 w-4 items-center justify-center rounded-full font-mono text-[10px] ${
                      isActive ? 'bg-indigo-500 text-white' : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    {item.num}
                  </span>
                  <Icon className="h-3.5 w-3.5" />
                  <span>{item.label}</span>
                  {item.badge && (
                    <span
                      className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] ${
                        item.key === 'report'
                          ? 'bg-rose-500/20 text-rose-300'
                          : 'bg-slate-800 text-slate-300'
                      }`}
                    >
                      {item.badge}
                    </span>
                  )}
                  {item.highlightDirty && (
                    <span
                      className="h-2 w-2 rounded-full bg-amber-400"
                      title={item.dirtyTitle || '有未保存修改'}
                    />
                  )}
                </button>
              )
            })}
          </nav>

          {isActiveSessionLoaded && sessionDetail && (() => {
            const activeTarget = extractTargetInfo(sessionDetail.session)
            const activeSafeUrl = getSafeHttpUrl(activeTarget.target_url)
            return (
              <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                <span
                  className="max-w-[220px] truncate font-medium text-slate-200"
                  title={sessionDetail.session.title}
                >
                  当前任务：{sessionDetail.session.title}
                </span>
                {activeTarget.system_name && (
                  <span
                    className="inline-flex max-w-[150px] items-center gap-1 truncate rounded border border-slate-700 bg-slate-800/80 px-1.5 py-0.5 text-[11px] text-slate-200"
                    title={`被测系统：${activeTarget.system_name}`}
                  >
                    <Globe className="h-3 w-3 shrink-0 text-indigo-400" />
                    <span className="truncate">{activeTarget.system_name}</span>
                  </span>
                )}
                {activeTarget.environment && (
                  <span
                    className="max-w-[100px] truncate rounded border border-indigo-500/35 bg-indigo-500/15 px-1.5 py-0.5 text-[11px] text-indigo-200"
                    title={`测试环境：${activeTarget.environment}`}
                  >
                    {activeTarget.environment}
                  </span>
                )}
                {activeSafeUrl && (
                  <a
                    href={activeSafeUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded border border-sky-500/35 bg-sky-500/10 px-1.5 py-0.5 text-[11px] text-sky-200 hover:bg-sky-500/20"
                    title={`在新标签页打开被测网页：${activeSafeUrl}`}
                  >
                    <ExternalLink className="h-3 w-3" />
                    打开被测页
                  </a>
                )}
                <button
                  type="button"
                  disabled={savingTarget || generating || detailLoading}
                  onClick={handleOpenTargetModal}
                  className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-700 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
                  title={
                    savingTarget
                      ? '正在保存被测对象...'
                      : targetDirty
                        ? '被测对象有未保存修改，点击继续编辑'
                        : '编辑当前任务的被测对象信息'
                  }
                >
                  <Pencil className="h-3 w-3" />
                  {savingTarget ? '保存中...' : '被测对象'}
                  {targetDirty && !savingTarget && (
                    <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                  )}
                </button>
                {sessionDetail.session.used_mock && (
                  <span className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                    Mock
                  </span>
                )}
              </div>
            )
          })()}
        </div>

        {/* Scrollable Workspace Body */}
        <div className={`flex-1 overflow-y-auto ${isExecuteView ? '' : 'p-5'}`}>
          {/* Loading / Error while switching session */}
          {detailLoading && (
            <div className="mb-4 flex items-center justify-center gap-2 rounded-xl border border-slate-800 bg-slate-900/60 py-10 text-xs text-slate-300">
              <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
              正在加载测试任务详情...
            </div>
          )}

          {detailError && !detailLoading && (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-950/40 px-4 py-3 text-xs text-rose-200">
              <div className="flex items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
                <span>加载任务失败：{detailError}</span>
              </div>
              <div className="flex items-center gap-2">
                {activeSessionId && (
                  <button
                    type="button"
                    onClick={() => void handleSelectSession(activeSessionId, { force: true })}
                    className="rounded-md border border-rose-400/40 bg-rose-900/50 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-rose-800/60"
                  >
                    重试
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleNewSession}
                  className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
                >
                  返回新建
                </button>
              </div>
            </div>
          )}

          {/* Step 1: 需求输入 */}
          {!detailLoading && step === 'input' && (
            <div className="mx-auto max-w-4xl space-y-4">
              {/* Privacy Reminder Banner */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-950/25 px-4 py-3 text-xs text-amber-200">
                <div className="flex items-start gap-2 leading-relaxed">
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                  <span>{PRIVACY_REMINDER}</span>
                </div>
                <button
                  type="button"
                  onClick={onOpenSettings}
                  title={usingMockTitle}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-[11px] font-medium text-amber-100 hover:bg-amber-500/25"
                >
                  <KeyRound className="h-3 w-3" />
                  {usingMockLabel}
                </button>
              </div>

              {/* Demo Quick-Fill Banner */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-500/30 bg-indigo-950/20 px-4 py-3 text-xs">
                <div>
                  <div className="font-medium text-indigo-200">
                    快速体验：内置公开示例需求（酒店预订）
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-400">
                    一键填入酒店预订与退改流程 PRD，快速生成测试点拆解与功能测试用例
                  </div>
                </div>
                <button
                  type="button"
                  disabled={generating || savingTarget || detailLoading}
                  onClick={handleFillDemo}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-indigo-400/50 bg-indigo-500/20 px-3 py-1.5 text-xs font-medium text-indigo-100 hover:bg-indigo-500/30 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  一键填入示例（酒店预订）
                </button>
              </div>

              {/* Requirement Form */}
              <form
                onSubmit={(e) => void handleGenerate(e)}
                className="space-y-4 rounded-xl border border-slate-800 bg-slate-900/60 p-5"
              >
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h2 className="text-base font-semibold text-slate-100">
                      {sessionDetail ? '需求原文（可修改后生成新测试任务）' : '新建功能测试任务'}
                    </h2>
                    <p className="mt-0.5 text-xs text-slate-400">
                      粘贴需求文档、功能说明或验收标准，自动拆解测试点并生成结构化测试用例
                    </p>
                  </div>
                  {sessionDetail && (
                    <button
                      type="button"
                      onClick={handleNewSession}
                      className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-700"
                    >
                      清空并新建
                    </button>
                  )}
                </div>

                <div>
                  <label
                    htmlFor="functional-task-title"
                    className="mb-1.5 block text-xs font-medium text-slate-300"
                  >
                    任务标题
                  </label>
                  <input
                    id="functional-task-title"
                    value={titleInput}
                    onChange={(e) => setTitleInput(e.target.value)}
                    placeholder={`例如：${DEMO_HOTEL_TITLE}`}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
                  />
                </div>

                {/* Target Object Binding Card */}
                <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-950/50 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Globe className="h-4 w-4 text-indigo-400" />
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-xs font-semibold text-slate-100">
                            被测对象绑定（可选，便于记录本次测的是哪个系统与网页）
                          </h3>
                          {sessionDetail && targetDirty && (
                            <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-200">
                              <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                              有未保存修改
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-400">
                          将同步展示于历史列表、执行页快捷跳转、测试报告、缺陷草稿与 Excel 导出
                        </p>
                      </div>
                    </div>

                    {isActiveSessionLoaded && sessionDetail && (
                      <div className="flex items-center gap-2">
                        {targetDirty && (
                          <button
                            type="button"
                            disabled={savingTarget || generating || detailLoading}
                            onClick={handleDiscardTargetChanges}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            撤销修改
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={savingTarget || generating || detailLoading || !targetDirty}
                          onClick={() => void handleSaveTarget()}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/50 bg-indigo-500/15 px-3 py-1.5 text-xs font-medium text-indigo-100 hover:bg-indigo-500/25 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {savingTarget ? (
                            <>
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              保存中...
                            </>
                          ) : (
                            <>
                              <Save className="h-3.5 w-3.5" />
                              保存被测对象到当前任务
                            </>
                          )}
                        </button>
                      </div>
                    )}
                  </div>

                  <FunctionalTargetFields
                    idPrefix="step1-target"
                    value={targetInput}
                    disabled={generating || savingTarget || detailLoading}
                    onChange={handleTargetInputChange}
                  />

                  {targetSaveError && (
                    <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                      <span className="leading-relaxed">
                        保存被测对象失败（已保留你的输入）：{targetSaveError}
                      </span>
                    </div>
                  )}
                </div>

                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <label
                      htmlFor="functional-requirement-text"
                      className="text-xs font-medium text-slate-300"
                    >
                      需求描述 / 业务规则
                    </label>
                    <span className="font-mono text-[11px] text-slate-500">
                      {reqInput.length} 字
                    </span>
                  </div>
                  <textarea
                    id="functional-requirement-text"
                    rows={12}
                    value={reqInput}
                    onChange={(e) => {
                      setReqInput(e.target.value)
                      if (generateError) {
                        setGenerateError(null)
                        setGenerateErrorCanMockFallback(false)
                      }
                    }}
                    placeholder={`请输入待测功能的需求说明、交互流程、校验规则、边界条件或状态流转要求...\n\n示例（酒店预订）：\n1. 入住/离店日期校验与房态库存查询\n2. 下单锁库存与 15 分钟超时取消释放库存\n3. 订单状态流转（待支付 -> 已确认 -> 已入住 / 已取消）\n4. 退改规则（入住前 24 小时免费取消，24 小时内扣首晚房费）`}
                    className="w-full resize-y rounded-lg border border-slate-700 bg-slate-950 p-3 text-xs leading-relaxed text-slate-100 placeholder:text-slate-600 focus:border-indigo-500 focus:outline-none"
                  />
                </div>

                {generateError && (
                  <div
                    role="alert"
                    className="space-y-2 rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2.5 text-xs text-rose-200"
                  >
                    <div className="flex items-start gap-2">
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                      <span className="whitespace-pre-wrap break-words leading-relaxed">
                        {generateError}
                      </span>
                    </div>
                    {generateErrorCanMockFallback && (
                      <div className="flex flex-wrap items-center gap-2 pl-6">
                        <button
                          type="button"
                          disabled={generating || savingTarget || detailLoading}
                          onClick={() => void handleGenerate(undefined, { forceMock: true })}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          改用 Mock 生成重跑
                        </button>
                        <button
                          type="button"
                          onClick={onOpenSettings}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
                        >
                          <KeyRound className="h-3.5 w-3.5 text-indigo-400" />
                          检查模型配置
                        </button>
                      </div>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <span className="text-[11px] text-slate-400">
                    生成后将自动进入「测试点与用例审核」供人工增删改确认
                  </span>

                  <div className="flex items-center gap-2">
                    {sessionDetail && (
                      <button
                        type="button"
                        onClick={() => setStep('review')}
                        className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs text-slate-200 hover:bg-slate-700"
                      >
                        返回当前审核表
                      </button>
                    )}
                    <button
                      type="submit"
                      disabled={generating || savingTarget || detailLoading}
                      className="inline-flex items-center gap-2 rounded-lg bg-indigo-500 px-5 py-2 text-xs font-semibold text-white shadow-sm hover:bg-indigo-400 disabled:opacity-50"
                    >
                      {generating ? (
                        <>
                          <Loader2 className="h-4 w-4 animate-spin" />
                          正在拆解测试点与生成用例...
                        </>
                      ) : (
                        <>
                          <Sparkles className="h-4 w-4" />
                          生成测试点与用例
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </form>
            </div>
          )}

          {/* Steps 2 / 3 / 4 empty guard when no session is loaded */}
          {!detailLoading && step !== 'input' && !sessionDetail && !detailError && (
            <div className="mx-auto flex max-w-lg flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-slate-700 bg-slate-900/40 px-6 py-14 text-center">
              <FileText className="h-8 w-8 text-slate-500" />
              <div className="text-sm font-medium text-slate-200">尚未选择或创建功能测试任务</div>
              <p className="text-xs text-slate-400">
                请先在「需求输入」中填写需求生成测试点与用例，或从左侧历史列表中选择一个已有任务。
              </p>
              <button
                type="button"
                onClick={() => setStep('input')}
                className="mt-1 inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-400"
              >
                <Sparkles className="h-3.5 w-3.5" />
                前往需求输入
              </button>
            </div>
          )}

          {/* Step 2: 测试点与用例审核 */}
          {!detailLoading && step === 'review' && sessionDetail && (
            <FunctionalReviewSection
              testPoints={sessionDetail.test_points}
              rows={reviewRows}
              dirty={reviewDirty}
              saving={savingReview}
              saveError={reviewSaveError}
              testDataErrors={reviewRowErrors}
              onUpdateRow={handleUpdateReviewRow}
              onUpdateTestDataText={handleUpdateReviewTestDataText}
              onAddRow={handleAddReviewRow}
              onDeleteRow={handleDeleteReviewRow}
              onToggleAll={handleToggleAllReviewRows}
              onSave={handleSaveReview}
              onDiscard={handleDiscardReviewChanges}
              onGoExecute={() => setStep('execute')}
            />
          )}

          {/* Step 3: 执行记录模式 */}
          {!detailLoading && step === 'execute' && sessionDetail && (
            <FunctionalExecuteSection
              sessionId={sessionDetail.session.id}
              session={sessionDetail.session}
              cases={sessionDetail.cases}
              stats={sessionDetail.stats}
              reviewDirty={reviewDirty}
              reviewSaving={savingReview}
              targetDirty={targetDirty}
              targetSaving={savingTarget || generating}
              headedMode={execution.headedMode}
              confirmedMap={execution.confirmedMap}
              drafts={execution.drafts}
              feedback={execution.feedback}
              stepsDrafts={execution.stepsDrafts}
              automationErrors={execution.automationErrors}
              healedStepsSaveErrors={execution.healedStepsSaveErrors}
              sessionAutomationError={execution.sessionAutomationError}
              sessionAutomationRunning={execution.sessionAutomationRunning}
              sessionAutomationCancelling={execution.sessionAutomationCancelling}
              runningCaseAutomationIds={execution.runningCaseAutomationIds}
              savingManualCaseIds={execution.savingManualCaseIds}
              savingStepsCaseIds={execution.savingStepsCaseIds}
              savingHealedStepsCaseIds={execution.savingHealedStepsCaseIds}
              sessionStepsGenerating={execution.sessionStepsGenerating}
              sessionStepGenProgress={execution.sessionStepGenProgress}
              generatingCaseStepsIds={execution.generatingCaseStepsIds}
              caseGeneratedMeta={execution.caseGeneratedMeta}
              caseStepGenErrors={execution.caseStepGenErrors}
              sessionStepGenError={execution.sessionStepGenError}
              sessionStepGenSummary={execution.sessionStepGenSummary}
              backfillingStepsCaseIds={execution.backfillingStepsCaseIds}
              repairModal={execution.repairModal}
              onToggleHeadedMode={execution.handleSetHeadedMode}
              onEnqueueCaseSave={execution.enqueueCaseSave}
              onResultClick={execution.handleResultClick}
              onFieldChange={execution.handleFieldChange}
              onFieldBlur={execution.handleFieldBlur}
              onStartEditSteps={execution.handleStartEditSteps}
              onChangeStepsDraft={execution.handleChangeStepsDraft}
              onCancelEditSteps={execution.handleCancelEditSteps}
              onSaveAutomationSteps={execution.handleSaveAutomationSteps}
              onSaveHealedSteps={execution.handleSaveHealedSteps}
              onBackfillCaseSteps={execution.handleBackfillCaseSteps}
              onRunCaseAutomation={execution.handleRunCaseAutomation}
              onRunSessionAutomation={execution.handleRunSessionAutomation}
              onCancelAutomation={execution.handleCancelAutomation}
              onGenerateCaseSteps={execution.handleGenerateCaseSteps}
              onGenerateSessionSteps={execution.handleGenerateSessionSteps}
              onCancelSessionSteps={execution.handleCancelSessionSteps}
              onOpenRepairPreview={execution.handleOpenRepairPreview}
              onRetryRepairPreview={execution.handleRetryRepairPreview}
              onConfirmRepairAndRerun={execution.handleConfirmRepairAndRerun}
              onCloseRepairModal={execution.handleCloseRepairModal}
              onClearHealedStepsSaveError={execution.clearHealedStepsSaveError}
              onClearSessionAutomationError={execution.clearSessionAutomationError}
              onClearCaseStepGenError={execution.clearCaseStepGenError}
              onClearSessionStepGenError={execution.clearSessionStepGenError}
              onClearSessionStepGenSummary={execution.clearSessionStepGenSummary}
              onEditTarget={handleOpenTargetModal}
              onGoReview={() => setStep('review')}
              onGoReport={() => setStep('report')}
            />
          )}

          {/* Step 4: 报告与缺陷草稿 */}
          {!detailLoading && step === 'report' && sessionDetail && (
            <FunctionalReportSection
              session={sessionDetail.session}
              cases={sessionDetail.cases}
              stats={sessionDetail.stats}
              refreshSignal={reportRefreshSignal}
              targetDirty={targetDirty}
              targetSaving={savingTarget || generating}
              onEditTarget={handleOpenTargetModal}
              onConfirmReplaceReview={handleConfirmImportReplaceReview}
              onSessionRefreshed={handleSessionRefreshedFromImport}
              onStatsRefreshed={handleStatsRefreshed}
              onGoExecute={() => setStep('execute')}
              onNotify={onNotify}
            />
          )}
        </div>
      </div>

      {/* Edit Target Modal for existing session (shares draft & save state with Step 1) */}
      {showTargetModal && isActiveSessionLoaded && sessionDetail && (
        <FunctionalTargetEditorModal
          session={sessionDetail.session}
          value={targetInput}
          dirty={targetDirty}
          saving={savingTarget || generating}
          disabled={detailLoading}
          error={targetSaveError}
          onChange={handleTargetInputChange}
          onSave={handleSaveTarget}
          onDiscard={handleDiscardTargetChanges}
          onClose={() => setShowTargetModal(false)}
        />
      )}
    </div>
  )
}
