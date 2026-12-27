import { useEffect } from 'react'
import { AlertCircle, Globe, Loader2, RotateCcw, Save, X } from 'lucide-react'
import type { FunctionalSession, FunctionalTargetInfo } from '../types'
import { FunctionalTargetFields } from './FunctionalTargetFields'

interface FunctionalTargetEditorModalProps {
  session: FunctionalSession
  value: FunctionalTargetInfo
  dirty: boolean
  saving: boolean
  disabled?: boolean
  error: string | null
  onChange: (patch: Partial<FunctionalTargetInfo>) => void
  onSave: () => Promise<boolean>
  onDiscard: () => void
  onClose: () => void
}

export function FunctionalTargetEditorModal({
  session,
  value,
  dirty,
  saving,
  disabled = false,
  error,
  onChange,
  onSave,
  onDiscard,
  onClose,
}: FunctionalTargetEditorModalProps) {
  const modalBusy = saving || disabled

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !modalBusy) {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [modalBusy, onClose])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (modalBusy || !dirty) return
    const saved = await onSave()
    if (saved) {
      onClose()
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="target-editor-modal-title"
      onClick={() => {
        if (!modalBusy) onClose()
      }}
    >
      <div
        className="w-full max-w-2xl rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-slate-800 px-5 py-4">
          <div className="flex items-start gap-2.5">
            <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-indigo-500/20 text-indigo-300">
              <Globe className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2
                  id="target-editor-modal-title"
                  className="text-sm font-semibold text-slate-100"
                >
                  编辑被测对象
                </h2>
                {dirty && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-200">
                    <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                    有未保存修改
                  </span>
                )}
              </div>
              <p className="mt-0.5 truncate text-xs text-slate-400">
                当前任务：{session.title || '未命名任务'}（与第一步表单共享草稿，仅提交变更字段，留空将清空对应记录）
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={modalBusy}
            onClick={onClose}
            aria-label="关闭编辑被测对象弹窗"
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200 disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4 p-5">
          <FunctionalTargetFields
            idPrefix="modal-target"
            value={value}
            disabled={saving || disabled}
            onChange={onChange}
          />

          {error && (
            <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2.5 text-xs text-rose-200">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <span className="leading-relaxed">保存失败：{error}</span>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-4">
            <div>
              {dirty && (
                <button
                  type="button"
                  disabled={saving || disabled}
                  onClick={onDiscard}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-700 disabled:opacity-50"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  撤销修改
                </button>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={modalBusy}
                onClick={onClose}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                关闭
              </button>
              <button
                type="submit"
                disabled={modalBusy || !dirty}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {saving ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    保存中...
                  </>
                ) : (
                  <>
                    <Save className="h-3.5 w-3.5" />
                    保存被测对象
                  </>
                )}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  )
}
