import { ArrowRight, Lightbulb, Sparkles, Stethoscope, Tag, Wrench } from 'lucide-react'
import type { AutomationHealingEvent } from '../types'
import {
  AUTOMATION_HEALING_HONEST_NOTE,
  extractHealingEventEvidence,
  formatAccessibleRoleZh,
  formatHealingConfidence,
  formatHealingEventKindZh,
  getFailureCategoryBadgeClass,
  getFailureKindBadgeClass,
  getHealingEventPhaseChip,
  isAbsentSelectorHealingEvent,
  isLlmFallbackHealingEvent,
  isPreRepairEvent,
  isSemanticRenameHealingEvent,
  summarizeHealingEvents,
} from '../utils/automationUtils'

interface FailureCategoryBadgeProps {
  category: string | null | undefined
  className?: string
}

export function FailureCategoryBadge({
  category,
  className = '',
}: FailureCategoryBadgeProps) {
  const normalized = (category ?? '').trim()
  if (!normalized) return null

  return (
    <span
      title={`失败归因：${normalized}`}
      className={`inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[10px] font-medium ${getFailureCategoryBadgeClass(
        normalized,
      )} ${className}`.trim()}
    >
      {normalized}
    </span>
  )
}

interface FailureDiagnosisPanelProps {
  category?: string | null
  failureKind?: string | null
  diagnosis?: string | null
  secondaryDiagnosis?: string | null
  suggestion?: string | null
  className?: string
}

