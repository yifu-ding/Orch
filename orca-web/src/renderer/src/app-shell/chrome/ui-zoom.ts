import {
  clampUIZoomLevel,
  setUIZoomLevelIfChanged,
  uiZoomFactorFromLevel,
  zoomLevelToPercent
} from '../../../../shared/app-lifecycle/windows/ui-zoom-level'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { syncRootCssNumber } from '../appearance/root-css-number'
import { isPairedWebClientWindow } from './desktop-window-chrome'

// Desktop Linux may use a Window Controls Overlay too; main ignores the sync for frameless windows.
const hasNativeWindowChrome = !isPairedWebClientWindow()

/** Mirror UI zoom for fixed-DIP CSS compensation, including main.css traffic-light padding. */
const UI_ZOOM_FACTOR_CSS_VAR = '--ui-zoom-factor'
const WEB_UI_ZOOM_STORAGE_KEY = 'orch:ui-zoom-level'

function isWebZoomHost(): boolean {
  return (
    isPairedWebClientWindow() ||
    isWebClientLocation() ||
    (typeof window !== 'undefined' &&
      Boolean((window as Window & { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__))
  )
}

export function getStoredWebUIZoomLevel(): number | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(WEB_UI_ZOOM_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return null
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? clampUIZoomLevel(parsed) : null
  } catch {
    return null
  }
}

function applyBrowserDocumentZoom(level: number): void {
  if (typeof document === 'undefined') return
  const clamped = clampUIZoomLevel(level)
  const percent = zoomLevelToPercent(clamped)
  const rootStyle = document.documentElement.style as CSSStyleDeclaration & { zoom?: string }
  rootStyle.zoom = percent === 100 ? '' : `${percent}%`
  document.documentElement.dataset.uiZoomPercent = String(percent)
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(WEB_UI_ZOOM_STORAGE_KEY, String(clamped))
    } catch {
      // Ignore storage quota or restricted-mode errors.
    }
  }
}

/** Scale applied to this renderer's CSS pixels, or the persisted level in the web client. */
export function getUIZoomFactor(): number {
  const apiLevel = window.api?.ui?.getZoomLevel?.()
  const level =
    typeof apiLevel === 'number' && Number.isFinite(apiLevel) && apiLevel !== 0
      ? apiLevel
      : isWebZoomHost()
        ? (getStoredWebUIZoomLevel() ?? 0)
        : (apiLevel ?? 0)
  return uiZoomFactorFromLevel(clampUIZoomLevel(level))
}

/** Convert window DIP to CSS pixels for exact native-sized boxes, such as emulated guest viewports. */
export function windowDipToCssPx(dip: number): number {
  return dip / getUIZoomFactor()
}

/** Update webFrame zoom (desktop) or browser root CSS zoom (web), keeping CSS vars in sync. */
export function applyUIZoom(level: number): void {
  const clamped = clampUIZoomLevel(level)
  const uiApi = window.api?.ui
  if (typeof uiApi?.getZoomLevel === 'function' && typeof uiApi?.setZoomLevel === 'function') {
    setUIZoomLevelIfChanged(uiApi, clamped)
  }
  const zoomFactor = uiZoomFactorFromLevel(clamped)
  syncRootCssNumber(UI_ZOOM_FACTOR_CSS_VAR, zoomFactor, 1)
  if (isWebZoomHost()) {
    applyBrowserDocumentZoom(clamped)
    return
  }
  if (hasNativeWindowChrome) {
    uiApi?.syncWindowChrome?.(zoomFactor)
  }
}

/** Main already aligns native chrome with the restored zoom on dom-ready; restore persisted web zoom too. */
export function syncZoomCSSVar(): void {
  if (isWebZoomHost()) {
    const stored = getStoredWebUIZoomLevel()
    if (stored !== null) {
      const uiApi = window.api?.ui
      if (typeof uiApi?.getZoomLevel === 'function' && typeof uiApi?.setZoomLevel === 'function') {
        setUIZoomLevelIfChanged(uiApi, stored)
      }
      applyBrowserDocumentZoom(stored)
    }
  }
  syncRootCssNumber(UI_ZOOM_FACTOR_CSS_VAR, getUIZoomFactor(), 1)
}
