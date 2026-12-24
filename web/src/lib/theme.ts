import { useSyncExternalStore } from 'react'

export type Theme = 'light' | 'dark'

const THEME_KEY = 'blogwriter.theme'

const readStoredTheme = (): Theme | null => {
  try {
    const value = window.localStorage.getItem(THEME_KEY)
    return value === 'light' || value === 'dark' ? value : null
  } catch {
    return null
  }
}

export function resolveInitialTheme(): Theme {
  const stored = readStoredTheme()
  if (stored !== null) return stored
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

export function applyTheme(theme: Theme): void {
  document.documentElement.classList.toggle('dark', theme === 'dark')
}

// One theme for the whole app, so every `useTheme()` caller (header toggle, Toaster) stays in sync.
const store: { current: Theme | null; readonly listeners: Set<() => void> } = { current: null, listeners: new Set() }

const getTheme = (): Theme => {
  if (store.current === null) store.current = resolveInitialTheme()
  return store.current
}

const subscribe = (listener: () => void): (() => void) => {
  store.listeners.add(listener)
  return () => {
    store.listeners.delete(listener)
  }
}

const toggleTheme = (): void => {
  const next: Theme = getTheme() === 'dark' ? 'light' : 'dark'
  applyTheme(next)
  store.current = next
  try {
    window.localStorage.setItem(THEME_KEY, next)
  } catch {
    // Preference simply is not remembered.
  }
  for (const listener of store.listeners) listener()
}

/** Light / dark state persisted per browser (`localStorage`, best effort) and shared across components. */
export function useTheme(): { readonly theme: Theme; readonly toggleTheme: () => void } {
  const theme = useSyncExternalStore(subscribe, getTheme)
  return { theme, toggleTheme }
}
