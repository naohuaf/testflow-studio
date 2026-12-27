import { useEffect, useMemo, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  ClipboardCheck,
  Filter,
  Loader2,
  PlayCircle,
  Plus,
  RotateCcw,
  Save,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import type {
  FunctionalCaseDraft,
  FunctionalCaseType,
  FunctionalPriority,
  FunctionalTestPoint,
} from '../types'

export interface ReviewCaseRow {
  rowKey: string
  data: FunctionalCaseDraft
  testDataText: string
}

interface FunctionalReviewSectionProps {
  testPoints: FunctionalTestPoint[]
  rows: ReviewCaseRow[]
  dirty: boolean
  saving: boolean
  saveError: string | null
  testDataErrors: Record<string, string>
  onUpdateRow: (rowKey: string, patch: Partial<FunctionalCaseDraft>) => void
  onUpdateTestDataText: (rowKey: string, text: string) => void
  onAddRow: () => void
  onDeleteRow: (rowKey: string) => void
  onToggleAll: (enabled: boolean) => void
  onSave: () => Promise<void>
  onDiscard: () => void
  onGoExecute: () => void
}

const PRIORITY_OPTIONS: FunctionalPriority[] = ['P0', 'P1', 'P2']
const CASE_TYPE_OPTIONS: FunctionalCaseType[] = ['正常', '异常', '边界', '状态流转']

export function FunctionalReviewSection({
  testPoints,
  rows,
  dirty,
  saving,
  saveError,
  testDataErrors,
  onUpdateRow,
  onUpdateTestDataText,
  onAddRow,
  onDeleteRow,
  onToggleAll,
  onSave,
  onDiscard,
  onGoExecute,
}: FunctionalReviewSectionProps) {
  const [searchText, setSearchText] = useState('')
  const [priorityFilter, setPriorityFilter] = useState<'ALL' | FunctionalPriority>('ALL')
  const [selectedTestPoint, setSelectedTestPoint] = useState<{
    module: string
    test_point: string
  } | null>(null)
  const [editingRowKey, setEditingRowKey] = useState<string | null>(null)

  useEffect(() => {
    if (saving) {
      setEditingRowKey(null)
    }
  }, [saving])

  useEffect(() => {
    if (editingRowKey && !rows.some((r) => r.rowKey === editingRowKey)) {
      setEditingRowKey(null)
    }
  }, [editingRowKey, rows])

  const enabledCount = useMemo(() => rows.filter((r) => r.data.enabled).length, [rows])
  const allSelected = rows.length > 0 && enabledCount === rows.length

  // Use authoritative backend test_points when clean; compute live preview when dirty.
  const displayedTestPoints = useMemo<FunctionalTestPoint[]>(() => {
    if (!dirty) return testPoints
    const counts = new Map<string, FunctionalTestPoint>()
    for (const row of rows) {
      const mod = row.data.module.trim() || '未分类模块'
      const tp = row.data.test_point.trim() || '未命名测试点'
      const key = `${mod}\u0000${tp}`
      const existing = counts.get(key)
      if (existing) {
        existing.case_count += 1
      } else {
        counts.set(key, { module: mod, test_point: tp, case_count: 1 })
      }
    }
    return Array.from(counts.values())
  }, [dirty, rows, testPoints])

  const filteredRows = useMemo(() => {
    const q = searchText.trim().toLowerCase()
    return rows.filter((r) => {
      if (editingRowKey !== null && r.rowKey === editingRowKey) {
        return true
      }
      if (testDataErrors[r.rowKey]) {
        return true
      }
      if (priorityFilter !== 'ALL' && r.data.priority !== priorityFilter) {
        return false
      }
      if (selectedTestPoint) {
        const rowMod = r.data.module.trim() || '未分类模块'
        const rowTp = r.data.test_point.trim() || '未命名测试点'
        if (rowMod !== selectedTestPoint.module || rowTp !== selectedTestPoint.test_point) {
          return false
        }
      }
      if (!q) return true
      return (
        r.data.module.toLowerCase().includes(q) ||
        r.data.test_point.toLowerCase().includes(q) ||
        r.data.title.toLowerCase().includes(q) ||
        r.testDataText.toLowerCase().includes(q) ||
        r.data.steps.toLowerCase().includes(q) ||
        r.data.expected.toLowerCase().includes(q)
      )
    })
  }, [editingRowKey, priorityFilter, rows, searchText, selectedTestPoint, testDataErrors])

  const hasFilter =
    searchText.trim().length > 0 || priorityFilter !== 'ALL' || selectedTestPoint !== null

  return (
    <div className="space-y-4">
      {/* Test-point summary */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ClipboardCheck className="h-4 w-4 text-indigo-400" />
            <h3 className="text-sm font-semibold text-slate-100">
              测试点拆解汇总 ({displayedTestPoints.length})
            </h3>
            {dirty && (
              <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-200">
                实时预览（未保存）
              </span>
            )}
          </div>
          {selectedTestPoint && (
            <button
              type="button"
              onClick={() => setSelectedTestPoint(null)}
              className="inline-flex items-center gap-1 rounded-md border border-indigo-500/40 bg-indigo-500/15 px-2 py-0.5 text-[11px] text-indigo-200 hover:bg-indigo-500/25"
            >
              筛选：{selectedTestPoint.module} / {selectedTestPoint.test_point}
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        {displayedTestPoints.length === 0 ? (
          <div className="rounded-lg border border-slate-800 bg-slate-950/50 py-4 text-center text-xs text-slate-500">
            暂无测试点汇总，可在下方添加测试用例
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {displayedTestPoints.map((tp) => {
              const isSelected =
                selectedTestPoint?.module === tp.module &&
                selectedTestPoint?.test_point === tp.test_point
              return (
                <button
                  key={`${tp.module}::${tp.test_point}`}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() =>
                    setSelectedTestPoint((prev) =>
                      prev && prev.module === tp.module && prev.test_point === tp.test_point
                        ? null
                        : { module: tp.module, test_point: tp.test_point },
                    )
                  }
                  className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left transition ${
                    isSelected
                      ? 'border-indigo-500 bg-indigo-500/15 text-slate-100'
                      : 'border-slate-800 bg-slate-950/60 text-slate-300 hover:border-slate-700 hover:bg-slate-900'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="truncate text-[11px] font-medium text-indigo-300">
                      {tp.module}
                    </div>
                    <div className="truncate text-xs text-slate-200" title={tp.test_point}>
                      {tp.test_point}
                    </div>
                  </div>
                  <span className="shrink-0 rounded-full bg-slate-800 px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-200">
                    {tp.case_count} 条
                  </span>
                </button>
              )
            })}
          </div>
        )}
      </section>

      {/* Editable case table section */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
        {/* Toolbar */}
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <h3 className="text-sm font-semibold text-slate-100">测试用例审核表</h3>
            <span className="rounded-full bg-indigo-500/15 px-2.5 py-0.5 text-[11px] text-indigo-200">
              已启用 <span className="font-mono font-bold text-white">{enabledCount}</span> / 共{' '}
              <span className="font-mono font-bold text-white">{rows.length}</span> 条
            </span>
            {dirty ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2.5 py-0.5 text-[11px] font-medium text-amber-200">
                <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                有未保存修改
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] text-emerald-300">
                <CheckCircle2 className="h-3 w-3" />
                已同步
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={onAddRow}
              className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/50 bg-indigo-500/15 px-3 py-1.5 text-xs font-medium text-indigo-200 hover:bg-indigo-500/25 disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              新增用例
            </button>

            {dirty && (
              <button
                type="button"
                disabled={saving}
                onClick={onDiscard}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-700 disabled:opacity-50"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                撤销修改
              </button>
            )}

            <button
              type="button"
              disabled={saving}
              onClick={() => void onSave()}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold text-white transition disabled:opacity-50 ${
                dirty
                  ? 'bg-indigo-500 hover:bg-indigo-400'
                  : 'border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700'
              }`}
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              {saving ? '保存中...' : '保存审核结果'}
            </button>

            <button
              type="button"
              onClick={onGoExecute}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-500/25"
            >
              <PlayCircle className="h-3.5 w-3.5" />
              去执行记录
            </button>
          </div>
        </div>

        {/* Filter bar */}
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/50 px-3 py-2 text-xs">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              aria-label="搜索测试用例"
              placeholder="搜索模块、测试点、标题、测试数据、步骤或预期结果..."
              className="w-full rounded-md border border-slate-800 bg-slate-900 py-1 pl-8 pr-3 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div className="flex items-center gap-1.5">
            <Filter className="h-3.5 w-3.5 text-slate-500" />
            <select
              value={priorityFilter}
              onChange={(e) => setPriorityFilter(e.target.value as 'ALL' | FunctionalPriority)}
              aria-label="按优先级筛选"
              className="rounded-md border border-slate-800 bg-slate-900 px-2 py-1 text-xs text-slate-200 focus:border-indigo-500 focus:outline-none"
            >
              <option value="ALL">全部优先级</option>
              {PRIORITY_OPTIONS.map((p) => (
                <option key={p} value={p}>
                  仅 {p}
                </option>
              ))}
            </select>
          </div>

          {hasFilter && (
            <button
              type="button"
              onClick={() => {
                setSearchText('')
                setPriorityFilter('ALL')
                setSelectedTestPoint(null)
              }}
              className="rounded-md border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-700"
            >
              清除筛选 ({filteredRows.length}/{rows.length})
            </button>
          )}
        </div>

        {/* Error banner */}
        {saveError && (
          <div className="mb-3 flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <div className="leading-relaxed">保存审核结果失败：{saveError}</div>
          </div>
        )}

        {/* Table */}
        {rows.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-slate-700 bg-slate-950/40 py-12 text-xs text-slate-400">
            <div>当前任务下还没有测试用例</div>
            <button
              type="button"
              disabled={saving}
              onClick={onAddRow}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-3.5 py-1.5 font-medium text-white hover:bg-indigo-400 disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              添加第一条用例
            </button>
          </div>
        ) : filteredRows.length === 0 ? (
          <div className="rounded-xl border border-slate-800 bg-slate-950/40 py-8 text-center text-xs text-slate-500">
            没有符合筛选条件的用例，可清除筛选后查看全部 {rows.length} 条用例
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950/70">
            <table className="w-full min-w-[1400px] border-collapse text-left text-xs">
              <thead className="sticky top-0 z-10 bg-slate-900 text-[11px] text-slate-400">
                <tr className="border-b border-slate-800">
                  <th className="w-16 px-2.5 py-2.5 font-medium">
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={allSelected}
                        disabled={saving}
                        onChange={(e) => onToggleAll(e.target.checked)}
                        className="h-4 w-4 rounded accent-indigo-500 disabled:opacity-50"
                        title="全选/全不选"
                        aria-label="全选或取消全选用例"
                      />
                      <span>启用</span>
                    </label>
                  </th>
                  <th className="w-32 px-2 py-2.5 font-medium">模块</th>
                  <th className="w-36 px-2 py-2.5 font-medium">测试点</th>
                  <th className="w-48 px-2 py-2.5 font-medium">用例标题</th>
                  <th className="w-20 px-2 py-2.5 font-medium">优先级</th>
                  <th className="w-28 px-2 py-2.5 font-medium">类型</th>
                  <th className="w-40 px-2 py-2.5 font-medium">前置条件</th>
                  <th className="w-52 px-2 py-2.5 font-medium">测试数据</th>
                  <th className="w-60 px-2 py-2.5 font-medium">操作步骤</th>
                  <th className="w-52 px-2 py-2.5 font-medium">预期结果</th>
                  <th className="w-12 px-2 py-2.5 text-center font-medium">删除</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {filteredRows.map((row, idx) => {
                  const tc = row.data
                  const rowNum = idx + 1
                  const rowName = tc.title.trim() || `第 ${rowNum} 条用例`
                  const testDataError = testDataErrors[row.rowKey]
                  return (
                    <tr
                      key={row.rowKey}
                      data-invalid-row={testDataError ? 'true' : undefined}
                      onFocus={() => setEditingRowKey(row.rowKey)}
                      onBlur={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                          setEditingRowKey((prev) => (prev === row.rowKey ? null : prev))
                        }
                      }}
                      className={`align-top transition ${
                        testDataError
                          ? 'bg-rose-950/25'
                          : tc.enabled
                            ? 'hover:bg-slate-900/50'
                            : 'bg-slate-950/30 opacity-50'
                      }`}
                    >
                      <td className="px-2.5 py-2.5">
                        <div className="flex flex-col items-start gap-1">
                          <input
                            type="checkbox"
                            checked={tc.enabled}
                            disabled={saving}
                            aria-label={`启用用例：${rowName}`}
                            onChange={(e) =>
                              onUpdateRow(row.rowKey, { enabled: e.target.checked })
                            }
                            className="h-4 w-4 rounded accent-indigo-500 disabled:opacity-50"
                          />
                          {!tc.id && (
                            <span className="rounded bg-indigo-500/20 px-1 py-0.5 text-[10px] text-indigo-300">
                              新增
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="px-2 py-2">
                        <input
                          value={tc.module}
                          disabled={saving}
                          aria-label={`第 ${rowNum} 行所属模块`}
                          onChange={(e) => onUpdateRow(row.rowKey, { module: e.target.value })}
                          placeholder="所属模块"
                          className="w-full rounded-md border border-slate-700 bg-slate-900 px-2 py-1.5 text-slate-100 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
                        />
                      </td>

                      <td className="px-2 py-2">
                        <input
                          value={tc.test_point}
                          disabled={saving}
                          aria-label={`第 ${rowNum} 行测试点`}
                          onChange={(e) =>
                            onUpdateRow(row.rowKey, { test_point: e.target.value })
                          }
                          placeholder="测试点"
                          className="w-full rounded-md border border-slate-700 bg-slate-900 px-2 py-1.5 text-slate-100 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
                        />
                      </td>

                      <td className="px-2 py-2">
                        <textarea
                          rows={2}
                          value={tc.title}
                          disabled={saving}
                          aria-label={`第 ${rowNum} 行用例标题`}
                          onChange={(e) => onUpdateRow(row.rowKey, { title: e.target.value })}
                          placeholder="用例标题"
                          className="w-full resize-y rounded-md border border-slate-700 bg-slate-900 px-2 py-1.5 text-slate-100 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
                        />
                      </td>

                      <td className="px-2 py-2">
                        <select
                          value={tc.priority}
                          disabled={saving}
                          aria-label={`第 ${rowNum} 行优先级`}
                          onChange={(e) =>
                            onUpdateRow(row.rowKey, {
                              priority: e.target.value as FunctionalPriority,
                            })
                          }
                          className={`w-full rounded-md border border-slate-700 bg-slate-900 px-1.5 py-1.5 font-mono font-medium focus:border-indigo-500 focus:outline-none disabled:opacity-60 ${
                            tc.priority === 'P0'
                              ? 'text-rose-300'
                              : tc.priority === 'P1'
                                ? 'text-amber-300'
                                : 'text-sky-300'
                          }`}
                        >
                          {PRIORITY_OPTIONS.map((p) => (
                            <option key={p} value={p}>
                              {p}
                            </option>
                          ))}
                        </select>
                      </td>

                      <td className="px-2 py-2">
                        <select
                          value={tc.case_type}
                          disabled={saving}
                          aria-label={`第 ${rowNum} 行用例类型`}
                          onChange={(e) =>
                            onUpdateRow(row.rowKey, {
                              case_type: e.target.value as FunctionalCaseType,
                            })
                          }
                          className="w-full rounded-md border border-slate-700 bg-slate-900 px-1.5 py-1.5 text-slate-200 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
                        >
                          {CASE_TYPE_OPTIONS.map((ct) => (
                            <option key={ct} value={ct}>
                              {ct}
                            </option>
                          ))}
                        </select>
                      </td>

                      <td className="px-2 py-2">
                        <textarea
                          rows={2}
                          value={tc.precondition}
                          disabled={saving}
                          aria-label={`第 ${rowNum} 行前置条件`}
                          onChange={(e) =>
                            onUpdateRow(row.rowKey, { precondition: e.target.value })
                          }
                          placeholder="前置条件"
                          className="w-full resize-y rounded-md border border-slate-700 bg-slate-900 px-2 py-1.5 text-slate-200 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
                        />
                      </td>

                      <td className="px-2 py-2">
                        <textarea
                          rows={3}
                          value={row.testDataText}
                          disabled={saving}
                          aria-label={`第 ${rowNum} 行测试数据`}
                          aria-invalid={Boolean(testDataError)}
                          onChange={(e) => onUpdateTestDataText(row.rowKey, e.target.value)}
                          placeholder={'username=standard_user\npassword=secret_sauce'}
                          className={`w-full resize-y rounded-md border bg-slate-900 px-2 py-1.5 font-mono text-[11px] leading-relaxed text-slate-200 focus:outline-none disabled:opacity-60 ${
                            testDataError
                              ? 'border-rose-500 focus:border-rose-400'
                              : 'border-slate-700 focus:border-indigo-500'
                          }`}
                        />
                        {testDataError && (
                          <div
                            role="alert"
                            className="mt-1 flex items-start gap-1 text-[11px] leading-snug text-rose-300"
                          >
                            <AlertCircle className="mt-0.5 h-3 w-3 shrink-0 text-rose-400" />
                            <span>{testDataError}</span>
                          </div>
                        )}
                      </td>

                      <td className="px-2 py-2">
                        <textarea
                          rows={3}
                          value={tc.steps}
                          disabled={saving}
                          aria-label={`第 ${rowNum} 行操作步骤`}
                          onChange={(e) => onUpdateRow(row.rowKey, { steps: e.target.value })}
                          placeholder="1. 打开页面&#10;2. 输入数据&#10;3. 点击提交"
                          className="w-full resize-y rounded-md border border-slate-700 bg-slate-900 px-2 py-1.5 leading-relaxed text-slate-200 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
                        />
                      </td>

                      <td className="px-2 py-2">
                        <textarea
                          rows={2}
                          value={tc.expected}
                          disabled={saving}
                          aria-label={`第 ${rowNum} 行预期结果`}
                          onChange={(e) => onUpdateRow(row.rowKey, { expected: e.target.value })}
                          placeholder="预期结果"
                          className="w-full resize-y rounded-md border border-slate-700 bg-slate-900 px-2 py-1.5 leading-relaxed text-slate-200 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
                        />
                      </td>

                      <td className="px-2 py-2 text-center">
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => onDeleteRow(row.rowKey)}
                          className="rounded-md p-1.5 text-slate-500 hover:bg-rose-950 hover:text-rose-400 disabled:opacity-40"
                          title="删除此用例"
                          aria-label={`删除用例：${rowName}`}
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
