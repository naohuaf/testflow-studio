import { useEffect, useMemo, useState } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Code2,
  ListChecks,
  Loader2,
  Save,
  ShieldAlert,
  Sparkles,
  Tag,
  X,
} from 'lucide-react'
import {
  isAutomationStepsDraftDirty,
  type AutomationStepsDraft,
  type CaseGeneratedStepsMeta,
  type SaveAutomationStepsResult,
  type StepGenerationError,
} from '../hooks/useFunctionalExecution'
import type {
  AutomationHealingEvent,
  AutomationStep,
  FunctionalAutomationStatus,
} from '../types'
import {
  AUTOMATION_GENERATED_REVIEW_HINT,
  AUTOMATION_SAFETY_WARNING,
  SUPPORTED_AUTOMATION_ACTIONS,
  extractStepAccessibleMeta,
  formatAccessibleRoleZh,
  formatAutomationStepZh,
  getGeneratedStepsSourceInfo,
  isAbsentSelectorHealingEvent,
  isSemanticRenameHealingEvent,
  parseAutomationStepsJson,
} from '../utils/automationUtils'
import {
  formatStepOracleSummaryZh,
  formatStepOracleTooltipZh,
  parseStepOracle,
} from '../utils/oracleUtils'

export type { SaveAutomationStepsResult }

interface AutomationStepsPanelProps {
  caseId: string
  steps: AutomationStep[]
  automationStatus: FunctionalAutomationStatus
  failedStep: number | null
  healingEvents?: AutomationHealingEvent[]
  disabled: boolean
  saving: boolean
  generating: boolean
  generateDisabled: boolean
  generateDisabledTitle?: string
  hasTargetUrl: boolean
  draft: AutomationStepsDraft | undefined
  generatedMeta: CaseGeneratedStepsMeta | undefined
  generateError: StepGenerationError | undefined
  onStartEdit: () => void
  onChangeDraft: (jsonText: string) => void
  onCancelEdit: () => void
  onSaveSteps: (steps: AutomationStep[]) => Promise<SaveAutomationStepsResult>
  onGenerateSteps: () => Promise<void>
  onClearGenerateError: () => void
  onEditTarget: () => void
}

