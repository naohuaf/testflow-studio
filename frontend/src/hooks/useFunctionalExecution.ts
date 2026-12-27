import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, api } from '../api'
import type {
  AutomationRepairPreview,
  AutomationStep,
  FunctionalCase,
  FunctionalCasePatchResponse,
  FunctionalExecutionResult,
  FunctionalSessionDetail,
  FunctionalStats,
  LLMConfig,
  StepGenProgress,
} from '../types'
import {
  formatAutomationDuration,
  formatAutomationStepsAsManualText,
  getCaseAutomationStatus,
  getCaseAutomationSteps,
  getCaseHealedSteps,
  getGeneratedStepsSourceInfo,
  parseAutomationStepsJson,
  readStoredAutomationHeaded,
  saveStoredAutomationHeaded,
} from '../utils/automationUtils'

export interface ExecutionGenerationToken {
  sessionId: string
  workspaceEpoch: number
  sessionGeneration: number
}

export interface CaseConfirmedState {
  result: FunctionalExecutionResult
  actual: string
  note: string
}

export interface CaseEditableState extends CaseConfirmedState {
  rev: {
    result: number
    actual: number
    note: number
  }
}

export interface CaseSaveFeedback {
  status: 'idle' | 'saving' | 'saved' | 'error'
  error?: string
  rolledBackResult?: boolean
}

export interface AutomationStepsDraft {
  jsonText: string
  baseJson: string
  serverError: string | null
  fromAi?: boolean
  openSeq?: number
  generatedMeta?: CaseGeneratedStepsMeta
}

export interface CaseGeneratedStepsMeta {
  grounded: boolean
  used_mock: boolean
  snapshot_elements: number
  warnings: string[]
  source: 'single' | 'batch'
  saved: boolean
}

export interface StepGenerationError {
  message: string
  isMissingTargetUrl: boolean
}

export interface SessionStepsGenSummary {
  generated: number
  skipped: number
  failed: number
  cancelled: boolean
  cancelledSkipped: number
  groundedCount: number
  ungroundedCount: number
  mockCount: number
  warnings: Array<{ caseId: string; caseTitle: string; text: string }>
  errors: Array<{ caseId: string; caseTitle: string; text: string }>
}

export interface SaveAutomationStepsResult {
  ok: boolean
  error?: string
  stale?: boolean
}

export type AutomationRepairModalPhase =
  | 'loading'
  | 'ready'
  | 'error'
  | 'applying'
  | 'rerunning'

export interface AutomationRepairModalState {
  sessionId: string
  caseId: string
  caseTitle: string
  originalStepsSnapshot: string
  phase: AutomationRepairModalPhase
  preview: AutomationRepairPreview | null
  error: string | null
  applyError: string | null
  stepsApplied: boolean
}

function formatStepGenerationError(err: unknown, hasTargetUrl: boolean): StepGenerationError {
  if (err instanceof ApiError) {
    if (err.status === 422) {
      const isMissing =
        !hasTargetUrl || /target_url|网页地址|被测.*地址|目标.*地址/i.test(err.message)
      if (isMissing) {
        return {
          message:
            err.message && /请先填写被测网页地址/.test(err.message)
              ? err.message
              : '请先填写被测网页地址',
          isMissingTargetUrl: true,
        }
      }
      return {
        message: err.message || '请先填写被测网页地址',
        isMissingTargetUrl: false,
      }
    }
    if (err.status === 404) {
      return {
        message: err.message || '未找到对应的测试任务或用例',
        isMissingTargetUrl: false,
      }
    }
    return {
      message: err.message || `生成步骤失败（HTTP ${err.status}）`,
      isMissingTargetUrl: false,
    }
  }
  return {
    message: (err as Error)?.message || 'AI 生成自动化步骤失败',
    isMissingTargetUrl: false,
  }
}

export function isAutomationStepsDraftDirty(
  draft: AutomationStepsDraft | undefined,
  savedSteps: AutomationStep[],
): boolean {
  if (!draft) return false
  if (draft.serverError) return true
  if (draft.jsonText === JSON.stringify(savedSteps, null, 2)) return false
  const parsed = parseAutomationStepsJson(draft.jsonText)
  if (!parsed.ok) return true
  return JSON.stringify(parsed.steps) !== JSON.stringify(savedSteps)
}

const EMPTY_BOOL_MAP: Record<string, boolean> = {}

function toBoolRecord(tokenMap: Record<string, string[]> | undefined): Record<string, boolean> {
  if (!tokenMap) return EMPTY_BOOL_MAP
  const keys = Object.keys(tokenMap)
  if (keys.length === 0) return EMPTY_BOOL_MAP
  const res: Record<string, boolean> = {}
  for (const k of keys) {
    if (tokenMap[k] && tokenMap[k].length > 0) {
      res[k] = true
    }
  }
  return Object.keys(res).length > 0 ? res : EMPTY_BOOL_MAP
}

interface UseFunctionalExecutionOptions {
  activeSessionId: string | null
  sessionGeneration?: number
  cases: FunctionalCase[]
  llmConfig: LLMConfig
  hasTargetUrl: boolean
  targetSaving: boolean
  reviewDirty?: boolean
  reviewSaving?: boolean
  captureGeneration: (sessionId: string) => ExecutionGenerationToken
  isGenerationCurrent: (token: ExecutionGenerationToken) => boolean
  isSessionActive: (sessionId: string) => boolean
  getTargetCommittedSeq: () => number
  onCasePatched: (
    sessionId: string,
    updatedCase: FunctionalCase,
    updatedStats: FunctionalStats,
    generation: ExecutionGenerationToken,
  ) => void
  onSessionAutomationCompleted: (
    sessionId: string,
    detail: FunctionalSessionDetail,
    generation: ExecutionGenerationToken,
    targetCommittedBefore: number,
  ) => void
  onSessionStepsGenerated: (
    sessionId: string,
    detail: FunctionalSessionDetail,
    generation: ExecutionGenerationToken,
    targetCommittedBefore: number,
  ) => void
  onReloadActiveSession?: (sessionId: string) => Promise<void> | void
  onNotify: (msg: string) => void
}

