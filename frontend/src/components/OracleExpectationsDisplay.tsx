import { ListChecks } from 'lucide-react'
import {
  formatOracleKindZh,
  formatOraclePolarityZh,
  type ParsedCaseOracle,
} from '../utils/oracleUtils'

interface OracleExpectationsDisplayProps {
  parsed: ParsedCaseOracle
  compact?: boolean
}

function polarityBadgeClass(tone: 'positive' | 'negative' | 'neutral'): string {
  if (tone === 'negative') {
    return 'border-rose-500/40 bg-rose-500/15 text-rose-200'
  }
  if (tone === 'positive') {
    return 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
  }
  return 'border-slate-700 bg-slate-800 text-slate-300'
}

/**
 * Strictly read-only, lossless display for optional case-level oracle payloads.
 * Returns null whenever no real oracle assertion is present.
 */
export function OracleExpectationsDisplay({
  parsed,
  compact = false,
}: OracleExpectationsDisplayProps) {
  if (!parsed.hasOracle || parsed.items.length === 0) {
    return null
  }

  const casePolarity = formatOraclePolarityZh(parsed.polarity)

  return (
    <div
      className={`mt-2 rounded-md border border-indigo-500/35 bg-indigo-950/20 ${
        compact ? 'px-2 py-1.5' : 'px-2.5 py-2'
      }`}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <ListChecks className="h-3 w-3 shrink-0 text-indigo-400" />
        <span className="text-[10px] font-semibold text-indigo-200">
          结构化预期 ({parsed.items.length})
        </span>
        {casePolarity && (
          <span
            className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${polarityBadgeClass(
              casePolarity.tone,
            )}`}
          >
            {casePolarity.label}
          </span>
        )}
      </div>

      {parsed.summary && (
        <div className="mt-1 text-[11px] leading-relaxed text-slate-300">
          {parsed.summary}
        </div>
      )}

      <ul className="mt-1.5 space-y-1">
        {parsed.items.map((item, idx) => {
          const pol = formatOraclePolarityZh(item.polarity)
          return (
            <li
              key={`oracle-item-${item.step ?? 'x'}-${idx}`}
              className="rounded border border-slate-800/80 bg-slate-900/60 px-2 py-1 text-[11px] leading-snug text-slate-200"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                {item.step !== null && (
                  <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-300">
                    步骤 {item.step}
                  </span>
                )}
                {item.kind && (
                  <span className="rounded border border-sky-500/35 bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-200">
                    {formatOracleKindZh(item.kind)}
                  </span>
                )}
                {pol && (
                  <span
                    className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${polarityBadgeClass(
                      pol.tone,
                    )}`}
                  >
                    {pol.label}
                  </span>
                )}
                {item.role && (
                  <span className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                    角色: {item.role}
                  </span>
                )}
                {item.target && (
                  <span className="break-all rounded bg-slate-950/80 px-1.5 py-0.5 font-mono text-[10px] text-indigo-200">
                    {item.target}
                  </span>
                )}
                {item.expected && (
                  <span className="break-words text-emerald-200">「{item.expected}」</span>
                )}
                {item.extraEntries.map(([key, val]) => (
                  <span
                    key={`extra-${idx}-${key}`}
                    className="break-all rounded border border-slate-700 bg-slate-950/70 px-1.5 py-0.5 font-mono text-[10px] text-slate-300"
                  >
                    {key}: {val}
                  </span>
                ))}
              </div>

              {item.forbidden.length > 0 && (
                <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px] text-rose-200">
                  <span className="font-medium text-rose-300">禁止包含：</span>
                  {item.forbidden.map((f, fIdx) => (
                    <span
                      key={`forbid-${idx}-${fIdx}`}
                      className="rounded border border-rose-500/30 bg-rose-950/25 px-1.5 py-0.5"
                    >
                      {f}
                    </span>
                  ))}
                </div>
              )}

              {item.description && (
                <div className="mt-0.5 break-words text-[10px] text-slate-400">
                  {item.description}
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
