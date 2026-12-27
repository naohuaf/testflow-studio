import type {
  ApiExecutorOutput,
  BugTriageOutput,
  NodeExecutionState,
  NodeVerdict,
  RunVerdict,
  WorkflowRun,
} from '../types'

export function normalizeRunVerdict(value: unknown): RunVerdict | null {
  if (value === 'pass' || value === 'block' || value === 'no_cases') {
    return value
  }
  return null
}

export function extractNodeVerdict(state: NodeExecutionState | null | undefined): {
  verdict: NodeVerdict | null
  summary: string | null
} {
  if (!state || !state.output || typeof state.output !== 'object') {
    return { verdict: null, summary: null }
  }
  const out = state.output as Record<string, unknown>

  if (state.node_type === 'ai_bug_triage') {
    const triage = out as unknown as BugTriageOutput
    const gate = typeof triage.gate_status === 'string' ? triage.gate_status.toUpperCase() : ''
    if (gate === 'BLOCK') {
      return {
        verdict: 'block',
        summary:
          typeof triage.gate_reason === 'string' && triage.gate_reason.trim()
            ? triage.gate_reason.trim()
            : '质量门禁拦截 (BLOCK)',
      }
    }
    if (gate === 'PASS' && ((triage.failed_count ?? 0) > 0 || triage.ui_passed === false || triage.upstream_issues?.length)) {
      return { verdict: 'block', summary: '存在失败或上游异常，不放行' }
    }
    if (gate === 'PASS' && triage.total_cases === 0) {
      return { verdict: 'no_cases', summary: '未执行任何接口用例，不放行' }
    }
    if (gate === 'PASS') {
      return {
        verdict: 'pass',
        summary:
          typeof triage.gate_reason === 'string' && triage.gate_reason.trim()
            ? triage.gate_reason.trim()
            : '质量门禁放行 (PASS)',
      }
    }
  }

  if (state.node_type === 'api_executor') {
    const exec = out as unknown as Partial<ApiExecutorOutput>
    const total = typeof exec.total === 'number' ? exec.total : Array.isArray(exec.results) ? exec.results.length : null
    const passed = typeof exec.passed === 'number' ? exec.passed : null
    const failed = typeof exec.failed === 'number' ? exec.failed : null
    const skipped = typeof exec.skipped === 'number' ? exec.skipped : 0

    if (exec.verdict === 'fail' || (typeof failed === 'number' && failed > 0)) {
      const skippedHint = skipped > 0 ? `（含 ${skipped} 跳过）` : ''
      return {
        verdict: 'fail',
        summary:
          passed !== null && total !== null && failed !== null
            ? `${passed}/${total} 通过，${failed} 失败${skippedHint}`
            : '存在失败用例',
      }
    }
    if (exec.verdict === 'no_cases' || total === 0) {
      return { verdict: 'no_cases', summary: '未执行用例 (0 条)' }
    }
    if (exec.verdict === 'pass' || (total !== null && total > 0 && failed === 0)) {
      return {
        verdict: 'pass',
        summary: passed !== null && total !== null ? `${passed}/${total} 通过` : '全部通过',
      }
    }
  }

  if (state.node_type === 'ui_playwright_executor') {
    if (out.ui_passed === false) {
      return {
        verdict: 'fail',
        summary: typeof out.error === 'string' && out.error ? out.error : 'UI 冒烟未通过',
      }
    }
    if (out.ui_passed === true) {
      return { verdict: 'pass', summary: 'UI 冒烟通过' }
    }
  }

  return { verdict: null, summary: null }
}

export function resolveRunVerdict(
  run: Pick<WorkflowRun, 'status' | 'verdict' | 'node_states'> | null | undefined,
  reportVerdict?: RunVerdict | null,
): RunVerdict | null {
  const states = Object.values(run?.node_states ?? {})
  const verdicts = states.map(state => extractNodeVerdict(state).verdict)
  verdicts.push(normalizeRunVerdict(reportVerdict), normalizeRunVerdict(run?.verdict))
  // The run API represents both gate blocks and executor failures as block.
  if (verdicts.includes('block') || verdicts.includes('fail')) return 'block'
  if (verdicts.includes('no_cases')) return 'no_cases'
  if (run?.status !== 'success') return null
  if (reportVerdict === 'pass' || run.verdict === 'pass') return 'pass'
  return states.some((state, i) => state.node_type !== 'ui_playwright_executor' && verdicts[i] === 'pass')
    ? 'pass' : null
}

/**
 * Execution status label (separate from test conclusion/verdict).
 */
export function executionStatusLabel(status: string): string {
  const map: Record<string, string> = {
    pending: '待执行',
    running: '运行中',
    paused: '已暂停',
    paused_for_review: '待审核',
    success: '已完成',
    failed: '失败',
    skipped: '已跳过',
  }
  return map[status] || status
}

/**
 * Execution status badge classes.
 * When `verdict` is `block`/`fail`/`no_cases`, NEVER render green even if legacy status === 'success'.
 */
export function executionStatusBadgeClass(
  status: string,
  verdict?: RunVerdict | NodeVerdict | null,
): string {
  const isBlocked = verdict === 'block' || verdict === 'fail'
  const isNoCases = verdict === 'no_cases'

  switch (status) {
    case 'success':
      if (isBlocked) {
        return 'bg-rose-500/15 text-rose-300 border-rose-500/40'
      }
      if (isNoCases) {
        return 'bg-amber-500/15 text-amber-300 border-amber-500/40'
      }
      return 'bg-slate-800 text-slate-200 border-slate-700'
    case 'failed':
      return 'bg-rose-500/20 text-rose-300 border-rose-500/40'
    case 'running':
      return 'bg-sky-500/20 text-sky-300 border-sky-500/30'
    case 'paused':
    case 'paused_for_review':
      return 'bg-amber-500/20 text-amber-300 border-amber-500/30'
    case 'skipped':
      return 'bg-slate-800 text-slate-400 border-slate-700'
    default:
      return 'bg-slate-800 text-slate-300 border-slate-700'
  }
}

export function verdictLabel(verdict: RunVerdict | NodeVerdict | null | undefined): string {
  switch (verdict) {
    case 'pass':
      return '通过'
    case 'block':
    case 'fail':
      return '拦截'
    case 'no_cases':
      return '未执行'
    default:
      return '—'
  }
}

export function verdictBadgeClass(verdict: RunVerdict | NodeVerdict | null | undefined): string {
  switch (verdict) {
    case 'pass':
      return 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
    case 'block':
    case 'fail':
      return 'bg-rose-500/25 text-rose-200 border-rose-500/60 font-semibold'
    case 'no_cases':
      return 'bg-amber-500/20 text-amber-300 border-amber-500/40'
    default:
      return 'bg-slate-800 text-slate-400 border-slate-700'
  }
}
