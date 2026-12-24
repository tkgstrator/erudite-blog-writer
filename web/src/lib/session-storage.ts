/** Admin token lives in `sessionStorage` only (cleared when the tab closes; never `localStorage`). */
const TOKEN_KEY = 'blogwriter.adminToken'

export function loadStoredToken(): string | null {
  try {
    const value = window.sessionStorage.getItem(TOKEN_KEY)
    return value === null || value === '' ? null : value
  } catch {
    return null
  }
}

export function storeToken(token: string): void {
  try {
    window.sessionStorage.setItem(TOKEN_KEY, token)
  } catch {
    // Storage can be blocked (private mode); the session then lasts until reload.
  }
}

export function clearStoredToken(): void {
  try {
    window.sessionStorage.removeItem(TOKEN_KEY)
  } catch {
    // Nothing to clear.
  }
}
