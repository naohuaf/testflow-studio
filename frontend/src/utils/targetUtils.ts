import type { FunctionalTargetInfo } from '../types'

export const EMPTY_TARGET_INFO: FunctionalTargetInfo = {
  system_name: '',
  target_url: '',
  environment: '',
  version_build: '',
  test_account: '',
  test_password: '',
  browser_device: '',
}

export const TARGET_FIELD_KEYS: Array<keyof FunctionalTargetInfo> = [
  'system_name',
  'target_url',
  'environment',
  'version_build',
  'test_account',
  'test_password',
  'browser_device',
]

export const TARGET_FIELD_LIMITS: Record<keyof FunctionalTargetInfo, number> = {
  system_name: 200,
  target_url: 2000,
  environment: 100,
  version_build: 200,
  test_account: 200,
  test_password: 1024,
  browser_device: 200,
}

export const TARGET_FIELD_LABELS: Record<keyof FunctionalTargetInfo, string> = {
  system_name: '系统名称',
  target_url: '网页地址',
  environment: '环境',
  version_build: '版本/构建',
  test_account: '测试账号',
  test_password: '测试密码',
  browser_device: '浏览器/设备',
}

export function extractTargetInfo(
  source: Partial<FunctionalTargetInfo> | null | undefined,
): FunctionalTargetInfo {
  return {
    system_name: typeof source?.system_name === 'string' ? source.system_name : '',
    target_url: typeof source?.target_url === 'string' ? source.target_url : '',
    environment: typeof source?.environment === 'string' ? source.environment : '',
    version_build: typeof source?.version_build === 'string' ? source.version_build : '',
    test_account: typeof source?.test_account === 'string' ? source.test_account : '',
    test_password: typeof source?.test_password === 'string' ? source.test_password : '',
    browser_device: typeof source?.browser_device === 'string' ? source.browser_device : '',
  }
}

export function normalizeTargetInfo(target: FunctionalTargetInfo): FunctionalTargetInfo {
  return {
    system_name: target.system_name.trim(),
    target_url: target.target_url.trim(),
    environment: target.environment.trim(),
    version_build: target.version_build.trim(),
    test_account: target.test_account.trim(),
    test_password: target.test_password,
    browser_device: target.browser_device.trim(),
  }
}

export function isTargetInfoEqual(a: FunctionalTargetInfo, b: FunctionalTargetInfo): boolean {
  return (
    a.system_name === b.system_name &&
    a.target_url === b.target_url &&
    a.environment === b.environment &&
    a.version_build === b.version_build &&
    a.test_account === b.test_account &&
    a.test_password === b.test_password &&
    a.browser_device === b.browser_device
  )
}

export function buildTargetPatch(
  baseline: FunctionalTargetInfo,
  draft: FunctionalTargetInfo,
): Partial<FunctionalTargetInfo> {
  const normalizedBase = normalizeTargetInfo(baseline)
  const normalizedDraft = normalizeTargetInfo(draft)
  const patch: Partial<FunctionalTargetInfo> = {}
  for (const key of TARGET_FIELD_KEYS) {
    if (normalizedDraft[key] !== normalizedBase[key]) {
      patch[key] = normalizedDraft[key]
    }
  }
  return patch
}

export function getTargetSignature(target: FunctionalTargetInfo): string {
  return TARGET_FIELD_KEYS.map((key) => target[key]).join('\u0000')
}

export function hasAnyTargetInfo(target: FunctionalTargetInfo): boolean {
  return Boolean(
    target.system_name.trim() ||
      target.target_url.trim() ||
      target.environment.trim() ||
      target.version_build.trim() ||
      target.test_account.trim() ||
      target.test_password.length > 0 ||
      target.browser_device.trim(),
  )
}

/**
 * Only allow http:// or https:// URLs with a non-empty host.
 * Explicitly blocks javascript:, data:, vbscript:, file:, protocol-relative, and hostless URLs.
 */
export function getSafeHttpUrl(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return null
  if (!/^https?:\/\/[^/\s?#]+/i.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.hostname) return null
    return parsed.href
  } catch {
    return null
  }
}

export function validateTargetUrlInput(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.length > TARGET_FIELD_LIMITS.target_url) {
    return `网页地址长度不能超过 ${TARGET_FIELD_LIMITS.target_url} 个字符`
  }
  if (!getSafeHttpUrl(trimmed)) {
    return '网页地址必须以 http:// 或 https:// 开头且包含有效域名/主机名'
  }
  return null
}

export function validateTargetInfo(target: FunctionalTargetInfo): string | null {
  const urlErr = validateTargetUrlInput(target.target_url)
  if (urlErr) return urlErr

  for (const key of TARGET_FIELD_KEYS) {
    const val = key === 'test_password' ? target[key] : target[key].trim()
    const limit = TARGET_FIELD_LIMITS[key]
    if (val.length > limit) {
      return `${TARGET_FIELD_LABELS[key]}长度不能超过 ${limit} 个字符`
    }
  }
  return null
}
