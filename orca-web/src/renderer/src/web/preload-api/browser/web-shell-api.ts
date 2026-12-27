import type { PreloadApi } from '../../../../../preload/api-types'
import { holdBrowserAttachmentFiles } from '@/lib/files/drop/browser-attachment-files'
import { orchApiUrl } from '@/web/orch-bridge/orch-url'
import { resolveRuntimeFilePath } from '../workspaces/web-runtime-worktree-catalog'

function isOrchWebShell(): boolean {
  if (typeof window === 'undefined') return false
  const w = window as unknown as { __ORCH_WEB_SHELL__?: boolean; __ORCA_WEB_CLIENT__?: boolean }
  return Boolean(w.__ORCH_WEB_SHELL__ || w.__ORCA_WEB_CLIENT__)
}

function toOrchOpenableUrl(raw: string): string {
  const trimmed = (raw || '').trim()
  if (!trimmed) return trimmed
  if (/^(https?:|mailto:|tel:|data:|blob:)/i.test(trimmed)) {
    return trimmed
  }
  if (!isOrchWebShell()) return trimmed
  let pathPart = trimmed
  let hashPart = ''
  const hashIdx = pathPart.indexOf('#')
  if (hashIdx >= 0) {
    hashPart = pathPart.slice(hashIdx)
    pathPart = pathPart.slice(0, hashIdx)
  }
  if (/^file:\/\//i.test(pathPart)) {
    try {
      pathPart = decodeURIComponent(pathPart.replace(/^file:\/\//i, ''))
    } catch {
      pathPart = pathPart.replace(/^file:\/\//i, '')
    }
  }
  return `${orchApiUrl('file-raw', { path: pathPart })}${hashPart}`
}

async function pathExistsOnRuntime(path: string): Promise<boolean> {
  try {
    await resolveRuntimeFilePath(path)
    return true
  } catch {
    return false
  }
}

/** The browser's file picker; resolves empty when the user cancels it. */
function pickBrowserFiles(): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    input.addEventListener('change', () => resolve(Array.from(input.files ?? [])), { once: true })
    input.addEventListener('cancel', () => resolve([]), { once: true })
    input.click()
  })
}

export function createShellApi(): NonNullable<Partial<PreloadApi>['shell']> {
  const openResult = { ok: true } as const
  return {
    openPath: (path) =>
      Promise.resolve(window.open(toOrchOpenableUrl(path), '_blank', 'noopener,noreferrer') as never),
    openInFileManager: async (filePath) => {
      if (isOrchWebShell() && typeof filePath === 'string' && filePath.trim()) {
        const { revealOrchPathInExplorerOrEditor } = await import(
          '@/components/skills/catalog/skill-editor-navigation'
        )
        revealOrchPathInExplorerOrEditor(filePath)
      }
      return openResult
    },
    openInExternalEditor: () => Promise.resolve(openResult),
    openUrl: (url) => Promise.resolve(window.open(toOrchOpenableUrl(url), '_blank', 'noopener,noreferrer') as never),
    openFilePath: (path) => {
      if (isOrchWebShell() && typeof path === 'string' && path.trim()) {
        window.open(toOrchOpenableUrl(path), '_blank', 'noopener,noreferrer')
        return Promise.resolve(true)
      }
      return Promise.resolve(false)
    },
    openFileUri: (uri) => {
      window.open(toOrchOpenableUrl(uri), '_blank', 'noopener,noreferrer')
      return Promise.resolve('opened')
    },
    pathExists: async (path) => pathExistsOnRuntime(path),
    // Without this the fallback proxy answers `undefined` and the caller's batch rejects.
    pathsExist: (paths) => Promise.all(paths.map((path) => pathExistsOnRuntime(path))),
    pickAttachment: () => Promise.resolve(null),
    // Tokens for the picked files, which the chat upload reads; a browser has no file paths.
    pickAttachments: async () => holdBrowserAttachmentFiles(await pickBrowserFiles()),
    pickImage: () => Promise.resolve(null),
    pickRepoIconImage: () => Promise.resolve(null),
    pickAudio: () => Promise.resolve(null),
    pickDirectory: () => Promise.resolve(null)
  }
}
