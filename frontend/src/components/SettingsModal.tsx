import { useRef, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  Info,
  KeyRound,
  Loader2,
  PlugZap,
  ShieldAlert,
  X,
} from 'lucide-react'
import { api } from '../api'
import type { LLMConfig, LLMTestConnectionResult } from '../types'
import {
  DEFAULT_DEEPSEEK_MODEL,
  diagnoseTransportErrorZh,
  formatLLMErrorKind,
  migrateDeprecatedDeepSeekConfig,
  redactSensitiveText,
  shouldSuggestDeepSeekFlashForTestResult,
} from '../utils/llmDiagnosis'

interface SettingsModalProps {
  config: LLMConfig
  onSave: (cfg: LLMConfig) => void
  onClose: () => void
}

export function SettingsModal({ config, onSave, onClose }: SettingsModalProps) {
  const [initialMigration] = useState(() => migrateDeprecatedDeepSeekConfig(config))
  const [form, setForm] = useState<LLMConfig>(() => initialMigration.config)
  const [migratedFrom, setMigratedFrom] = useState<string | null>(
    () => initialMigration.migratedFrom,
  )
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<LLMTestConnectionResult | null>(null)
  const [testRequestError, setTestRequestError] = useState<string | null>(null)
  const testSeqRef = useRef(0)

  const updateForm = (patch: Partial<LLMConfig>) => {
    // Invalidate any in-flight test result when the user changes inputs
    testSeqRef.current += 1
    setTesting(false)
    setTestResult(null)
    setTestRequestError(null)
    if (patch.model !== undefined) {
      setMigratedFrom(null)
    }
    setForm((prev) => ({ ...prev, ...patch }))
  }

  const handleTestConnection = async () => {
    const seq = ++testSeqRef.current
    setTesting(true)
    setTestResult(null)
    setTestRequestError(null)
    try {
      const res = await api.testLLMConnection(form)
      if (testSeqRef.current !== seq) return
      setTestResult(res)
    } catch (err) {
      if (testSeqRef.current !== seq) return
      setTestRequestError(
        diagnoseTransportErrorZh(err, {
          context: 'test_connection',
          secrets: [form.api_key],
        }),
      )
    } finally {
      if (testSeqRef.current === seq) {
        setTesting(false)
      }
    }
  }

  const kindLabel = testResult ? formatLLMErrorKind(testResult.kind) : null
  const isMockTestResult = Boolean(testResult?.ok && testResult.kind === 'mock')
  const safeTestMessage = testResult?.message_zh
    ? redactSensitiveText(testResult.message_zh, [form.api_key])
    : ''
  const safeTestModel = redactSensitiveText(testResult?.model || form.model || '', [form.api_key])
  const safeBackendMigratedFrom = testResult?.model_migrated_from?.trim()
    ? redactSensitiveText(testResult.model_migrated_from.trim(), [form.api_key])
    : ''
  // Backend message_zh already carries the migration notice; only show the badge.
  const backendMigrationNotice = safeBackendMigratedFrom
    ? `${safeBackendMigratedFrom} → ${safeTestModel || DEFAULT_DEEPSEEK_MODEL}`
    : ''
  const suggestDeepSeekFlash = shouldSuggestDeepSeekFlashForTestResult(testResult, form.model, form)

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm">
      <div className="flex max-h-[calc(100vh-2rem)] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl">
        <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-5 py-4">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-indigo-400" />
            <h2 className="text-sm font-semibold text-slate-100">DeepSeek 模型配置</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭模型配置弹窗"
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5 text-xs">
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-950/25 px-3 py-2 text-[11px] leading-relaxed text-amber-200">
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
            <span>
              本地运行；请勿输入公司/客户敏感材料，云端模型会收到你填写的内容；可使用 Mock 模式
            </span>
          </div>

          <div>
            <label htmlFor="settings-base-url" className="mb-1 block text-slate-400">
              API Base URL（OpenAI 兼容）
            </label>
            <input
              id="settings-base-url"
              value={form.base_url}
              onChange={(e) => updateForm({ base_url: e.target.value })}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="settings-model" className="mb-1 block text-slate-400">
              模型名称
            </label>
            <input
              id="settings-model"
              value={form.model}
              onChange={(e) => updateForm({ model: e.target.value })}
              placeholder="deepseek-flash / deepseek-v4-pro"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
            <p className="mt-1.5 text-[11px] leading-relaxed text-slate-400">
              当前推荐 <code className="font-mono">deepseek-flash</code>（别名{' '}
              <code className="font-mono">deepseek-v4-flash</code>）或{' '}
              <code className="font-mono">deepseek-v4-pro</code>。
            </p>
            {migratedFrom && (
              <div
                role="status"
                className="mt-2 flex items-start gap-2 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-2 text-[11px] leading-relaxed text-sky-200"
              >
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-300" />
                <span>
                  已自动迁移旧模型：DeepSeek 已于 2026-07-24 下线{' '}
                  <code className="font-mono">{migratedFrom}</code>，已自动切换为{' '}
                  <code className="font-mono">{DEFAULT_DEEPSEEK_MODEL}</code>
                  （也可选用 <code className="font-mono">deepseek-v4-pro</code>）。点击「保存配置」生效。
                </span>
              </div>
            )}
          </div>

          <div>
            <label htmlFor="settings-api-key" className="mb-1 block text-slate-400">
              DeepSeek API Key（仅存本地浏览器内存，不写入后端数据库）
            </label>
            <input
              id="settings-api-key"
              type="password"
              value={form.api_key}
              onChange={(e) => updateForm({ api_key: e.target.value })}
              placeholder="sk-...（留空可能使用服务端环境变量密钥或返回鉴权错误）"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
            <p className="mt-1.5 text-[11px] leading-relaxed text-slate-400">
              留空时可能使用服务端环境变量密钥并发送外部请求，或返回鉴权错误；仅显式勾选下方本地 Mock 开关才保证本地运行、不发送外部请求。
            </p>
          </div>

          <label className="flex items-start gap-2 text-slate-300">
            <input
              type="checkbox"
              checked={form.mock_mode}
              onChange={(e) => updateForm({ mock_mode: e.target.checked })}
              className="mt-0.5 h-4 w-4 shrink-0 rounded accent-indigo-500"
            />
            <span className="leading-relaxed">
              启用本地 Mock 演示模式（仅勾选此项保证本地运行、不发送外部请求、不消耗 Token）
            </span>
          </label>

          {/* Connection Test Status / Result */}
          {testing && (
            <div
              role="status"
              aria-live="polite"
              className="flex items-center gap-2 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-2.5 text-[11px] text-sky-200"
            >
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-300" />
              <span>正在测试模型连接，请稍候...</span>
            </div>
          )}

          {!testing && testResult && testResult.ok && (
            <div
              role="status"
              aria-live="polite"
              className={`rounded-lg border px-3 py-2.5 text-[11px] ${
                isMockTestResult
                  ? 'border-amber-500/40 bg-amber-950/30 text-amber-200'
                  : 'border-emerald-500/40 bg-emerald-950/30 text-emerald-200'
              }`}
            >
              <div className="flex flex-wrap items-center gap-1.5 font-semibold">
                <CheckCircle2
                  className={`h-3.5 w-3.5 shrink-0 ${
                    isMockTestResult ? 'text-amber-400' : 'text-emerald-400'
                  }`}
                />
                <span>{isMockTestResult ? 'Mock 演示模式就绪' : '连接成功'}</span>
                {safeTestModel && (
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                      isMockTestResult
                        ? 'border-amber-500/40 bg-amber-500/15 text-amber-200'
                        : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
                    }`}
                  >
                    {safeTestModel}
                  </span>
                )}
                {typeof testResult.latency_ms === 'number' && (
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                      isMockTestResult
                        ? 'border-amber-500/40 bg-amber-500/15 text-amber-200'
                        : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
                    }`}
                  >
                    {Math.round(testResult.latency_ms)} ms
                  </span>
                )}
                {isMockTestResult && (
                  <span className="rounded border border-amber-500/50 bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200">
                    Mock
                  </span>
                )}
              </div>
              {safeTestMessage && (
                <div className="mt-1.5 whitespace-pre-wrap break-words leading-relaxed opacity-95">
                  {safeTestMessage}
                </div>
              )}
              {backendMigrationNotice && (
                <div className="mt-2 flex items-start gap-1.5 rounded-md border border-sky-500/40 bg-sky-500/15 px-2.5 py-2 text-[11px] leading-relaxed text-sky-200">
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-300" />
                  <div className="min-w-0 flex-1 space-y-1">
                    {safeBackendMigratedFrom && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold">模型迁移提示</span>
                        <span className="rounded border border-sky-500/40 bg-sky-500/20 px-1.5 py-0.5 font-mono text-[10px]">
                          {safeBackendMigratedFrom} → {safeTestModel || DEFAULT_DEEPSEEK_MODEL}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {!testing && testResult && !testResult.ok && (
            <div
              role="alert"
              className="rounded-lg border border-rose-500/45 bg-rose-950/35 px-3 py-2.5 text-[11px] text-rose-200"
            >
              <div className="flex flex-wrap items-center gap-1.5 font-semibold text-rose-100">
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                <span>连接测试失败</span>
                {kindLabel && (
                  <span className="rounded border border-rose-500/45 bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-medium text-rose-200">
                    {kindLabel}
                  </span>
                )}
                {typeof testResult.status === 'number' && (
                  <span className="rounded border border-rose-500/45 bg-rose-500/20 px-1.5 py-0.5 font-mono text-[10px] text-rose-200">
                    HTTP {testResult.status}
                  </span>
                )}
                {typeof testResult.latency_ms === 'number' && (
                  <span className="rounded border border-rose-500/35 bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] text-rose-300">
                    {Math.round(testResult.latency_ms)} ms
                  </span>
                )}
              </div>
              <div className="mt-1.5 whitespace-pre-wrap break-words leading-relaxed text-rose-200">
                {safeTestMessage || '模型连接失败，请核对 Base URL、模型名称与 API Key'}
              </div>
              {backendMigrationNotice && (
                <div className="mt-2 flex items-start gap-1.5 rounded-md border border-sky-500/40 bg-sky-500/15 px-2.5 py-2 text-[11px] leading-relaxed text-sky-200">
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-300" />
                  <div className="min-w-0 flex-1 space-y-1">
                    {safeBackendMigratedFrom && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold">模型迁移提示</span>
                        <span className="rounded border border-sky-500/40 bg-sky-500/20 px-1.5 py-0.5 font-mono text-[10px]">
                          {safeBackendMigratedFrom} → {safeTestModel || DEFAULT_DEEPSEEK_MODEL}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              )}
              {suggestDeepSeekFlash && (
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-950/30 px-2.5 py-2 text-[11px] leading-relaxed text-amber-200">
                  <span>
                    检测到已下线模型（DeepSeek 已于 2026-07-24 下线{' '}
                    <code className="font-mono">deepseek-chat</code> /{' '}
                    <code className="font-mono">deepseek-reasoner</code>），建议改用{' '}
                    <code className="font-mono">{DEFAULT_DEEPSEEK_MODEL}</code>（或{' '}
                    <code className="font-mono">deepseek-v4-pro</code>）。
                  </span>
                  {form.model.trim().toLowerCase() !== DEFAULT_DEEPSEEK_MODEL && (
                    <button
                      type="button"
                      onClick={() => updateForm({ model: DEFAULT_DEEPSEEK_MODEL })}
                      className="shrink-0 rounded border border-amber-500/50 bg-amber-500/20 px-2 py-1 text-[11px] font-medium text-amber-100 hover:bg-amber-500/30"
                    >
                      改用 {DEFAULT_DEEPSEEK_MODEL}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {!testing && testRequestError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/45 bg-rose-950/35 px-3 py-2.5 text-[11px] text-rose-200"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
              <div className="min-w-0">
                <div className="font-semibold text-rose-100">连接测试请求异常</div>
                <div className="mt-1 whitespace-pre-wrap break-words leading-relaxed">
                  {testRequestError}
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-slate-800 px-5 py-3.5">
          <button
            type="button"
            onClick={() => void handleTestConnection()}
            disabled={testing}
            className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/40 bg-indigo-500/15 px-3.5 py-1.5 text-xs font-medium text-indigo-200 hover:bg-indigo-500/25 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {testing ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                测试中...
              </>
            ) : (
              <>
                <PlugZap className="h-3.5 w-3.5" />
                测试连接
              </>
            )}
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-700 px-3.5 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => {
                onSave(form)
                onClose()
              }}
              className="rounded-lg bg-indigo-500 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-400"
            >
              保存配置
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
