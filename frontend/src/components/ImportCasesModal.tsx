import { useRef, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  FileSpreadsheet,
  Loader2,
  Upload,
  X,
} from 'lucide-react'
import { ApiError, api } from '../api'
import type { ImportedCaseItem, TestCaseItem } from '../types'

interface ImportCasesModalProps {
  onClose: () => void
  onAppendToReview?: (cases: TestCaseItem[]) => void
  appendButtonLabel?: string
}

function formatSteps(steps: string | string[] | null | undefined): string {
  if (!steps) return '-'
  if (Array.isArray(steps)) return steps.join('\n')
  return String(steps)
}

export function normalizeImportedCase(item: ImportedCaseItem, idx: number): TestCaseItem {
  const stepsStr = Array.isArray(item.steps) ? item.steps.join('\n') : item.steps || ''
  const expectedStr = item.expected || ''
  return {
    id: item.id || `IMP${String(idx + 1).padStart(3, '0')}`,
    title: item.title || '未命名导入用例',
    category: item.category || 'functional',
    priority: item.priority || 'P1',
    preconditions: item.preconditions || '',
    steps: stepsStr,
    expected: expectedStr,
    method: (item.method || 'GET').toUpperCase(),
    path: item.path || '/',
    payload: null,
    headers: null,
    assertions: [],
    expected_status: typeof item.expected_status === 'number' && !Number.isNaN(item.expected_status)
      ? item.expected_status
      : 200,
    assertion_hint: expectedStr || `HTTP ${item.expected_status ?? 200}`,
    enabled: item.enabled ?? true,
  }
}

