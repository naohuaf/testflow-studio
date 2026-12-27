import { useEffect, useState } from 'react'
import { ExternalLink, ImageOff, X } from 'lucide-react'
import type { ScreenshotArtifact, WorkflowRun } from '../types'

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp)(\?.*)?$/i

function isLikelyImageUrl(val: string): boolean {
  if (!val) return false
  return (
    val.startsWith('data:image/') ||
    IMAGE_EXT_RE.test(val) ||
    val.includes('/artifacts/')
  )
}

export function extractScreenshotsFromOutput(
  nodeId: string,
  label: string,
  output: Record<string, unknown> | null | undefined,
): ScreenshotArtifact[] {
  if (!output || typeof output !== 'object') return []
  const items: ScreenshotArtifact[] = []
  const seen = new Set<string>()

  const pushUrl = (url: unknown, itemLabel?: string) => {
    if (typeof url !== 'string' || !url.trim()) return
    const trimmed = url.trim()
    if (seen.has(trimmed)) return
    seen.add(trimmed)
    items.push({
      url: trimmed,
      label: itemLabel || label || nodeId,
      nodeId,
    })
  }

  pushUrl(output.screenshot_url, `${label} 截图`)
  pushUrl(output.ui_screenshot_url, `${label} UI 截图`)
  if (typeof output.screenshot === 'string' && isLikelyImageUrl(output.screenshot)) {
    pushUrl(output.screenshot, `${label} 截图`)
  }

  const arrays = [output.screenshots, output.artifacts]
  for (const arr of arrays) {
    if (!Array.isArray(arr)) continue
    arr.forEach((entry, idx) => {
      if (typeof entry === 'string' && isLikelyImageUrl(entry)) {
        pushUrl(entry, `${label} 截图 #${idx + 1}`)
      } else if (entry && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>
        const url = rec.url || rec.screenshot_url || rec.src || rec.path
        const kind = String(rec.type || rec.kind || '').toLowerCase()
        if (
          typeof url === 'string' &&
          (kind === 'screenshot' || kind === 'image' || isLikelyImageUrl(url))
        ) {
          const title = String(rec.label || rec.name || `${label} 截图 #${idx + 1}`)
          pushUrl(url, title)
        }
      }
    })
  }

  return items
}

export function extractScreenshotsFromRun(run: WorkflowRun | null): ScreenshotArtifact[] {
  if (!run?.node_states) return []
  const result: ScreenshotArtifact[] = []
  const seen = new Set<string>()
  for (const state of Object.values(run.node_states)) {
    const found = extractScreenshotsFromOutput(state.node_id, state.label || state.node_id, state.output)
    for (const item of found) {
      if (!seen.has(item.url)) {
        seen.add(item.url)
        result.push(item)
      }
    }
  }
  return result
}

interface ScreenshotLightboxProps {
  artifact: ScreenshotArtifact | null
  onClose: () => void
}

export function ScreenshotLightbox({ artifact, onClose }: ScreenshotLightboxProps) {
  const [imgError, setImgError] = useState(false)

  useEffect(() => {
    setImgError(false)
  }, [artifact?.url])

  useEffect(() => {
    if (!artifact) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [artifact, onClose])

  if (!artifact) return null

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/90 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="flex max-h-[92vh] max-w-[92vw] flex-col overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-4 border-b border-slate-800 px-4 py-3">
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-slate-100">{artifact.label}</div>
            <div className="truncate font-mono text-[11px] text-slate-400">{artifact.url}</div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <a
              href={artifact.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700"
            >
              <ExternalLink className="h-3.5 w-3.5" /> 新窗口打开
            </a>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
              title="关闭 (Esc)"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex flex-1 items-center justify-center overflow-auto bg-slate-950 p-3">
          {imgError ? (
            <div className="flex flex-col items-center gap-2 py-12 text-xs text-slate-400">
              <ImageOff className="h-8 w-8 text-slate-500" />
              <div>截图加载失败，可能文件不存在或已被清理</div>
            </div>
          ) : (
            <img
              src={artifact.url}
              alt={artifact.label}
              onError={() => setImgError(true)}
              className="max-h-[78vh] max-w-full rounded border border-slate-800 object-contain"
            />
          )}
        </div>
      </div>
    </div>
  )
}
