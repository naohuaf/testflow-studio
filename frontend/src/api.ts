import type {
  ApiExecutorCredentialStatus,
  AutomationRepairPreview,
  CancelAutomationResponse,
  CancelStepGenResponse,
  CaseImportResponse,
  DefectDraft,
  DeleteFunctionalSessionResponse,
  FunctionalCase,
  FunctionalCaseDeleteResponse,
  FunctionalCaseDraft,
  FunctionalCasePatchResponse,
  FunctionalDefectDraft,
  FunctionalSessionDetail,
  FunctionalSessionPatch,
  FunctionalSessionSummary,
  FunctionalStats,
  FunctionalTargetInfo,
  GenerateStepsBatchResult,
  GeneratedSteps,
  LLMConfig,
  LLMTestConnectionResult,
  PluginMeta,
  RunReport,
  StepGenProgress,
  StepGenStreamEvent,
  WorkflowDefinition,
  WorkflowRun,
} from './types'
import {
  diagnoseHttpStatusZh,
  extractLLMErrorKind,
  isLLMFailureKind,
  redactSensitiveText,
} from './utils/llmDiagnosis'

export class ApiError extends Error {
  status: number
  kind?: string | null
  streamFailure?: boolean

  constructor(
    status: number,
    message: string,
    kind?: string | null,
    options?: { streamFailure?: boolean },
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.kind = kind ?? null
    this.streamFailure = options?.streamFailure ?? false
  }
}

const RAW_HTML_OR_TRACE_RE =
  /(?:<!doctype\s+html|<html\b|Traceback \(most recent call last\)|^(?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)$)/i
const MAX_ERROR_MESSAGE_LEN = 500

async function parseErrorResponse(resp: Response): Promise<{ message: string; kind: string | null }> {
  const fallback = diagnoseHttpStatusZh(resp.status)
  const text = await resp.text().catch(() => '')
  if (!text.trim()) {
    return { message: fallback, kind: null }
  }
  try {
    const parsed = JSON.parse(text) as { detail?: unknown; message?: unknown; kind?: unknown }
    let extracted = ''
    if (typeof parsed.detail === 'string') {
      extracted = parsed.detail.trim()
    } else if (Array.isArray(parsed.detail)) {
      const msgs = parsed.detail
        .map((item) => {
          if (typeof item === 'string') return item.trim()
          if (item && typeof item === 'object' && 'msg' in item) {
            return String((item as { msg?: unknown }).msg ?? '').trim()
          }
          return ''
        })
        .filter(Boolean)
      if (msgs.length > 0) extracted = msgs.join('；')
    } else if (typeof parsed.message === 'string') {
      extracted = parsed.message.trim()
    }

    const structuredKind = isLLMFailureKind(parsed.kind) ? parsed.kind.trim().toLowerCase() : null
    if (extracted && !RAW_HTML_OR_TRACE_RE.test(extracted)) {
      const sanitized = redactSensitiveText(extracted).slice(0, MAX_ERROR_MESSAGE_LEN)
      const kind = structuredKind ?? extractLLMErrorKind(sanitized)
      return { message: sanitized, kind }
    }
    return { message: fallback, kind: structuredKind }
  } catch {
    // Never surface raw unrecognized response bodies (HTML, proxy echoes, stack traces)
    return { message: fallback, kind: null }
  }
}

async function safeFetch(url: string, options?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, options)
  } catch (err) {
    if (
      options?.signal?.aborted ||
      (err instanceof DOMException && err.name === 'AbortError')
    ) {
      throw err
    }
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      throw new ApiError(0, '连接后端服务超时，请检查网络或稍后重试')
    }
    throw new ApiError(0, '无法连接本地后端服务，请检查后端是否已启动或网络连接是否正常')
  }
}

async function parseJsonResponse<T>(resp: Response): Promise<T> {
  try {
    return (await resp.json()) as T
  } catch {
    throw new ApiError(resp.status, '后端返回数据格式异常（非有效 JSON），请检查服务或代理配置')
  }
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const resp = await safeFetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options?.headers || {}) },
    ...options,
  })
  if (!resp.ok) {
    const { message, kind } = await parseErrorResponse(resp)
    throw new ApiError(resp.status, message, kind)
  }
  return parseJsonResponse<T>(resp)
}