export function ImportCasesModal({
  onClose,
  onAppendToReview,
  appendButtonLabel = '追加到当前审核列表',
}: ImportCasesModalProps) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [dragging, setDragging] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [importedCases, setImportedCases] = useState<ImportedCaseItem[]>([])
  const [importedCount, setImportedCount] = useState<number | null>(null)

  const handleUpload = async (file: File) => {
    setSelectedFile(file)
    setError(null)
    setLoading(true)
    setImportedCases([])
    setImportedCount(null)

    try {
      const resp = await api.importCases(file)
      const list = Array.isArray(resp.cases) ? resp.cases : []
      setImportedCases(list)
      setImportedCount(typeof resp.count === 'number' ? resp.count : list.length)
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setError('后端暂未启用导入接口 (/api/cases/import 返回 404)，请确认后端已更新。')
      } else {
        setError(`导入失败：${(err as Error).message}`)
      }
    } finally {
      setLoading(false)
    }
  }

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (file) {
      void handleUpload(file)
    }
    e.target.value = ''
  }

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragging(false)
    const file = e.dataTransfer.files?.[0]
    if (file) {
      void handleUpload(file)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm">
      <div className="flex max-h-[88vh] w-full max-w-6xl flex-col rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <FileSpreadsheet className="h-5 w-5 text-emerald-400" />
            <div>
              <h2 className="text-sm font-semibold text-slate-100">导入测试用例 (Excel / CSV)</h2>
              <p className="text-[11px] text-slate-400">
                上传 .xlsx 或 .csv 文件，后端解析后可预览字段与条数
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5 text-xs">
          {/* File Dropzone / Picker */}
          <div
            onDragOver={(e) => {
              e.preventDefault()
              setDragging(true)
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
            className={`flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed p-6 transition ${
              dragging
                ? 'border-indigo-400 bg-indigo-500/10'
                : 'border-slate-700 bg-slate-950/60 hover:border-slate-600'
            }`}
          >
            <input
              ref={inputRef}
              type="file"
              accept=".xlsx,.csv"
              onChange={handleFileChange}
              className="hidden"
            />
            <Upload className="h-6 w-6 text-slate-400" />
            <div className="text-slate-200">
              拖拽 <span className="font-mono text-indigo-300">.xlsx</span> /{' '}
              <span className="font-mono text-indigo-300">.csv</span> 文件到此处，或
            </div>
            <button
              type="button"
              disabled={loading}
              onClick={() => inputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-400 disabled:opacity-50"
            >
              {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FileSpreadsheet className="h-3.5 w-3.5" />}
              {loading ? '正在上传解析...' : '选择本地用例文件'}
            </button>
            {selectedFile && (
              <div className="font-mono text-[11px] text-slate-400">
                当前文件：{selectedFile.name} ({Math.max(1, Math.round(selectedFile.size / 1024))} KB)
              </div>
            )}
          </div>

          {/* Error state */}
          {error && (
            <div className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/30 p-3 text-rose-200">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <div className="leading-relaxed">{error}</div>
            </div>
          )}

          {/* Loading state */}
          {loading && (
            <div className="flex items-center justify-center gap-2 py-8 text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
              正在解析表格用例，请稍候...
            </div>
          )}

          {/* Result Summary + Preview Table */}
          {!loading && importedCount !== null && (
            <div className="flex min-h-0 flex-1 flex-col gap-3">
              <div className="flex items-center justify-between rounded-lg border border-emerald-500/30 bg-emerald-950/20 px-3.5 py-2">
                <div className="flex items-center gap-2 text-emerald-300">
                  <CheckCircle2 className="h-4 w-4" />
                  <span className="font-medium">成功导入并解析 {importedCount} 条测试用例</span>
                </div>
                <span className="text-[11px] text-slate-400">
                  已启用：{importedCases.filter((c) => c.enabled ?? true).length} / {importedCases.length}
                </span>
              </div>

              {importedCases.length === 0 ? (
                <div className="rounded-xl border border-slate-800 bg-slate-950/50 py-8 text-center text-slate-400">
                  文件中未解析出有效用例行，请检查表头与数据内容。
                </div>
              ) : (
                <div className="overflow-auto rounded-xl border border-slate-800 bg-slate-950/70">
                  <table className="w-full min-w-[920px] border-collapse text-left text-xs">
                    <thead className="sticky top-0 bg-slate-900 text-[11px] text-slate-400">
                      <tr className="border-b border-slate-800">
                        <th className="px-3 py-2 font-medium">启用</th>
                        <th className="px-3 py-2 font-medium">ID</th>
                        <th className="px-3 py-2 font-medium">标题</th>
                        <th className="px-3 py-2 font-medium">分类</th>
                        <th className="px-3 py-2 font-medium">优先级</th>
                        <th className="px-3 py-2 font-medium">接口方法 / 路径</th>
                        <th className="px-3 py-2 font-medium">状态码</th>
                        <th className="px-3 py-2 font-medium">前置条件</th>
                        <th className="px-3 py-2 font-medium">步骤</th>
                        <th className="px-3 py-2 font-medium">预期结果</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80">
                      {importedCases.map((tc, idx) => (
                        <tr
                          key={`${tc.id || 'row'}-${idx}`}
                          className={tc.enabled === false ? 'opacity-50' : 'hover:bg-slate-900/60'}
                        >
                          <td className="px-3 py-2">
                            <span
                              className={`inline-block rounded px-1.5 py-0.5 text-[10px] ${
                                tc.enabled === false
                                  ? 'bg-slate-800 text-slate-400'
                                  : 'bg-emerald-500/20 text-emerald-300'
                              }`}
                            >
                              {tc.enabled === false ? '否' : '是'}
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 font-mono text-slate-300">
                            {tc.id || '-'}
                          </td>
                          <td className="max-w-[200px] px-3 py-2 font-medium text-slate-100">
                            {tc.title || '-'}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-slate-300">
                            {tc.category || '-'}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2">
                            <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[10px] text-indigo-300">
                              {tc.priority || '-'}
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-slate-300">
                            {tc.method || tc.path ? (
                              <span>
                                <span className="text-indigo-300">{tc.method || 'GET'}</span>{' '}
                                {tc.path || '/'}
                              </span>
                            ) : (
                              '-'
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 font-mono text-emerald-300">
                            {tc.expected_status ?? '-'}
                          </td>
                          <td className="max-w-[160px] whitespace-pre-wrap px-3 py-2 text-slate-400">
                            {tc.preconditions || '-'}
                          </td>
                          <td className="max-w-[220px] whitespace-pre-wrap px-3 py-2 text-slate-300">
                            {formatSteps(tc.steps)}
                          </td>
                          <td className="max-w-[200px] whitespace-pre-wrap px-3 py-2 text-slate-300">
                            {tc.expected || '-'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* Initial Empty State */}
          {!loading && !error && importedCount === null && (
            <div className="rounded-xl border border-slate-800 bg-slate-950/40 py-8 text-center text-slate-500">
              请选择一个 Excel (.xlsx) 或 CSV (.csv) 用例文件以预览导入结果
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2.5 border-t border-slate-800 px-5 py-3.5">
          {onAppendToReview && importedCases.length > 0 && (
            <button
              type="button"
              onClick={() => {
                onAppendToReview(importedCases.map(normalizeImportedCase))
                onClose()
              }}
              className="rounded-lg bg-emerald-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
            >
              {appendButtonLabel} ({importedCases.length} 条)
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-1.5 text-xs text-slate-200 hover:bg-slate-700"
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}
