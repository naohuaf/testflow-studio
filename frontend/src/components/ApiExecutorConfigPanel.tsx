import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Save,
  ShieldAlert,
  Trash2,
} from 'lucide-react'
import { api } from '../api'
import type { ApiExecutorCredentialStatus, ApiExecutorEnvironment } from '../types'

export interface EnvDraftRow {
  _key: string
  name: string
  base_url: string
  headers: Record<string, string>
  headersText: string
  headersError: string | null
}

export interface ApiExecutorDraftState {
  rows: EnvDraftRow[]
  activeKey: string | null
  activeEnvironment: string
  errors: string[]
}

interface ApiExecutorConfigPanelProps {
  nodeId: string
  config: Record<string, unknown>
  draft?: ApiExecutorDraftState
  fallbackTargetUrl?: string
  onDraftChange: (nodeId: string, nextDraft: ApiExecutorDraftState) => void
  onUpdateConfig: (patch: Record<string, unknown>) => void
  onNotify: (msg: string) => void
}

interface BoundVaultValue<T> {
  baseUrl: string
  origin: string
  value: T
}

let envKeySeq = 1
function nextEnvKey(): string {
  envKeySeq += 1
  return `env_${envKeySeq}`
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasAuthorityAtSign(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf('://')
  if (schemeEnd === -1) return false
  const rest = rawUrl.slice(schemeEnd + 3)
  const authorityEnd = rest.search(/[/?#]/)
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd)
  return authority.includes('@')
}

function formatHeadersJson(headers: Record<string, string>): string {
  if (Object.keys(headers).length === 0) return ''
  return JSON.stringify(headers, null, 2)
}

export function parseHeadersJsonStrict(text: string): {
  ok: boolean
  value: Record<string, string>
  error: string | null
} {
  const trimmed = text.trim()
  if (!trimmed) {
    return { ok: true, value: {}, error: null }
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed === null) {
      return {
        ok: false,
        value: {},
        error: 'Headers 必须是 JSON 对象，不能为 null（留空表示 {}）',
      }
    }
    if (!isPlainObject(parsed)) {
      return {
        ok: false,
        value: {},
        error: 'Headers 必须是 JSON 对象（如 {"Accept": "application/json"}）',
      }
    }
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (!k.trim()) {
        return { ok: false, value: {}, error: 'Header 名称不能为空' }
      }
      if (typeof v !== 'string') {
        return {
          ok: false,
          value: {},
          error: `Header「${k}」的值必须是字符串`,
        }
      }
      out[k] = v
    }
    return { ok: true, value: out, error: null }
  } catch (err) {
    return {
      ok: false,
      value: {},
      error: `Headers JSON 解析失败：${(err as Error).message}`,
    }
  }
}

export function validateBaseUrl(raw: string): {
  valid: boolean
  origin: string | null
  error: string | null
} {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { valid: false, origin: null, error: 'base_url 不能为空' }
  }
  if (/\s/.test(trimmed)) {
    return { valid: false, origin: null, error: 'base_url 不能包含空白字符' }
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { valid: false, origin: null, error: '仅支持 http:// 或 https:// 协议' }
    }
    if (!parsed.hostname) {
      return { valid: false, origin: null, error: 'base_url 缺少主机名' }
    }
    if (parsed.username || parsed.password || hasAuthorityAtSign(trimmed)) {
      return { valid: false, origin: null, error: 'base_url 禁止包含账号密码（userinfo）' }
    }
    return { valid: true, origin: parsed.origin, error: null }
  } catch {
    return { valid: false, origin: null, error: 'base_url 格式无效，请输入完整 http(s) 地址' }
  }
}

export function validateEnvDraft(rows: EnvDraftRow[], activeEnvironment: string): string[] {
  const errors: string[] = []
  const nameCounts = new Map<string, number>()
  for (const r of rows) {
    const trimmed = r.name.trim()
    if (!trimmed) continue
    nameCounts.set(trimmed, (nameCounts.get(trimmed) || 0) + 1)
  }

  rows.forEach((row, idx) => {
    const trimmedName = row.name.trim()
    const label = trimmedName ? `环境「${trimmedName}」` : `第 ${idx + 1} 个环境`
    if (!trimmedName) {
      errors.push(`${label}：环境名称不能为空`)
    } else if ((nameCounts.get(trimmedName) || 0) > 1) {
      errors.push(`${label}：环境名称重复`)
    }

    const urlCheck = validateBaseUrl(row.base_url)
    if (!urlCheck.valid && urlCheck.error) {
      errors.push(`${label}：${urlCheck.error}`)
    }

    const headersCheck = parseHeadersJsonStrict(row.headersText)
    if (!headersCheck.ok && headersCheck.error) {
      errors.push(`${label}：${headersCheck.error}`)
    }
  })

  if (rows.length > 0) {
    const hasValidActive = rows.some((r) => r.name.trim() !== '' && r.name === activeEnvironment)
    if (!hasValidActive) {
      errors.push(`激活环境「${activeEnvironment || '空'}」未匹配列表中的任何有效环境`)
    }
  }

  return errors
}