export function AutomationStepsPanel({
  caseId,
  steps,
  automationStatus,
  failedStep,
  healingEvents = [],
  disabled,
  saving,
  generating,
  generateDisabled,
  generateDisabledTitle,
  hasTargetUrl,
  draft,
  generatedMeta,
  generateError,
  onStartEdit,
  onChangeDraft,
  onCancelEdit,
  onSaveSteps,
  onGenerateSteps,
  onClearGenerateError,
  onEditTarget,
}: AutomationStepsPanelProps) {
  const editing = Boolean(draft)
  const jsonText = draft?.jsonText ?? ''
  const serverError = draft?.serverError ?? null
  const [expanded, setExpanded] = useState(() => Boolean(draft))

  // Keep panel expanded whenever editing starts or remounts with an existing draft; collapse on caseId switch without draft
  useEffect(() => {
    setExpanded(Boolean(draft))
    // Only reset on caseId change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [caseId])

  useEffect(() => {
    if (editing) {
      setExpanded(true)
    }
  }, [editing])

  // Always expand panel whenever AI generates new steps into the draft (even if already editing & collapsed)
  useEffect(() => {
    if (draft?.openSeq) {
      setExpanded(true)
    }
  }, [draft?.openSeq])

  const parsedPreview = useMemo(() => {
    if (!editing) return null
    return parseAutomationStepsJson(jsonText)
  }, [editing, jsonText])

  const clientError = editing && parsedPreview && !parsedPreview.ok ? parsedPreview.error : null
  const hasUnsavedChanges = useMemo(
    () => isAutomationStepsDraftDirty(draft, steps),
    [draft, steps],
  )

  // Show unsaved AI draft provenance while editing a regenerated draft; fall back to saved metadata on cancel
  const activeGeneratedMeta = draft?.generatedMeta ?? generatedMeta

  const generatedSourceInfo = useMemo(
    () => (activeGeneratedMeta ? getGeneratedStepsSourceInfo(activeGeneratedMeta) : null),
    [activeGeneratedMeta],
  )

  const handleStartEdit = () => {
    if (disabled || saving || generating) return
    setExpanded(true)
    onStartEdit()
  }

  const handleCancelEdit = () => {
    if (saving || generating) return
    onCancelEdit()
  }

  const handleSave = async () => {
    if (disabled || saving || generating) return
    const parsed = parseAutomationStepsJson(jsonText)
    if (!parsed.ok) {
      return
    }
    await onSaveSteps(parsed.steps)
  }

  const healingEventsByStep = useMemo(() => {
    const map = new Map<number, AutomationHealingEvent[]>()
    for (const ev of healingEvents) {
      if (typeof ev.step === 'number' && ev.step >= 1) {
        const list = map.get(ev.step) ?? []
        list.push(ev)
        map.set(ev.step, list)
      }
    }
    return map
  }, [healingEvents])

  const oracleStepCount = useMemo(
    () => steps.filter((step) => parseStepOracle(step).length > 0).length,
    [steps],
  )

  // Only highlight failed step when backend automationStatus is '失败' and failedStep is within current steps bounds
  const hasFailedHighlight =
    automationStatus === '失败' &&
    typeof failedStep === 'number' &&
    failedStep >= 1 &&
    failedStep <= steps.length

  const textareaId = `automation-steps-json-${caseId}`

  const resolvedGenerateTitle =
    generateDisabledTitle ||
    (!hasTargetUrl
      ? '尚未填写被测网页地址，点击后将由服务端校验提示'
      : '使用 AI 根据被测页面与用例生成自动化步骤草稿（不自动保存或运行）')

  return (
    <div className="mt-3 rounded-lg border border-slate-800/90 bg-slate-950/60">
      {/* Collapsible Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className="inline-flex flex-wrap items-center gap-1.5 text-left text-xs font-medium text-slate-200 hover:text-white"
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 text-indigo-400" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
          )}
          <span>自动化步骤</span>
          <span
            className={`rounded-full px-2 py-0.5 font-mono text-[10px] ${
              steps.length > 0
                ? 'bg-indigo-500/15 text-indigo-200'
                : 'bg-slate-800 text-slate-400'
            }`}
          >
            {steps.length > 0 ? `${steps.length} 步` : '未配置'}
          </span>
          {oracleStepCount > 0 && (
            <span
              className="rounded-full border border-emerald-500/35 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-200"
              title="步骤中包含显式步骤级预期（oracle），展开查看或通过「编辑步骤 JSON」修改"
            >
              步骤预期 {oracleStepCount}
            </span>
          )}
          {generatedSourceInfo?.mockBadge && (
            <span
              className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${generatedSourceInfo.mockBadge.badgeClass}`}
              title={generatedSourceInfo.mockBadge.detailTitle}
            >
              {generatedSourceInfo.mockBadge.label}
            </span>
          )}
          {generatedSourceInfo && (
            <span
              className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${generatedSourceInfo.badgeClass}`}
              title={generatedSourceInfo.detailTitle}
            >
              {generatedSourceInfo.label}
            </span>
          )}
          {hasFailedHighlight && (
            <span className="rounded-full border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[10px] font-medium text-rose-300">
              第 {failedStep} 步失败
            </span>
          )}
          {hasUnsavedChanges ? (
            <span className="rounded-full border border-amber-500/50 bg-amber-500/20 px-2 py-0.5 text-[10px] font-medium text-amber-200">
              未保存修改
            </span>
          ) : editing ? (
            <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-200">
              JSON 编辑中
            </span>
          ) : null}
        </button>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={generateDisabled || generating}
            onClick={() => void onGenerateSteps()}
            title={resolvedGenerateTitle}
            className="inline-flex items-center gap-1 rounded-md border border-indigo-500/40 bg-indigo-500/15 px-2.5 py-1 text-[11px] font-medium text-indigo-200 hover:bg-indigo-500/25 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {generating ? (
              <>
                <Loader2 className="h-3 w-3 animate-spin" />
                AI 生成中...
              </>
            ) : (
              <>
                <Sparkles className="h-3 w-3" />
                AI 生成步骤
              </>
            )}
          </button>

          {!editing && (
            <button
              type="button"
              disabled={disabled || saving || generating}
              onClick={handleStartEdit}
              className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-300 hover:border-indigo-500/50 hover:bg-slate-800 hover:text-indigo-200 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Code2 className="h-3 w-3" />
              编辑步骤 JSON
            </button>
          )}
        </div>
      </div>

      {/* Per-case AI step generation error (always visible even when panel is collapsed) */}
      {generateError && (
        <div className="mx-3 mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
            <span className="leading-relaxed">AI 生成步骤失败：{generateError.message}</span>
          </div>
          <div className="flex items-center gap-1.5">
            {generateError.isMissingTargetUrl && (
              <button
                type="button"
                onClick={onEditTarget}
                className="rounded border border-rose-400/40 bg-rose-500/20 px-2 py-0.5 text-[11px] font-medium text-rose-100 hover:bg-rose-500/30"
              >
                去填写网页地址
              </button>
            )}
            <button
              type="button"
              onClick={onClearGenerateError}
              className="rounded p-0.5 text-rose-300 hover:bg-rose-900/60 hover:text-white"
              aria-label="关闭生成步骤错误提示"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Collapsible Body */}
      {expanded && (
        <div className="space-y-3 border-t border-slate-800/80 px-3 py-3 text-xs">
          {/* Safety Warning */}
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-[11px] leading-relaxed text-amber-200">
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
            <span>{AUTOMATION_SAFETY_WARNING}</span>
          </div>

          {/* AI Generated Metadata, Review Reminder & Warnings */}
          {activeGeneratedMeta && generatedSourceInfo && (
            <div className="space-y-2 rounded-lg border border-indigo-500/35 bg-indigo-950/20 px-3 py-2.5 text-[11px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {generatedSourceInfo.mockBadge && (
                    <span
                      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${generatedSourceInfo.mockBadge.badgeClass}`}
                      title={generatedSourceInfo.mockBadge.detailTitle}
                    >
                      {generatedSourceInfo.mockBadge.label}
                    </span>
                  )}
                  <span
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${generatedSourceInfo.badgeClass}`}
                    title={generatedSourceInfo.detailTitle}
                  >
                    <Sparkles className="h-2.5 w-2.5" />
                    {generatedSourceInfo.label}
                  </span>
                  {generatedSourceInfo.kind === 'grounded' &&
                    activeGeneratedMeta.snapshot_elements > 0 && (
                      <span className="font-mono text-[10px] text-slate-400">
                        已读取 {activeGeneratedMeta.snapshot_elements} 个页面元素
                      </span>
                    )}
                </div>
                <span
                  className={`text-[10px] font-medium ${
                    !activeGeneratedMeta.saved
                      ? 'text-indigo-200'
                      : automationStatus === '通过'
                        ? 'text-emerald-300'
                        : automationStatus === '失败'
                          ? 'text-rose-300'
                          : 'text-indigo-200'
                  }`}
                >
                  {!activeGeneratedMeta.saved
                    ? '待审核草稿（未保存、未运行）'
                    : automationStatus === '未运行'
                      ? '已保存（未运行）'
                      : `已保存（已运行：${automationStatus}）`}
                </span>
              </div>

              {(!activeGeneratedMeta.saved || automationStatus === '未运行') && (
                <div className="flex items-start gap-1.5 font-medium text-indigo-100">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                  <span>
                    {AUTOMATION_GENERATED_REVIEW_HINT}
                    {!activeGeneratedMeta.saved
                      ? '；核对下方 JSON 后点击「保存步骤」生效。'
                      : '。'}
                  </span>
                </div>
              )}

              {activeGeneratedMeta.warnings.length > 0 && (
                <div className="rounded-md border border-amber-500/40 bg-amber-950/30 px-2.5 py-2 text-amber-200">
                  <div className="mb-1 flex items-center gap-1.5 font-semibold text-amber-100">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                    <span>生成注意事项（{activeGeneratedMeta.warnings.length} 条）</span>
                  </div>
                  <ul className="list-disc space-y-1 pl-4 leading-relaxed">
                    {activeGeneratedMeta.warnings.map((w, idx) => (
                      <li key={`${caseId}-warn-${idx}`} className="break-words">
                        {w}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {/* Readable Chinese Steps List */}
          {steps.length === 0 ? (
            <div className="rounded-lg border border-dashed border-slate-800 bg-slate-900/40 px-3 py-4 text-center text-[11px] text-slate-500">
              {editing && draft?.fromAi
                ? '当前暂无已保存的自动化步骤，请在下方审核 AI 生成的草稿并点击「保存步骤」'
                : '暂无自动化步骤，点击「AI 生成步骤」自动生成，或点击「编辑步骤 JSON」手动配置'}
            </div>
          ) : (
            <ol className="space-y-1.5">
              {steps.map((step, idx) => {
                const stepNum = idx + 1
                const isFailedStep = hasFailedHighlight && failedStep === stepNum
                const stepHealEvents = healingEventsByStep.get(stepNum) ?? []
                const isHealedStep = !isFailedStep && stepHealEvents.length > 0
                const hasSemanticHeal = stepHealEvents.some(isSemanticRenameHealingEvent)
                const hasAbsentHeal = stepHealEvents.some(isAbsentSelectorHealingEvent)
                const healBadgeLabel = hasAbsentHeal
                  ? '缺失选择器自愈'
                  : hasSemanticHeal
                    ? '语义自愈'
                    : '已自愈'
                const healBadgeTitle = stepHealEvents
                  .map((ev) => {
                    const emptyOld = isAbsentSelectorHealingEvent(ev)
                      ? '（缺失选择器）'
                      : '（空）'
                    return [
                      ev.reason,
                      ev.old || ev.new
                        ? `${ev.old || emptyOld} → ${ev.new || '（空）'}`
                        : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  })
                  .filter(Boolean)
                  .join('\n')
                const accessibleMeta = extractStepAccessibleMeta(step)
                const stepOracles = parseStepOracle(step)
                return (
                  <li
                    key={`${caseId}-step-${stepNum}`}
                    className={`flex items-start gap-2 rounded-md border px-2.5 py-1.5 text-xs ${
                      isFailedStep
                        ? 'border-rose-500/50 bg-rose-950/35 text-rose-100'
                        : isHealedStep
                          ? 'border-indigo-500/35 bg-indigo-950/20 text-slate-200'
                          : 'border-slate-800/80 bg-slate-900/60 text-slate-200'
                    }`}
                  >
                    <span
                      className={`mt-0.5 inline-flex h-4 min-w-[1.25rem] shrink-0 items-center justify-center rounded font-mono text-[10px] font-semibold ${
                        isFailedStep
                          ? 'bg-rose-500/30 text-rose-200'
                          : isHealedStep
                            ? 'bg-indigo-500/20 text-indigo-200'
                            : 'bg-slate-800 text-slate-400'
                      }`}
                    >
                      {stepNum}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="whitespace-pre-wrap break-all leading-relaxed">
                        {formatAutomationStepZh(step)}
                      </div>
                      {accessibleMeta && (
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px]">
                          <Tag className="h-2.5 w-2.5 shrink-0 text-indigo-400" />
                          {accessibleMeta.role && (
                            <span
                              title={`无障碍角色：${accessibleMeta.role}`}
                              className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 font-mono text-slate-300"
                            >
                              角色: {formatAccessibleRoleZh(accessibleMeta.role)}
                            </span>
                          )}
                          {accessibleMeta.label && (
                            <span
                              title={`无障碍标签：${accessibleMeta.label}`}
                              className="rounded border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 text-indigo-200"
                            >
                              标签: {accessibleMeta.label}
                            </span>
                          )}
                          {accessibleMeta.text && (
                            <span
                              title={`控件文本：${accessibleMeta.text}`}
                              className="rounded border border-slate-700 bg-slate-950/60 px-1.5 py-0.5 text-slate-300"
                            >
                              文本: {accessibleMeta.text}
                            </span>
                          )}
                          {accessibleMeta.placeholder && (
                            <span className="rounded border border-slate-700 bg-slate-950/60 px-1.5 py-0.5 text-slate-400">
                              占位: {accessibleMeta.placeholder}
                            </span>
                          )}
                        </div>
                      )}
                      {stepOracles.length > 0 && (
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px]">
                          <ListChecks className="h-2.5 w-2.5 shrink-0 text-emerald-400" />
                          {stepOracles.map((oracleItem, oIdx) => (
                            <span
                              key={`${caseId}-step-${stepNum}-oracle-${oIdx}`}
                              title={formatStepOracleTooltipZh(oracleItem, step.action)}
                              className="rounded border border-emerald-500/30 bg-emerald-950/20 px-1.5 py-0.5 text-emerald-200"
                            >
                              预期：{formatStepOracleSummaryZh(oracleItem, step.action)}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    <span className="shrink-0 rounded bg-slate-950/80 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                      {step.action}
                    </span>
                    {isHealedStep && (
                      <span
                        title={healBadgeTitle || undefined}
                        className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                          hasAbsentHeal
                            ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
                            : hasSemanticHeal
                              ? 'border-sky-500/40 bg-sky-500/15 text-sky-200'
                              : 'border-indigo-500/40 bg-indigo-500/15 text-indigo-200'
                        }`}
                      >
                        {healBadgeLabel}
                      </span>
                    )}
                    {isFailedStep && (
                      <span className="shrink-0 rounded bg-rose-500/25 px-1.5 py-0.5 text-[10px] font-medium text-rose-200">
                        失败步骤
                      </span>
                    )}
                  </li>
                )
              })}
            </ol>
          )}

          {/* JSON Editor */}
          {editing && (
            <div className="space-y-2 rounded-lg border border-indigo-500/35 bg-slate-900/75 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <label
                    htmlFor={textareaId}
                    className="text-[11px] font-semibold text-indigo-200"
                  >
                    自动化步骤 JSON 编辑
                  </label>
                  {draft?.fromAi && (
                    <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200">
                      AI 草稿（保存后生效）
                    </span>
                  )}
                </div>
                <span className="font-mono text-[10px] text-slate-400">
                  支持动作：{SUPPORTED_AUTOMATION_ACTIONS.join(' / ')}
                </span>
              </div>

              <textarea
                id={textareaId}
                rows={8}
                spellCheck={false}
                value={jsonText}
                disabled={saving || disabled || generating}
                onChange={(e) => onChangeDraft(e.target.value)}
                placeholder={`[\n  { "action": "goto", "path": "/demo/hotel" },\n  { "action": "fill", "selector": "#guest-name", "value": "张三" },\n  { "action": "click", "selector": "#submit-booking" },\n  { "action": "assert_text", "text": "预订成功" }\n]`}
                className={`w-full resize-y rounded-lg border bg-slate-950 p-2.5 font-mono text-[11px] leading-relaxed text-slate-100 placeholder:text-slate-600 focus:outline-none disabled:opacity-60 ${
                  clientError || serverError
                    ? 'border-rose-500/60 focus:border-rose-400'
                    : 'border-slate-700 focus:border-indigo-500'
                }`}
              />

              {/* Client-side JSON Parse Error */}
              {clientError && (
                <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 px-2.5 py-2 text-[11px] text-rose-200">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                  <span className="break-all leading-relaxed">{clientError}</span>
                </div>
              )}

              {/* Server 422 / API Error */}
              {serverError && (
                <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 px-2.5 py-2 text-[11px] text-rose-200">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                  <span className="break-all leading-relaxed">
                    服务端校验失败：{serverError}
                  </span>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={saving || generating}
                  onClick={handleCancelEdit}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <X className="h-3.5 w-3.5" />
                  取消
                </button>
                <button
                  type="button"
                  disabled={saving || disabled || generating || Boolean(clientError)}
                  onClick={() => void handleSave()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-indigo-500 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {saving ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      保存中...
                    </>
                  ) : (
                    <>
                      <Save className="h-3.5 w-3.5" />
                      保存步骤
                    </>
                  )}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
