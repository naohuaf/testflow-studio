import { useEffect, useRef } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  Eye,
  Info,
  Loader2,
  Play,
  RefreshCw,
  Sparkles,
  Square,
  Stethoscope,
  Tag,
  X,
} from 'lucide-react'
import type { AutomationRepairModalState } from '../hooks/useFunctionalExecution'
import {
  AUTOMATION_HEALING_HONEST_NOTE,
  extractStepAccessibleMeta,
  formatAccessibleRoleZh,
} from '../utils/automationUtils'

interface AutomationRepairModalProps {
  modal: AutomationRepairModalState | null
  headedMode: boolean
  reviewSaving?: boolean
  cancellingAutomation?: boolean
  onConfirm: () => Promise<void>
  onCancelRerun?: () => Promise<void>
  onRetryPreview: () => Promise<void>
  onClose: () => void
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

export function AutomationRepairModal({
  modal,
  headedMode,
  reviewSaving = false,
  cancellingAutomation = false,
  onConfirm,
  onCancelRerun,
  onRetryPreview,
  onClose,
}: AutomationRepairModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const isOpen = Boolean(modal)
  const isBusyApplying = modal?.phase === 'applying' || modal?.phase === 'rerunning'

  // Move focus into the dialog when opened and restore focus on close
  useEffect(() => {
    if (!isOpen) return
    const active = document.activeElement
    previousFocusRef.current = active instanceof HTMLElement ? active : null
    dialogRef.current?.focus()
    return () => {
      const prev = previousFocusRef.current
      previousFocusRef.current = null
      if (prev && prev.isConnected) {
        prev.focus()
      }
    }
  }, [isOpen])

  useEffect(() => {
    if (!modal) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (!isBusyApplying) {
          e.preventDefault()
          onClose()
        }
        return
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        )
        if (focusables.length === 0) {
          e.preventDefault()
          dialogRef.current.focus()
          return
        }
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        const active = document.activeElement
        if (e.shiftKey) {
          if (active === first || !dialogRef.current.contains(active)) {
            e.preventDefault()
            last.focus()
          }
        } else if (active === last || !dialogRef.current.contains(active)) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isBusyApplying, modal, onClose])

  if (!modal) return null