function buildRowFromRawEnv(item: Record<string, unknown>): EnvDraftRow {
  const name = typeof item.name === 'string' ? item.name : ''
  const base_url = typeof item.base_url === 'string' ? item.base_url : ''
  let headersText = ''
  let headers: Record<string, string> = {}
  let headersError: string | null = null

  if (item.headers !== undefined) {
    if (isPlainObject(item.headers)) {
      const entries = Object.entries(item.headers)
      if (entries.length === 0) {
        headersText = ''
        headers = {}
        headersError = null
      } else {
        headersText = JSON.stringify(item.headers, null, 2)
        const parsed = parseHeadersJsonStrict(headersText)
        headers = parsed.ok ? parsed.value : {}
        headersError = parsed.error
      }
    } else {
      headersText = JSON.stringify(item.headers, null, 2) ?? String(item.headers)
      const parsed = parseHeadersJsonStrict(headersText)
      headers = parsed.ok ? parsed.value : {}
      headersError = parsed.error
    }
  }

  return {
    _key: nextEnvKey(),
    name,
    base_url,
    headers,
    headersText,
    headersError,
  }
}

export function createDraftStateFromConfig(config: Record<string, unknown>): ApiExecutorDraftState {
  const rawEnvs = config.environments
  const rows: EnvDraftRow[] = Array.isArray(rawEnvs)
    ? rawEnvs
        .filter((item): item is Record<string, unknown> => isPlainObject(item))
        .map((item) => buildRowFromRawEnv(item))
    : []
  const activeEnvironment =
    typeof config.active_environment === 'string' ? config.active_environment : ''
  const matchedActive =
    rows.find((r) => r.name.trim() !== '' && r.name === activeEnvironment) ?? null
  const errors = validateEnvDraft(rows, activeEnvironment)
  return {
    rows,
    activeKey: matchedActive ? matchedActive._key : null,
    activeEnvironment,
    errors,
  }
}

export function validateApiExecutorConfig(config: Record<string, unknown>): string[] {
  const rawEnvs = config.environments
  if (rawEnvs === undefined || rawEnvs === null) {
    return []
  }
  if (!Array.isArray(rawEnvs)) {
    return ['environments 配置必须为数组']
  }
  if (rawEnvs.some((item) => !isPlainObject(item))) {
    return ['environments 包含非对象条目']
  }
  return createDraftStateFromConfig(config).errors
}

function toConfigEnvs(rows: EnvDraftRow[]): ApiExecutorEnvironment[] {
  return rows.map((row) => ({
    name: row.name,
    base_url: row.base_url.trim(),
    headers: row.headers,
  }))
}

