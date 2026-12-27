import type {
  LLMConfig,
  LLMErrorKind,
  LLMTestConnectionResult,
  NodeExecutionState,
  WorkflowRun,
} from '../types'

export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-flash'

export const RETIRED_DEEPSEEK_MODELS = ['deepseek-chat', 'deepseek-reasoner'] as const

export type RetiredDeepSeekModel = (typeof RETIRED_DEEPSEEK_MODELS)[number]

const RETIRED_DEEPSEEK_MODEL_SET = new Set<string>(RETIRED_DEEPSEEK_MODELS)

const RETIRED_MODEL_MENTION_RE =
  /\bdeepseek-(?:chat|reasoner)\b|(?:retired|deprecated|discontinued|sunset|已下线|已退役|已停用|已弃用|下线模型)/i

export const LLM_FAILURE_KINDS = [
  'auth',
  'balance',
  'not_found',
  'rate_limit',
  'server',
  'timeout',
  'network',
  'invalid_json',
  'invalid_structure',
  'credential_echo',
] as const

export type LLMFailureKind = (typeof LLM_FAILURE_KINDS)[number]

const LLM_FAILURE_KIND_SET = new Set<string>(LLM_FAILURE_KINDS)

const LLM_KIND_TAG_RE =
  /(?:^|执行异常[:：]\s*)\[(auth|balance|not_found|rate_limit|server|timeout|network|invalid_json|invalid_structure|credential_echo)\](?=\s|$)/i

const ERROR_KIND_LABELS: Record<string, string> = {
  auth: '鉴权失败',
  balance: '余额不足',
  not_found: '地址或模型不存在',
  rate_limit: '触发限流',
  server: '模型服务异常',
  timeout: '请求超时',
  network: '网络连接异常',
  invalid_json: '返回非有效 JSON',
  invalid_structure: '返回结构不符合预期',
  credential_echo: '响应触发安全拦截',
  mock: 'Mock 模式',
  ok: '连接正常',
}

export function isLLMFailureKind(kind: unknown): kind is LLMFailureKind {
  return typeof kind === 'string' && LLM_FAILURE_KIND_SET.has(kind.trim().toLowerCase())
}

export function extractLLMErrorKind(
  text: string | null | undefined,
  logs?: string[],
): LLMFailureKind | null {
  if (typeof text === 'string' && text.trim()) {
    const match = text.trim().match(LLM_KIND_TAG_RE)
    if (match?.[1]) {
      return match[1].toLowerCase() as LLMFailureKind
    }
  }
  if (Array.isArray(logs)) {
    for (const line of logs) {
      if (typeof line !== 'string') continue
      const match = line.trim().match(LLM_KIND_TAG_RE)
      if (match?.[1]) {
        return match[1].toLowerCase() as LLMFailureKind
      }
    }
  }
  return null
}