  const preview = modal.preview
  const changes = preview?.changes ?? []
  const hasChanges = changes.length > 0
  const canConfirm =
    modal.phase === 'ready' && !reviewSaving && (hasChanges || modal.stepsApplied)

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="repair-preview-modal-title"
      onClick={() => {
        if (!isBusyApplying) onClose()
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-slate-800 px-5 py-4">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-indigo-500/20 text-indigo-300">
              <Sparkles className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2
                  id="repair-preview-modal-title"
                  className="text-sm font-semibold text-slate-100"
                >
                  AI 修复方案预览
                </h2>
                {preview && (
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                      preview.used_llm
                        ? 'border-indigo-500/40 bg-indigo-500/15 text-indigo-200'
                        : 'border-slate-700 bg-slate-800 text-slate-300'
                    }`}
                  >
                    {preview.used_llm ? 'AI 模型分析' : '规则分析'}
                  </span>
                )}
              </div>
              <p className="mt-0.5 truncate text-xs text-slate-400">
                用例：{modal.caseTitle}（预览不会修改已保存的步骤，确认后才应用并重跑）
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={isBusyApplying}
            onClick={onClose}
            aria-label="关闭 AI 修复预览弹窗"
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5 text-xs">
          {/* Honest Script-Healing Note */}
          <div className="flex items-start gap-2 rounded-lg border border-sky-500/35 bg-sky-500/10 px-3 py-2.5 text-sky-200">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-sky-300" />
            <span className="leading-relaxed">{AUTOMATION_HEALING_HONEST_NOTE}</span>
          </div>

          {/* Loading Preview */}
          {modal.phase === 'loading' && (
            <div className="flex flex-col items-center justify-center gap-2.5 rounded-xl border border-slate-800 bg-slate-950/60 px-6 py-10 text-center">
              <Loader2 className="h-6 w-6 animate-spin text-indigo-400" />
              <div className="text-sm font-medium text-slate-200">
                正在分析失败原因并生成修复方案...
              </div>
              <p className="text-[11px] text-slate-400">
                本次仅做修复预览，不会修改用例步骤或触发自动化运行
              </p>
            </div>
          )}

          {/* Preview Error */}
          {modal.phase === 'error' && (
            <div className="flex items-start gap-2.5 rounded-xl border border-rose-500/40 bg-rose-950/40 px-4 py-3 text-rose-200">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <div className="space-y-1">
                <div className="font-semibold text-rose-100">获取修复预览失败</div>
                <div className="break-words leading-relaxed">{modal.error || '未知错误'}</div>
              </div>
            </div>
          )}

          {/* Ready / Applying / Rerunning Content */}
          {preview && modal.phase !== 'loading' && modal.phase !== 'error' && (
            <>
              {/* Diagnosis */}
              <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3.5">
                <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-slate-200">
                  <Stethoscope className="h-3.5 w-3.5 text-amber-400" />
                  <span>失败诊断</span>
                </div>
                <div className="whitespace-pre-wrap leading-relaxed text-slate-300">
                  {preview.diagnosis.trim() || '暂无额外诊断说明'}
                </div>
              </div>

              {/* Changes Diff List or Empty Notice */}
              {!hasChanges ? (
                <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/35 bg-amber-950/25 px-4 py-3.5 text-amber-200">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                  <div className="space-y-1">
                    <div className="font-semibold text-amber-100">未找到可自动修复的问题</div>
                    <p className="text-[11px] leading-relaxed text-amber-200">
                      当前失败可能源于真实产品问题、测试环境异常或需要人工调整业务步骤，请结合诊断信息与原始错误进一步排查。
                    </p>
                  </div>
                </div>
              ) : (
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-slate-200">
                      修复变更清单（共 {changes.length} 处）
                    </span>
                    <span className="font-mono text-[11px] text-slate-400">
                      应用后共 {preview.repaired_steps.length} 步
                    </span>
                  </div>

                  <ul className="space-y-2">
                    {changes.map((change, idx) => {
                      const targetStep =
                        typeof change.step === 'number' && change.step >= 1
                          ? preview.repaired_steps[change.step - 1]
                          : undefined
                      const stepMeta = extractStepAccessibleMeta(targetStep)
                      return (
                        <li
                          key={`${modal.caseId}-repair-change-${change.step}-${idx}`}
                          className="rounded-lg border border-slate-800 bg-slate-950/60 p-3"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="rounded border border-indigo-500/40 bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-indigo-200">
                              第 {change.step} 步
                            </span>
                            <span className="text-slate-200 leading-relaxed">
                              {change.reason || '优化脚本步骤配置'}
                            </span>
                          </div>

                          {stepMeta && (
                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px]">
                              <Tag className="h-2.5 w-2.5 shrink-0 text-indigo-400" />
                              {stepMeta.role && (
                                <span className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 font-mono text-slate-300">
                                  角色: {formatAccessibleRoleZh(stepMeta.role)}
                                </span>
                              )}
                              {stepMeta.label && (
                                <span className="rounded border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 text-indigo-200">
                                  标签: {stepMeta.label}
                                </span>
                              )}
                              {stepMeta.text && (
                                <span className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-slate-300">
                                  文本: {stepMeta.text}
                                </span>
                              )}
                            </div>
                          )}

                          <div className="mt-2 space-y-1 font-mono text-[11px]">
                            <div className="rounded border border-rose-500/30 bg-rose-950/25 px-2.5 py-1 text-rose-200 break-all">
                              <span className="mr-1.5 select-none font-semibold text-rose-400">-</span>
                              {change.old || '（无）'}
                            </div>
                            <div className="rounded border border-emerald-500/30 bg-emerald-950/20 px-2.5 py-1 text-emerald-200 break-all">
                              <span className="mr-1.5 select-none font-semibold text-emerald-400">
                                +
                              </span>
                              {change.new || '（空）'}
                            </div>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}

              {/* Active Apply / Rerun Status */}
              {isBusyApplying && (
                <div className="flex items-center gap-2 rounded-lg border border-indigo-500/40 bg-indigo-950/20 px-3.5 py-2.5 text-indigo-200">
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin text-indigo-400" />
                  <span>
                    {modal.phase === 'applying'
                      ? '正在保存修复后的自动化步骤...'
                      : cancellingAutomation
                        ? '正在停止重跑，等待当前步骤结束...'
                        : `修复步骤已应用，正在${headedMode ? '弹出浏览器窗口' : '后台'}重新运行自动化...`}
                  </span>
                </div>
              )}

              {/* Apply / Rerun Error */}
              {modal.applyError && (
                <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 px-3.5 py-2.5 text-rose-200">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                  <span className="break-words leading-relaxed">{modal.applyError}</span>
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
            {preview && (hasChanges || modal.stepsApplied) && (
              <>
                <Eye className="h-3.5 w-3.5 text-indigo-400" />
                <span>
                  重跑模式：{headedMode ? '显示浏览器窗口' : '后台无头运行'}
                </span>
              </>
            )}
          </div>

          <div className="flex items-center gap-2">
            {modal.phase === 'error' ? (
              <>
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700"
                >
                  关闭
                </button>
                <button
                  type="button"
                  onClick={() => void onRetryPreview()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-400"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  重试分析
                </button>
              </>
            ) : modal.phase === 'loading' ? (
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700"
              >
                取消
              </button>
            ) : !hasChanges && !modal.stepsApplied ? (
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                关闭
              </button>
            ) : (
              <>
                <button
                  type="button"
                  disabled={isBusyApplying}
                  onClick={onClose}
                  className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {modal.stepsApplied ? '关闭' : '取消'}
                </button>
                {modal.phase === 'rerunning' && onCancelRerun ? (
                  <button
                    type="button"
                    disabled={cancellingAutomation}
                    onClick={() => void onCancelRerun()}
                    title={
                      cancellingAutomation
                        ? '正在停止执行，等待当前步骤结束...'
                        : '点击停止重跑自动化（已应用的修复步骤会保留，本次重跑结果不会保存）'
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/60 bg-rose-500/20 px-4 py-1.5 text-xs font-semibold text-rose-100 hover:bg-rose-500/30 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {cancellingAutomation ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        正在停止...
                      </>
                    ) : (
                      <>
                        <Square className="h-3.5 w-3.5 fill-current" />
                        停止
                      </>
                    )}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!canConfirm}
                    onClick={() => void onConfirm()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {modal.phase === 'applying' ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        正在应用修复...
                      </>
                    ) : modal.phase === 'rerunning' ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        正在重跑自动化...
                      </>
                    ) : (
                      <>
                        <Play className="h-3.5 w-3.5" />
                        {modal.stepsApplied ? '重试重跑自动化' : '应用修复并重跑'}
                      </>
                    )}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
