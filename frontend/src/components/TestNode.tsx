import { Handle, Position, type NodeProps } from '@xyflow/react'
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  Clock,
  FileText,
  Globe,
  PauseCircle,
  Play,
  Radar,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  XCircle,
} from 'lucide-react'
import type { NodeStatus, NodeVerdict } from '../types'
import {
  executionStatusBadgeClass,
  executionStatusLabel,
  verdictBadgeClass,
  verdictLabel,
} from '../utils/verdict'

export interface TestNodeData extends Record<string, unknown> {
  label: string
  pluginType: string
  status: NodeStatus
  verdict?: NodeVerdict | null
  verdictSummary?: string | null
  durationMs?: number | null
  error?: string | null
  isMockGenerated?: boolean
  canMockFallback?: boolean
  onOpenReview?: () => void
}

const iconMap: Record<string, typeof FileText> = {
  requirement_input: FileText,
  rea_graybox_scan: Radar,
  ai_case_generator: Bot,
  human_review: UserCheck,
  api_executor: Play,
  ui_playwright_executor: Globe,
  ai_bug_triage: ShieldCheck,
}

const baseStatusStyle: Record<NodeStatus, { border: string; badge: string; label: string }> = {
  pending: {
    border: 'border-slate-700',
    badge: 'bg-slate-800 text-slate-400 border-slate-700',
    label: '待执行',
  },
  running: {
    border: 'border-sky-400 shadow-[0_0_20px_rgba(56,189,248,0.35)]',
    badge: 'bg-sky-500/20 text-sky-300 border-sky-500/30 animate-pulse',
    label: '运行中',
  },
  paused_for_review: {
    border: 'border-amber-400 shadow-[0_0_24px_rgba(251,191,36,0.45)]',
    badge: 'bg-amber-500/20 text-amber-300 border-amber-500/30',
    label: '待人工审核',
  },
  success: {
    border: 'border-emerald-500/80',
    badge: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30',
    label: '已完成',
  },
  failed: {
    border: 'border-rose-500',
    badge: 'bg-rose-500/20 text-rose-300 border-rose-500/40',
    label: '失败',
  },
  skipped: {
    border: 'border-slate-700 opacity-60',
    badge: 'bg-slate-800 text-slate-500 border-slate-700',
    label: '已跳过',
  },
}

function resolveCardBorder(status: NodeStatus, verdict: NodeVerdict | null | undefined): string {
  if (verdict === 'block' || verdict === 'fail') {
    return 'border-rose-500'
  }
  if (verdict === 'no_cases') {
    return 'border-amber-400'
  }
  if (verdict === 'pass') {
    return 'border-emerald-500/80'
  }
  return baseStatusStyle[status].border
}

export function TestNode({ data, selected }: NodeProps) {
  const nodeData = data as TestNodeData
  const Icon = iconMap[nodeData.pluginType] || Bot
  const status = nodeData.status || 'pending'
  const verdict = nodeData.verdict ?? null
  const style = baseStatusStyle[status]
  const borderClass = resolveCardBorder(status, verdict)
  const isBlockedVerdict = verdict === 'block' || verdict === 'fail'

  return (
    <div
      data-node-status={status}
      data-node-verdict={verdict || ''}
      className={`w-64 rounded-xl border-2 bg-slate-900/95 p-3.5 text-slate-100 transition-all ${borderClass} ${
        selected ? 'ring-2 ring-indigo-400/70' : ''
      }`}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!h-3 !w-3 !border-slate-900 !bg-indigo-400"
      />

      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <div
            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
              isBlockedVerdict
                ? 'bg-rose-500/20 text-rose-300'
                : verdict === 'no_cases'
                  ? 'bg-amber-500/20 text-amber-300'
                  : 'bg-indigo-500/15 text-indigo-300'
            }`}
          >
            {isBlockedVerdict && nodeData.pluginType === 'ai_bug_triage' ? (
              <ShieldAlert className="h-4 w-4" />
            ) : (
              <Icon className="h-4 w-4" />
            )}
          </div>
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold">{nodeData.label}</div>
            <div className="truncate text-[11px] text-slate-400">{nodeData.pluginType}</div>
          </div>
        </div>
      </div>

      {/* Execution status row */}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-1">
          <span
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
              verdict ? executionStatusBadgeClass(status, verdict) : style.badge
            }`}
          >
            {!verdict && status === 'success' && <CheckCircle2 className="h-3 w-3" />}
            {status === 'failed' && <XCircle className="h-3 w-3" />}
            {status === 'paused_for_review' && <PauseCircle className="h-3 w-3" />}
            {status === 'pending' && <Clock className="h-3 w-3" />}
            {verdict ? `执行:${executionStatusLabel(status)}` : style.label}
          </span>
          {nodeData.isMockGenerated && (
            <span
              title="本次节点使用 Mock 模式生成用例"
              className="inline-flex items-center rounded-full border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200"
            >
              Mock 生成
            </span>
          )}
        </div>

        {typeof nodeData.durationMs === 'number' && (
          <span className="font-mono text-[11px] text-slate-400">{nodeData.durationMs} ms</span>
        )}
      </div>

      {/* Separate test verdict badge */}
      {verdict && (
        <div className="mt-2 flex items-center justify-between gap-1.5">
          <span
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${verdictBadgeClass(
              verdict,
            )}`}
          >
            {verdict === 'pass' && <CheckCircle2 className="h-3 w-3" />}
            {isBlockedVerdict && <ShieldAlert className="h-3 w-3" />}
            {verdict === 'no_cases' && <AlertCircle className="h-3 w-3" />}
            结论:{verdictLabel(verdict)}
          </span>
        </div>
      )}

      {nodeData.verdictSummary && (
        <div
          className={`mt-1.5 truncate rounded px-2 py-1 text-[11px] ${
            isBlockedVerdict
              ? 'border border-rose-500/35 bg-rose-950/40 text-rose-200'
              : verdict === 'no_cases'
                ? 'border border-amber-500/35 bg-amber-950/30 text-amber-200'
                : 'bg-slate-800/80 text-slate-300'
          }`}
          title={nodeData.verdictSummary}
        >
          {nodeData.verdictSummary}
        </div>
      )}

      {status === 'paused_for_review' && nodeData.onOpenReview && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            nodeData.onOpenReview?.()
          }}
          className="mt-2.5 w-full rounded-lg bg-amber-500 px-2.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
        >
          点击打开人工审核面板
        </button>
      )}

      {nodeData.error && (
        <div
          className="mt-2 rounded border border-rose-500/35 bg-rose-950/60 px-2 py-1 text-[11px] leading-snug text-rose-300"
          title={nodeData.error}
        >
          <div className="line-clamp-3 break-words">{nodeData.error}</div>
          {status === 'failed' && nodeData.pluginType === 'ai_case_generator' && (
            <div className="mt-1 text-[10px] font-medium text-amber-200">
              {nodeData.canMockFallback
                ? '点击查看完整诊断 / 改用 Mock 重跑'
                : '点击查看完整错误详情'}
            </div>
          )}
        </div>
      )}

      <Handle
        type="source"
        position={Position.Right}
        className="!h-3 !w-3 !border-slate-900 !bg-indigo-400"
      />
    </div>
  )
}
