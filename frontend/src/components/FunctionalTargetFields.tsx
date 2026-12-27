import { ExternalLink, ShieldAlert } from 'lucide-react'
import type { FunctionalTargetInfo } from '../types'
import {
  TARGET_FIELD_LIMITS,
  getSafeHttpUrl,
  validateTargetUrlInput,
} from '../utils/targetUtils'

interface SafeTargetUrlLinkProps {
  url: string | null | undefined
  className?: string
  emptyText?: string
  label?: string
}

export function SafeTargetUrlLink({
  url,
  className = '',
  emptyText = '未填写',
  label,
}: SafeTargetUrlLinkProps) {
  const raw = (url ?? '').trim()
  if (!raw) {
    return <span className="text-slate-500">{emptyText}</span>
  }

  const safeHref = getSafeHttpUrl(raw)
  if (!safeHref) {
    return (
      <span className={`inline-flex items-center gap-1 break-all text-slate-400 ${className}`}>
        <span>{raw}</span>
        <span className="shrink-0 rounded border border-amber-500/30 bg-amber-500/10 px-1 py-0.5 text-[10px] text-amber-300">
          非 http/https 链接
        </span>
      </span>
    )
  }

  return (
    <a
      href={safeHref}
      target="_blank"
      rel="noopener noreferrer"
      className={`inline-flex items-center gap-1 break-all text-indigo-300 underline decoration-indigo-400/50 underline-offset-2 hover:text-indigo-200 hover:decoration-indigo-300 ${className}`}
      title={`在新标签页打开：${safeHref}`}
    >
      <span>{label || raw}</span>
      <ExternalLink className="h-3 w-3 shrink-0" />
    </a>
  )
}

interface FunctionalTargetFieldsProps {
  idPrefix: string
  value: FunctionalTargetInfo
  disabled?: boolean
  onChange: (patch: Partial<FunctionalTargetInfo>) => void
}

const TEST_PASSWORD_PLAINTEXT_WARNING = '仅填测试账号密码，明文保存在本机。'

export function FunctionalTargetFields({
  idPrefix,
  value,
  disabled = false,
  onChange,
}: FunctionalTargetFieldsProps) {
  const urlValidationError = validateTargetUrlInput(value.target_url)
  const safePreviewUrl = getSafeHttpUrl(value.target_url)
  const envListId = `${idPrefix}-env-suggestions`

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <div>
        <label
          htmlFor={`${idPrefix}-system-name`}
          className="mb-1 block text-xs font-medium text-slate-300"
        >
          系统名称
        </label>
        <input
          id={`${idPrefix}-system-name`}
          type="text"
          value={value.system_name}
          maxLength={TARGET_FIELD_LIMITS.system_name}
          disabled={disabled}
          onChange={(e) => onChange({ system_name: e.target.value })}
          placeholder="例如：酒店预订系统 / 商城后台"
          className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
        />
      </div>

      <div className="sm:col-span-2 lg:col-span-2">
        <div className="mb-1 flex items-center justify-between gap-2">
          <label
            htmlFor={`${idPrefix}-target-url`}
            className="text-xs font-medium text-slate-300"
          >
            网页地址（URL）
          </label>
          {safePreviewUrl && (
            <a
              href={safePreviewUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-[11px] text-indigo-300 hover:text-indigo-200"
            >
              打开网页
              <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>
        <input
          id={`${idPrefix}-target-url`}
          type="text"
          inputMode="url"
          value={value.target_url}
          maxLength={TARGET_FIELD_LIMITS.target_url}
          disabled={disabled}
          onChange={(e) => onChange({ target_url: e.target.value })}
          placeholder="例如：https://uat.example.com/booking（仅支持 http:// 或 https://）"
          className={`w-full rounded-lg border bg-slate-950 px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none disabled:opacity-60 ${
            urlValidationError
              ? 'border-rose-500/70 focus:border-rose-400'
              : 'border-slate-700 focus:border-indigo-500'
          }`}
        />
        {urlValidationError && (
          <p className="mt-1 text-[11px] text-rose-300">{urlValidationError}</p>
        )}
      </div>

      <div>
        <label
          htmlFor={`${idPrefix}-environment`}
          className="mb-1 block text-xs font-medium text-slate-300"
        >
          环境
        </label>
        <input
          id={`${idPrefix}-environment`}
          type="text"
          list={envListId}
          value={value.environment}
          maxLength={TARGET_FIELD_LIMITS.environment}
          disabled={disabled}
          onChange={(e) => onChange({ environment: e.target.value })}
          placeholder="SIT / UAT / 生产 / 本地演示"
          className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
        />
        <datalist id={envListId}>
          <option value="本地演示" />
          <option value="SIT" />
          <option value="UAT" />
          <option value="预发布" />
          <option value="生产" />
        </datalist>
      </div>

      <div>
        <label
          htmlFor={`${idPrefix}-version-build`}
          className="mb-1 block text-xs font-medium text-slate-300"
        >
          版本/构建
        </label>
        <input
          id={`${idPrefix}-version-build`}
          type="text"
          value={value.version_build}
          maxLength={TARGET_FIELD_LIMITS.version_build}
          disabled={disabled}
          onChange={(e) => onChange({ version_build: e.target.value })}
          placeholder="例如：v2.4.0 / build-1024"
          className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
        />
      </div>

      <div>
        <label
          htmlFor={`${idPrefix}-browser-device`}
          className="mb-1 block text-xs font-medium text-slate-300"
        >
          浏览器/设备
        </label>
        <input
          id={`${idPrefix}-browser-device`}
          type="text"
          value={value.browser_device}
          maxLength={TARGET_FIELD_LIMITS.browser_device}
          disabled={disabled}
          onChange={(e) => onChange({ browser_device: e.target.value })}
          placeholder="例如：Chrome / Safari iOS 18"
          className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
        />
      </div>

      <div className="grid grid-cols-1 gap-3 sm:col-span-2 sm:grid-cols-2 lg:col-span-3">
        <div>
          <label
            htmlFor={`${idPrefix}-test-account`}
            className="mb-1 block text-xs font-medium text-slate-300"
          >
            测试账号
          </label>
          <input
            id={`${idPrefix}-test-account`}
            type="text"
            autoComplete="off"
            value={value.test_account}
            maxLength={TARGET_FIELD_LIMITS.test_account}
            disabled={disabled}
            onChange={(e) => onChange({ test_account: e.target.value })}
            placeholder="例如：demo_guest / standard_user"
            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
          />
        </div>

        <div>
          <label
            htmlFor={`${idPrefix}-test-password`}
            className="mb-1 block text-xs font-medium text-slate-300"
          >
            测试密码
          </label>
          <input
            id={`${idPrefix}-test-password`}
            type="text"
            autoComplete="off"
            value={value.test_password}
            maxLength={TARGET_FIELD_LIMITS.test_password}
            disabled={disabled}
            onChange={(e) => onChange({ test_password: e.target.value })}
            placeholder="例如：secret_sauce（留空则不自动填密码）"
            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
          />
          <p className="mt-1 flex items-center gap-1 text-[11px] text-amber-300">
            <ShieldAlert className="h-3 w-3 shrink-0" />
            <span>{TEST_PASSWORD_PLAINTEXT_WARNING}</span>
          </p>
        </div>
      </div>
    </div>
  )
}
