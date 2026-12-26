export function getShortcutPlatform(): NodeJS.Platform {
  if (navigator.userAgent.includes('Mac')) {
    return 'darwin'
  }
  return navigator.userAgent.includes('Windows') ? 'win32' : 'linux'
}

export function isWebBrowserShellMode(): boolean {
  if (typeof window === 'undefined') {
    return false
  }
  const w = window as { __ORCH_WEB_SHELL__?: boolean; __ORCA_WEB_CLIENT__?: boolean }
  return Boolean(w.__ORCH_WEB_SHELL__ || w.__ORCA_WEB_CLIENT__)
}

export type NativeBrowserShortcutCheckInput = {
  key?: string
  code?: string
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  target?: EventTarget | null
}

/**
 * In Web mode (`__ORCA_WEB_CLIENT__` / `__ORCH_WEB_SHELL__`), never hijack native browser chords:
 * - `Cmd+R` / `Ctrl+R` (and `Cmd/Ctrl+Shift+R`) must refresh the browser page (never rename a tab).
 * - `Cmd+1..9` / `Ctrl+1..9` must pass straight through to browser tab switching.
 */
export function isReservedNativeBrowserShortcut(input: NativeBrowserShortcutCheckInput): boolean {
  if (!isWebBrowserShellMode()) {
    return false
  }
  if (
    input.target instanceof Element &&
    input.target.closest('[data-shortcut-recorder-active]') !== null
  ) {
    return false
  }
  const hasPrimaryMod = Boolean(input.metaKey) || Boolean(input.ctrlKey)
  if (!hasPrimaryMod || input.altKey) {
    return false
  }
  const key = input.key ?? ''
  const code = input.code ?? ''
  if (code === 'KeyR' || key === 'r' || key === 'R') {
    return true
  }
  if (!input.shiftKey && (/^Digit[1-9]$/.test(code) || /^[1-9]$/.test(key))) {
    return true
  }
  return false
}