export function ApiExecutorConfigPanel({
  nodeId,
  config,
  draft,
  fallbackTargetUrl,
  onDraftChange,
  onUpdateConfig,
  onNotify,
}: ApiExecutorConfigPanelProps) {
  const fallbackDraft = useMemo(() => createDraftStateFromConfig(config), [config])
  const currentDraft = draft ?? fallbackDraft
  const { rows, activeKey, activeEnvironment, errors: draftErrors } = currentDraft

  const commitDraft = useCallback(
    (nextRows: EnvDraftRow[], nextActiveKey: string | null, nextActiveEnvironment: string) => {
      const errors = validateEnvDraft(nextRows, nextActiveEnvironment)
      const nextDraft: ApiExecutorDraftState = {
        rows: nextRows,
        activeKey: nextActiveKey,
        activeEnvironment: nextActiveEnvironment,
        errors,
      }
      onDraftChange(nodeId, nextDraft)
      // Only write into workflow config when ALL environment fields are valid.
      // Invalid headers JSON, empty/duplicate names, or invalid/password-bearing base_url
      // remain strictly in draft state and never enter workflow config.
      if (errors.length === 0) {
        onUpdateConfig({
          environments: toConfigEnvs(nextRows),
          active_environment: nextActiveEnvironment,
        })
      }
    },
    [nodeId, onDraftChange, onUpdateConfig],
  )

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const r of rows) {
      const n = r.name.trim()
      if (!n) continue
      counts.set(n, (counts.get(n) || 0) + 1)
    }
    const dups = new Set<string>()
    for (const [n, c] of counts.entries()) {
      if (c > 1) dups.add(n)
    }
    return dups
  }, [rows])

  const activeRow = useMemo(() => {
    if (activeKey) {
      const byKey = rows.find((r) => r._key === activeKey)
      if (byKey) return byKey
    }
    return rows.find((r) => r.name.trim() !== '' && r.name === activeEnvironment) ?? null
  }, [rows, activeKey, activeEnvironment])

  const hasActiveMismatch =
    rows.length > 0 && !rows.some((r) => r.name.trim() !== '' && r.name === activeEnvironment)

  // Effective base_url for Vault credentials: active environment's base_url, or fallback target_url when no environments configured
  const effectiveBaseUrl = useMemo(() => {
    if (rows.length > 0) {
      return (activeRow?.base_url ?? '').trim()
    }
    return (fallbackTargetUrl ?? '').trim()
  }, [rows.length, activeRow?.base_url, fallbackTargetUrl])

  const effectiveUrlCheck = useMemo(() => validateBaseUrl(effectiveBaseUrl), [effectiveBaseUrl])
  const effectiveOrigin = effectiveUrlCheck.valid ? effectiveUrlCheck.origin : null

  // Vault credential state (passwordInput is strictly ephemeral local state, never written to workflow config)
  const [boundCredentialStatus, setBoundCredentialStatus] =
    useState<BoundVaultValue<ApiExecutorCredentialStatus> | null>(null)
  const [boundStatusError, setBoundStatusError] = useState<BoundVaultValue<string> | null>(null)
  const [boundMutationError, setBoundMutationError] = useState<BoundVaultValue<string> | null>(null)
  const [credentialLoading, setCredentialLoading] = useState(false)
  const [credentialSaving, setCredentialSaving] = useState(false)
  const [credentialClearing, setCredentialClearing] = useState(false)
  const [passwordInput, setPasswordInput] = useState('')
  const [showPassword, setShowPassword] = useState(false)

  const vaultReqSeqRef = useRef(0)
  const statusAbortRef = useRef<AbortController | null>(null)
  const currentVaultContextRef = useRef<{
    nodeId: string
    baseUrl: string
    origin: string | null
  }>({
    nodeId,
    baseUrl: effectiveBaseUrl,
    origin: effectiveOrigin,
  })
  currentVaultContextRef.current = {
    nodeId,
    baseUrl: effectiveBaseUrl,
    origin: effectiveOrigin,
  }

  const isContextStillCurrent = useCallback(
    (seq: number, targetNodeId: string, targetBaseUrl: string, targetOrigin: string) => {
      const cur = currentVaultContextRef.current
      return (
        seq === vaultReqSeqRef.current &&
        cur.nodeId === targetNodeId &&
        cur.baseUrl === targetBaseUrl &&
        cur.origin === targetOrigin
      )
    },
    [],
  )

  const fetchCredentialStatus = useCallback(
    async (
      targetBaseUrl: string,
      targetOrigin: string,
      targetNodeId: string,
      explicitSeq?: number,
    ) => {
      statusAbortRef.current?.abort()
      const controller = new AbortController()
      statusAbortRef.current = controller

      const seq = explicitSeq ?? ++vaultReqSeqRef.current
      if (!isContextStillCurrent(seq, targetNodeId, targetBaseUrl, targetOrigin)) {
        return
      }
      setCredentialLoading(true)
      setBoundStatusError(null)
      try {
        const status = await api.getApiExecutorCredentialStatus(targetBaseUrl, {
          signal: controller.signal,
        })
        if (!isContextStillCurrent(seq, targetNodeId, targetBaseUrl, targetOrigin)) return
        setBoundCredentialStatus({ baseUrl: targetBaseUrl, origin: targetOrigin, value: status })
        setBoundStatusError(null)
      } catch (err) {
        if (!isContextStillCurrent(seq, targetNodeId, targetBaseUrl, targetOrigin)) return
        setBoundCredentialStatus(null)
        setBoundStatusError({
          baseUrl: targetBaseUrl,
          origin: targetOrigin,
          value: (err as Error).message,
        })
      } finally {
        if (statusAbortRef.current === controller) {
          statusAbortRef.current = null
        }
        if (isContextStillCurrent(seq, targetNodeId, targetBaseUrl, targetOrigin)) {
          setCredentialLoading(false)
        }
      }
    },
    [isContextStillCurrent],
  )

  // Immediately reset Vault state & invalidate all in-flight requests whenever node, origin, or base_url changes
  useEffect(() => {
    const seq = ++vaultReqSeqRef.current
    statusAbortRef.current?.abort()
    statusAbortRef.current = null

    setBoundCredentialStatus(null)
    setBoundStatusError(null)
    setBoundMutationError(null)
    setCredentialSaving(false)
    setCredentialClearing(false)
    setPasswordInput('')
    setShowPassword(false)

    if (!effectiveUrlCheck.valid || !effectiveOrigin) {
      setCredentialLoading(false)
      return () => {
        vaultReqSeqRef.current += 1
        statusAbortRef.current?.abort()
        statusAbortRef.current = null
      }
    }

    const reqNodeId = nodeId
    const reqBaseUrl = effectiveBaseUrl
    const reqOrigin = effectiveOrigin
    setCredentialLoading(true)

    const timer = setTimeout(() => {
      void fetchCredentialStatus(reqBaseUrl, reqOrigin, reqNodeId, seq)
    }, 200)

    return () => {
      clearTimeout(timer)
      vaultReqSeqRef.current += 1
      statusAbortRef.current?.abort()
      statusAbortRef.current = null
    }
  }, [nodeId, effectiveOrigin, effectiveBaseUrl, effectiveUrlCheck.valid, fetchCredentialStatus])

  // Derive rendered status/errors strictly bound to current (base_url, origin) so previous env's status never flashes
  const credentialStatus =
    boundCredentialStatus &&
    effectiveUrlCheck.valid &&
    effectiveOrigin &&
    boundCredentialStatus.baseUrl === effectiveBaseUrl &&
    boundCredentialStatus.origin === effectiveOrigin
      ? boundCredentialStatus.value
      : null

  const credentialStatusError =
    boundStatusError &&
    effectiveUrlCheck.valid &&
    effectiveOrigin &&
    boundStatusError.baseUrl === effectiveBaseUrl &&
    boundStatusError.origin === effectiveOrigin
      ? boundStatusError.value
      : null

  const credentialMutationError =
    boundMutationError &&
    effectiveUrlCheck.valid &&
    effectiveOrigin &&
    boundMutationError.baseUrl === effectiveBaseUrl &&
    boundMutationError.origin === effectiveOrigin
      ? boundMutationError.value
      : null

  const handleSelectActive = (row: EnvDraftRow) => {
    commitDraft(rows, row._key, row.name)
  }

  const handleAddEnvironment = () => {
    const existingNames = new Set(rows.map((r) => r.name.trim()))
    let idx = rows.length + 1
    let candidate = `环境 ${idx}`
    while (existingNames.has(candidate)) {
      idx += 1
      candidate = `环境 ${idx}`
    }
    const candidateFallback = (fallbackTargetUrl ?? '').trim()
    const initialBaseUrl = validateBaseUrl(candidateFallback).valid ? candidateFallback : ''
    const newRow: EnvDraftRow = {
      _key: nextEnvKey(),
      name: candidate,
      base_url: initialBaseUrl,
      headers: {},
      headersText: '',
      headersError: null,
    }
    const nextRows = [...rows, newRow]
    const shouldActivate = rows.length === 0 || !activeRow
    commitDraft(
      nextRows,
      shouldActivate ? newRow._key : activeKey,
      shouldActivate ? candidate : activeEnvironment,
    )
  }

  const handleRemoveEnvironment = (index: number) => {
    const target = rows[index]
    const nextRows = rows.filter((_, i) => i !== index)
    let nextActiveKey = activeKey
    let nextActiveEnvironment = activeEnvironment

    if (nextRows.length === 0) {
      nextActiveKey = null
      nextActiveEnvironment = ''
    } else if (
      target &&
      (target._key === activeKey ||
        (!activeKey && target.name !== '' && target.name === activeEnvironment))
    ) {
      nextActiveKey = nextRows[0]._key
      nextActiveEnvironment = nextRows[0].name
    }
    commitDraft(nextRows, nextActiveKey, nextActiveEnvironment)
  }

  const handleUpdateEnvName = (index: number, newName: string) => {
    const target = rows[index]
    const wasActive = Boolean(
      target &&
        (target._key === activeKey ||
          (!activeKey && target.name !== '' && target.name === activeEnvironment)),
    )
    const nextRows = rows.map((r, i) => (i === index ? { ...r, name: newName } : r))
    const nextActiveKey = wasActive && target ? target._key : activeKey
    const nextActiveEnvironment = wasActive ? newName : activeEnvironment
    commitDraft(nextRows, nextActiveKey, nextActiveEnvironment)
  }

  const handleUpdateEnvBaseUrl = (index: number, newBaseUrl: string) => {
    const nextRows = rows.map((r, i) => (i === index ? { ...r, base_url: newBaseUrl } : r))
    commitDraft(nextRows, activeKey, activeEnvironment)
  }

  const handleUpdateEnvHeadersText = (index: number, text: string) => {
    const parsed = parseHeadersJsonStrict(text)
    const nextRows = rows.map((r, i) =>
      i === index
        ? {
            ...r,
            headersText: text,
            headers: parsed.ok ? parsed.value : r.headers,
            headersError: parsed.error,
          }
        : r,
    )
    commitDraft(nextRows, activeKey, activeEnvironment)
  }

  const handleFormatEnvHeaders = (index: number) => {
    const row = rows[index]
    if (!row) return
    const parsed = parseHeadersJsonStrict(row.headersText)
    if (!parsed.ok) return
    const formatted = formatHeadersJson(parsed.value)
    const nextRows = rows.map((r, i) =>
      i === index ? { ...r, headersText: formatted, headers: parsed.value, headersError: null } : r,
    )
    commitDraft(nextRows, activeKey, activeEnvironment)
  }

  const handleSaveCredential = async () => {
    if (
      !effectiveUrlCheck.valid ||
      !effectiveOrigin ||
      !passwordInput ||
      credentialSaving ||
      credentialClearing
    ) {
      return
    }
    const targetNodeId = nodeId
    const targetBaseUrl = effectiveBaseUrl
    const targetOrigin = effectiveOrigin
    const secret = passwordInput

    statusAbortRef.current?.abort()
    statusAbortRef.current = null
    const seq = ++vaultReqSeqRef.current

    setCredentialLoading(false)
    setCredentialSaving(true)
    setBoundMutationError(null)
    try {
      const status = await api.saveApiExecutorCredential(targetBaseUrl, secret)
      if (!isContextStillCurrent(seq, targetNodeId, targetBaseUrl, targetOrigin)) return
      setBoundCredentialStatus({ baseUrl: targetBaseUrl, origin: targetOrigin, value: status })
      setBoundStatusError(null)
      setPasswordInput('')
      setShowPassword(false)
      onNotify('接口凭据已保存到本机加密存储')
    } catch (err) {
      if (!isContextStillCurrent(seq, targetNodeId, targetBaseUrl, targetOrigin)) return
      setBoundMutationError({
        baseUrl: targetBaseUrl,
        origin: targetOrigin,
        value: `保存凭据失败：${(err as Error).message}`,
      })
    } finally {
      if (isContextStillCurrent(seq, targetNodeId, targetBaseUrl, targetOrigin)) {
        setCredentialSaving(false)
      }
    }
  }

  const handleClearCredential = async () => {
    if (
      !effectiveUrlCheck.valid ||
      !effectiveOrigin ||
      !credentialStatus?.saved ||
      credentialSaving ||
      credentialClearing
    ) {
      return
    }
    const targetNodeId = nodeId
    const targetBaseUrl = effectiveBaseUrl
    const targetOrigin = effectiveOrigin

    statusAbortRef.current?.abort()
    statusAbortRef.current = null
    const seq = ++vaultReqSeqRef.current

    setCredentialLoading(false)
    setCredentialClearing(true)
    setBoundMutationError(null)
    try {
      const status = await api.deleteApiExecutorCredential(targetBaseUrl)
      if (!isContextStillCurrent(seq, targetNodeId, targetBaseUrl, targetOrigin)) return
      setBoundCredentialStatus({ baseUrl: targetBaseUrl, origin: targetOrigin, value: status })
      setBoundStatusError(null)
      setPasswordInput('')
      setShowPassword(false)
      onNotify('已清除该环境的本机凭据')
    } catch (err) {
      if (!isContextStillCurrent(seq, targetNodeId, targetBaseUrl, targetOrigin)) return
      setBoundMutationError({
        baseUrl: targetBaseUrl,
        origin: targetOrigin,
        value: `清除凭据失败：${(err as Error).message}`,
      })
    } finally {
      if (isContextStillCurrent(seq, targetNodeId, targetBaseUrl, targetOrigin)) {
        setCredentialClearing(false)
      }
    }
  }

  const credentialBusy = credentialLoading || credentialSaving || credentialClearing
  const storageLabel =
    credentialStatus?.storage === 'keyring'
      ? '本机密钥环 (keyring)'
      : credentialStatus?.storage === 'encrypted-file'
        ? '本机加密文件'
        : ''

  return (
    <div className="space-y-4">
      {/* Validation Blocking Summary */}
      {draftErrors.length > 0 && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-rose-500/50 bg-rose-950/35 px-3 py-2 text-[11px] leading-relaxed text-rose-200"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="font-semibold text-rose-100">
              环境配置存在 {draftErrors.length} 项错误，已阻止保存与运行（非法配置不会写入工作流）：
            </div>
            <ul className="list-disc space-y-0.5 pl-4">
              {draftErrors.map((err, i) => (
                <li key={i} className="break-words">
                  {err}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {/* Quick Active Environment Switcher */}
      <section className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/60 p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
            <Globe className="h-3.5 w-3.5 text-indigo-400" />
            <span>执行环境 ({rows.length})</span>
          </div>
          <button
            type="button"
            onClick={handleAddEnvironment}
            className="inline-flex items-center gap-1 rounded-lg border border-indigo-500/40 bg-indigo-500/15 px-2 py-1 text-[11px] font-medium text-indigo-200 hover:bg-indigo-500/25"
          >
            <Plus className="h-3 w-3" /> 添加环境
          </button>
        </div>

        {rows.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-800 bg-slate-900/40 px-2.5 py-2 text-[11px] leading-relaxed text-slate-400">
            未配置独立环境，执行时将沿用需求节点的 <span className="font-mono">target_url</span>
            {fallbackTargetUrl ? `（${fallbackTargetUrl}）` : ''}。可点击「添加环境」配置多套环境并一键切换。
          </div>
        ) : (
          <div className="space-y-2">
            <div className="text-[11px] text-slate-400">一键切换激活环境：</div>
            <div className="flex flex-wrap gap-1.5">
              {rows.map((row, idx) => {
                const isActive =
                  activeRow !== null
                    ? row._key === activeRow._key
                    : row.name !== '' && row.name === activeEnvironment
                return (
                  <button
                    key={row._key}
                    type="button"
                    onClick={() => handleSelectActive(row)}
                    disabled={!row.name.trim()}
                    title={row.base_url || '未设置 base_url'}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-40 ${
                      isActive
                        ? 'border-indigo-500 bg-indigo-500/20 text-indigo-100'
                        : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-600 hover:bg-slate-800'
                    }`}
                  >
                    <span
                      className={`h-2 w-2 rounded-full ${
                        isActive ? 'bg-emerald-400' : 'bg-slate-500'
                      }`}
                    />
                    <span>{row.name.trim() || `未命名 #${idx + 1}`}</span>
                  </button>
                )
              })}
            </div>

            {hasActiveMismatch && (
              <div className="flex items-start gap-1.5 rounded-lg border border-amber-500/40 bg-amber-950/25 px-2.5 py-1.5 text-[11px] text-amber-200">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                <span>
                  当前激活环境「{activeEnvironment || '空'}」未匹配列表中的任何有效环境，请点击上方按钮选择一个激活环境。
                </span>
              </div>
            )}

            {/* Environment Cards */}
            <div className="space-y-2.5 pt-1">
              {rows.map((row, idx) => {
                const isActive =
                  activeRow !== null
                    ? row._key === activeRow._key
                    : row.name !== '' && row.name === activeEnvironment
                const trimmedName = row.name.trim()
                const nameEmpty = !trimmedName
                const nameDup = Boolean(trimmedName && duplicateNames.has(trimmedName))
                const urlCheck = validateBaseUrl(row.base_url)

                return (
                  <div
                    key={row._key}
                    className={`space-y-2 rounded-xl border p-2.5 ${
                      isActive
                        ? 'border-indigo-500/50 bg-indigo-500/10'
                        : 'border-slate-800 bg-slate-900/60'
                    }`}
                  >
                    {/* Header: Active Radio + Name + Delete */}
                    <div className="flex items-center gap-2">
                      <label
                        className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-[11px] text-slate-300"
                        title="设为激活环境"
                      >
                        <input
                          type="radio"
                          name={`api-executor-active-env-${nodeId}`}
                          checked={isActive}
                          onChange={() => handleSelectActive(row)}
                          disabled={!trimmedName}
                          className="h-3.5 w-3.5 accent-indigo-500"
                        />
                        <span className={isActive ? 'font-semibold text-indigo-200' : 'text-slate-400'}>
                          激活
                        </span>
                      </label>

                      <input
                        value={row.name}
                        onChange={(e) => handleUpdateEnvName(idx, e.target.value)}
                        placeholder="环境名称，如 公共环境 / 本地 Mock"
                        aria-label={`环境 ${idx + 1} 名称`}
                        className={`min-w-0 flex-1 rounded-lg border bg-slate-950 px-2 py-1 text-xs text-slate-100 focus:outline-none ${
                          nameEmpty || nameDup
                            ? 'border-rose-500/70 focus:border-rose-400'
                            : 'border-slate-700 focus:border-indigo-500'
                        }`}
                      />

                      <button
                        type="button"
                        onClick={() => handleRemoveEnvironment(idx)}
                        className="rounded p-1 text-slate-500 hover:bg-rose-950 hover:text-rose-400"
                        title="删除此环境"
                        aria-label={`删除环境 ${row.name || idx + 1}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    {nameEmpty && (
                      <div className="text-[11px] text-rose-300">环境名称不能为空</div>
                    )}
                    {nameDup && (
                      <div className="text-[11px] text-rose-300">环境名称重复，请修改为唯一名称</div>
                    )}

                    {/* base_url */}
                    <div className="space-y-1">
                      <label className="block font-mono text-[10px] text-slate-400">base_url</label>
                      <input
                        value={row.base_url}
                        onChange={(e) => handleUpdateEnvBaseUrl(idx, e.target.value)}
                        placeholder="https://restful-booker.herokuapp.com"
                        spellCheck={false}
                        className={`w-full rounded-lg border bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-100 focus:outline-none ${
                          urlCheck.valid
                            ? 'border-slate-700 focus:border-indigo-500'
                            : 'border-rose-500/70 focus:border-rose-400'
                        }`}
                      />
                      {!urlCheck.valid && urlCheck.error && (
                        <div className="text-[10px] text-rose-300">{urlCheck.error}</div>
                      )}
                    </div>

                    {/* headers JSON */}
                    <div className="space-y-1">
                      <div className="flex items-center justify-between">
                        <label className="font-mono text-[10px] text-slate-400">
                          headers (JSON 对象，留空表示 {'{}'})
                        </label>
                        <button
                          type="button"
                          onClick={() => handleFormatEnvHeaders(idx)}
                          disabled={!row.headersText.trim() || Boolean(row.headersError)}
                          className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] text-slate-300 hover:bg-slate-800 disabled:opacity-40"
                        >
                          格式化
                        </button>
                      </div>
                      <textarea
                        rows={2}
                        value={row.headersText}
                        onChange={(e) => handleUpdateEnvHeadersText(idx, e.target.value)}
                        placeholder='例如：{"Accept": "application/json"}'
                        spellCheck={false}
                        className={`w-full resize-y rounded-lg border bg-slate-950 p-2 font-mono text-[11px] leading-relaxed text-slate-100 focus:outline-none ${
                          row.headersError
                            ? 'border-rose-500/70 focus:border-rose-400'
                            : 'border-slate-700 focus:border-indigo-500'
                        }`}
                      />
                      {row.headersError && (
                        <div className="flex items-center gap-1 text-[10px] text-rose-300">
                          <AlertCircle className="h-3 w-3 shrink-0 text-rose-400" />
                          <span>{row.headersError}</span>
                        </div>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </section>

      {/* Vault Credential Section (bound to active environment base_url) */}
      <section className="space-y-2.5 rounded-xl border border-slate-800 bg-slate-950/60 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
            <Lock className="h-3.5 w-3.5 text-indigo-400" />
            <span>接口凭据（Vault · {'{{password}}'}）</span>
          </div>

          {!effectiveUrlCheck.valid ? (
            <span className="rounded-full border border-slate-700 bg-slate-800 px-2 py-0.5 text-[10px] text-slate-400">
              未配置有效地址
            </span>
          ) : credentialSaving ? (
            <span className="inline-flex items-center gap-1 text-[10px] text-indigo-300">
              <Loader2 className="h-3 w-3 animate-spin" />
              保存中...
            </span>
          ) : credentialClearing ? (
            <span className="inline-flex items-center gap-1 text-[10px] text-slate-300">
              <Loader2 className="h-3 w-3 animate-spin" />
              清除中...
            </span>
          ) : credentialLoading ? (
            <span className="inline-flex items-center gap-1 text-[10px] text-slate-400">
              <Loader2 className="h-3 w-3 animate-spin" />
              检查状态...
            </span>
          ) : credentialStatus?.saved ? (
            <span
              className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-300"
              title={storageLabel ? `存储方式：${storageLabel}` : undefined}
            >
              <CheckCircle2 className="h-3 w-3 shrink-0" />
              已保存{storageLabel ? `（${storageLabel}）` : ''}
            </span>
          ) : credentialStatus ? (
            <span className="rounded-full border border-slate-700 bg-slate-800 px-2 py-0.5 text-[10px] text-slate-400">
              未保存
            </span>
          ) : credentialStatusError ? (
            <span className="inline-flex items-center gap-1 text-[10px] text-rose-300">
              <span>状态未知</span>
              <button
                type="button"
                onClick={() => {
                  if (effectiveOrigin) {
                    void fetchCredentialStatus(effectiveBaseUrl, effectiveOrigin, nodeId)
                  }
                }}
                className="inline-flex items-center gap-0.5 underline hover:text-white"
              >
                <RefreshCw className="h-2.5 w-2.5" />
                重试
              </button>
            </span>
          ) : null}
        </div>

        <div className="rounded-lg border border-slate-800 bg-slate-900/60 px-2.5 py-1.5 text-[11px] text-slate-400">
          <div>
            绑定目标：
            <span className="font-mono text-slate-200">
              {activeRow
                ? activeRow.name.trim() || '未命名环境'
                : rows.length === 0 && fallbackTargetUrl
                  ? '需求节点 target_url'
                  : '未选择激活环境'}
            </span>
          </div>
          <div className="mt-0.5 break-all font-mono text-[10px] text-slate-400">
            {effectiveUrlCheck.valid && effectiveOrigin
              ? `Origin: ${effectiveOrigin}`
              : effectiveUrlCheck.error || '请先为激活环境填写有效的 http(s) base_url'}
          </div>
        </div>

        <div className="space-y-2">
          <div className="relative">
            <input
              id={`api-executor-password-${nodeId}`}
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              value={passwordInput}
              disabled={!effectiveUrlCheck.valid || credentialBusy}
              onChange={(e) => {
                setPasswordInput(e.target.value)
                setBoundMutationError(null)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void handleSaveCredential()
                }
              }}
              placeholder={
                !effectiveUrlCheck.valid
                  ? '请先配置有效的激活环境 base_url'
                  : credentialStatus?.saved
                    ? '已保存凭据（输入新密码并点击保存可覆盖）'
                    : '输入测试密码（对应 {{password}}，保存后立即清空）'
              }
              className="w-full rounded-lg border border-slate-700 bg-slate-950 py-1.5 pl-2.5 pr-8 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
            />
            <button
              type="button"
              disabled={!effectiveUrlCheck.valid || credentialBusy}
              onClick={() => setShowPassword((prev) => !prev)}
              aria-label={showPassword ? '隐藏密码' : '显示密码'}
              title={showPassword ? '隐藏密码' : '显示密码'}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200 disabled:opacity-40"
            >
              {showPassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!effectiveUrlCheck.valid || !passwordInput || credentialBusy}
              onClick={() => void handleSaveCredential()}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-indigo-500/50 bg-indigo-500/15 px-3 py-1.5 text-xs font-medium text-indigo-100 hover:bg-indigo-500/25 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {credentialSaving ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  保存中...
                </>
              ) : (
                <>
                  <Save className="h-3.5 w-3.5" />
                  保存凭据
                </>
              )}
            </button>
            <button
              type="button"
              disabled={!effectiveUrlCheck.valid || !credentialStatus?.saved || credentialBusy}
              onClick={() => void handleClearCredential()}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {credentialClearing ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  清除中...
                </>
              ) : (
                <>
                  <Trash2 className="h-3.5 w-3.5" />
                  清除
                </>
              )}
            </button>
          </div>
        </div>

        <p className="flex items-start gap-1.5 text-[10px] leading-relaxed text-slate-400">
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
          <span>
            用例中通过 <span className="font-mono text-slate-300">{'{{password}}'}</span> 引用凭据；密码按请求 origin 加密存放在本机 Vault，绝不写入工作流配置、日志、报告与导出脚本。
          </span>
        </p>

        {credentialStatusError && (
          <div className="flex items-start gap-1.5 rounded-lg border border-rose-500/40 bg-rose-950/30 px-2.5 py-1.5 text-[11px] text-rose-200">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
            <span>获取凭据状态失败：{credentialStatusError}</span>
          </div>
        )}

        {credentialMutationError && (
          <div className="flex items-start gap-1.5 rounded-lg border border-rose-500/40 bg-rose-950/30 px-2.5 py-1.5 text-[11px] text-rose-200">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
            <span>{credentialMutationError}</span>
          </div>
        )}
      </section>
    </div>
  )
}
