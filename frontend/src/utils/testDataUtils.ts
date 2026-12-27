export interface ParseTestDataSuccess {
  ok: true
  data: Record<string, string>
}

export interface ParseTestDataFailure {
  ok: false
  error: string
  lineNumber: number
  lineContent: string
}

export type ParseTestDataResult = ParseTestDataSuccess | ParseTestDataFailure

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/

export function getTestDataEntries(
  testData?: Record<string, string> | null,
): Array<[string, string]> {
  if (!testData || typeof testData !== 'object' || Array.isArray(testData)) {
    return []
  }
  return Object.entries(testData).filter(
    ([key, value]) => typeof key === 'string' && key.trim().length > 0 && typeof value === 'string',
  )
}

export function hasTestData(testData?: Record<string, string> | null): boolean {
  return getTestDataEntries(testData).length > 0
}

export function formatTestDataLines(testData?: Record<string, string> | null): string {
  const entries = getTestDataEntries(testData)
  if (entries.length === 0) return ''
  return entries.map(([key, value]) => `${key}=${value}`).join('\n')
}

export function getTestDataSearchText(testData?: Record<string, string> | null): string {
  const entries = getTestDataEntries(testData)
  if (entries.length === 0) return ''
  return entries.map(([key, value]) => `${key}=${value}`).join(' ').toLowerCase()
}

export function parseTestDataLines(rawText: string): ParseTestDataResult {
  if (!rawText || !rawText.trim()) {
    return { ok: true, data: {} }
  }

  const lines = rawText.split(/\r?\n/)
  const data: Record<string, string> = {}
  let count = 0

  for (let i = 0; i < lines.length; i += 1) {
    const lineNumber = i + 1
    const line = lines[i]
    if (!line.trim()) continue

    const eqIndex = line.indexOf('=')
    if (eqIndex === -1) {
      return {
        ok: false,
        error: `第 ${lineNumber} 行缺少 "="，请按 key=value 格式填写（如 username=standard_user）`,
        lineNumber,
        lineContent: line,
      }
    }

    const key = line.slice(0, eqIndex).trim()
    const value = line.slice(eqIndex + 1)

    if (!key) {
      return {
        ok: false,
        error: `第 ${lineNumber} 行键名不能为空，请按 key=value 格式填写`,
        lineNumber,
        lineContent: line,
      }
    }

    if (key.length > 200) {
      return {
        ok: false,
        error: `第 ${lineNumber} 行键名「${key.slice(0, 20)}...」超过 200 个字符`,
        lineNumber,
        lineContent: line,
      }
    }

    if (CONTROL_CHARS_RE.test(key)) {
      return {
        ok: false,
        error: `第 ${lineNumber} 行键名包含无效控制字符`,
        lineNumber,
        lineContent: line,
      }
    }

    if (Object.prototype.hasOwnProperty.call(data, key)) {
      return {
        ok: false,
        error: `第 ${lineNumber} 行键名「${key}」重复`,
        lineNumber,
        lineContent: line,
      }
    }

    if (value.length > 2000) {
      return {
        ok: false,
        error: `第 ${lineNumber} 行「${key}」的值超过 2000 个字符`,
        lineNumber,
        lineContent: line,
      }
    }

    if (CONTROL_CHARS_RE.test(value)) {
      return {
        ok: false,
        error: `第 ${lineNumber} 行「${key}」的值包含无效控制字符`,
        lineNumber,
        lineContent: line,
      }
    }

    count += 1
    if (count > 50) {
      return {
        ok: false,
        error: '测试数据最多包含 50 个字段',
        lineNumber,
        lineContent: line,
      }
    }

    data[key] = value
  }

  return { ok: true, data }
}