export function redactSensitiveText(
  text: string,
  extraSecrets?: Array<string | null | undefined>,
): string {
  if (!text) return ''
  let sanitized = text
  if (Array.isArray(extraSecrets)) {
    for (const raw of extraSecrets) {
      const secret = typeof raw === 'string' ? raw.trim() : ''
      if (secret && secret.length >= 4) {
        sanitized = sanitized.split(secret).join('[REDACTED]')
      }
    }
  }
  // Redact Authorization / Bearer / x-api-key headers
  sanitized = sanitized.replace(/\bBearer\s+[A-Za-z0-9._\-/+~=]{6,}/gi, 'Bearer [REDACTED]')
  sanitized = sanitized.replace(
    /\b(Authorization|x-api-key)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
    '$1: [REDACTED]',
  )
  // Redact OpenAI/DeepSeek/Anthropic-style sk-... keys
  sanitized = sanitized.replace(/\bsk-[A-Za-z0-9_-]{6,}/gi, '[REDACTED]')
  // Redact key=value or "api_key": "value" credential pairs
  sanitized = sanitized.replace(
    /(["']?(?:api[_-]?key|apikey|access[_-]?token|secret[_-]?key|client[_-]?secret|password|token)["']?\s*[:=]\s*)(?:"[^"\n]{4,}"|'[^'\n]{4,}'|[^\s"',;}\]]{4,})/gi,
    '$1[REDACTED]',
  )
  return sanitized
}

export function diagnoseHttpStatusZh(status: number): string {
  if (status === 400 || status === 422) {
    return `请求参数异常（HTTP ${status}），请检查输入配置后重试`
  }
  if (status === 401 || status === 403) {
    return `鉴权失败（HTTP ${status}），请检查凭据或访问权限`
  }
  if (status === 404) {
    return '请求接口不存在（HTTP 404），请确认后端服务版本与路由配置'
  }
  if (status === 408 || status === 504) {
    return `后端服务响应超时（HTTP ${status}），请检查网络或稍后重试`
  }
  if (status === 429) {
    return '请求过于频繁（HTTP 429），请稍后重试'
  }
  if (status === 502 || status === 503) {
    return `后端服务暂不可用（HTTP ${status}），请检查后端进程或代理配置`
  }
  if (status >= 500) {
    return `后端服务内部异常（HTTP ${status}），请检查后端日志或稍后重试`
  }
  if (status > 0) {
    return `服务请求失败（HTTP ${status}），请检查服务状态后重试`
  }
  return '无法连接本地后端服务，请确认后端已启动且网络连接正常'
}

export function diagnoseTransportErrorZh(
  err: unknown,
  options?: {
    context?: 'test_connection' | 'request'
    secrets?: Array<string | null | undefined>
  },
): string {
  const isTestConn = options?.context === 'test_connection'
  const status =
    err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
      ? (err as { status: number }).status
      : null
  const errName =
    err && typeof err === 'object' && 'name' in err && typeof (err as { name?: unknown }).name === 'string'
      ? (err as { name: string }).name
      : ''

  let message: string
  if (status !== null) {
    if (status === 0) {
      message = isTestConn
        ? '无法连接本地后端服务，请确认后端已启动且网络畅通后重试'
        : '无法连接本地后端服务，请检查后端是否已启动或网络连接是否正常'
    } else if (isTestConn && status === 404) {
      message = '后端未提供连接测试接口（HTTP 404），请确认后端服务已更新至最新版本'
    } else if (isTestConn && (status === 400 || status === 422)) {
      message = `模型配置参数校验失败（HTTP ${status}），请核对 Base URL 与模型名称`
    } else if (isTestConn && (status === 408 || status === 504)) {
      message = `连接测试请求超时（HTTP ${status}），请检查网络或稍后重试`
    } else if (isTestConn && status >= 500) {
      message = `后端处理连接测试时发生服务异常（HTTP ${status}），请检查后端日志或稍后重试`
    } else {
      message = diagnoseHttpStatusZh(status)
    }
  } else if (errName === 'TimeoutError') {
    message = isTestConn
      ? '连接测试请求超时，请检查本地后端服务与网络状态后重试'
      : '请求超时，请检查本地后端服务与网络状态后重试'
  } else if (errName === 'AbortError') {
    message = isTestConn
      ? '连接测试请求已取消，请重新发起测试'
      : '请求已取消，请稍后重试'
  } else {
    message = isTestConn
      ? '无法连接本地后端服务或请求被中断，请确认后端已启动并检查网络连接'
      : '无法连接本地后端服务或请求被中断，请检查后端服务与网络连接'
  }

  return redactSensitiveText(message, options?.secrets)
}

export function formatLLMErrorKind(kind: LLMErrorKind | null | undefined): string | null {
  if (!kind) return null
  const normalized = String(kind).trim().toLowerCase()
  if (!normalized) return null
  return ERROR_KIND_LABELS[normalized] ?? normalized
}

export function isRetiredDeepSeekModel(model: string | null | undefined): boolean {
  if (typeof model !== 'string') return false
  return RETIRED_DEEPSEEK_MODEL_SET.has(model.trim().toLowerCase())
}

export function isDeepSeekBaseUrl(baseUrl: string | null | undefined): boolean {
  if (typeof baseUrl !== 'string') return false
  const trimmed = baseUrl.trim()
  if (!trimmed) return false
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
    const hostname = new URL(withScheme).hostname.toLowerCase()
    return hostname === 'deepseek.com' || hostname.endsWith('.deepseek.com')
  } catch {
    return /(?:^|\/\/|\.)deepseek\.com(?:[:/]|$)/i.test(trimmed)
  }
}

export function isDeepSeekConfig(config: Pick<LLMConfig, 'provider' | 'base_url'>): boolean {
  const baseUrl = typeof config.base_url === 'string' ? config.base_url.trim() : ''
  if (baseUrl) {
    return isDeepSeekBaseUrl(baseUrl)
  }
  const provider = typeof config.provider === 'string' ? config.provider.trim().toLowerCase() : ''
  return provider === '' || provider === 'deepseek'
}

export interface MigratedLLMConfigResult {
  config: LLMConfig
  migratedFrom: string | null
}

/**
 * DeepSeek retired deepseek-chat / deepseek-reasoner on 2026-07-24.
 * Auto-maps legacy DeepSeek configs to deepseek-flash while preserving all other fields.
 */
export function migrateDeprecatedDeepSeekConfig(config: LLMConfig): MigratedLLMConfigResult {
  const normalized: LLMConfig = { ...config }
  const rawModel = typeof config.model === 'string' ? config.model.trim() : ''
  if (isDeepSeekConfig(config) && isRetiredDeepSeekModel(rawModel)) {
    return {
      config: {
        ...normalized,
        model: DEFAULT_DEEPSEEK_MODEL,
      },
      migratedFrom: rawModel,
    }
  }
  return {
    config: normalized,
    migratedFrom: null,
  }
}

export function shouldSuggestDeepSeekFlashForTestResult(
  result: LLMTestConnectionResult | null | undefined,
  currentModel?: string | null,
  config?: Pick<LLMConfig, 'provider' | 'base_url'>,
): boolean {
  if (!result || result.ok) return false
  if (config && !isDeepSeekConfig(config)) return false
  const kind = typeof result.kind === 'string' ? result.kind.trim().toLowerCase() : ''
  const isNotFound =
    kind === 'not_found' ||
    result.status === 404 ||
    extractLLMErrorKind(result.message_zh) === 'not_found'
  if (!isNotFound) return false

  if (isRetiredDeepSeekModel(result.model) || isRetiredDeepSeekModel(currentModel)) {
    return true
  }
  const msg = typeof result.message_zh === 'string' ? result.message_zh : ''
  return RETIRED_MODEL_MENTION_RE.test(msg)
}

export function isCaseMockGenerated(item: unknown): boolean {
  if (!item || typeof item !== 'object') return false
  const rec = item as Record<string, unknown>
  if (rec.is_mock === true || rec.used_mock === true || rec.mock === true) {
    return true
  }
  const mode = typeof rec.mode === 'string' ? rec.mode.trim().toLowerCase() : ''
  const source = typeof rec.source === 'string' ? rec.source.trim().toLowerCase() : ''
  const genMode =
    typeof rec.generation_mode === 'string' ? rec.generation_mode.trim().toLowerCase() : ''
  return mode === 'mock' || source === 'mock' || genMode === 'mock'
}

export function isOutputMockGenerated(output: unknown): boolean {
  if (!output || typeof output !== 'object') return false
  const out = output as Record<string, unknown>
  if (
    out.used_mock === true ||
    out.is_mock === true ||
    out.mock === true ||
    out.force_mock_llm === true ||
    out.mock_mode === true
  ) {
    return true
  }
  const mode = typeof out.mode === 'string' ? out.mode.trim().toLowerCase() : ''
  const genMode =
    typeof out.generation_mode === 'string' ? out.generation_mode.trim().toLowerCase() : ''
  const source = typeof out.source === 'string' ? out.source.trim().toLowerCase() : ''
  if (mode === 'mock' || genMode === 'mock' || source === 'mock') {
    return true
  }
  if (Array.isArray(out.test_cases) && out.test_cases.some(isCaseMockGenerated)) {
    return true
  }
  return false
}

export function isNodeMockGenerated(state: NodeExecutionState | null | undefined): boolean {
  if (!state) return false
  return isOutputMockGenerated(state.output)
}

export function isRunMockGenerated(run: WorkflowRun | null | undefined): boolean {
  if (!run) return false
  if (run.force_mock_llm === true || run.used_mock === true) {
    return true
  }
  const nodeStates = Object.values(run.node_states ?? {})
  if (nodeStates.some((s) => isNodeMockGenerated(s))) {
    return true
  }
  const contextValues = Object.values(run.context ?? {})
  if (contextValues.some((out) => isOutputMockGenerated(out))) {
    return true
  }
  return false
}

export interface FailedAiGenInfo {
  nodeId: string
  label: string
  diagnosis: string
  llmErrorKind: LLMFailureKind | null
  canMockFallback: boolean
  durationMs: number | null
  logs: string[]
}

/**
 * Extract failed AI case generation nodes and their diagnosis text.
 * Falls back to matching upstream_issues in ai_bug_triage if needed.
 * Marks `canMockFallback` true ONLY for recognized LLM diagnosis kinds.
 */
export function extractFailedAiGenNodes(run: WorkflowRun | null | undefined): FailedAiGenInfo[] {
  if (!run?.node_states) return []
  const states = Object.values(run.node_states)

  // Collect fallback errors from ai_bug_triage upstream_issues by node id
  const triageErrorById = new Map<string, string>()
  for (const st of states) {
    if (st.node_type !== 'ai_bug_triage' || !st.output || typeof st.output !== 'object') continue
    const issues = (st.output as Record<string, unknown>).upstream_issues
    if (!Array.isArray(issues)) continue
    for (const raw of issues) {
      if (!raw || typeof raw !== 'object') continue
      const issue = raw as Record<string, unknown>
      const id = typeof issue.id === 'string' ? issue.id : ''
      const err = typeof issue.error === 'string' ? issue.error.trim() : ''
      if (id && err && !triageErrorById.has(id)) {
        triageErrorById.set(id, err)
      }
    }
  }

  const failed: FailedAiGenInfo[] = []
  for (const st of states) {
    if (st.node_type === 'ai_case_generator' && st.status === 'failed') {
      const fallbackError = triageErrorById.get(st.node_id)
      const errorText =
        (typeof st.error === 'string' && st.error.trim()) ||
        fallbackError ||
        'AI 用例生成失败（未返回详细诊断信息）'
      const logs = Array.isArray(st.logs) ? st.logs : []
      const llmErrorKind =
        extractLLMErrorKind(st.error, logs) ?? extractLLMErrorKind(fallbackError)
      failed.push({
        nodeId: st.node_id,
        label: st.label || st.node_id,
        diagnosis: redactSensitiveText(errorText),
        llmErrorKind,
        canMockFallback: llmErrorKind !== null,
        durationMs: typeof st.duration_ms === 'number' ? st.duration_ms : null,
        logs,
      })
    }
  }

  return failed
}