export function useFunctionalExecution({
  activeSessionId,
  sessionGeneration = 0,
  cases,
  llmConfig,
  hasTargetUrl,
  targetSaving,
  reviewDirty = false,
  reviewSaving = false,
  captureGeneration,
  isGenerationCurrent,
  isSessionActive,
  getTargetCommittedSeq,
  onCasePatched,
  onSessionAutomationCompleted,
  onSessionStepsGenerated,
  onReloadActiveSession,
  onNotify,
}: UseFunctionalExecutionOptions) {
  // Per-session running, saving, backfilling, and step-generation states (lifted above FunctionalExecuteSection so they survive step switches)
  const [headedMode, setHeadedMode] = useState<boolean>(() => readStoredAutomationHeaded())
  const [runningSessionMap, setRunningSessionMap] = useState<Record<string, string[]>>({})
  const [runningCaseMap, setRunningCaseMap] = useState<Record<string, Record<string, string[]>>>({})
  const [cancellingAutomationMap, setCancellingAutomationMap] = useState<Record<string, boolean>>(
    {},
  )
  const [savingManualMap, setSavingManualMap] = useState<Record<string, Record<string, string[]>>>({})
  const [savingStepsMap, setSavingStepsMap] = useState<Record<string, Record<string, string[]>>>({})
  const [savingHealedStepsMap, setSavingHealedStepsMap] = useState<
    Record<string, Record<string, string[]>>
  >({})
  const [generatingSessionStepsMap, setGeneratingSessionStepsMap] = useState<
    Record<string, string[]>
  >({})
  const [sessionStepGenProgressMap, setSessionStepGenProgressMap] = useState<
    Record<string, StepGenProgress>
  >({})
  const [generatingCaseStepsMap, setGeneratingCaseStepsMap] = useState<
    Record<string, Record<string, string[]>>
  >({})
  const [backfillingStepsMap, setBackfillingStepsMap] = useState<
    Record<string, Record<string, string[]>>
  >({})
  const [repairModal, setRepairModal] = useState<AutomationRepairModalState | null>(null)

  // Active-session execution drafts, confirmed baseline, save feedback, steps JSON drafts, generation metadata, and errors
  const [confirmedMap, setConfirmedMap] = useState<Record<string, CaseConfirmedState>>({})
  const [drafts, setDrafts] = useState<Record<string, CaseEditableState>>({})
  const [feedback, setFeedback] = useState<Record<string, CaseSaveFeedback>>({})
  const [stepsDrafts, setStepsDrafts] = useState<Record<string, AutomationStepsDraft>>({})
  const [automationErrors, setAutomationErrors] = useState<Record<string, string>>({})
  const [healedStepsSaveErrors, setHealedStepsSaveErrors] = useState<Record<string, string>>({})
  const [sessionAutomationError, setSessionAutomationError] = useState<string | null>(null)
  const [caseGeneratedMeta, setCaseGeneratedMeta] = useState<
    Record<string, CaseGeneratedStepsMeta>
  >({})
  const [caseStepGenErrors, setCaseStepGenErrors] = useState<Record<string, StepGenerationError>>(
    {},
  )
  const [sessionStepGenError, setSessionStepGenError] = useState<StepGenerationError | null>(null)
  const [sessionStepGenSummary, setSessionStepGenSummary] =
    useState<SessionStepsGenSummary | null>(null)

  const activeSessionIdRef = useRef<string | null>(activeSessionId)
  const casesRef = useRef<FunctionalCase[]>(cases)
  const llmConfigRef = useRef<LLMConfig>(llmConfig)
  const hasTargetUrlRef = useRef<boolean>(hasTargetUrl)
  const targetSavingRef = useRef(targetSaving)
  const reviewDirtyRef = useRef(reviewDirty)
  const reviewSavingRef = useRef(reviewSaving)
  const isMountedRef = useRef(true)
  const reqSeqRef = useRef(0)
  const draftOpenSeqRef = useRef(0)

  const headedModeRef = useRef<boolean>(headedMode)
  const runningSessionRef = useRef<Record<string, string[]>>({})
  const runningCaseRef = useRef<Record<string, Record<string, string[]>>>({})
  const cancellingAutomationRef = useRef<Record<string, boolean>>({})
  // Local stop intent keyed by run reqId, kept separate from cancel-request-in-flight state
  const stopIntentRunIdsRef = useRef<Set<string>>(new Set())
  // Tracks runs still flushing local saves before dispatching backend run-automation requests
  const preRunFlushingRunIdsRef = useRef<Set<string>>(new Set())
  const savingManualRef = useRef<Record<string, Record<string, string[]>>>({})
  const savingStepsRef = useRef<Record<string, Record<string, string[]>>>({})
  const savingHealedStepsRef = useRef<Record<string, Record<string, string[]>>>({})
  const generatingSessionStepsRef = useRef<Record<string, string[]>>({})
  const sessionStepGenProgressRef = useRef<Record<string, StepGenProgress>>({})
  const sessionStepGenStartMsRef = useRef<Record<string, number>>({})
  const sessionStepGenActiveReqRef = useRef<Record<string, string>>({})
  const generatingCaseStepsRef = useRef<Record<string, Record<string, string[]>>>({})
  const backfillingStepsRef = useRef<Record<string, Record<string, string[]>>>({})
  const repairModalRef = useRef<AutomationRepairModalState | null>(null)
  const repairPreviewSeqRef = useRef(0)

  const confirmedRef = useRef<Record<string, CaseConfirmedState>>({})
  const draftsRef = useRef<Record<string, CaseEditableState>>({})
  const feedbackRef = useRef<Record<string, CaseSaveFeedback>>({})
  const stepsDraftsRef = useRef<Record<string, AutomationStepsDraft>>({})
  const caseGeneratedMetaRef = useRef<Record<string, CaseGeneratedStepsMeta>>({})
  const prevCasesRef = useRef<Record<string, FunctionalCase>>({})

  // Single per-case serialized operation queue (keyed by `${sessionId}::${caseId}`)
  const caseQueueTailRef = useRef<Record<string, Promise<void>>>({})
  const pendingManualFlushRef = useRef<Record<string, boolean>>({})
  const manualWorkerActiveRef = useRef<Record<string, boolean>>({})
  const savedTimerRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({})

  activeSessionIdRef.current = activeSessionId
  casesRef.current = cases
  llmConfigRef.current = llmConfig
  hasTargetUrlRef.current = hasTargetUrl
  targetSavingRef.current = targetSaving
  reviewDirtyRef.current = reviewDirty
  reviewSavingRef.current = reviewSaving
  headedModeRef.current = headedMode

  const handleSetHeadedMode = useCallback((next: boolean) => {
    headedModeRef.current = next
    setHeadedMode(next)
    saveStoredAutomationHeaded(next)
  }, [])

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      Object.values(savedTimerRef.current).forEach((t) => clearTimeout(t))
    }
  }, [])

  const hasAnySessionStepGenRunning = Object.keys(generatingSessionStepsMap).length > 0

  // Tick local elapsedMs every second while any session batch step generation is running
  useEffect(() => {
    if (!hasAnySessionStepGenRunning) return
    const timer = window.setInterval(() => {
      const current = sessionStepGenProgressRef.current
      const sids = Object.keys(current)
      if (sids.length === 0) return
      const now = Date.now()
      let changed = false
      const next: Record<string, StepGenProgress> = { ...current }
      for (const sid of sids) {
        const entry = current[sid]
        if (!entry) continue
        const startMs = sessionStepGenStartMsRef.current[sid] ?? now
        const localElapsed = Math.max(0, now - startMs)
        const nextElapsed = Math.max(entry.elapsedMs, localElapsed)
        if (nextElapsed !== entry.elapsedMs) {
          next[sid] = { ...entry, elapsedMs: nextElapsed }
          changed = true
        }
      }
      if (changed) {
        sessionStepGenProgressRef.current = next
        if (isMountedRef.current) {
          setSessionStepGenProgressMap(next)
        }
      }
    }, 1000)
    return () => {
      window.clearInterval(timer)
    }
  }, [hasAnySessionStepGenRunning])

  const updateSessionStepGenProgress = useCallback(
    (sid: string, progress: StepGenProgress) => {
      const next = { ...sessionStepGenProgressRef.current, [sid]: progress }
      sessionStepGenProgressRef.current = next
      if (isMountedRef.current) {
        setSessionStepGenProgressMap(next)
      }
    },
    [],
  )

  const clearSessionStepGenProgress = useCallback((sid: string, reqId?: string) => {
    if (reqId && sessionStepGenActiveReqRef.current[sid] !== reqId) {
      return
    }
    delete sessionStepGenActiveReqRef.current[sid]
    delete sessionStepGenStartMsRef.current[sid]
    if (!(sid in sessionStepGenProgressRef.current)) return
    const copy = { ...sessionStepGenProgressRef.current }
    delete copy[sid]
    sessionStepGenProgressRef.current = copy
    if (isMountedRef.current) {
      setSessionStepGenProgressMap(copy)
    }
  }, [])

  const nextReqId = () => `req-${++reqSeqRef.current}`

  const setSessionToken = useCallback(
    (
      ref: React.MutableRefObject<Record<string, string[]>>,
      setter: React.Dispatch<React.SetStateAction<Record<string, string[]>>>,
      sid: string,
      reqId: string,
    ) => {
      const existing = ref.current[sid] ?? []
      const next = { ...ref.current, [sid]: [...existing, reqId] }
      ref.current = next
      if (isMountedRef.current) {
        setter(next)
      }
    },
    [],
  )

  const clearSessionToken = useCallback(
    (
      ref: React.MutableRefObject<Record<string, string[]>>,
      setter: React.Dispatch<React.SetStateAction<Record<string, string[]>>>,
      sid: string,
      reqId: string,
    ) => {
      const existing = ref.current[sid]
      if (!existing || !existing.includes(reqId)) return
      const filtered = existing.filter((id) => id !== reqId)
      const copy = { ...ref.current }
      if (filtered.length === 0) {
        delete copy[sid]
      } else {
        copy[sid] = filtered
      }
      ref.current = copy
      if (isMountedRef.current) {
        setter(copy)
      }
    },
    [],
  )

  const setRunningSessionToken = useCallback(
    (sid: string, reqId: string) =>
      setSessionToken(runningSessionRef, setRunningSessionMap, sid, reqId),
    [setSessionToken],
  )

  const clearRunningSessionToken = useCallback(
    (sid: string, reqId: string) =>
      clearSessionToken(runningSessionRef, setRunningSessionMap, sid, reqId),
    [clearSessionToken],
  )

  const setCancellingAutomation = useCallback((sid: string, cancelling: boolean) => {
    const current = Boolean(cancellingAutomationRef.current[sid])
    if (current === cancelling) return
    const next = { ...cancellingAutomationRef.current }
    if (cancelling) {
      next[sid] = true
    } else {
      delete next[sid]
    }
    cancellingAutomationRef.current = next
    if (isMountedRef.current) {
      setCancellingAutomationMap(next)
    }
  }, [])

  const isSessionAutomationRunning = useCallback((sid: string): boolean => {
    if ((runningSessionRef.current[sid]?.length ?? 0) > 0) return true
    const byCase = runningCaseRef.current[sid]
    if (!byCase) return false
    return Object.values(byCase).some((tokens) => tokens && tokens.length > 0)
  }, [])

  const setNestedToken = useCallback(
    (
      ref: React.MutableRefObject<Record<string, Record<string, string[]>>>,
      setter: React.Dispatch<React.SetStateAction<Record<string, Record<string, string[]>>>>,
      sid: string,
      caseId: string,
      reqId: string,
    ) => {
      const existing = ref.current[sid]?.[caseId] ?? []
      const nextSession = { ...(ref.current[sid] ?? {}), [caseId]: [...existing, reqId] }
      const next = { ...ref.current, [sid]: nextSession }
      ref.current = next
      if (isMountedRef.current) {
        setter(next)
      }
    },
    [],
  )

  const clearNestedToken = useCallback(
    (
      ref: React.MutableRefObject<Record<string, Record<string, string[]>>>,
      setter: React.Dispatch<React.SetStateAction<Record<string, Record<string, string[]>>>>,
      sid: string,
      caseId: string,
      reqId: string,
    ) => {
      const sessionEntries = ref.current[sid]
      const existing = sessionEntries?.[caseId]
      if (!sessionEntries || !existing || !existing.includes(reqId)) return
      const filtered = existing.filter((id) => id !== reqId)
      const nextSession = { ...sessionEntries }
      if (filtered.length === 0) {
        delete nextSession[caseId]
      } else {
        nextSession[caseId] = filtered
      }
      const copy = { ...ref.current }
      if (Object.keys(nextSession).length === 0) {
        delete copy[sid]
      } else {
        copy[sid] = nextSession
      }
      ref.current = copy
      if (isMountedRef.current) {
        setter(copy)
      }
    },
    [],
  )

  const setCaseFeedback = useCallback((caseId: string, fb: CaseSaveFeedback) => {
    const next = { ...feedbackRef.current, [caseId]: fb }
    feedbackRef.current = next
    if (isMountedRef.current) {
      setFeedback(next)
    }
  }, [])

  const resetActiveSessionExecutionState = useCallback(() => {
    pendingManualFlushRef.current = {}
    confirmedRef.current = {}
    draftsRef.current = {}
    feedbackRef.current = {}
    stepsDraftsRef.current = {}
    caseGeneratedMetaRef.current = {}
    prevCasesRef.current = {}
    repairPreviewSeqRef.current += 1
    repairModalRef.current = null
    Object.values(savedTimerRef.current).forEach((t) => clearTimeout(t))
    savedTimerRef.current = {}
    if (isMountedRef.current) {
      setConfirmedMap({})
      setDrafts({})
      setFeedback({})
      setStepsDrafts({})
      setAutomationErrors({})
      setHealedStepsSaveErrors({})
      setSessionAutomationError(null)
      setCaseGeneratedMeta({})
      setCaseStepGenErrors({})
      setSessionStepGenError(null)
      setSessionStepGenSummary(null)
      setRepairModal(null)
    }
  }, [])

  // Sync confirmed baseline when parent cases prop changes (without clobbering unsaved/in-flight edits)
  useEffect(() => {
    const sid = activeSessionId
    const incomingIds = new Set<string>()
    const nextConfirmedUpdates: Record<string, CaseConfirmedState> = {}
    const nextDraftUpdates: Record<string, CaseEditableState> = {}
    let hasConfirmedChanges = false
    let hasDraftChanges = false

    for (const c of cases) {
      incomingIds.add(c.id)
      const prevCase = prevCasesRef.current[c.id]
      const isSavingManualNow = Boolean(sid && savingManualRef.current[sid]?.[c.id])
      if (!confirmedRef.current[c.id] || (prevCase !== c && !isSavingManualNow)) {
        const prevConfirmed = confirmedRef.current[c.id]
        const nextConfirmed: CaseConfirmedState = {
          result: c.result,
          actual: c.actual,
          note: c.note,
        }
        confirmedRef.current[c.id] = nextConfirmed
        nextConfirmedUpdates[c.id] = nextConfirmed
        hasConfirmedChanges = true

        const existingDraft = draftsRef.current[c.id]
        if (existingDraft && prevConfirmed) {
          const syncedDraft: CaseEditableState = {
            result:
              existingDraft.result === prevConfirmed.result
                ? nextConfirmed.result
                : existingDraft.result,
            actual:
              existingDraft.actual === prevConfirmed.actual
                ? nextConfirmed.actual
                : existingDraft.actual,
            note:
              existingDraft.note === prevConfirmed.note
                ? nextConfirmed.note
                : existingDraft.note,
            rev: { ...existingDraft.rev },
          }
          draftsRef.current[c.id] = syncedDraft
          nextDraftUpdates[c.id] = syncedDraft
          hasDraftChanges = true
        }
      }
    }

    // Prune deleted cases
    let prunedStepsDrafts = false
    let prunedFeedback = false
    let prunedGeneratedMeta = false
    for (const id of Object.keys(confirmedRef.current)) {
      if (!incomingIds.has(id)) {
        delete confirmedRef.current[id]
        delete draftsRef.current[id]
        if (sid) {
          const prefix = `${sid}::${id}::`
          for (const key of Object.keys(pendingManualFlushRef.current)) {
            if (key.startsWith(prefix)) {
              delete pendingManualFlushRef.current[key]
            }
          }
        }
        hasConfirmedChanges = true
        hasDraftChanges = true
      }
    }
    for (const id of Object.keys(stepsDraftsRef.current)) {
      if (!incomingIds.has(id)) {
        delete stepsDraftsRef.current[id]
        prunedStepsDrafts = true
      }
    }
    for (const id of Object.keys(feedbackRef.current)) {
      if (!incomingIds.has(id)) {
        delete feedbackRef.current[id]
        prunedFeedback = true
      }
    }
    for (const id of Object.keys(caseGeneratedMetaRef.current)) {
      if (!incomingIds.has(id)) {
        delete caseGeneratedMetaRef.current[id]
        prunedGeneratedMeta = true
      }
    }

    const nextPrevCases: Record<string, FunctionalCase> = {}
    for (const c of cases) {
      nextPrevCases[c.id] = c
    }
    prevCasesRef.current = nextPrevCases

    if (hasConfirmedChanges) {
      setConfirmedMap((prev) => {
        const next: Record<string, CaseConfirmedState> = {}
        for (const id of incomingIds) {
          if (nextConfirmedUpdates[id]) {
            next[id] = nextConfirmedUpdates[id]
          } else if (prev[id]) {
            next[id] = prev[id]
          }
        }
        return next
      })
    }

    if (hasDraftChanges) {
      setDrafts((prev) => {
        const next: Record<string, CaseEditableState> = {}
        for (const id of incomingIds) {
          if (nextDraftUpdates[id]) {
            next[id] = nextDraftUpdates[id]
          } else if (prev[id]) {
            next[id] = prev[id]
          }
        }
        return next
      })
    }

    if (prunedStepsDrafts) {
      setStepsDrafts({ ...stepsDraftsRef.current })
    }
    if (prunedFeedback) {
      setFeedback({ ...feedbackRef.current })
    }
    if (prunedGeneratedMeta) {
      setCaseGeneratedMeta({ ...caseGeneratedMetaRef.current })
    }
    setAutomationErrors((prev) => {
      let changed = false
      const next: Record<string, string> = {}
      for (const [id, err] of Object.entries(prev)) {
        if (incomingIds.has(id)) {
          next[id] = err
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
    setHealedStepsSaveErrors((prev) => {
      let changed = false
      const next: Record<string, string> = {}
      for (const [id, err] of Object.entries(prev)) {
        if (incomingIds.has(id)) {
          next[id] = err
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
    setCaseStepGenErrors((prev) => {
      let changed = false
      const next: Record<string, StepGenerationError> = {}
      for (const [id, err] of Object.entries(prev)) {
        if (incomingIds.has(id)) {
          next[id] = err
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
    if (
      repairModalRef.current &&
      repairModalRef.current.sessionId === sid &&
      !incomingIds.has(repairModalRef.current.caseId)
    ) {
      repairPreviewSeqRef.current += 1
      repairModalRef.current = null
      setRepairModal(null)
    }
  }, [activeSessionId, cases])

  // Always reset/close repair modal when active session switches or session generation invalidates
  useEffect(() => {
    if (repairModalRef.current) {
      repairPreviewSeqRef.current += 1
      repairModalRef.current = null
      setRepairModal(null)
    }
  }, [activeSessionId, sessionGeneration])

  const enqueueCaseOperation = useCallback(
    <T,>(sessionId: string, caseId: string, fn: () => Promise<T>): Promise<T> => {
      const key = `${sessionId}::${caseId}`
      const prev = caseQueueTailRef.current[key] ?? Promise.resolve()
      const resultPromise = prev.catch(() => {}).then(fn)
      const tailPromise = resultPromise.then(
        () => undefined,
        () => undefined,
      )
      caseQueueTailRef.current[key] = tailPromise
      void tailPromise.finally(() => {
        if (caseQueueTailRef.current[key] === tailPromise) {
          delete caseQueueTailRef.current[key]
        }
      })
      return resultPromise
    },
    [],
  )

  const ensureCaseRefs = useCallback((tc: FunctionalCase) => {
    let confirmed = confirmedRef.current[tc.id]
    if (!confirmed) {
      confirmed = { result: tc.result, actual: tc.actual, note: tc.note }
      confirmedRef.current[tc.id] = confirmed
    }
    let editable = draftsRef.current[tc.id]
    if (!editable) {
      editable = {
        result: confirmed.result,
        actual: confirmed.actual,
        note: confirmed.note,
        rev: { result: 0, actual: 0, note: 0 },
      }
      draftsRef.current[tc.id] = editable
    }
    return { confirmed, editable }
  }, [])

  const hasUnsavedManualDiffForCase = useCallback((tc: FunctionalCase): boolean => {
    const confirmed = confirmedRef.current[tc.id] ?? {
      result: tc.result,
      actual: tc.actual,
      note: tc.note,
    }
    const editable = draftsRef.current[tc.id]
    if (!editable) return false
    return (
      editable.result !== confirmed.result ||
      editable.actual !== confirmed.actual ||
      editable.note !== confirmed.note
    )
  }, [])

  const hasDirtyExecutionDrafts = useCallback((): boolean => {
    for (const tc of casesRef.current) {
      if (isAutomationStepsDraftDirty(stepsDraftsRef.current[tc.id], getCaseAutomationSteps(tc.automation_steps))) {
        return true
      }
      if (hasUnsavedManualDiffForCase(tc)) {
        return true
      }
      if (feedbackRef.current[tc.id]?.status === 'error') {
        return true
      }
    }
    return false
  }, [hasUnsavedManualDiffForCase])

  // Enqueue a manual PATCH through the single per-case serialized queue
  const enqueueCaseSave = useCallback(
    (tc: FunctionalCase) => {
      const targetSessionId = activeSessionIdRef.current
      if (!targetSessionId) return
      const caseId = tc.id
      if (
        runningSessionRef.current[targetSessionId] ||
        runningCaseRef.current[targetSessionId]?.[caseId] ||
        savingStepsRef.current[targetSessionId]?.[caseId] ||
        savingHealedStepsRef.current[targetSessionId]?.[caseId]
      ) {
        return
      }

      ensureCaseRefs(tc)
      const token = captureGeneration(targetSessionId)
      const workerKey = `${token.sessionId}::${caseId}::${token.workspaceEpoch}::${token.sessionGeneration}`
      pendingManualFlushRef.current[workerKey] = true

      if (manualWorkerActiveRef.current[workerKey]) {
        return
      }

      const reqId = nextReqId()
      manualWorkerActiveRef.current[workerKey] = true
      setNestedToken(savingManualRef, setSavingManualMap, targetSessionId, caseId, reqId)

      void enqueueCaseOperation(targetSessionId, caseId, async () => {
        try {
          while (pendingManualFlushRef.current[workerKey]) {
            pendingManualFlushRef.current[workerKey] = false

            if (!isGenerationCurrent(token)) {
              return
            }

            const confirmed = confirmedRef.current[caseId]
            const editable = draftsRef.current[caseId]
            if (!confirmed || !editable) return

            const payload: Partial<Pick<FunctionalCase, 'result' | 'actual' | 'note'>> = {}
            if (editable.result !== confirmed.result) payload.result = editable.result
            if (editable.actual !== confirmed.actual) payload.actual = editable.actual
            if (editable.note !== confirmed.note) payload.note = editable.note

            if (Object.keys(payload).length === 0) {
              break
            }

            const sentRev = { ...editable.rev }
            const sentResult = 'result' in payload

            setCaseFeedback(caseId, { status: 'saving' })

            try {
              const resp = await api.patchFunctionalCase(targetSessionId, caseId, payload)

              // Check request generation BEFORE invoking parent update callback
              if (!isGenerationCurrent(token)) {
                return
              }

              onCasePatched(targetSessionId, resp.case, resp.stats, token)

              const nextConfirmed: CaseConfirmedState = {
                result: resp.case.result,
                actual: resp.case.actual,
                note: resp.case.note,
              }
              confirmedRef.current[caseId] = nextConfirmed
              if (isMountedRef.current) {
                setConfirmedMap((prev) => ({ ...prev, [caseId]: nextConfirmed }))
              }

              const latestEditable = draftsRef.current[caseId] ?? editable
              const reconciled: CaseEditableState = {
                result:
                  latestEditable.rev.result === sentRev.result
                    ? resp.case.result
                    : latestEditable.result,
                actual:
                  latestEditable.rev.actual === sentRev.actual
                    ? resp.case.actual
                    : latestEditable.actual,
                note:
                  latestEditable.rev.note === sentRev.note
                    ? resp.case.note
                    : latestEditable.note,
                rev: { ...latestEditable.rev },
              }
              draftsRef.current[caseId] = reconciled
              if (isMountedRef.current) {
                setDrafts((prev) => ({ ...prev, [caseId]: reconciled }))
              }

              if (!pendingManualFlushRef.current[workerKey]) {
                const hasRemainingUnsaved =
                  reconciled.result !== nextConfirmed.result ||
                  reconciled.actual !== nextConfirmed.actual ||
                  reconciled.note !== nextConfirmed.note

                setCaseFeedback(caseId, {
                  status: hasRemainingUnsaved ? 'idle' : 'saved',
                })

                if (!hasRemainingUnsaved) {
                  if (savedTimerRef.current[caseId]) {
                    clearTimeout(savedTimerRef.current[caseId])
                  }
                  savedTimerRef.current[caseId] = setTimeout(() => {
                    if (!isGenerationCurrent(token)) return
                    if (feedbackRef.current[caseId]?.status === 'saved') {
                      setCaseFeedback(caseId, { status: 'idle' })
                    }
                  }, 2500)
                }
              }
            } catch (err) {
              if (!isGenerationCurrent(token)) {
                return
              }
              const msg = (err as Error).message || '保存失败'
              const latestConfirmed = confirmedRef.current[caseId] ?? confirmed
              const latestEditable = draftsRef.current[caseId] ?? editable
              const shouldRollbackResult =
                sentResult && latestEditable.rev.result === sentRev.result

              const rolledBack: CaseEditableState = {
                result: shouldRollbackResult ? latestConfirmed.result : latestEditable.result,
                actual: latestEditable.actual,
                note: latestEditable.note,
                rev: { ...latestEditable.rev },
              }
              draftsRef.current[caseId] = rolledBack
              if (isMountedRef.current) {
                setDrafts((prev) => ({ ...prev, [caseId]: rolledBack }))
              }

              if (!pendingManualFlushRef.current[workerKey]) {
                setCaseFeedback(caseId, {
                  status: 'error',
                  error: msg,
                  rolledBackResult: shouldRollbackResult,
                })
                onNotify(
                  shouldRollbackResult
                    ? `保存执行记录失败（已回滚结果并保留未保存文本）：${msg}`
                    : `保存执行记录失败（已保留未保存文本）：${msg}`,
                )
                break
              }
            }
          }
        } finally {
          delete manualWorkerActiveRef.current[workerKey]
          delete pendingManualFlushRef.current[workerKey]
          clearNestedToken(savingManualRef, setSavingManualMap, targetSessionId, caseId, reqId)
        }
      })
    },
    [
      captureGeneration,
      clearNestedToken,
      enqueueCaseOperation,
      ensureCaseRefs,
      isGenerationCurrent,
      onCasePatched,
      onNotify,
      setCaseFeedback,
      setNestedToken,
    ],
  )

  const handleResultClick = useCallback(
    (tc: FunctionalCase, nextResult: FunctionalExecutionResult) => {
      const sid = activeSessionIdRef.current
      if (
        !sid ||
        runningSessionRef.current[sid] ||
        runningCaseRef.current[sid]?.[tc.id] ||
        savingStepsRef.current[sid]?.[tc.id] ||
        savingHealedStepsRef.current[sid]?.[tc.id]
      ) {
        return
      }
      const { confirmed, editable } = ensureCaseRefs(tc)
      const isSameAsEditable = editable.result === nextResult
      const hasUnsaved =
        nextResult !== confirmed.result ||
        editable.actual !== confirmed.actual ||
        editable.note !== confirmed.note

      if (isSameAsEditable && !hasUnsaved && feedbackRef.current[tc.id]?.status !== 'error') {
        return
      }

      const nextEditable: CaseEditableState = {
        ...editable,
        result: nextResult,
        rev: {
          ...editable.rev,
          result: isSameAsEditable ? editable.rev.result : editable.rev.result + 1,
        },
      }
      draftsRef.current[tc.id] = nextEditable
      setDrafts((prev) => ({ ...prev, [tc.id]: nextEditable }))
      if (feedbackRef.current[tc.id]?.status === 'error') {
        setCaseFeedback(tc.id, { status: 'idle' })
      }
      enqueueCaseSave(tc)
    },
    [enqueueCaseSave, ensureCaseRefs, setCaseFeedback],
  )

  const handleFieldChange = useCallback(
    (tc: FunctionalCase, field: 'actual' | 'note', value: string) => {
      const sid = activeSessionIdRef.current
      if (
        !sid ||
        runningSessionRef.current[sid] ||
        runningCaseRef.current[sid]?.[tc.id] ||
        savingStepsRef.current[sid]?.[tc.id] ||
        savingHealedStepsRef.current[sid]?.[tc.id]
      ) {
        return
      }
      const { editable } = ensureCaseRefs(tc)
      const nextEditable: CaseEditableState = {
        ...editable,
        [field]: value,
        rev: {
          ...editable.rev,
          [field]: editable.rev[field] + 1,
        },
      }
      draftsRef.current[tc.id] = nextEditable
      setDrafts((prev) => ({ ...prev, [tc.id]: nextEditable }))
      if (feedbackRef.current[tc.id]?.status === 'error') {
        setCaseFeedback(tc.id, { status: 'idle' })
      }
      setAutomationErrors((prev) => {
        if (!(tc.id in prev)) return prev
        const copy = { ...prev }
        delete copy[tc.id]
        return copy
      })
    },
    [ensureCaseRefs, setCaseFeedback],
  )

  const handleFieldBlur = useCallback(
    (tc: FunctionalCase) => {
      const sid = activeSessionIdRef.current
      if (
        !sid ||
        runningSessionRef.current[sid] ||
        runningCaseRef.current[sid]?.[tc.id] ||
        savingStepsRef.current[sid]?.[tc.id] ||
        savingHealedStepsRef.current[sid]?.[tc.id]
      ) {
        return
      }
      const { confirmed, editable } = ensureCaseRefs(tc)
      if (
        editable.actual === confirmed.actual &&
        editable.note === confirmed.note &&
        editable.result === confirmed.result
      ) {
        return
      }
      enqueueCaseSave(tc)
    },
    [enqueueCaseSave, ensureCaseRefs],
  )

  // Lifted automation-steps draft management (survives filter changes & workspace step switches)
  const handleStartEditSteps = useCallback((caseId: string, savedSteps: AutomationStep[]) => {
    const sid = activeSessionIdRef.current
    if (
      !sid ||
      runningSessionRef.current[sid] ||
      runningCaseRef.current[sid]?.[caseId] ||
      savingStepsRef.current[sid]?.[caseId] ||
      savingHealedStepsRef.current[sid]?.[caseId] ||
      backfillingStepsRef.current[sid]?.[caseId] ||
      savingManualRef.current[sid]?.[caseId] ||
      generatingSessionStepsRef.current[sid] ||
      generatingCaseStepsRef.current[sid]?.[caseId]
    ) {
      return
    }
    const formatted = JSON.stringify(savedSteps, null, 2)
    const nextDraft: AutomationStepsDraft = {
      jsonText: formatted,
      baseJson: formatted,
      serverError: null,
      fromAi: false,
    }
    const next = { ...stepsDraftsRef.current, [caseId]: nextDraft }
    stepsDraftsRef.current = next
    setStepsDrafts(next)
  }, [])

  const handleChangeStepsDraft = useCallback((caseId: string, jsonText: string) => {
    const existing = stepsDraftsRef.current[caseId]
    if (!existing) return
    const next = {
      ...stepsDraftsRef.current,
      [caseId]: {
        ...existing,
        jsonText,
        serverError: null,
      },
    }
    stepsDraftsRef.current = next
    setStepsDrafts(next)
  }, [])

  const handleCancelEditSteps = useCallback((caseId: string) => {
    const sid = activeSessionIdRef.current
    if (sid && savingStepsRef.current[sid]?.[caseId]) return
    if (sid && generatingCaseStepsRef.current[sid]?.[caseId]) return
    if (!(caseId in stepsDraftsRef.current)) return
    const copy = { ...stepsDraftsRef.current }
    delete copy[caseId]
    stepsDraftsRef.current = copy
    setStepsDrafts(copy)
  }, [])

  // Step-save serialized through the same per-case queue as manual PATCHes (Findings 2, 3, 5, 6)
  const handleSaveAutomationSteps = useCallback(
    async (tc: FunctionalCase, nextSteps: AutomationStep[]): Promise<SaveAutomationStepsResult> => {
      const targetSessionId = activeSessionIdRef.current
      if (!targetSessionId) return { ok: false, stale: true }
      const caseId = tc.id
      if (
        runningSessionRef.current[targetSessionId] ||
        runningCaseRef.current[targetSessionId]?.[caseId] ||
        savingStepsRef.current[targetSessionId]?.[caseId] ||
        savingHealedStepsRef.current[targetSessionId]?.[caseId] ||
        backfillingStepsRef.current[targetSessionId]?.[caseId] ||
        generatingSessionStepsRef.current[targetSessionId] ||
        generatingCaseStepsRef.current[targetSessionId]?.[caseId]
      ) {
        return { ok: false, error: '当前正在执行自动化、生成步骤或保存中，请稍后再试' }
      }

      const token = captureGeneration(targetSessionId)
      const reqId = nextReqId()
      setNestedToken(savingStepsRef, setSavingStepsMap, targetSessionId, caseId, reqId)

      if (stepsDraftsRef.current[caseId]?.serverError) {
        const cleared = {
          ...stepsDraftsRef.current,
          [caseId]: {
            ...stepsDraftsRef.current[caseId],
            serverError: null,
          },
        }
        stepsDraftsRef.current = cleared
        setStepsDrafts(cleared)
      }

      return enqueueCaseOperation(targetSessionId, caseId, async () => {
        try {
          if (!isGenerationCurrent(token)) {
            return { ok: false, stale: true }
          }

          const resp = await api.patchFunctionalCase(targetSessionId, caseId, {
            automation_steps: nextSteps,
          })

          // Check request generation BEFORE invoking parent update callback (Finding 2)
          if (!isGenerationCurrent(token)) {
            return { ok: false, stale: true }
          }

          onCasePatched(targetSessionId, resp.case, resp.stats, token)

          // Sync confirmed baseline while preserving any unsaved manual draft/error
          const prevConfirmed = confirmedRef.current[caseId]
          const nextConfirmed: CaseConfirmedState = {
            result: resp.case.result,
            actual: resp.case.actual,
            note: resp.case.note,
          }
          confirmedRef.current[caseId] = nextConfirmed
          if (isMountedRef.current) {
            setConfirmedMap((prev) => ({ ...prev, [caseId]: nextConfirmed }))
          }

          const existingDraft = draftsRef.current[caseId]
          if (existingDraft && prevConfirmed) {
            const syncedDraft: CaseEditableState = {
              result:
                existingDraft.result === prevConfirmed.result
                  ? nextConfirmed.result
                  : existingDraft.result,
              actual:
                existingDraft.actual === prevConfirmed.actual
                  ? nextConfirmed.actual
                  : existingDraft.actual,
              note:
                existingDraft.note === prevConfirmed.note
                  ? nextConfirmed.note
                  : existingDraft.note,
              rev: { ...existingDraft.rev },
            }
            draftsRef.current[caseId] = syncedDraft
            if (isMountedRef.current) {
              setDrafts((prev) => ({ ...prev, [caseId]: syncedDraft }))
            }
          }

          const savedDraft = stepsDraftsRef.current[caseId]
          const wasFromAi = Boolean(savedDraft?.fromAi)
          const draftGeneratedMeta = savedDraft?.generatedMeta
          if (caseId in stepsDraftsRef.current) {
            const nextStepsDrafts = { ...stepsDraftsRef.current }
            delete nextStepsDrafts[caseId]
            stepsDraftsRef.current = nextStepsDrafts
            if (isMountedRef.current) {
              setStepsDrafts(nextStepsDrafts)
            }
          }

          if (wasFromAi && draftGeneratedMeta && nextSteps.length > 0) {
            const nextMeta = {
              ...caseGeneratedMetaRef.current,
              [caseId]: {
                ...draftGeneratedMeta,
                saved: true,
              },
            }
            caseGeneratedMetaRef.current = nextMeta
            if (isMountedRef.current) {
              setCaseGeneratedMeta(nextMeta)
            }
          } else if (caseGeneratedMetaRef.current[caseId]) {
            const nextMeta = { ...caseGeneratedMetaRef.current }
            delete nextMeta[caseId]
            caseGeneratedMetaRef.current = nextMeta
            if (isMountedRef.current) {
              setCaseGeneratedMeta(nextMeta)
            }
          }

          if (isMountedRef.current) {
            setAutomationErrors((prev) => {
              if (!(caseId in prev)) return prev
              const copy = { ...prev }
              delete copy[caseId]
              return copy
            })
            setHealedStepsSaveErrors((prev) => {
              if (!(caseId in prev)) return prev
              const copy = { ...prev }
              delete copy[caseId]
              return copy
            })
            setCaseStepGenErrors((prev) => {
              if (!(caseId in prev)) return prev
              const copy = { ...prev }
              delete copy[caseId]
              return copy
            })
            setSessionAutomationError(null)
          }

          onNotify(`自动化步骤已保存（共 ${nextSteps.length} 步）`)
          return { ok: true }
        } catch (err) {
          if (!isGenerationCurrent(token)) {
            return { ok: false, stale: true }
          }
          const msg = (err as Error).message || '保存自动化步骤失败'
          if (stepsDraftsRef.current[caseId]) {
            const updated = {
              ...stepsDraftsRef.current,
              [caseId]: {
                ...stepsDraftsRef.current[caseId],
                serverError: msg,
              },
            }
            stepsDraftsRef.current = updated
            if (isMountedRef.current) {
              setStepsDrafts(updated)
            }
          }
          onNotify(`保存自动化步骤失败：${msg}`)
          return { ok: false, error: msg }
        } finally {
          clearNestedToken(savingStepsRef, setSavingStepsMap, targetSessionId, caseId, reqId)
        }
      })
    },
    [
      captureGeneration,
      clearNestedToken,
      enqueueCaseOperation,
      isGenerationCurrent,
      onCasePatched,
      onNotify,
      setNestedToken,
    ],
  )

  const reconcileCaseFromAutomation = useCallback((updatedCase: FunctionalCase) => {
    const prevConf = confirmedRef.current[updatedCase.id]
    const nextConfirmed: CaseConfirmedState = {
      result: updatedCase.result,
      actual: updatedCase.actual,
      note: updatedCase.note,
    }
    confirmedRef.current[updatedCase.id] = nextConfirmed
    if (isMountedRef.current) {
      setConfirmedMap((prev) => ({ ...prev, [updatedCase.id]: nextConfirmed }))
    }

    const prevDraft = draftsRef.current[updatedCase.id]
    // Preserve any unsaved local note (automation never writes note) as defense-in-depth
    const preservedNote =
      prevDraft &&
      prevConf &&
      prevDraft.note !== prevConf.note &&
      updatedCase.note === prevConf.note
        ? prevDraft.note
        : updatedCase.note

    const nextDraft: CaseEditableState = {
      result: updatedCase.result,
      actual: updatedCase.actual,
      note: preservedNote,
      rev: {
        result: (prevDraft?.rev.result ?? 0) + 1,
        actual: (prevDraft?.rev.actual ?? 0) + 1,
        note: (prevDraft?.rev.note ?? 0) + 1,
      },
    }
    draftsRef.current[updatedCase.id] = nextDraft
    if (isMountedRef.current) {
      setDrafts((prev) => ({ ...prev, [updatedCase.id]: nextDraft }))
    }

    // Do not wipe an existing error feedback if one somehow remained
    if (feedbackRef.current[updatedCase.id]?.status !== 'error') {
      setCaseFeedback(updatedCase.id, { status: 'idle' })
    }
  }, [setCaseFeedback])

  const reconcileSessionFromAutomation = useCallback((updatedCases: FunctionalCase[]) => {
    const nextConfirmedUpdates: Record<string, CaseConfirmedState> = {}
    const nextDraftUpdates: Record<string, CaseEditableState> = {}

    for (const c of updatedCases) {
      const prevConf = confirmedRef.current[c.id]
      const prevCase = prevCasesRef.current[c.id]
      const nextConf: CaseConfirmedState = {
        result: c.result,
        actual: c.actual,
        note: c.note,
      }
      confirmedRef.current[c.id] = nextConf
      nextConfirmedUpdates[c.id] = nextConf

      const prevDraft = draftsRef.current[c.id]
      const serverChanged =
        !prevConf ||
        c.result !== prevConf.result ||
        c.actual !== prevConf.actual ||
        c.automation_run_at !== prevCase?.automation_run_at

      if (serverChanged || !prevDraft) {
        const nextDraft: CaseEditableState = {
          result: c.result,
          actual:
            prevDraft &&
            prevConf &&
            prevDraft.actual !== prevConf.actual &&
            c.actual === prevConf.actual
              ? prevDraft.actual
              : c.actual,
          note:
            prevDraft && prevConf && prevDraft.note !== prevConf.note && c.note === prevConf.note
              ? prevDraft.note
              : c.note,
          rev: {
            result: (prevDraft?.rev.result ?? 0) + 1,
            actual: (prevDraft?.rev.actual ?? 0) + 1,
            note: (prevDraft?.rev.note ?? 0) + 1,
          },
        }
        draftsRef.current[c.id] = nextDraft
        nextDraftUpdates[c.id] = nextDraft
      }
    }

    if (isMountedRef.current) {
      setConfirmedMap((prev) => ({ ...prev, ...nextConfirmedUpdates }))
      setDrafts((prev) => ({ ...prev, ...nextDraftUpdates }))
    }
  }, [])

  const notifySingleCaseOutcome = useCallback(
    (resp: FunctionalCasePatchResponse) => {
      if (resp.cancelled) {
        onNotify('已停止执行，该用例结果未保存')
        return
      }
      const autoStatus = getCaseAutomationStatus(resp.case.automation_status)
      const durLabel = formatAutomationDuration(resp.case.automation_duration_ms)
      if (autoStatus === '通过') {
        onNotify(
          `自动化执行通过：${resp.case.title || '用例'}${durLabel ? `（${durLabel}）` : ''}`,
        )
      } else if (autoStatus === '失败') {
        const stepPart =
          typeof resp.case.automation_failed_step === 'number'
            ? `（第 ${resp.case.automation_failed_step} 步失败）`
            : ''
        onNotify(`自动化执行失败：${resp.case.title || '用例'}${stepPart}`)
      } else {
        onNotify(`自动化执行完成：${resp.case.title || '用例'}`)
      }
    },
    [onNotify],
  )

  const notifySessionAutomationOutcome = useCallback(
    (detail: FunctionalSessionDetail) => {
      if (detail.automation_cancelled) {
        const completedCnt =
          typeof detail.automation_completed === 'number' &&
          Number.isFinite(detail.automation_completed)
            ? detail.automation_completed
            : 0
        const pendingCnt =
          typeof detail.automation_pending === 'number' &&
          Number.isFinite(detail.automation_pending)
            ? detail.automation_pending
            : 0
        onNotify(`已停止执行：已完成 ${completedCnt} 条，未执行 ${pendingCnt} 条`)
      } else {
        const ranCases = detail.cases.filter(
          (c) => c.enabled && getCaseAutomationSteps(c.automation_steps).length > 0,
        )
        const passCnt = ranCases.filter(
          (c) => getCaseAutomationStatus(c.automation_status) === '通过',
        ).length
        const failCnt = ranCases.filter(
          (c) => getCaseAutomationStatus(c.automation_status) === '失败',
        ).length
        onNotify(
          `全部自动执行完成：共 ${ranCases.length} 条，通过 ${passCnt} 条，失败 ${failCnt} 条`,
        )
      }
    },
    [onNotify],
  )

  const notifyRepairRerunOutcome = useCallback(
    (runResp: FunctionalCasePatchResponse) => {
      if (runResp.cancelled) {
        onNotify('已停止执行，该用例结果未保存')
        return
      }
      const autoStatus = getCaseAutomationStatus(runResp.case.automation_status)
      const durLabel = formatAutomationDuration(runResp.case.automation_duration_ms)
      if (autoStatus === '通过') {
        onNotify(
          `已应用修复并重跑通过：${runResp.case.title || '用例'}${durLabel ? `（${durLabel}）` : ''}`,
        )
      } else if (autoStatus === '失败') {
        const stepPart =
          typeof runResp.case.automation_failed_step === 'number'
            ? `（第 ${runResp.case.automation_failed_step} 步失败）`
            : ''
        onNotify(`修复步骤已应用，但重跑仍失败：${runResp.case.title || '用例'}${stepPart}`)
      } else {
        onNotify(`已应用修复并完成重跑：${runResp.case.title || '用例'}`)
      }
    },
    [onNotify],
  )

  // Single-case automation run (Findings 1, 2, 4, 5, 7)
  const handleRunCaseAutomation = useCallback(
    async (tc: FunctionalCase) => {
      const targetSessionId = activeSessionIdRef.current
      if (!targetSessionId) return
      const caseId = tc.id
      const steps = getCaseAutomationSteps(tc.automation_steps)
      const headed = headedModeRef.current

      if (
        !tc.enabled ||
        steps.length === 0 ||
        isSessionAutomationRunning(targetSessionId) ||
        savingStepsRef.current[targetSessionId]?.[caseId] ||
        savingHealedStepsRef.current[targetSessionId]?.[caseId] ||
        backfillingStepsRef.current[targetSessionId]?.[caseId] ||
        generatingSessionStepsRef.current[targetSessionId] ||
        generatingCaseStepsRef.current[targetSessionId]?.[caseId] ||
        targetSavingRef.current
      ) {
        return
      }

      // Block if case has unsaved automation steps draft (Finding 1)
      if (isAutomationStepsDraftDirty(stepsDraftsRef.current[caseId], steps)) {
        const msg = '自动化步骤有未保存修改，请先保存或取消编辑后再运行自动化'
        setAutomationErrors((prev) => ({ ...prev, [caseId]: msg }))
        onNotify(msg)
        return
      }

      // Block if case already has a failed manual save and no save is currently in flight (Finding 4)
      const isManualSavingNow = Boolean(savingManualRef.current[targetSessionId]?.[caseId])
      if (feedbackRef.current[caseId]?.status === 'error' && !isManualSavingNow) {
        const msg = '当前用例执行记录保存失败，请先修正并保存后再运行自动化（未保存文本与错误已保留）'
        setAutomationErrors((prev) => ({ ...prev, [caseId]: msg }))
        onNotify(msg)
        return
      }

      // Flush any unblurred unsaved manual text before running (coalesces if a manual save is already active)
      if (hasUnsavedManualDiffForCase(tc)) {
        enqueueCaseSave(tc)
      }

      const token = captureGeneration(targetSessionId)
      const reqId = nextReqId()
      const caseKey = `${targetSessionId}::${caseId}`

      setCancellingAutomation(targetSessionId, false)
      preRunFlushingRunIdsRef.current.add(reqId)
      setNestedToken(runningCaseRef, setRunningCaseMap, targetSessionId, caseId, reqId)
      setAutomationErrors((prev) => {
        if (!(caseId in prev)) return prev
        const copy = { ...prev }
        delete copy[caseId]
        return copy
      })
      setHealedStepsSaveErrors((prev) => {
        if (!(caseId in prev)) return prev
        const copy = { ...prev }
        delete copy[caseId]
        return copy
      })
      setSessionAutomationError(null)

      try {
        // Wait for any pending serialized manual/step save on this case (Findings 4 & 5)
        const pendingOp = caseQueueTailRef.current[caseKey]
        if (pendingOp) {
          await pendingOp.catch(() => {})
        }

        if (!isGenerationCurrent(token)) {
          return
        }

        if (stopIntentRunIdsRef.current.has(reqId)) {
          onNotify('已停止执行，该用例结果未保存')
          return
        }

        // Verify manual save succeeded & no unsaved/failed text or steps remain (Finding 4)
        const latestCase = casesRef.current.find((c) => c.id === caseId) ?? tc
        const latestSteps = getCaseAutomationSteps(latestCase.automation_steps)
        if (
          feedbackRef.current[caseId]?.status === 'error' ||
          hasUnsavedManualDiffForCase(latestCase)
        ) {
          const msg =
            '执行记录尚未保存成功，已取消本次自动化运行（未保存文本与错误已保留），请先修正并保存后再试'
          setAutomationErrors((prev) => ({ ...prev, [caseId]: msg }))
          onNotify(msg)
          return
        }
        if (isAutomationStepsDraftDirty(stepsDraftsRef.current[caseId], latestSteps)) {
          const msg = '自动化步骤有未保存修改，请先保存或取消编辑后再运行自动化'
          setAutomationErrors((prev) => ({ ...prev, [caseId]: msg }))
          onNotify(msg)
          return
        }
        if (!latestCase.enabled || latestSteps.length === 0) {
          return
        }

        if (stopIntentRunIdsRef.current.has(reqId)) {
          onNotify('已停止执行，该用例结果未保存')
          return
        }

        preRunFlushingRunIdsRef.current.delete(reqId)
        const resp = await api.runCaseAutomation(targetSessionId, caseId, {
          headed,
          llmConfig: llmConfigRef.current,
        })

        // Check request generation BEFORE invoking parent update callback (Finding 2)
        if (!isGenerationCurrent(token)) {
          if (!isMountedRef.current) return
          if (isSessionActive(targetSessionId)) {
            void onReloadActiveSession?.(targetSessionId)
          }
          notifySingleCaseOutcome(resp)
          return
        }

        onCasePatched(targetSessionId, resp.case, resp.stats, token)
        reconcileCaseFromAutomation(resp.case)
        notifySingleCaseOutcome(resp)
      } catch (err) {
        const msg = (err as Error).message || '自动化执行失败'
        if (!isGenerationCurrent(token)) {
          if (!isMountedRef.current) return
          if (isSessionActive(targetSessionId)) {
            void onReloadActiveSession?.(targetSessionId)
          }
          onNotify(`自动化执行失败：${msg}`)
          return
        }
        setAutomationErrors((prev) => ({ ...prev, [caseId]: msg }))
        onNotify(`自动化执行失败：${msg}`)
      } finally {
        preRunFlushingRunIdsRef.current.delete(reqId)
        stopIntentRunIdsRef.current.delete(reqId)
        clearNestedToken(runningCaseRef, setRunningCaseMap, targetSessionId, caseId, reqId)
        if (!isSessionAutomationRunning(targetSessionId)) {
          setCancellingAutomation(targetSessionId, false)
        }
      }
    },
    [
      captureGeneration,
      clearNestedToken,
      enqueueCaseSave,
      hasUnsavedManualDiffForCase,
      isGenerationCurrent,
      isSessionActive,
      isSessionAutomationRunning,
      notifySingleCaseOutcome,
      onCasePatched,
      onNotify,
      onReloadActiveSession,
      reconcileCaseFromAutomation,
      setCancellingAutomation,
      setNestedToken,
    ],
  )

  // Session run-all automation (Findings 1, 2, 4, 5)
  const handleRunSessionAutomation = useCallback(async () => {
    const targetSessionId = activeSessionIdRef.current
    if (!targetSessionId) return
    const currentCases = casesRef.current
    const headed = headedModeRef.current
    const runnableEnabled = currentCases.filter(
      (c) => c.enabled && getCaseAutomationSteps(c.automation_steps).length > 0,
    )
    const anyStepsSavingNow = Object.keys(savingStepsRef.current[targetSessionId] ?? {}).length > 0
    const anyHealedStepsSavingNow =
      Object.keys(savingHealedStepsRef.current[targetSessionId] ?? {}).length > 0
    const anyCaseGeneratingNow =
      Object.keys(generatingCaseStepsRef.current[targetSessionId] ?? {}).length > 0
    const anyBackfillingNow =
      Object.keys(backfillingStepsRef.current[targetSessionId] ?? {}).length > 0

    if (
      isSessionAutomationRunning(targetSessionId) ||
      anyStepsSavingNow ||
      anyHealedStepsSavingNow ||
      generatingSessionStepsRef.current[targetSessionId] ||
      anyCaseGeneratingNow ||
      anyBackfillingNow ||
      targetSavingRef.current ||
      runnableEnabled.length === 0
    ) {
      return
    }

    // Block if any enabled case has unsaved automation steps draft (Finding 1)
    const dirtyStepsCount = currentCases.filter(
      (c) =>
        c.enabled &&
        isAutomationStepsDraftDirty(stepsDraftsRef.current[c.id], getCaseAutomationSteps(c.automation_steps)),
    ).length
    if (dirtyStepsCount > 0) {
      const msg = `有 ${dirtyStepsCount} 条用例的自动化步骤尚未保存，请先保存或取消编辑后再全部自动执行`
      setSessionAutomationError(msg)
      onNotify(msg)
      return
    }

    // Block if any case has an already-failed manual save (not currently saving) (Finding 4)
    const failedManualCases = currentCases.filter(
      (c) =>
        feedbackRef.current[c.id]?.status === 'error' &&
        !savingManualRef.current[targetSessionId]?.[c.id],
    )
    if (failedManualCases.length > 0) {
      const msg = `有 ${failedManualCases.length} 条用例的执行记录保存失败，请先修正并保存后再全部自动执行（未保存文本与错误已保留）`
      setSessionAutomationError(msg)
      onNotify(msg)
      return
    }

    // Flush any unblurred unsaved manual text on any case in this session (coalesces if already saving)
    for (const c of currentCases) {
      if (hasUnsavedManualDiffForCase(c)) {
        enqueueCaseSave(c)
      }
    }

    const token = captureGeneration(targetSessionId)
    const reqId = nextReqId()
    const targetCommittedBefore = getTargetCommittedSeq()

    setCancellingAutomation(targetSessionId, false)
    preRunFlushingRunIdsRef.current.add(reqId)
    setRunningSessionToken(targetSessionId, reqId)
    setSessionAutomationError(null)
    setAutomationErrors({})
    setHealedStepsSaveErrors({})

    try {
      // Wait for ALL pending serialized saves in this session (Findings 4 & 5)
      const prefix = `${targetSessionId}::`
      const pendingOps = Object.entries(caseQueueTailRef.current)
        .filter(([key]) => key.startsWith(prefix))
        .map(([, p]) => p)
      if (pendingOps.length > 0) {
        await Promise.allSettled(pendingOps)
      }

      if (!isGenerationCurrent(token)) {
        return
      }

      const latestCases = casesRef.current
      if (stopIntentRunIdsRef.current.has(reqId)) {
        const pendingCnt = latestCases.filter(
          (c) => c.enabled && getCaseAutomationSteps(c.automation_steps).length > 0,
        ).length
        onNotify(`已停止执行：已完成 0 条，未执行 ${pendingCnt} 条`)
        return
      }

      // Re-verify no manual save failed or left unsaved text/steps after saves settled (Finding 4)
      const blockedManualCount = latestCases.filter(
        (c) =>
          feedbackRef.current[c.id]?.status === 'error' || hasUnsavedManualDiffForCase(c),
      ).length
      if (blockedManualCount > 0) {
        const msg = `有 ${blockedManualCount} 条用例的执行记录尚未保存成功，已取消全部自动执行（未保存文本与错误已保留），请先修正并保存后再试`
        setSessionAutomationError(msg)
        onNotify(msg)
        return
      }

      const blockedStepsCount = latestCases.filter(
        (c) =>
          c.enabled &&
          isAutomationStepsDraftDirty(stepsDraftsRef.current[c.id], getCaseAutomationSteps(c.automation_steps)),
      ).length
      if (blockedStepsCount > 0) {
        const msg = `有 ${blockedStepsCount} 条用例的自动化步骤尚未保存，请先保存或取消编辑后再全部自动执行`
        setSessionAutomationError(msg)
        onNotify(msg)
        return
      }

      if (stopIntentRunIdsRef.current.has(reqId)) {
        const pendingCnt = latestCases.filter(
          (c) => c.enabled && getCaseAutomationSteps(c.automation_steps).length > 0,
        ).length
        onNotify(`已停止执行：已完成 0 条，未执行 ${pendingCnt} 条`)
        return
      }

      preRunFlushingRunIdsRef.current.delete(reqId)
      const detail = await api.runSessionAutomation(targetSessionId, {
        headed,
        llmConfig: llmConfigRef.current,
      })

      // Check request generation BEFORE invoking parent update callback (Finding 2)
      if (!isGenerationCurrent(token)) {
        if (!isMountedRef.current) return
        if (isSessionActive(targetSessionId)) {
          void onReloadActiveSession?.(targetSessionId)
        }
        notifySessionAutomationOutcome(detail)
        return
      }

      onSessionAutomationCompleted(targetSessionId, detail, token, targetCommittedBefore)
      reconcileSessionFromAutomation(detail.cases)
      notifySessionAutomationOutcome(detail)
    } catch (err) {
      const msg = (err as Error).message || '全部自动执行失败'
      if (!isGenerationCurrent(token)) {
        if (!isMountedRef.current) return
        if (isSessionActive(targetSessionId)) {
          void onReloadActiveSession?.(targetSessionId)
          setSessionAutomationError(msg)
        }
        onNotify(`全部自动执行失败：${msg}`)
        return
      }
      setSessionAutomationError(msg)
      onNotify(`全部自动执行失败：${msg}`)
    } finally {
      preRunFlushingRunIdsRef.current.delete(reqId)
      stopIntentRunIdsRef.current.delete(reqId)
      clearRunningSessionToken(targetSessionId, reqId)
      if (!isSessionAutomationRunning(targetSessionId)) {
        setCancellingAutomation(targetSessionId, false)
      }
    }
  }, [
    captureGeneration,
    clearRunningSessionToken,
    enqueueCaseSave,
    getTargetCommittedSeq,
    hasUnsavedManualDiffForCase,
    isGenerationCurrent,
    isSessionActive,
    isSessionAutomationRunning,
    notifySessionAutomationOutcome,
    onNotify,
    onReloadActiveSession,
    onSessionAutomationCompleted,
    reconcileSessionFromAutomation,
    setCancellingAutomation,
    setRunningSessionToken,
  ])

  const handleCancelAutomation = useCallback(async () => {
    const targetSessionId = activeSessionIdRef.current
    if (!targetSessionId) return
    if (!isSessionAutomationRunning(targetSessionId)) return
    if (cancellingAutomationRef.current[targetSessionId]) return

    const activeRunTokens = new Set<string>([
      ...(runningSessionRef.current[targetSessionId] ?? []),
      ...Object.values(runningCaseRef.current[targetSessionId] ?? {}).flat(),
    ])
    if (activeRunTokens.size === 0) return

    // Record local stop intent separately from cancel-request-in-flight so pre-run save flush
    // always aborts locally even if a cancel POST fails or returns cancelled: false.
    for (const t of activeRunTokens) {
      stopIntentRunIdsRef.current.add(t)
    }

    const hasSameRunActive = () => {
      for (const t of runningSessionRef.current[targetSessionId] ?? []) {
        if (activeRunTokens.has(t)) return true
      }
      for (const tokens of Object.values(runningCaseRef.current[targetSessionId] ?? {})) {
        for (const t of tokens ?? []) {
          if (activeRunTokens.has(t)) return true
        }
      }
      return false
    }

    const allActiveInPreRunFlush = () => {
      let found = false
      for (const t of runningSessionRef.current[targetSessionId] ?? []) {
        if (activeRunTokens.has(t)) {
          found = true
          if (!preRunFlushingRunIdsRef.current.has(t)) return false
        }
      }
      for (const tokens of Object.values(runningCaseRef.current[targetSessionId] ?? {})) {
        for (const t of tokens ?? []) {
          if (activeRunTokens.has(t)) {
            found = true
            if (!preRunFlushingRunIdsRef.current.has(t)) return false
          }
        }
      }
      return found
    }

    setCancellingAutomation(targetSessionId, true)

    // If every active run is still flushing local saves before calling the backend,
    // local stop intent prevents execution from starting without a doomed cancel POST.
    if (allActiveInPreRunFlush()) {
      return
    }

    try {
      const resp = await api.cancelSessionAutomation(targetSessionId)
      if (!resp.cancelled && hasSameRunActive() && !allActiveInPreRunFlush()) {
        setCancellingAutomation(targetSessionId, false)
        if (isSessionActive(targetSessionId)) {
          onNotify('未能停止（可能已结束）')
        }
      }
    } catch (err) {
      if (hasSameRunActive() && !allActiveInPreRunFlush()) {
        setCancellingAutomation(targetSessionId, false)
        if (isSessionActive(targetSessionId)) {
          const msg = (err as Error).message || '停止自动化执行请求失败'
          onNotify(`停止执行失败：${msg}`)
        }
      }
    }
  }, [isSessionActive, isSessionAutomationRunning, onNotify, setCancellingAutomation])

  const handleBackfillCaseSteps = useCallback(
    async (tc: FunctionalCase) => {
      const targetSessionId = activeSessionIdRef.current
      if (!targetSessionId) return
      const caseId = tc.id
      const steps = getCaseAutomationSteps(tc.automation_steps)
      if (steps.length === 0) return

      if (
        runningSessionRef.current[targetSessionId] ||
        runningCaseRef.current[targetSessionId]?.[caseId] ||
        savingStepsRef.current[targetSessionId]?.[caseId] ||
        savingHealedStepsRef.current[targetSessionId]?.[caseId] ||
        backfillingStepsRef.current[targetSessionId]?.[caseId] ||
        generatingSessionStepsRef.current[targetSessionId] ||
        generatingCaseStepsRef.current[targetSessionId]?.[caseId] ||
        targetSavingRef.current ||
        reviewSavingRef.current
      ) {
        return
      }

      if (reviewDirtyRef.current) {
        onNotify('审核表有未保存修改，请先保存或撤销后再回填用例步骤')
        return
      }

      if (isAutomationStepsDraftDirty(stepsDraftsRef.current[caseId], steps)) {
        onNotify('自动化步骤有未保存修改，请先保存或取消编辑后再回填用例步骤')
        return
      }

      const generatedSteps = formatAutomationStepsAsManualText(steps)
      const preview =
        generatedSteps.length > 400 ? `${generatedSteps.slice(0, 400)}...` : generatedSteps
      const confirmed = window.confirm(
        `确定用当前自动化步骤回填用例「${tc.title || '未命名用例'}」的操作步骤吗？这将覆盖现有操作步骤：\n\n${preview}`,
      )
      if (!confirmed) return

      if (
        activeSessionIdRef.current !== targetSessionId ||
        runningSessionRef.current[targetSessionId] ||
        runningCaseRef.current[targetSessionId]?.[caseId] ||
        savingStepsRef.current[targetSessionId]?.[caseId] ||
        savingHealedStepsRef.current[targetSessionId]?.[caseId] ||
        backfillingStepsRef.current[targetSessionId]?.[caseId] ||
        generatingSessionStepsRef.current[targetSessionId] ||
        generatingCaseStepsRef.current[targetSessionId]?.[caseId] ||
        targetSavingRef.current ||
        reviewSavingRef.current ||
        reviewDirtyRef.current
      ) {
        return
      }

      const token = captureGeneration(targetSessionId)
      const reqId = nextReqId()
      setNestedToken(backfillingStepsRef, setBackfillingStepsMap, targetSessionId, caseId, reqId)

      try {
        await enqueueCaseOperation(targetSessionId, caseId, async () => {
          if (!isGenerationCurrent(token) || reviewSavingRef.current || reviewDirtyRef.current) {
            return
          }
          const resp = await api.patchFunctionalCase(targetSessionId, caseId, {
            steps: generatedSteps,
          })
          if (!isGenerationCurrent(token)) return
          onCasePatched(targetSessionId, resp.case, resp.stats, token)
          onNotify(`已用自动化步骤回填用例步骤（共 ${steps.length} 步）`)
        })
      } catch (err) {
        if (!isGenerationCurrent(token)) return
        const msg = (err as Error).message || '回填用例步骤失败'
        onNotify(`回填用例步骤失败：${msg}`)
      } finally {
        clearNestedToken(
          backfillingStepsRef,
          setBackfillingStepsMap,
          targetSessionId,
          caseId,
          reqId,
        )
      }
    },
    [
      captureGeneration,
      clearNestedToken,
      enqueueCaseOperation,
      isGenerationCurrent,
      onCasePatched,
      onNotify,
      setNestedToken,
    ],
  )

  // Per-case AI step generation (UNSAVED — lands in JSON editor draft for review, never auto-runs or auto-saves)
  const handleGenerateCaseSteps = useCallback(
    async (tc: FunctionalCase) => {
      const targetSessionId = activeSessionIdRef.current
      if (!targetSessionId) return
      const caseId = tc.id

      if (
        runningSessionRef.current[targetSessionId] ||
        runningCaseRef.current[targetSessionId]?.[caseId] ||
        savingStepsRef.current[targetSessionId]?.[caseId] ||
        savingHealedStepsRef.current[targetSessionId]?.[caseId] ||
        savingManualRef.current[targetSessionId]?.[caseId] ||
        backfillingStepsRef.current[targetSessionId]?.[caseId] ||
        generatingSessionStepsRef.current[targetSessionId] ||
        generatingCaseStepsRef.current[targetSessionId]?.[caseId] ||
        targetSavingRef.current
      ) {
        return
      }

      const savedSteps = getCaseAutomationSteps(tc.automation_steps)
      const existingDraft = stepsDraftsRef.current[caseId]
      const hasDirtyDraft = isAutomationStepsDraftDirty(existingDraft, savedSteps)

      if (hasDirtyDraft) {
        const confirmed = window.confirm(
          '当前自动化步骤编辑器有未保存的修改，AI 生成步骤将覆盖当前草稿内容，确定继续吗？',
        )
        if (!confirmed) return
      } else if (savedSteps.length > 0) {
        const confirmed = window.confirm(
          `当前用例已有 ${savedSteps.length} 条自动化步骤，AI 生成的新步骤将载入编辑草稿供审核（保存前不会覆盖已保存步骤），确定继续吗？`,
        )
        if (!confirmed) return
      }

      const token = captureGeneration(targetSessionId)
      const reqId = nextReqId()

      setNestedToken(
        generatingCaseStepsRef,
        setGeneratingCaseStepsMap,
        targetSessionId,
        caseId,
        reqId,
      )
      setCaseStepGenErrors((prev) => {
        if (!(caseId in prev)) return prev
        const copy = { ...prev }
        delete copy[caseId]
        return copy
      })
      setSessionStepGenError(null)

      try {
        const resp = await api.generateCaseSteps(targetSessionId, caseId, llmConfigRef.current)

        if (!isGenerationCurrent(token)) {
          return
        }

        const latestCase = casesRef.current.find((c) => c.id === caseId) ?? tc
        const latestSavedSteps = getCaseAutomationSteps(latestCase.automation_steps)
        const generatedSteps = Array.isArray(resp.automation_steps) ? resp.automation_steps : []
        const warnings = Array.isArray(resp.warnings)
          ? resp.warnings.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
          : []

        const nextMetaEntry: CaseGeneratedStepsMeta = {
          grounded: Boolean(resp.grounded),
          used_mock: Boolean(resp.used_mock),
          snapshot_elements:
            typeof resp.snapshot_elements === 'number' ? resp.snapshot_elements : 0,
          warnings,
          source: 'single',
          saved: false,
        }

        // Keep draft provenance on the draft so canceling regeneration preserves any previously saved metadata
        const nextDraft: AutomationStepsDraft = {
          jsonText: JSON.stringify(generatedSteps, null, 2),
          baseJson: JSON.stringify(latestSavedSteps, null, 2),
          serverError: null,
          fromAi: true,
          openSeq: ++draftOpenSeqRef.current,
          generatedMeta: nextMetaEntry,
        }
        const nextDrafts = { ...stepsDraftsRef.current, [caseId]: nextDraft }
        stepsDraftsRef.current = nextDrafts

        if (isMountedRef.current) {
          setStepsDrafts(nextDrafts)
        }

        const sourceInfo = getGeneratedStepsSourceInfo(nextMetaEntry)
        onNotify(
          `已为「${latestCase.title || '当前用例'}」生成 ${generatedSteps.length} 步草稿（${sourceInfo.summaryLabel}），请审核选择器与账号后保存`,
        )
      } catch (err) {
        if (!isGenerationCurrent(token)) {
          return
        }
        const formatted = formatStepGenerationError(err, hasTargetUrlRef.current)
        if (isMountedRef.current) {
          setCaseStepGenErrors((prev) => ({ ...prev, [caseId]: formatted }))
        }
        onNotify(`AI 生成步骤失败：${formatted.message}`)
      } finally {
        clearNestedToken(
          generatingCaseStepsRef,
          setGeneratingCaseStepsMap,
          targetSessionId,
          caseId,
          reqId,
        )
      }
    },
    [captureGeneration, clearNestedToken, isGenerationCurrent, onNotify, setNestedToken],
  )

  // Session-level batch AI step generation (overwrite=false, SAVES on backend, never auto-runs)
  const handleGenerateSessionSteps = useCallback(async () => {
    const targetSessionId = activeSessionIdRef.current
    if (!targetSessionId) return

    const currentCases = casesRef.current
    const enabledCases = currentCases.filter((c) => c.enabled)
    const missingStepsEnabled = enabledCases.filter(
      (c) => getCaseAutomationSteps(c.automation_steps).length === 0,
    )
    const anyCaseRunningNow = Object.keys(runningCaseRef.current[targetSessionId] ?? {}).length > 0
    const anyStepsSavingNow = Object.keys(savingStepsRef.current[targetSessionId] ?? {}).length > 0
    const anyHealedStepsSavingNow =
      Object.keys(savingHealedStepsRef.current[targetSessionId] ?? {}).length > 0
    const anyManualSavingNow =
      Object.keys(savingManualRef.current[targetSessionId] ?? {}).length > 0
    const anyCaseGeneratingNow =
      Object.keys(generatingCaseStepsRef.current[targetSessionId] ?? {}).length > 0
    const anyBackfillingNow =
      Object.keys(backfillingStepsRef.current[targetSessionId] ?? {}).length > 0

    if (
      runningSessionRef.current[targetSessionId] ||
      anyCaseRunningNow ||
      anyStepsSavingNow ||
      anyHealedStepsSavingNow ||
      anyManualSavingNow ||
      anyBackfillingNow ||
      generatingSessionStepsRef.current[targetSessionId] ||
      anyCaseGeneratingNow ||
      targetSavingRef.current ||
      missingStepsEnabled.length === 0
    ) {
      return
    }

    const dirtyStepsCount = currentCases.filter(
      (c) =>
        c.enabled &&
        isAutomationStepsDraftDirty(
          stepsDraftsRef.current[c.id],
          getCaseAutomationSteps(c.automation_steps),
        ),
    ).length
    if (dirtyStepsCount > 0) {
      const msg = `有 ${dirtyStepsCount} 条已启用用例的自动化步骤尚未保存，请先保存或取消编辑后再批量生成`
      setSessionStepGenError({ message: msg, isMissingTargetUrl: false })
      onNotify(msg)
      return
    }

    const token = captureGeneration(targetSessionId)
    const reqId = nextReqId()
    const targetCommittedBefore = getTargetCommittedSeq()
    const startedAtMs = Date.now()
    const missingStepCaseIds = new Set(missingStepsEnabled.map((c) => c.id))
    let sawStreamEvent = false

    const disableCancelOnProgress = () => {
      if (sessionStepGenActiveReqRef.current[targetSessionId] !== reqId) {
        return
      }
      const currentProgress = sessionStepGenProgressRef.current[targetSessionId]
      if (currentProgress && (currentProgress.jobId || currentProgress.cancelling)) {
        updateSessionStepGenProgress(targetSessionId, {
          ...currentProgress,
          jobId: '',
          cancelling: false,
        })
      }
    }

    const refetchSessionDetailGuarded = async (): Promise<{
      detail: FunctionalSessionDetail | null
      applied: boolean
      error: string | null
    }> => {
      let fetchedDetail: FunctionalSessionDetail | null = null
      let applyToken = token
      let applyTargetCommittedBefore = targetCommittedBefore
      let fetchError: string | null = null

      try {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (!isSessionActive(targetSessionId)) {
            return { detail: null, applied: false, error: null }
          }
          const nextToken = captureGeneration(targetSessionId)
          const nextTargetCommittedBefore = getTargetCommittedSeq()
          const fetched = await api.getFunctionalSession(targetSessionId)
          if (!isSessionActive(targetSessionId)) {
            return { detail: null, applied: false, error: null }
          }
          fetchedDetail = fetched
          applyToken = nextToken
          applyTargetCommittedBefore = nextTargetCommittedBefore
          if (isGenerationCurrent(nextToken)) {
            break
          }
        }
      } catch (fetchErr) {
        if (!isSessionActive(targetSessionId)) {
          return { detail: null, applied: false, error: null }
        }
        fetchError = (fetchErr as Error).message || '刷新最新任务详情失败'
      }

      if (!isSessionActive(targetSessionId)) {
        return { detail: null, applied: false, error: null }
      }

      const canApply = Boolean(fetchedDetail && isGenerationCurrent(applyToken))
      if (fetchedDetail && canApply) {
        onSessionStepsGenerated(
          targetSessionId,
          fetchedDetail,
          applyToken,
          applyTargetCommittedBefore,
        )
        return { detail: fetchedDetail, applied: true, error: null }
      }
      if (fetchedDetail && !canApply && !fetchError) {
        fetchError = '任务在刷新期间发生变更'
      }
      return { detail: fetchedDetail, applied: false, error: fetchError }
    }

    sessionStepGenActiveReqRef.current[targetSessionId] = reqId
    sessionStepGenStartMsRef.current[targetSessionId] = startedAtMs
    updateSessionStepGenProgress(targetSessionId, {
      jobId: '',
      total: missingStepsEnabled.length,
      completed: 0,
      generated: 0,
      skipped: 0,
      failed: 0,
      currentCaseId: null,
      currentTitle: null,
      elapsedMs: 0,
      cancelling: false,
    })

    setSessionToken(generatingSessionStepsRef, setGeneratingSessionStepsMap, targetSessionId, reqId)
    setSessionStepGenError(null)
    setSessionStepGenSummary(null)
    setCaseStepGenErrors({})

    try {
      const resp = await api.generateSessionSteps(
        targetSessionId,
        llmConfigRef.current,
        false,
        (incoming) => {
          if (sessionStepGenActiveReqRef.current[targetSessionId] !== reqId) {
            return
          }
          sawStreamEvent = true
          const prev = sessionStepGenProgressRef.current[targetSessionId]
          const startMs = sessionStepGenStartMsRef.current[targetSessionId] ?? startedAtMs
          const localElapsed = Math.max(0, Date.now() - startMs)
          const mergedElapsed = Math.max(
            incoming.elapsedMs,
            prev?.elapsedMs ?? 0,
            localElapsed,
          )
          const nextTotal = Math.max(0, incoming.total)
          updateSessionStepGenProgress(targetSessionId, {
            ...incoming,
            jobId: incoming.jobId || prev?.jobId || '',
            total: nextTotal,
            elapsedMs: mergedElapsed,
            cancelling: prev?.cancelling ?? false,
          })
        },
      )

      // Once done is received, immediately disable cancel (clear jobId/cancelling)
      // while keeping the generating lock active during any detail refetch.
      disableCancelOnProgress()

      if (!isSessionActive(targetSessionId)) {
        return
      }

      let detail: FunctionalSessionDetail | null = null
      let refetchError: string | null = null

      if (isGenerationCurrent(token) && resp.detail) {
        detail = resp.detail
        onSessionStepsGenerated(targetSessionId, detail, token, targetCommittedBefore)
      } else {
        // Either resp.detail was omitted or sessionGeneration incremented (e.g. review save / import)
        // while batch generation was in flight. Because the backend already saved generated steps,
        // refetch authoritative session detail instead of silently discarding the batch response.
        const refetch = await refetchSessionDetailGuarded()
        if (!isSessionActive(targetSessionId)) {
          return
        }
        detail = refetch.detail
        refetchError = refetch.error
      }

      if (!isSessionActive(targetSessionId)) {
        return
      }

      const referenceCases = detail ? detail.cases : casesRef.current
      const caseById = new Map<string, FunctionalCase>(referenceCases.map((c) => [c.id, c]))
      const caseTitleById = new Map<string, string>(
        referenceCases.map((c) => [c.id, c.title || c.id]),
      )

      const results = Array.isArray(resp.results) ? resp.results : []
      const nextMeta = { ...caseGeneratedMetaRef.current }
      const nextDrafts = { ...stepsDraftsRef.current }
      let draftsChanged = false
      let metaChanged = false

      let failedCount = 0
      let groundedCount = 0
      let ungroundedCount = 0
      let mockCount = 0
      const warningsList: Array<{ caseId: string; caseTitle: string; text: string }> = []
      const errorsList: Array<{ caseId: string; caseTitle: string; text: string }> = []

      for (const item of results) {
        const title = caseTitleById.get(item.case_id) || item.case_id
        if (item.error) {
          failedCount += 1
          errorsList.push({ caseId: item.case_id, caseTitle: title, text: String(item.error) })
          continue
        }
        if (item.skipped || item.cancelled) {
          continue
        }

        const itemWarnings = Array.isArray(item.warnings)
          ? item.warnings.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
          : []
        for (const w of itemWarnings) {
          warningsList.push({ caseId: item.case_id, caseTitle: title, text: w })
        }

        if (item.used_mock) {
          mockCount += 1
        }
        if (item.grounded) {
          groundedCount += 1
        } else {
          ungroundedCount += 1
        }

        const latestCase = caseById.get(item.case_id)
        const hasPersistedSteps = latestCase
          ? getCaseAutomationSteps(latestCase.automation_steps).length > 0
          : !detail
        if (latestCase && hasPersistedSteps) {
          nextMeta[item.case_id] = {
            grounded: Boolean(item.grounded),
            used_mock: Boolean(item.used_mock),
            snapshot_elements: 0,
            warnings: itemWarnings,
            source: 'batch',
            saved: true,
          }
          metaChanged = true
        }

        // Close any untouched open editor on a newly generated case so it reflects the saved steps
        const existingDraft = nextDrafts[item.case_id]
        if (
          existingDraft &&
          existingDraft.jsonText === existingDraft.baseJson &&
          !existingDraft.serverError
        ) {
          delete nextDrafts[item.case_id]
          draftsChanged = true
        }
      }

      if (metaChanged) {
        caseGeneratedMetaRef.current = nextMeta
        if (isMountedRef.current) {
          setCaseGeneratedMeta(nextMeta)
        }
      }
      if (draftsChanged) {
        stepsDraftsRef.current = nextDrafts
        if (isMountedRef.current) {
          setStepsDrafts(nextDrafts)
        }
      }

      const generatedCount =
        typeof resp.generated === 'number'
          ? resp.generated
          : results.filter((r) => !r.skipped && !r.cancelled && !r.error).length
      const skippedCount =
        typeof resp.skipped === 'number'
          ? resp.skipped
          : results.filter((r) => r.skipped).length
      const wasCancelled = Boolean(resp.cancelled)
      const cancelledSkippedCount = wasCancelled
        ? results.filter((r) => Boolean(r.cancelled)).length
        : 0

      const summary: SessionStepsGenSummary = {
        generated: generatedCount,
        skipped: skippedCount,
        failed: failedCount,
        cancelled: wasCancelled,
        cancelledSkipped: cancelledSkippedCount,
        groundedCount,
        ungroundedCount,
        mockCount,
        warnings: warningsList,
        errors: errorsList,
      }

      if (isMountedRef.current) {
        setSessionStepGenSummary(summary)
      }
      clearSessionStepGenProgress(targetSessionId, reqId)

      const refetchSuffix = refetchError
        ? `（刷新最新详情失败：${refetchError}，请刷新页面查看最新步骤）`
        : ''

      if (wasCancelled) {
        onNotify(
          `已取消批量生成：已生成并保存 ${generatedCount} 条，未开始 ${cancelledSkippedCount} 条已跳过${
            failedCount > 0 ? `，失败 ${failedCount} 条` : ''
          }${refetchSuffix}`,
        )
      } else if (generatedCount > 0) {
        onNotify(
          `批量生成步骤完成：已生成并保存 ${generatedCount} 条，跳过 ${skippedCount} 条${
            failedCount > 0 ? `，失败 ${failedCount} 条` : ''
          }（未运行，请审核选择器与账号后再运行）${refetchSuffix}`,
        )
      } else if (failedCount > 0) {
        onNotify(
          `批量生成步骤结束：未生成新步骤（跳过 ${skippedCount} 条，失败 ${failedCount} 条），请查看下方失败原因${refetchSuffix}`,
        )
      } else {
        onNotify(
          `批量生成步骤完成：未生成新步骤（跳过 ${skippedCount} 条）${refetchSuffix}`,
        )
      }
    } catch (err) {
      disableCancelOnProgress()
      if (!isSessionActive(targetSessionId)) {
        return
      }
      const formatted = formatStepGenerationError(err, hasTargetUrlRef.current)
      const isStreamFailure =
        (err instanceof ApiError && Boolean(err.streamFailure)) || sawStreamEvent

      let refreshSuffix = ''
      if (isStreamFailure) {
        const refresh = await refetchSessionDetailGuarded()
        if (!isSessionActive(targetSessionId)) {
          return
        }
        if (refresh.applied && refresh.detail) {
          const nextDrafts = { ...stepsDraftsRef.current }
          let draftsChanged = false
          let newlySavedCount = 0
          for (const c of refresh.detail.cases) {
            const hasSavedSteps = getCaseAutomationSteps(c.automation_steps).length > 0
            if (hasSavedSteps && missingStepCaseIds.has(c.id)) {
              newlySavedCount += 1
            }
            const existingDraft = nextDrafts[c.id]
            if (
              hasSavedSteps &&
              existingDraft &&
              existingDraft.jsonText === existingDraft.baseJson &&
              !existingDraft.serverError
            ) {
              delete nextDrafts[c.id]
              draftsChanged = true
            }
          }
          if (draftsChanged) {
            stepsDraftsRef.current = nextDrafts
            if (isMountedRef.current) {
              setStepsDrafts(nextDrafts)
            }
          }
          refreshSuffix =
            newlySavedCount > 0
              ? `（已自动刷新最新任务详情：已有 ${newlySavedCount} 条用例保存了生成步骤，请核对后按需重试）`
              : '（已自动刷新最新任务详情，部分步骤可能已保存，请核对当前步骤状态后按需重试）'
        } else if (refresh.error) {
          refreshSuffix = `（部分或全部步骤可能已保存，但自动刷新任务详情失败：${refresh.error}，请手动刷新页面确认后再决定是否重试）`
        } else {
          refreshSuffix = '（部分或全部步骤可能已保存，请手动刷新页面确认后再决定是否重试）'
        }
      }

      const finalError: StepGenerationError = refreshSuffix
        ? { ...formatted, message: `${formatted.message}${refreshSuffix}` }
        : formatted
      if (isMountedRef.current) {
        setSessionStepGenError(finalError)
      }
      clearSessionStepGenProgress(targetSessionId, reqId)
      onNotify(`批量生成步骤失败：${finalError.message}`)
    } finally {
      clearSessionStepGenProgress(targetSessionId, reqId)
      clearSessionToken(
        generatingSessionStepsRef,
        setGeneratingSessionStepsMap,
        targetSessionId,
        reqId,
      )
    }
  }, [
    captureGeneration,
    clearSessionStepGenProgress,
    clearSessionToken,
    getTargetCommittedSeq,
    isGenerationCurrent,
    isSessionActive,
    onNotify,
    onSessionStepsGenerated,
    setSessionToken,
    updateSessionStepGenProgress,
  ])

  const handleCancelSessionSteps = useCallback(async () => {
    const targetSessionId = activeSessionIdRef.current
    if (!targetSessionId) return
    const current = sessionStepGenProgressRef.current[targetSessionId]
    if (!current || !current.jobId || current.cancelling) {
      return
    }

    const jobId = current.jobId
    updateSessionStepGenProgress(targetSessionId, {
      ...current,
      cancelling: true,
    })

    try {
      await api.cancelSessionSteps(targetSessionId, jobId)
    } catch (err) {
      const latest = sessionStepGenProgressRef.current[targetSessionId]
      if (latest && latest.jobId === jobId) {
        updateSessionStepGenProgress(targetSessionId, {
          ...latest,
          cancelling: false,
        })
        if (isSessionActive(targetSessionId)) {
          const msg = (err as Error).message || '取消批量生成请求失败'
          onNotify(`取消批量生成失败：${msg}`)
        }
      }
    }
  }, [isSessionActive, onNotify, updateSessionStepGenProgress])
  // Persist auto-healed steps from the latest automation run via POST /save-healed-steps
  const handleSaveHealedSteps = useCallback(
    async (tc: FunctionalCase) => {
      const targetSessionId = activeSessionIdRef.current
      if (!targetSessionId) return
      const caseId = tc.id
      const healedSteps = getCaseHealedSteps(tc.automation_healed_steps)
      if (healedSteps.length === 0) return

      if (
        runningSessionRef.current[targetSessionId] ||
        runningCaseRef.current[targetSessionId]?.[caseId] ||
        savingStepsRef.current[targetSessionId]?.[caseId] ||
        savingHealedStepsRef.current[targetSessionId]?.[caseId] ||
        backfillingStepsRef.current[targetSessionId]?.[caseId] ||
        generatingSessionStepsRef.current[targetSessionId] ||
        generatingCaseStepsRef.current[targetSessionId]?.[caseId] ||
        targetSavingRef.current ||
        reviewSavingRef.current
      ) {
        return
      }

      const savedSteps = getCaseAutomationSteps(tc.automation_steps)
      if (isAutomationStepsDraftDirty(stepsDraftsRef.current[caseId], savedSteps)) {
        const msg = '自动化步骤有未保存修改，请先保存或取消编辑后再保存修复后的步骤'
        setHealedStepsSaveErrors((prev) => ({ ...prev, [caseId]: msg }))
        onNotify(msg)
        return
      }

      const token = captureGeneration(targetSessionId)
      const reqId = nextReqId()
      setNestedToken(
        savingHealedStepsRef,
        setSavingHealedStepsMap,
        targetSessionId,
        caseId,
        reqId,
      )
      setHealedStepsSaveErrors((prev) => {
        if (!(caseId in prev)) return prev
        const copy = { ...prev }
        delete copy[caseId]
        return copy
      })

      try {
        await enqueueCaseOperation(targetSessionId, caseId, async () => {
          if (!isGenerationCurrent(token) || reviewSavingRef.current) {
            return
          }

          const resp = await api.saveHealedSteps(targetSessionId, caseId)

          if (!isGenerationCurrent(token)) {
            return
          }

          onCasePatched(targetSessionId, resp.case, resp.stats, token)

          const prevConfirmed = confirmedRef.current[caseId]
          const nextConfirmed: CaseConfirmedState = {
            result: resp.case.result,
            actual: resp.case.actual,
            note: resp.case.note,
          }
          confirmedRef.current[caseId] = nextConfirmed
          if (isMountedRef.current) {
            setConfirmedMap((prev) => ({ ...prev, [caseId]: nextConfirmed }))
          }

          const existingDraft = draftsRef.current[caseId]
          if (existingDraft && prevConfirmed) {
            const syncedDraft: CaseEditableState = {
              result:
                existingDraft.result === prevConfirmed.result
                  ? nextConfirmed.result
                  : existingDraft.result,
              actual:
                existingDraft.actual === prevConfirmed.actual
                  ? nextConfirmed.actual
                  : existingDraft.actual,
              note:
                existingDraft.note === prevConfirmed.note
                  ? nextConfirmed.note
                  : existingDraft.note,
              rev: { ...existingDraft.rev },
            }
            draftsRef.current[caseId] = syncedDraft
            if (isMountedRef.current) {
              setDrafts((prev) => ({ ...prev, [caseId]: syncedDraft }))
            }
          }

          if (caseId in stepsDraftsRef.current) {
            const nextStepsDrafts = { ...stepsDraftsRef.current }
            delete nextStepsDrafts[caseId]
            stepsDraftsRef.current = nextStepsDrafts
            if (isMountedRef.current) {
              setStepsDrafts(nextStepsDrafts)
            }
          }

          if (caseGeneratedMetaRef.current[caseId]) {
            const nextMeta = { ...caseGeneratedMetaRef.current }
            delete nextMeta[caseId]
            caseGeneratedMetaRef.current = nextMeta
            if (isMountedRef.current) {
              setCaseGeneratedMeta(nextMeta)
            }
          }

          if (isMountedRef.current) {
            setHealedStepsSaveErrors((prev) => {
              if (!(caseId in prev)) return prev
              const copy = { ...prev }
              delete copy[caseId]
              return copy
            })
            setAutomationErrors((prev) => {
              if (!(caseId in prev)) return prev
              const copy = { ...prev }
              delete copy[caseId]
              return copy
            })
            setSessionAutomationError(null)
          }

          const updatedCount = getCaseAutomationSteps(resp.case.automation_steps).length
          onNotify(
            `已保存修复后的步骤（共 ${updatedCount} 步），执行证据已重置，可重新运行验证`,
          )
        })
      } catch (err) {
        if (!isGenerationCurrent(token)) {
          return
        }
        const msg =
          err instanceof ApiError && err.status === 422
            ? err.message || '当前用例暂无可保存的已自愈步骤（可能已保存或已过期）'
            : (err as Error).message || '保存修复后的步骤失败'
        if (isMountedRef.current) {
          setHealedStepsSaveErrors((prev) => ({ ...prev, [caseId]: msg }))
        }
        onNotify(`保存修复后的步骤失败：${msg}`)
      } finally {
        clearNestedToken(
          savingHealedStepsRef,
          setSavingHealedStepsMap,
          targetSessionId,
          caseId,
          reqId,
        )
      }
    },
    [
      captureGeneration,
      clearNestedToken,
      enqueueCaseOperation,
      isGenerationCurrent,
      onCasePatched,
      onNotify,
      setNestedToken,
    ],
  )

  const updateRepairModal = useCallback((next: AutomationRepairModalState | null) => {
    repairModalRef.current = next
    if (isMountedRef.current) {
      setRepairModal(next)
    }
  }, [])

  const forceCloseRepairModal = useCallback(() => {
    if (!repairModalRef.current) return
    repairPreviewSeqRef.current += 1
    updateRepairModal(null)
  }, [updateRepairModal])

  // Internal repair-preview opener (guards against duplicate preview submissions unless retrying from error)
  const openRepairPreviewInternal = useCallback(
    async (tc: FunctionalCase, allowRetryFromError: boolean) => {
      const targetSessionId = activeSessionIdRef.current
      if (!targetSessionId) return
      const caseId = tc.id
      const currentModal = repairModalRef.current
      if (currentModal) {
        const isRetryingSameErrorModal =
          allowRetryFromError &&
          currentModal.sessionId === targetSessionId &&
          currentModal.caseId === caseId &&
          currentModal.phase === 'error'
        if (!isRetryingSameErrorModal) {
          return
        }
      }

      const steps = getCaseAutomationSteps(tc.automation_steps)
      const autoStatus = getCaseAutomationStatus(tc.automation_status)

      if (
        !tc.enabled ||
        autoStatus !== '失败' ||
        steps.length === 0 ||
        isSessionAutomationRunning(targetSessionId) ||
        savingStepsRef.current[targetSessionId]?.[caseId] ||
        savingHealedStepsRef.current[targetSessionId]?.[caseId] ||
        backfillingStepsRef.current[targetSessionId]?.[caseId] ||
        generatingSessionStepsRef.current[targetSessionId] ||
        generatingCaseStepsRef.current[targetSessionId]?.[caseId] ||
        targetSavingRef.current ||
        reviewSavingRef.current
      ) {
        return
      }

      if (isAutomationStepsDraftDirty(stepsDraftsRef.current[caseId], steps)) {
        const msg = '自动化步骤有未保存修改，请先保存或取消编辑后再使用 AI 修复并重跑'
        setAutomationErrors((prev) => ({ ...prev, [caseId]: msg }))
        onNotify(msg)
        return
      }

      const isManualSavingNow = Boolean(savingManualRef.current[targetSessionId]?.[caseId])
      if (feedbackRef.current[caseId]?.status === 'error' && !isManualSavingNow) {
        const msg = '当前用例执行记录保存失败，请先修正并保存后再使用 AI 修复并重跑'
        setAutomationErrors((prev) => ({ ...prev, [caseId]: msg }))
        onNotify(msg)
        return
      }

      const token = captureGeneration(targetSessionId)
      const seq = ++repairPreviewSeqRef.current
      const caseTitle = tc.title || '未命名用例'
      const originalStepsSnapshot = JSON.stringify(steps)

      updateRepairModal({
        sessionId: targetSessionId,
        caseId,
        caseTitle,
        originalStepsSnapshot,
        phase: 'loading',
        preview: null,
        error: null,
        applyError: null,
        stepsApplied: false,
      })

      try {
        const resp = await api.repairCaseStepsPreview(
          targetSessionId,
          caseId,
          llmConfigRef.current,
        )

        if (!isGenerationCurrent(token)) {
          if (
            repairPreviewSeqRef.current === seq &&
            repairModalRef.current?.sessionId === targetSessionId &&
            repairModalRef.current?.caseId === caseId
          ) {
            updateRepairModal(null)
          }
          return
        }
        if (
          repairPreviewSeqRef.current !== seq ||
          repairModalRef.current?.caseId !== caseId
        ) {
          return
        }

        const normalizedPreview: AutomationRepairPreview = {
          case_id: resp.case_id || caseId,
          repaired_steps: Array.isArray(resp.repaired_steps) ? resp.repaired_steps : [],
          changes: Array.isArray(resp.changes) ? resp.changes : [],
          diagnosis: typeof resp.diagnosis === 'string' ? resp.diagnosis : '',
          used_llm: Boolean(resp.used_llm),
        }

        updateRepairModal({
          sessionId: targetSessionId,
          caseId,
          caseTitle,
          originalStepsSnapshot,
          phase: 'ready',
          preview: normalizedPreview,
          error: null,
          applyError: null,
          stepsApplied: false,
        })
      } catch (err) {
        if (!isGenerationCurrent(token)) {
          if (
            repairPreviewSeqRef.current === seq &&
            repairModalRef.current?.sessionId === targetSessionId &&
            repairModalRef.current?.caseId === caseId
          ) {
            updateRepairModal(null)
          }
          return
        }
        if (
          repairPreviewSeqRef.current !== seq ||
          repairModalRef.current?.caseId !== caseId
        ) {
          return
        }
        const msg = (err as Error).message || '生成 AI 修复方案失败'
        updateRepairModal({
          sessionId: targetSessionId,
          caseId,
          caseTitle,
          originalStepsSnapshot,
          phase: 'error',
          preview: null,
          error: msg,
          applyError: null,
          stepsApplied: false,
        })
        onNotify(`AI 修复分析失败：${msg}`)
      }
    },
    [captureGeneration, isGenerationCurrent, isSessionAutomationRunning, onNotify, updateRepairModal],
  )

  // Open repair-preview modal for a failed case (preview persists nothing)
  const handleOpenRepairPreview = useCallback(
    async (tc: FunctionalCase) => {
      await openRepairPreviewInternal(tc, false)
    },
    [openRepairPreviewInternal],
  )

  const handleRetryRepairPreview = useCallback(async () => {
    const current = repairModalRef.current
    if (!current || current.phase !== 'error') return
    if (reviewSavingRef.current) {
      onNotify('审核表正在保存，请等待保存完成后再重试分析')
      return
    }
    const targetCase = casesRef.current.find((c) => c.id === current.caseId)
    if (!targetCase) {
      updateRepairModal(null)
      return
    }
    await openRepairPreviewInternal(targetCase, true)
  }, [onNotify, openRepairPreviewInternal, updateRepairModal])

  const handleCloseRepairModal = useCallback(() => {
    const current = repairModalRef.current
    if (!current) return
    if (current.phase === 'applying' || current.phase === 'rerunning') {
      return
    }
    repairPreviewSeqRef.current += 1
    updateRepairModal(null)
  }, [updateRepairModal])

  // Confirm modal: PATCH automation_steps=repaired_steps, then run automation respecting headed toggle
  const handleConfirmRepairAndRerun = useCallback(async () => {
    const modal = repairModalRef.current
    if (!modal || modal.phase !== 'ready' || !modal.preview) return
    if (!modal.stepsApplied && modal.preview.changes.length === 0) return

    const targetSessionId = activeSessionIdRef.current
    if (!targetSessionId || targetSessionId !== modal.sessionId) return
    const caseId = modal.caseId
    const latestCase = casesRef.current.find((c) => c.id === caseId)
    if (!latestCase || !latestCase.enabled) {
      const msg = !latestCase ? '未找到当前用例，无法应用修复' : '用例已停用，启用后才可修复并重跑'
      updateRepairModal({ ...modal, applyError: msg })
      onNotify(msg)
      return
    }

    if (reviewSavingRef.current) {
      const msg = '审核表正在保存，请等待保存完成后再应用修复并重跑'
      updateRepairModal({ ...modal, applyError: msg })
      onNotify(msg)
      return
    }

    if (
      isSessionAutomationRunning(targetSessionId) ||
      savingStepsRef.current[targetSessionId]?.[caseId] ||
      savingHealedStepsRef.current[targetSessionId]?.[caseId] ||
      backfillingStepsRef.current[targetSessionId]?.[caseId] ||
      generatingSessionStepsRef.current[targetSessionId] ||
      generatingCaseStepsRef.current[targetSessionId]?.[caseId] ||
      targetSavingRef.current
    ) {
      return
    }

    const currentSteps = getCaseAutomationSteps(latestCase.automation_steps)
    if (isAutomationStepsDraftDirty(stepsDraftsRef.current[caseId], currentSteps)) {
      const msg = '自动化步骤有未保存修改，请先保存或取消编辑后再应用修复'
      updateRepairModal({ ...modal, applyError: msg })
      onNotify(msg)
      return
    }

    // Verify persisted steps still match the snapshot captured when preview opened
    if (!modal.stepsApplied && JSON.stringify(currentSteps) !== modal.originalStepsSnapshot) {
      const msg =
        '该用例的自动化步骤在预览期间已发生变化，已取消应用过期的修复方案，请重新发起 AI 修复预览'
      repairPreviewSeqRef.current += 1
      updateRepairModal(null)
      onNotify(msg)
      return
    }

    const isManualSavingNow = Boolean(savingManualRef.current[targetSessionId]?.[caseId])
    if (feedbackRef.current[caseId]?.status === 'error' && !isManualSavingNow) {
      const msg = '执行记录保存失败，请先修正并保存后再应用修复并重跑'
      updateRepairModal({ ...modal, applyError: msg })
      onNotify(msg)
      return
    }

    if (hasUnsavedManualDiffForCase(latestCase)) {
      enqueueCaseSave(latestCase)
    }

    const token = captureGeneration(targetSessionId)
    const repairedSteps = modal.preview.repaired_steps
    if (!modal.stepsApplied && repairedSteps.length === 0) {
      const msg = '修复方案缺少可应用的步骤，请关闭弹窗后手动调整步骤'
      updateRepairModal({ ...modal, applyError: msg })
      onNotify(msg)
      return
    }
    let stepsApplied = modal.stepsApplied
    let appliedStepsSnapshot = modal.originalStepsSnapshot

    // Step 1: PATCH automation_steps = repaired_steps (skip if already applied on a prior rerun retry)
    if (!stepsApplied) {
      const patchReqId = nextReqId()
      let staleStepsAborted = false
      setNestedToken(savingStepsRef, setSavingStepsMap, targetSessionId, caseId, patchReqId)
      updateRepairModal({
        ...modal,
        phase: 'applying',
        applyError: null,
      })

      try {
        await enqueueCaseOperation(targetSessionId, caseId, async () => {
          if (!isGenerationCurrent(token)) {
            return
          }

          if (reviewSavingRef.current) {
            throw new Error('审核表正在保存，已取消应用修复，请等待保存完成后再试')
          }

          const refreshedCase = casesRef.current.find((c) => c.id === caseId)
          if (!refreshedCase || !refreshedCase.enabled) {
            throw new Error(
              !refreshedCase ? '未找到当前用例，无法应用修复' : '用例已停用，启用后才可修复并重跑',
            )
          }

          const refreshedSteps = getCaseAutomationSteps(refreshedCase.automation_steps)
          if (JSON.stringify(refreshedSteps) !== modal.originalStepsSnapshot) {
            staleStepsAborted = true
            return
          }

          if (
            feedbackRef.current[caseId]?.status === 'error' ||
            hasUnsavedManualDiffForCase(refreshedCase)
          ) {
            throw new Error('执行记录尚未保存成功，已取消应用修复，请先修正并保存后再试')
          }

          const patchResp = await api.patchFunctionalCase(targetSessionId, caseId, {
            automation_steps: repairedSteps,
          })

          if (!isGenerationCurrent(token)) {
            return
          }

          onCasePatched(targetSessionId, patchResp.case, patchResp.stats, token)
          appliedStepsSnapshot = JSON.stringify(
            getCaseAutomationSteps(patchResp.case.automation_steps),
          )

          const prevConfirmed = confirmedRef.current[caseId]
          const nextConfirmed: CaseConfirmedState = {
            result: patchResp.case.result,
            actual: patchResp.case.actual,
            note: patchResp.case.note,
          }
          confirmedRef.current[caseId] = nextConfirmed
          if (isMountedRef.current) {
            setConfirmedMap((prev) => ({ ...prev, [caseId]: nextConfirmed }))
          }

          const existingDraft = draftsRef.current[caseId]
          if (existingDraft && prevConfirmed) {
            const syncedDraft: CaseEditableState = {
              result:
                existingDraft.result === prevConfirmed.result
                  ? nextConfirmed.result
                  : existingDraft.result,
              actual:
                existingDraft.actual === prevConfirmed.actual
                  ? nextConfirmed.actual
                  : existingDraft.actual,
              note:
                existingDraft.note === prevConfirmed.note
                  ? nextConfirmed.note
                  : existingDraft.note,
              rev: { ...existingDraft.rev },
            }
            draftsRef.current[caseId] = syncedDraft
            if (isMountedRef.current) {
              setDrafts((prev) => ({ ...prev, [caseId]: syncedDraft }))
            }
          }

          if (caseId in stepsDraftsRef.current) {
            const nextStepsDrafts = { ...stepsDraftsRef.current }
            delete nextStepsDrafts[caseId]
            stepsDraftsRef.current = nextStepsDrafts
            if (isMountedRef.current) {
              setStepsDrafts(nextStepsDrafts)
            }
          }

          if (caseGeneratedMetaRef.current[caseId]) {
            const nextMeta = { ...caseGeneratedMetaRef.current }
            delete nextMeta[caseId]
            caseGeneratedMetaRef.current = nextMeta
            if (isMountedRef.current) {
              setCaseGeneratedMeta(nextMeta)
            }
          }

          if (isMountedRef.current) {
            setAutomationErrors((prev) => {
              if (!(caseId in prev)) return prev
              const copy = { ...prev }
              delete copy[caseId]
              return copy
            })
            setHealedStepsSaveErrors((prev) => {
              if (!(caseId in prev)) return prev
              const copy = { ...prev }
              delete copy[caseId]
              return copy
            })
            setSessionAutomationError(null)
          }

          stepsApplied = true
        })

        if (staleStepsAborted) {
          if (isGenerationCurrent(token)) {
            const msg =
              '该用例的自动化步骤在预览期间已发生变化，已取消应用过期的修复方案，请重新发起 AI 修复预览'
            repairPreviewSeqRef.current += 1
            updateRepairModal(null)
            onNotify(msg)
          }
          return
        }
      } catch (err) {
        if (!isGenerationCurrent(token)) {
          if (
            repairModalRef.current?.sessionId === targetSessionId &&
            repairModalRef.current?.caseId === caseId
          ) {
            repairPreviewSeqRef.current += 1
            updateRepairModal(null)
          }
          return
        }
        const msg = (err as Error).message || '应用修复步骤失败'
        updateRepairModal({
          ...modal,
          phase: 'ready',
          stepsApplied: false,
          applyError: `应用修复步骤失败：${msg}`,
        })
        onNotify(`应用修复步骤失败：${msg}`)
        return
      } finally {
        clearNestedToken(savingStepsRef, setSavingStepsMap, targetSessionId, caseId, patchReqId)
        const currentModal = repairModalRef.current
        if (
          currentModal &&
          currentModal.sessionId === targetSessionId &&
          currentModal.caseId === caseId &&
          currentModal.phase === 'applying'
        ) {
          if (!isGenerationCurrent(token)) {
            repairPreviewSeqRef.current += 1
            updateRepairModal(null)
          } else if (!stepsApplied) {
            updateRepairModal({
              ...currentModal,
              phase: 'ready',
            })
          }
        }
      }
    }

    if (!isGenerationCurrent(token)) {
      if (
        repairModalRef.current?.sessionId === targetSessionId &&
        repairModalRef.current?.caseId === caseId
      ) {
        repairPreviewSeqRef.current += 1
        updateRepairModal(null)
      }
      return
    }

    // Step 2: Run automation for that case (respecting headed toggle + llm_config)
    const runReqId = nextReqId()
    setCancellingAutomation(targetSessionId, false)
    preRunFlushingRunIdsRef.current.add(runReqId)
    setNestedToken(runningCaseRef, setRunningCaseMap, targetSessionId, caseId, runReqId)
    if (isMountedRef.current) {
      setAutomationErrors((prev) => {
        if (!(caseId in prev)) return prev
        const copy = { ...prev }
        delete copy[caseId]
        return copy
      })
      setHealedStepsSaveErrors((prev) => {
        if (!(caseId in prev)) return prev
        const copy = { ...prev }
        delete copy[caseId]
        return copy
      })
      setSessionAutomationError(null)
    }
    updateRepairModal({
      ...modal,
      originalStepsSnapshot: appliedStepsSnapshot,
      phase: 'rerunning',
      stepsApplied: true,
      applyError: null,
    })

    try {
      const caseKey = `${targetSessionId}::${caseId}`
      const pendingOp = caseQueueTailRef.current[caseKey]
      if (pendingOp) {
        await pendingOp.catch(() => {})
      }

      if (!isGenerationCurrent(token)) {
        return
      }

      if (stopIntentRunIdsRef.current.has(runReqId)) {
        updateRepairModal(null)
        onNotify('已停止执行，该用例结果未保存')
        return
      }

      if (reviewSavingRef.current) {
        throw new Error('审核表正在保存，请等待保存完成后再重跑自动化')
      }

      preRunFlushingRunIdsRef.current.delete(runReqId)
      const runResp = await api.runCaseAutomation(targetSessionId, caseId, {
        headed: headedModeRef.current,
        llmConfig: llmConfigRef.current,
      })

      if (!isGenerationCurrent(token)) {
        if (!isMountedRef.current) return
        if (isSessionActive(targetSessionId)) {
          void onReloadActiveSession?.(targetSessionId)
        }
        notifyRepairRerunOutcome(runResp)
        return
      }

      onCasePatched(targetSessionId, runResp.case, runResp.stats, token)
      reconcileCaseFromAutomation(runResp.case)
      if (isMountedRef.current) {
        setAutomationErrors((prev) => {
          if (!(caseId in prev)) return prev
          const copy = { ...prev }
          delete copy[caseId]
          return copy
        })
        setHealedStepsSaveErrors((prev) => {
          if (!(caseId in prev)) return prev
          const copy = { ...prev }
          delete copy[caseId]
          return copy
        })
        setSessionAutomationError(null)
      }
      updateRepairModal(null)
      notifyRepairRerunOutcome(runResp)
    } catch (err) {
      const msg = (err as Error).message || '重新运行自动化失败'
      if (!isGenerationCurrent(token)) {
        if (
          repairModalRef.current?.sessionId === targetSessionId &&
          repairModalRef.current?.caseId === caseId
        ) {
          repairPreviewSeqRef.current += 1
          updateRepairModal(null)
        }
        if (!isMountedRef.current) return
        if (isSessionActive(targetSessionId)) {
          void onReloadActiveSession?.(targetSessionId)
        }
        onNotify(`修复步骤已保存，但重新运行自动化失败：${msg}`)
        return
      }
      if (isMountedRef.current) {
        setAutomationErrors((prev) => ({ ...prev, [caseId]: msg }))
      }
      updateRepairModal({
        ...modal,
        originalStepsSnapshot: appliedStepsSnapshot,
        phase: 'ready',
        stepsApplied: true,
        applyError: `修复步骤已保存，但重新运行自动化失败：${msg}`,
      })
      onNotify(`修复步骤已保存，但重新运行自动化失败：${msg}`)
    } finally {
      preRunFlushingRunIdsRef.current.delete(runReqId)
      stopIntentRunIdsRef.current.delete(runReqId)
      clearNestedToken(runningCaseRef, setRunningCaseMap, targetSessionId, caseId, runReqId)
      if (!isSessionAutomationRunning(targetSessionId)) {
        setCancellingAutomation(targetSessionId, false)
      }
      const currentModal = repairModalRef.current
      if (
        currentModal &&
        currentModal.sessionId === targetSessionId &&
        currentModal.caseId === caseId &&
        currentModal.phase === 'rerunning'
      ) {
        if (!isGenerationCurrent(token)) {
          repairPreviewSeqRef.current += 1
          updateRepairModal(null)
        } else {
          updateRepairModal({
            ...currentModal,
            phase: 'ready',
            stepsApplied: true,
          })
        }
      }
    }
  }, [
    captureGeneration,
    clearNestedToken,
    enqueueCaseOperation,
    enqueueCaseSave,
    hasUnsavedManualDiffForCase,
    isGenerationCurrent,
    isSessionActive,
    isSessionAutomationRunning,
    notifyRepairRerunOutcome,
    onCasePatched,
    onNotify,
    onReloadActiveSession,
    reconcileCaseFromAutomation,
    setCancellingAutomation,
    setNestedToken,
    updateRepairModal,
  ])

  const clearHealedStepsSaveError = useCallback((caseId: string) => {
    setHealedStepsSaveErrors((prev) => {
      if (!(caseId in prev)) return prev
      const copy = { ...prev }
      delete copy[caseId]
      return copy
    })
  }, [])

  const clearSessionAutomationError = useCallback(() => {
    setSessionAutomationError(null)
  }, [])

  const clearCaseStepGenError = useCallback((caseId: string) => {
    setCaseStepGenErrors((prev) => {
      if (!(caseId in prev)) return prev
      const copy = { ...prev }
      delete copy[caseId]
      return copy
    })
  }, [])

  const clearSessionStepGenError = useCallback(() => {
    setSessionStepGenError(null)
  }, [])

  const clearSessionStepGenSummary = useCallback(() => {
    setSessionStepGenSummary(null)
  }, [])

  const hasActiveBackfill = useCallback((): boolean => {
    const sid = activeSessionIdRef.current
    if (!sid) return false
    const byCase = backfillingStepsRef.current[sid]
    if (!byCase) return false
    return Object.values(byCase).some((tokens) => tokens && tokens.length > 0)
  }, [])

  // Derived active-session boolean maps for UI
  const sessionAutomationRunning = Boolean(
    activeSessionId && (runningSessionMap[activeSessionId]?.length ?? 0) > 0,
  )
  const sessionAutomationCancelling = Boolean(
    activeSessionId && cancellingAutomationMap[activeSessionId],
  )
  const runningAutomationSessionIds = useMemo(() => {
    const res: Record<string, boolean> = {}
    for (const sid of Object.keys(runningSessionMap)) {
      if ((runningSessionMap[sid]?.length ?? 0) > 0) {
        res[sid] = true
      }
    }
    for (const sid of Object.keys(runningCaseMap)) {
      const byCase = runningCaseMap[sid]
      if (byCase && Object.values(byCase).some((tokens) => tokens && tokens.length > 0)) {
        res[sid] = true
      }
    }
    return Object.keys(res).length > 0 ? res : EMPTY_BOOL_MAP
  }, [runningSessionMap, runningCaseMap])
  const runningCaseAutomationIds = useMemo(
    () => (activeSessionId ? toBoolRecord(runningCaseMap[activeSessionId]) : EMPTY_BOOL_MAP),
    [activeSessionId, runningCaseMap],
  )
  const savingManualCaseIds = useMemo(
    () => (activeSessionId ? toBoolRecord(savingManualMap[activeSessionId]) : EMPTY_BOOL_MAP),
    [activeSessionId, savingManualMap],
  )
  const savingStepsCaseIds = useMemo(
    () => (activeSessionId ? toBoolRecord(savingStepsMap[activeSessionId]) : EMPTY_BOOL_MAP),
    [activeSessionId, savingStepsMap],
  )
  const savingHealedStepsCaseIds = useMemo(
    () =>
      activeSessionId ? toBoolRecord(savingHealedStepsMap[activeSessionId]) : EMPTY_BOOL_MAP,
    [activeSessionId, savingHealedStepsMap],
  )
  const sessionStepsGenerating = Boolean(
    activeSessionId && (generatingSessionStepsMap[activeSessionId]?.length ?? 0) > 0,
  )
  const sessionStepGenProgress = activeSessionId
    ? (sessionStepGenProgressMap[activeSessionId] ?? null)
    : null
  const generatingCaseStepsIds = useMemo(
    () =>
      activeSessionId ? toBoolRecord(generatingCaseStepsMap[activeSessionId]) : EMPTY_BOOL_MAP,
    [activeSessionId, generatingCaseStepsMap],
  )
  const backfillingStepsCaseIds = useMemo(
    () => (activeSessionId ? toBoolRecord(backfillingStepsMap[activeSessionId]) : EMPTY_BOOL_MAP),
    [activeSessionId, backfillingStepsMap],
  )

  const executionDirty = useMemo(() => {
    for (const tc of cases) {
      if (isAutomationStepsDraftDirty(stepsDrafts[tc.id], getCaseAutomationSteps(tc.automation_steps))) {
        return true
      }
      const conf = confirmedMap[tc.id] ?? {
        result: tc.result,
        actual: tc.actual,
        note: tc.note,
      }
      const draft = drafts[tc.id]
      if (
        draft &&
        (draft.result !== conf.result || draft.actual !== conf.actual || draft.note !== conf.note)
      ) {
        return true
      }
      if (feedback[tc.id]?.status === 'error') {
        return true
      }
    }
    return false
  }, [cases, confirmedMap, drafts, feedback, stepsDrafts])

  return {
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
    runningAutomationSessionIds,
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
    executionDirty,
    hasDirtyExecutionDrafts,
    hasActiveBackfill,
    isSessionAutomationRunning,
    resetActiveSessionExecutionState,
    forceCloseRepairModal,
    handleSetHeadedMode,
    enqueueCaseSave,
    handleResultClick,
    handleFieldChange,
    handleFieldBlur,
    handleStartEditSteps,
    handleChangeStepsDraft,
    handleCancelEditSteps,
    handleSaveAutomationSteps,
    handleSaveHealedSteps,
    handleBackfillCaseSteps,
    handleRunCaseAutomation,
    handleRunSessionAutomation,
    handleCancelAutomation,
    handleGenerateCaseSteps,
    handleGenerateSessionSteps,
    handleCancelSessionSteps,
    handleOpenRepairPreview,
    handleRetryRepairPreview,
    handleConfirmRepairAndRerun,
    handleCloseRepairModal,
    clearHealedStepsSaveError,
    clearSessionAutomationError,
    clearCaseStepGenError,
    clearSessionStepGenError,
    clearSessionStepGenSummary,
  }
}