export function FailureDiagnosisPanel({
  category,
  failureKind,
  diagnosis,
  secondaryDiagnosis,
  suggestion,
  className = '',
}: FailureDiagnosisPanelProps) {
  const normalizedCategory = (category ?? '').trim()
  const normalizedKind = (failureKind ?? '').trim()
  const normalizedDiagnosis = (diagnosis ?? '').trim()
  const normalizedSecondary = (secondaryDiagnosis ?? '').trim()
  const normalizedSuggestion = (suggestion ?? '').trim()

  if (!normalizedCategory && !normalizedDiagnosis && !normalizedSuggestion) {
    return null
  }

  const showDistinctKind = Boolean(
    normalizedKind && normalizedKind !== normalizedCategory,
  )
  const showSecondary = Boolean(
    normalizedSecondary && normalizedSecondary !== normalizedDiagnosis,
  )

  return (
    <div
      className={`rounded-md border border-amber-500/35 bg-amber-950/25 px-2.5 py-2 text-xs text-amber-200 ${className}`.trim()}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Stethoscope className="h-3.5 w-3.5 shrink-0 text-amber-400" />
        <span className="font-semibold text-amber-100">失败诊断</span>
        {normalizedCategory && <FailureCategoryBadge category={normalizedCategory} />}
        {showDistinctKind && (
          <span
            className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${getFailureKindBadgeClass(
              normalizedKind,
            )}`}
          >
            {normalizedKind}
          </span>
        )}
      </div>

      {normalizedDiagnosis && (
        <div className="mt-1 whitespace-pre-wrap break-words leading-relaxed text-amber-200">
          {normalizedDiagnosis}
        </div>
      )}

      {showSecondary && (
        <div className="mt-1 whitespace-pre-wrap break-words border-t border-amber-500/25 pt-1 text-[11px] leading-relaxed text-amber-200">
          {normalizedSecondary}
        </div>
      )}

      {normalizedSuggestion && (
        <div className="mt-1.5 flex items-start gap-1.5 rounded border border-slate-800/80 bg-slate-950/60 px-2 py-1.5 text-[11px] leading-relaxed text-slate-200">
          <Lightbulb className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
          <div className="min-w-0 whitespace-pre-wrap break-words">
            <span className="font-semibold text-amber-100">建议处理：</span>
            <span>{normalizedSuggestion}</span>
          </div>
        </div>
      )}
    </div>
  )
}

interface HealingSummaryBadgeProps {
  events: AutomationHealingEvent[] | null | undefined
  variant?: 'inline' | 'pill'
  className?: string
}

export function HealingSummaryBadge({
  events,
  variant = 'inline',
  className = '',
}: HealingSummaryBadgeProps) {
  const summary = summarizeHealingEvents(events)
  if (summary.total === 0) return null

  const isPreRepairOnly = summary.preRepairCount > 0 && summary.runtimeCount === 0
  if (variant === 'pill') {
    const pillColor = isPreRepairOnly
      ? 'border-sky-500/40 bg-sky-500/15 text-sky-100'
      : 'border-indigo-500/40 bg-indigo-500/15 text-indigo-100'
    const iconColor = isPreRepairOnly ? 'text-sky-300' : 'text-indigo-400'
    return (
      <span
        title={summary.title}
        className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${pillColor} ${className}`.trim()}
      >
        <Wrench className={`h-3 w-3 ${iconColor}`} />
        {summary.label}
      </span>
    )
  }

  const inlineColor = isPreRepairOnly
    ? 'border-sky-500/40 bg-sky-500/15 text-sky-200'
    : 'border-indigo-500/40 bg-indigo-500/15 text-indigo-200'

  return (
    <span
      title={summary.title}
      className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium ${inlineColor} ${className}`.trim()}
    >
      <Wrench className="h-2.5 w-2.5" />
      {summary.label}
    </span>
  )
}

interface HealingEventsListProps {
  events: AutomationHealingEvent[]
  keyPrefix: string
}

export function HealingEventsList({ events, keyPrefix }: HealingEventsListProps) {
  if (events.length === 0) return null

  return (
    <ul className="space-y-1.5">
      {events.map((ev, evIdx) => {
        const kindLabel = formatHealingEventKindZh(ev.kind, ev)
        const phaseChip = getHealingEventPhaseChip(ev)
        const isPreRunKind = isPreRepairEvent(ev) || kindLabel === '运行前修复'
        const isSemanticRename = isSemanticRenameHealingEvent(ev)
        const isAbsentSelector = isAbsentSelectorHealingEvent(ev)
        const isLlmFallback = isLlmFallbackHealingEvent(ev)
        const evidence = extractHealingEventEvidence(ev)
        const confidenceLabel = formatHealingConfidence(ev)
        const showSemanticChip = isSemanticRename && kindLabel !== '语义选择器自愈'
        const showAbsentChip = isAbsentSelector && kindLabel !== '缺失选择器自愈'
        const oldTrimmed = typeof ev.old === 'string' ? ev.old.trim() : ''
        const newTrimmed = typeof ev.new === 'string' ? ev.new.trim() : ''
        const hasDiff = Boolean(oldTrimmed || newTrimmed)
        const emptyOldLabel = isAbsentSelector ? '（缺失选择器）' : '（空）'
        return (
          <li
            key={`${keyPrefix}-heal-${ev.step ?? 'x'}-${evIdx}`}
            className="rounded border border-slate-800/80 bg-slate-900/60 px-2.5 py-1.5 text-[11px]"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              {typeof ev.step === 'number' && ev.step > 0 && (
                <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-300">
                  第 {ev.step} 步
                </span>
              )}
              {phaseChip && (
                <span
                  className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                    phaseChip.isPreRun
                      ? 'border-sky-500/40 bg-sky-500/15 text-sky-200'
                      : 'border-slate-700 bg-slate-800 text-slate-300'
                  }`}
                >
                  {phaseChip.label}
                </span>
              )}
              <span
                className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                  isPreRunKind
                    ? 'border-sky-500/35 bg-sky-500/15 text-sky-200'
                    : isAbsentSelector
                      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
                      : 'border-indigo-500/35 bg-indigo-500/15 text-indigo-200'
                }`}
              >
                {kindLabel}
              </span>
              {showSemanticChip && (
                <span
                  title="通过语义同义词 / 角色 / 标签匹配修复已重命名的选择器"
                  className="rounded border border-sky-500/40 bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-200"
                >
                  语义重命名
                </span>
              )}
              {showAbsentChip && (
                <span
                  title="依据步骤记录的无障碍标签 / 角色证据修复缺失的选择器"
                  className="rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-200"
                >
                  缺失选择器自愈
                </span>
              )}
              {isLlmFallback && (
                <span
                  title="规则匹配未唯一命中，由模型兜底定位候选控件"
                  className="inline-flex items-center gap-0.5 rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200"
                >
                  <Sparkles className="h-2.5 w-2.5" />
                  LLM 兜底
                </span>
              )}
              {confidenceLabel && (
                <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                  匹配度 {confidenceLabel}
                </span>
              )}
              {ev.reason && (
                <span className="leading-relaxed text-slate-200">{ev.reason}</span>
              )}
            </div>
            {evidence && (
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-slate-300">
                <Tag className="h-2.5 w-2.5 shrink-0 text-indigo-400" />
                {evidence.role && (
                  <span className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 font-mono text-slate-300">
                    角色: {formatAccessibleRoleZh(evidence.role)}
                  </span>
                )}
                {evidence.label && (
                  <span className="rounded border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 text-indigo-200">
                    标签: {evidence.label}
                  </span>
                )}
                {evidence.text && (
                  <span className="rounded border border-slate-700 bg-slate-950/60 px-1.5 py-0.5 text-slate-300">
                    文本: {evidence.text}
                  </span>
                )}
                {evidence.detail && (
                  <span className="break-words text-slate-400">
                    依据: {evidence.detail}
                  </span>
                )}
              </div>
            )}
            {hasDiff && (
              <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                <span className="break-all rounded border border-rose-500/30 bg-rose-950/25 px-1.5 py-0.5 text-rose-200">
                  {oldTrimmed || emptyOldLabel}
                </span>
                <ArrowRight className="h-3 w-3 shrink-0 text-slate-400" />
                <span className="break-all rounded border border-emerald-500/30 bg-emerald-950/20 px-1.5 py-0.5 text-emerald-200">
                  {newTrimmed || '（空）'}
                </span>
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )
}

interface HealingEventsPanelProps {
  events: AutomationHealingEvent[]
  keyPrefix: string
  className?: string
}

export function HealingEventsPanel({
  events,
  keyPrefix,
  className = '',
}: HealingEventsPanelProps) {
  if (events.length === 0) return null

  return (
    <div
      className={`space-y-2 rounded-md border border-indigo-500/35 bg-indigo-950/20 px-2.5 py-2 text-xs ${className}`.trim()}
    >
      <div className="flex flex-wrap items-center gap-2">
        <HealingSummaryBadge events={events} variant="pill" />
        <span className="text-[11px] text-slate-400">
          {AUTOMATION_HEALING_HONEST_NOTE}
        </span>
      </div>
      <HealingEventsList events={events} keyPrefix={keyPrefix} />
    </div>
  )
}