export async function downloadFile(url: string, fallbackFilename: string): Promise<void> {
  const resp = await safeFetch(url)
  if (!resp.ok) {
    const { message, kind } = await parseErrorResponse(resp)
    throw new ApiError(resp.status, message, kind)
  }
  const blob = await resp.blob()
  const disposition = resp.headers.get('Content-Disposition') || ''
  const match = disposition.match(/filename\*?=(?:UTF-8''|")?([^";\n]+)"?/i)
  const filename = match?.[1] ? decodeURIComponent(match[1].replace(/"/g, '')) : fallbackFilename

  const objectUrl = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = objectUrl
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
}

export const api = {
  listPlugins: () => request<PluginMeta[]>('/api/plugins'),
  listWorkflows: () => request<WorkflowDefinition[]>('/api/workflows'),
  saveWorkflow: (wf: WorkflowDefinition) =>
    request<WorkflowDefinition>(`/api/workflows/${wf.id}`, {
      method: 'PUT',
      body: JSON.stringify(wf),
    }),
  testLLMConnection: (llmConfig: LLMConfig) =>
    request<LLMTestConnectionResult>('/api/llm/test-connection', {
      method: 'POST',
      body: JSON.stringify({ llm_config: llmConfig }),
    }),
  runWorkflow: (
    workflowId: string,
    llmConfig: LLMConfig,
    options?: { forceMockLlm?: boolean },
  ) =>
    request<WorkflowRun>(`/api/workflows/${workflowId}/run`, {
      method: 'POST',
      body: JSON.stringify({
        llm_config: llmConfig,
        ...(options?.forceMockLlm ? { force_mock_llm: true } : {}),
      }),
    }),
  listRuns: (workflowId?: string) => {
    const query = workflowId ? `?workflow_id=${encodeURIComponent(workflowId)}` : ''
    return request<WorkflowRun[]>(`/api/runs${query}`)
  },
  getRun: (runId: string) => request<WorkflowRun>(`/api/runs/${runId}`),
  getRunReport: (runId: string) => request<RunReport>(`/api/runs/${runId}/report`),
  getDefectDrafts: (runId: string) => request<DefectDraft[]>(`/api/runs/${runId}/defect-drafts`),
  resumeRun: (runId: string, payload: { approved: boolean; edited_data?: unknown; comment?: string }) =>
    request<WorkflowRun>(`/api/runs/${runId}/resume`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  saveApiExecutorCredential: (baseUrl: string, password: string) =>
    request<ApiExecutorCredentialStatus>('/api/api-executor/credential', {
      method: 'POST',
      body: JSON.stringify({ base_url: baseUrl, password }),
    }),
  getApiExecutorCredentialStatus: (baseUrl: string, options?: { signal?: AbortSignal }) =>
    request<ApiExecutorCredentialStatus>(
      `/api/api-executor/credential/status?base_url=${encodeURIComponent(baseUrl)}`,
      options?.signal ? { signal: options.signal } : undefined,
    ),
  deleteApiExecutorCredential: (baseUrl: string) =>
    request<ApiExecutorCredentialStatus>(
      `/api/api-executor/credential?base_url=${encodeURIComponent(baseUrl)}`,
      {
        method: 'DELETE',
      },
    ),
  importCases: async (file: File): Promise<CaseImportResponse> => {
    const formData = new FormData()
    formData.append('file', file)
    const resp = await safeFetch('/api/cases/import', {
      method: 'POST',
      body: formData,
    })
    if (!resp.ok) {
      const { message, kind } = await parseErrorResponse(resp)
      throw new ApiError(resp.status, message, kind)
    }
    return parseJsonResponse<CaseImportResponse>(resp)
  },

  // === Functional Testing Mainline (Round 2 / 2.5 Frozen Contract) ===
  createFunctionalSession: (
    payload: {
      title: string
      requirement_text: string
      llm_config: LLMConfig
    } & Partial<FunctionalTargetInfo>,
  ) =>
    request<FunctionalSessionDetail>('/api/functional/sessions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateFunctionalSession: (sessionId: string, patch: FunctionalSessionPatch) =>
    request<FunctionalSessionDetail>(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    ),

  listFunctionalSessions: () => request<FunctionalSessionSummary[]>('/api/functional/sessions'),

  getFunctionalSession: (sessionId: string) =>
    request<FunctionalSessionDetail>(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}`,
    ),

  deleteFunctionalSession: (sessionId: string) =>
    request<DeleteFunctionalSessionResponse>(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: 'DELETE',
      },
    ),

  replaceFunctionalCases: (sessionId: string, cases: FunctionalCaseDraft[]) =>
    request<FunctionalSessionDetail>(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}/cases`,
      {
        method: 'PUT',
        body: JSON.stringify({ cases }),
      },
    ),

  addFunctionalCase: (sessionId: string, payload: Partial<FunctionalCaseDraft>) =>
    request<FunctionalCase>(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}/cases`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  patchFunctionalCase: (
    sessionId: string,
    caseId: string,
    payload: Partial<
      Pick<
        FunctionalCase,
        | 'module'
        | 'test_point'
        | 'title'
        | 'priority'
        | 'case_type'
        | 'precondition'
        | 'test_data'
        | 'steps'
        | 'expected'
        | 'actual'
        | 'result'
        | 'note'
        | 'enabled'
        | 'sort_order'
        | 'automation_steps'
      >
    >,
  ) =>
    request<FunctionalCasePatchResponse>(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}/cases/${encodeURIComponent(caseId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    ),

  runCaseAutomation: (
    sessionId: string,
    caseId: string,
    options?: { headed?: boolean; llmConfig?: LLMConfig },
  ) =>
    request<FunctionalCasePatchResponse>(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}/cases/${encodeURIComponent(caseId)}/run-automation`,
      {
        method: 'POST',
        body: JSON.stringify({
          headed: Boolean(options?.headed),
          ...(options?.llmConfig ? { llm_config: options.llmConfig } : {}),
        }),
      },
    ),

  runSessionAutomation: (
    sessionId: string,
    options?: { headed?: boolean; llmConfig?: LLMConfig },
  ) =>
    request<FunctionalSessionDetail>(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}/run-automation`,
      {
        method: 'POST',
        body: JSON.stringify({
          headed: Boolean(options?.headed),
          ...(options?.llmConfig ? { llm_config: options.llmConfig } : {}),
        }),
      },
    ),

  cancelSessionAutomation: (sessionId: string) =>
    request<CancelAutomationResponse>(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}/run-automation/cancel`,
      {
        method: 'POST',
      },
    ),

  saveHealedSteps: (sessionId: string, caseId: string) =>
    request<FunctionalCasePatchResponse>(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}/cases/${encodeURIComponent(caseId)}/save-healed-steps`,
      {
        method: 'POST',
      },
    ),

  repairCaseStepsPreview: (sessionId: string, caseId: string, llmConfig: LLMConfig) =>
    request<AutomationRepairPreview>(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}/cases/${encodeURIComponent(caseId)}/repair-preview`,
      {
        method: 'POST',
        body: JSON.stringify({ llm_config: llmConfig }),
      },
    ),

  generateCaseSteps: (sessionId: string, caseId: string, llmConfig: LLMConfig) =>
    request<GeneratedSteps>(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}/cases/${encodeURIComponent(caseId)}/generate-steps`,
      {
        method: 'POST',
        body: JSON.stringify({ llm_config: llmConfig }),
      },
    ),

  generateSessionSteps: async (
    sessionId: string,
    llmConfig: LLMConfig,
    overwrite = false,
    onProgress?: (progress: StepGenProgress) => void,
  ): Promise<GenerateStepsBatchResult> => {
    const resp = await safeFetch(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}/generate-steps`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/x-ndjson, application/json',
        },
        body: JSON.stringify({ llm_config: llmConfig, overwrite, stream: true }),
      },
    )
    if (!resp.ok) {
      const { message, kind } = await parseErrorResponse(resp)
      throw new ApiError(resp.status, message, kind)
    }

    const contentType = (resp.headers.get('Content-Type') || '').toLowerCase()
    if (contentType.includes('application/json') && !contentType.includes('ndjson')) {
      try {
        return await parseJsonResponse<GenerateStepsBatchResult>(resp)
      } catch (err) {
        if (err instanceof ApiError) {
          throw new ApiError(err.status, err.message, err.kind, { streamFailure: true })
        }
        throw err
      }
    }

    if (!resp.body) {
      throw new ApiError(resp.status || 500, '后端响应不支持流式读取，请检查服务或代理配置', null, {
        streamFailure: true,
      })
    }

    const reader = resp.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let currentJobId = ''
    let currentTotal = 0
    let doneBatch: GenerateStepsBatchResult | null = null
    let streamFinished = false

    const processLine = (rawLine: string) => {
      const line = rawLine.trim()
      if (!line) return

      let parsed: StepGenStreamEvent
      try {
        parsed = JSON.parse(line) as StepGenStreamEvent
      } catch {
        throw new ApiError(
          resp.status || 500,
          '批量生成进度流数据格式异常（非有效 JSON），请检查服务或代理配置',
          null,
          { streamFailure: true },
        )
      }

      if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
        return
      }

      if (parsed.type === 'started') {
        currentJobId = typeof parsed.job_id === 'string' ? parsed.job_id : currentJobId
        currentTotal = typeof parsed.total === 'number' && Number.isFinite(parsed.total) ? parsed.total : 0
        onProgress?.({
          jobId: currentJobId,
          total: currentTotal,
          completed: 0,
          generated: 0,
          skipped: 0,
          failed: 0,
          currentCaseId: null,
          currentTitle: null,
          elapsedMs: 0,
          cancelling: false,
        })
        return
      }

      if (parsed.type === 'progress') {
        if (typeof parsed.job_id === 'string' && parsed.job_id) {
          currentJobId = parsed.job_id
        }
        if (typeof parsed.total === 'number' && Number.isFinite(parsed.total)) {
          currentTotal = parsed.total
        }
        onProgress?.({
          jobId: currentJobId,
          total: currentTotal,
          completed:
            typeof parsed.completed === 'number' && Number.isFinite(parsed.completed)
              ? parsed.completed
              : 0,
          generated:
            typeof parsed.generated === 'number' && Number.isFinite(parsed.generated)
              ? parsed.generated
              : 0,
          skipped:
            typeof parsed.skipped === 'number' && Number.isFinite(parsed.skipped)
              ? parsed.skipped
              : 0,
          failed:
            typeof parsed.failed === 'number' && Number.isFinite(parsed.failed)
              ? parsed.failed
              : 0,
          currentCaseId:
            typeof parsed.current_case_id === 'string' && parsed.current_case_id.trim()
              ? parsed.current_case_id
              : null,
          currentTitle:
            typeof parsed.current_title === 'string' && parsed.current_title.trim()
              ? parsed.current_title
              : null,
          elapsedMs:
            typeof parsed.elapsed_ms === 'number' && Number.isFinite(parsed.elapsed_ms)
              ? Math.max(0, parsed.elapsed_ms)
              : 0,
          cancelling: false,
        })
        return
      }

      if (parsed.type === 'done') {
        if (
          !parsed.batch ||
          typeof parsed.batch !== 'object' ||
          Array.isArray(parsed.batch) ||
          !Array.isArray(parsed.batch.results)
        ) {
          throw new ApiError(resp.status || 500, '批量生成完成事件缺少结果数据', null, {
            streamFailure: true,
          })
        }
        const cancelled = Boolean(parsed.cancelled ?? parsed.batch.cancelled)
        doneBatch = {
          ...parsed.batch,
          cancelled,
        }
        return
      }

      if (parsed.type === 'error') {
        const rawMsg =
          typeof parsed.detail === 'string'
            ? parsed.detail.trim()
            : typeof parsed.message === 'string'
              ? parsed.message.trim()
              : ''
        const sanitized =
          rawMsg && !RAW_HTML_OR_TRACE_RE.test(rawMsg)
            ? redactSensitiveText(rawMsg).slice(0, MAX_ERROR_MESSAGE_LEN)
            : '批量生成步骤过程中服务端发生错误'
        const structuredKind = isLLMFailureKind(parsed.kind)
          ? parsed.kind.trim().toLowerCase()
          : extractLLMErrorKind(sanitized)
        throw new ApiError(resp.status || 500, sanitized, structuredKind, {
          streamFailure: true,
        })
      }
    }

    try {
      while (true) {
        let chunk: ReadableStreamReadResult<Uint8Array>
        try {
          chunk = await reader.read()
        } catch (err) {
          if (doneBatch) return doneBatch
          if (err instanceof ApiError) throw err
          if (err instanceof DOMException && err.name === 'AbortError') throw err
          throw new ApiError(0, '批量生成进度流连接中断，请检查网络或后端服务状态', null, {
            streamFailure: true,
          })
        }

        if (chunk.value) {
          buffer += decoder.decode(chunk.value, { stream: !chunk.done })
          let newlineIdx = buffer.indexOf('\n')
          while (newlineIdx !== -1) {
            const line = buffer.slice(0, newlineIdx)
            buffer = buffer.slice(newlineIdx + 1)
            processLine(line)
            if (doneBatch) {
              return doneBatch
            }
            newlineIdx = buffer.indexOf('\n')
          }
        }

        if (chunk.done) {
          streamFinished = true
          buffer += decoder.decode()
          if (buffer.trim()) {
            processLine(buffer)
            if (doneBatch) {
              return doneBatch
            }
          }
          break
        }
      }
    } finally {
      if (!streamFinished) {
        void reader
          .cancel()
          .catch(() => {})
          .finally(() => {
            try {
              reader.releaseLock()
            } catch {
              // ignore lock release errors
            }
          })
      } else {
        try {
          reader.releaseLock()
        } catch {
          // ignore lock release errors
        }
      }
    }

    if (!doneBatch) {
      throw new ApiError(resp.status || 500, '批量生成进度流意外结束，未收到完成结果', null, {
        streamFailure: true,
      })
    }

    return doneBatch
  },

  cancelSessionSteps: (sessionId: string, jobId: string) =>
    request<CancelStepGenResponse>(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}/generate-steps/cancel`,
      {
        method: 'POST',
        body: JSON.stringify({ job_id: jobId }),
      },
    ),

  deleteFunctionalCase: (sessionId: string, caseId: string) =>
    request<FunctionalCaseDeleteResponse>(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}/cases/${encodeURIComponent(caseId)}`,
      {
        method: 'DELETE',
      },
    ),

  getFunctionalStats: (sessionId: string) =>
    request<FunctionalStats>(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}/stats`,
    ),

  getFunctionalDefectDrafts: (sessionId: string) =>
    request<FunctionalDefectDraft[]>(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}/defect-drafts`,
    ),

  exportFunctionalCasesUrl: (sessionId: string) =>
    `/api/functional/sessions/${encodeURIComponent(sessionId)}/export/cases.xlsx`,

  importFunctionalCases: async (
    sessionId: string,
    file: File,
  ): Promise<FunctionalSessionDetail> => {
    const formData = new FormData()
    formData.append('file', file)
    const resp = await safeFetch(
      `/api/functional/sessions/${encodeURIComponent(sessionId)}/import`,
      {
        method: 'POST',
        body: formData,
      },
    )
    if (!resp.ok) {
      const { message, kind } = await parseErrorResponse(resp)
      throw new ApiError(resp.status, message, kind)
    }
    return parseJsonResponse<FunctionalSessionDetail>(resp)
  },
}
