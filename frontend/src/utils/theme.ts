export type ThemeMode = 'dark' | 'light'

export const THEME_STORAGE_KEY = 'testflow-studio-theme'

let manualThemeSelection: ThemeMode | null = null

export function hasManualThemeSelection(): boolean {
  return manualThemeSelection !== null
}

export function getStoredTheme(): ThemeMode | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (raw === 'light' || raw === 'dark') {
      return raw
    }
    return null
  } catch {
    return null
  }
}

export function getSystemTheme(): ThemeMode {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'dark'
  }
  try {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
}

export function resolveInitialTheme(): ThemeMode {
  return manualThemeSelection ?? getStoredTheme() ?? getSystemTheme()
}

export function applyTheme(theme: ThemeMode): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.setAttribute('data-theme', theme)
  root.style.colorScheme = theme
}

export function saveTheme(theme: ThemeMode): void {
  manualThemeSelection = theme
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme)
  } catch {
    // Ignore storage errors (e.g. private mode or quota exceeded)
  }
}

export function initTheme(): ThemeMode {
  const theme = resolveInitialTheme()
  applyTheme(theme)
  return theme
}

export function subscribeSystemThemeChange(onChange: (theme: ThemeMode) => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {}
  }
  try {
    const mql = window.matchMedia('(prefers-color-scheme: light)')
    const handler = (event: MediaQueryListEvent) => {
      if (manualThemeSelection === null && getStoredTheme() === null) {
        onChange(event.matches ? 'light' : 'dark')
      }
    }
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handler)
      return () => mql.removeEventListener('change', handler)
    }
    if (typeof mql.addListener === 'function') {
      mql.addListener(handler)
      return () => mql.removeListener(handler)
    }
  } catch {
    // Ignore unsupported matchMedia environments
  }
  return () => {}
}
