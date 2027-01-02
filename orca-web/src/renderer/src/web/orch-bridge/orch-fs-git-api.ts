import type { PreloadApi } from '../../../../preload/api-types'
import type { DirEntry } from '../../../../shared/file-listing/directory-entry'
import type { MarkdownDocument } from '../../../../shared/file-listing/file-document'
import type { SearchResult } from '../../../../shared/file-search/code-search-types'
import type { FsChangedPayload } from '../../../../shared/file-watch/filesystem-change-event'
import type { FileChangedPayload, FileWatchArgs } from '../../../../shared/file-watch/file-watch-types'
import type {
  GitBranchCompareResult,
  GitDiffResult
} from '../../../../shared/git/diff/git-diff-compare-types'
import type {
  GitFileStatus,
  GitStatusEntry,
  GitStatusResult
} from '../../../../shared/git/status/git-status-types'
import { noopUnsubscribe } from '../preload-api/web-storage'
import {
  getOrchHubSnapshot,
  projectForWorktreePathOrId,
  worktreeIdForOrchProject,
  type OrchHubProject
} from './orch-hub-store'
import { orchApiUrl, orchFetchJson, OrchHttpError } from './orch-url'

const sha256Cache = new Map<string, string>()
const fsChangedListeners = new Set<(payload: FsChangedPayload) => void>()
const fileChangedListeners = new Set<(payload: FileChangedPayload) => void>()
const watchedRelPathsByProject = new Map<string, Set<string>>()
const fileWatchById = new Map<string, { projectId: string; relPath: string }>()
let wsWatchPusher: ((projectId: string, relPaths: string[]) => void) | null = null

export function registerOrchWsFileWatchPusher(
  pusher: (projectId: string, relPaths: string[]) => void
): void {
  wsWatchPusher = pusher
  for (const [projectId, set] of watchedRelPathsByProject.entries()) {
    if (set.size > 0) {
      pusher(projectId, [...set])
    }
  }
}

export function getWatchedRelPathsForProject(projectId: string): string[] {
  return [...(watchedRelPathsByProject.get(projectId) ?? [])]
}

export function dispatchOrchFsChangedFromWs(projectId: string, relPaths: string[]): void {
  const snapshot = getOrchHubSnapshot()
  const project =
    snapshot.projects.find((p) => p.id === projectId) ?? snapshot.activeProject
  if (!project) return
  const fullPaths = relPaths.map((rel) =>
    rel ? `${project.workspace.replace(/\/+$/, '')}/${rel.replace(/^\/+/, '')}` : project.workspace
  )
  const fsPayload: FsChangedPayload = {
    worktreePath: project.workspace,
    events: fullPaths.map((p) => ({ kind: 'update', absolutePath: p }))
  }
  for (const listener of fsChangedListeners) {
    listener(fsPayload)
  }
  for (const fullPath of fullPaths) {
    const filePayload: FileChangedPayload = {
      filePath: fullPath,
      kind: 'update'
    }
    for (const listener of fileChangedListeners) {
      listener(filePayload)
    }
  }
}

function normalizeWorktreeSelectorHint(rawHint?: unknown): string {
  if (typeof rawHint !== 'string') return ''
  const trimmed = rawHint.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('id:')) return trimmed.slice('id:'.length).trim()
  if (trimmed.startsWith('path:')) return trimmed.slice('path:'.length).trim()
  return trimmed
}

function extractWorktreeHintFromArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return ''
  const rec = args as { worktreeId?: unknown; worktree?: unknown; cwd?: unknown }
  return (
    normalizeWorktreeSelectorHint(rec.worktreeId) ||
    normalizeWorktreeSelectorHint(rec.worktree) ||
    normalizeWorktreeSelectorHint(rec.cwd)
  )
}

function resolveProjectAndRelPath(
  rawPath?: string | null,
  worktreeHint?: string | null
): {
  project: OrchHubProject | null
  projectId: string
  workspaceRoot: string
  relPath: string
  fullPath: string
} {
  const snapshot = getOrchHubSnapshot()
  const cleanHint = normalizeWorktreeSelectorHint(worktreeHint)
  const safeRaw = typeof rawPath === 'string' ? rawPath.trim() : ''
  const project =
    projectForWorktreePathOrId(cleanHint || safeRaw) ?? snapshot.activeProject
  const projectId = project?.id ?? snapshot.activeProjectId
  const workspaceRoot = (project?.workspace ?? '/workspace').replace(/\/+$/, '')
  let relPath = safeRaw
  if (relPath === workspaceRoot) {
    relPath = ''
  } else if (relPath.startsWith(`${workspaceRoot}/`)) {
    relPath = relPath.slice(workspaceRoot.length + 1)
  } else if (relPath.includes('::')) {
    const after = relPath.split('::')[1] ?? ''
    if (after === workspaceRoot) relPath = ''
    else if (after.startsWith(`${workspaceRoot}/`)) relPath = after.slice(workspaceRoot.length + 1)
  } else if (relPath.startsWith('id:') || relPath.startsWith('path:')) {
    const stripped = normalizeWorktreeSelectorHint(relPath)
    if (stripped === workspaceRoot || projectForWorktreePathOrId(stripped)) {
      relPath = ''
    }
  }
  relPath = relPath.replace(/^\/+/, '').replace(/\/+$/, '')
  const fullPath = relPath ? `${workspaceRoot}/${relPath}` : workspaceRoot
  return { project, projectId, workspaceRoot, relPath, fullPath }
}

function inferMimeType(path: string): { mimeType: string; isImage: boolean; isBinary: boolean } {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  switch (ext) {
    case 'png':
      return { mimeType: 'image/png', isImage: true, isBinary: true }
    case 'jpg':
    case 'jpeg':
      return { mimeType: 'image/jpeg', isImage: true, isBinary: true }
    case 'gif':
      return { mimeType: 'image/gif', isImage: true, isBinary: true }
    case 'webp':
      return { mimeType: 'image/webp', isImage: true, isBinary: true }
    case 'avif':
      return { mimeType: 'image/avif', isImage: true, isBinary: true }
    case 'bmp':
      return { mimeType: 'image/bmp', isImage: true, isBinary: true }
    case 'ico':
      return { mimeType: 'image/x-icon', isImage: true, isBinary: true }
    case 'svg':
      return { mimeType: 'image/svg+xml', isImage: true, isBinary: false }
    case 'pdf':
      return { mimeType: 'application/pdf', isImage: false, isBinary: true }
    case 'mp4':
    case 'm4v':
      return { mimeType: 'video/mp4', isImage: false, isBinary: true }
    case 'webm':
      return { mimeType: 'video/webm', isImage: false, isBinary: true }
    case 'mov':
      return { mimeType: 'video/quicktime', isImage: false, isBinary: true }
    case 'ogv':
      return { mimeType: 'video/ogg', isImage: false, isBinary: true }
    case 'mp3':
      return { mimeType: 'audio/mpeg', isImage: false, isBinary: true }
    case 'wav':
      return { mimeType: 'audio/wav', isImage: false, isBinary: true }
    case 'ogg':
    case 'opus':
      return { mimeType: 'audio/ogg', isImage: false, isBinary: true }
    case 'm4a':
    case 'aac':
      return { mimeType: 'audio/mp4', isImage: false, isBinary: true }
    case 'flac':
      return { mimeType: 'audio/flac', isImage: false, isBinary: true }
    case 'html':
    case 'htm':
      return { mimeType: 'text/html', isImage: false, isBinary: false }
    case 'md':
    case 'markdown':
      return { mimeType: 'text/markdown', isImage: false, isBinary: false }
    case 'csv':
      return { mimeType: 'text/csv', isImage: false, isBinary: false }
    case 'ipynb':
    case 'json':
      return { mimeType: 'application/json', isImage: false, isBinary: false }
    default:
      return { mimeType: 'text/plain', isImage: false, isBinary: false }
  }
}

function isOrchVirtualViewPath(rawPath?: string | null): boolean {
  if (typeof rawPath !== 'string') return false
  const trimmed = rawPath.trim()
  return trimmed.startsWith('orch-view::') || trimmed.includes('/orch-view::')
}

export const ORCH_CANONICAL_WORKSPACE_MD_TEMPLATES: Record<string, string> = {
  '.orch/goal.md': '# Project Goal\n\n',
  '.orch/golden.md': '# Golden Board\n\n',
  'task-board.md': '# Task Board\n\n',
  'milestones.md': '# Milestones\n\n',
  '.orch/bug-notes.md': '# Bug Notes\n\n'
}

function normalizeCanonicalRelPath(relPath: string): string {
  return relPath.trim().replace(/^\.\/+/, '').replace(/^\/+/, '')
}

export function getCanonicalOrchMdTemplate(relPath: string): string | null {
  const clean = normalizeCanonicalRelPath(relPath)
  return ORCH_CANONICAL_WORKSPACE_MD_TEMPLATES[clean] ?? null
}

function isMissingFileError(err: unknown): boolean {
  if (err instanceof OrchHttpError && err.status === 404) return true
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /\b404\b|ENOENT|not\s+found|no\s+such\s+file/i.test(msg)
}

export async function ensureCanonicalOrchMdFile(
  projectId: string,
  relPath: string
): Promise<{ content: string; sha256?: string; mtimeMs: number } | null> {
  const clean = normalizeCanonicalRelPath(relPath)
  const template = getCanonicalOrchMdTemplate(clean)
  if (!template) return null
  try {
    const saved = await orchFetchJson<{ ok?: boolean; sha256?: string; mtime?: number }>(
      'file-save',
      {
        method: 'POST',
        project: projectId,
        body: { path: clean, content: template }
      }
    )
    if (saved.sha256) sha256Cache.set(cacheKey(projectId, clean), saved.sha256)
    return {
      content: template,
      sha256: saved.sha256,
      mtimeMs: typeof saved.mtime === 'number' ? saved.mtime * 1000 : Date.now()
    }
  } catch {
    const written = await orchFetchJson<{ ok?: boolean; sha256?: string; mtime?: number }>(
      'hub/fs',
      {
        method: 'POST',
        project: projectId,
        body: { action: 'write', path: clean, content: template }
      }
    )
    if (written.sha256) sha256Cache.set(cacheKey(projectId, clean), written.sha256)
    return {
      content: template,
      sha256: written.sha256,
      mtimeMs: typeof written.mtime === 'number' ? written.mtime * 1000 : Date.now()
    }
  }
}

export async function ensureCanonicalOrchMdFileIfMissing(
  projectId: string,
  relPath: string
): Promise<boolean> {
  const clean = normalizeCanonicalRelPath(relPath)
  if (!getCanonicalOrchMdTemplate(clean)) return false
  try {
    const existing = await orchFetchJson<{ content?: string; sha256?: string }>('file', {
      project: projectId,
      query: { path: clean }
    })
    if (existing.sha256) {
      sha256Cache.set(cacheKey(projectId, clean), existing.sha256)
    }
    return false
  } catch (err) {
    if (!isMissingFileError(err)) return false
    await ensureCanonicalOrchMdFile(projectId, clean)
    return true
  }
}

function cacheKey(projectId: string, relPath: string): string {
  return `${projectId}\u0000${relPath}`
}

async function listFlatFilesFallback(projectId: string, q?: string): Promise<string[]> {
  const reply = await orchFetchJson<{ files?: Array<string | { path?: string }> }>('files', {
    project: projectId,
    ...(q ? { query: { q } } : {})
  })
  return (reply.files ?? [])
    .map((f) => (typeof f === 'string' ? f : (f?.path ?? '')))
    .filter((p): p is string => typeof p === 'string' && p.length > 0)
}

export function createOrchFileApi(): NonNullable<Partial<PreloadApi>['fs']> {
  return {
    prepareDroppedPaths: async () => ({ paths: [], directories: [], files: [] } as never),
    storeLocalChatImage: async () => {
      throw new Error('Local image paths are not supported in browser mode')
    },
    saveConvertedImage: async () => {
      throw new Error('Converted images are not saved locally in browser mode')
    },
    discardConvertedImages: async () => {},
    readDir: async (args) => {
      const { projectId, relPath } = resolveProjectAndRelPath(
        args?.dirPath,
        extractWorktreeHintFromArgs(args)
      )
      try {
        const res = await orchFetchJson<{
          ok: boolean
          path: string
          entries: Array<{
            name: string
            path: string
            kind: 'directory' | 'file'
            is_symlink?: boolean
            size?: number
            mtime?: number
          }>
        }>('hub/fs', {
          project: projectId,
          query: { action: 'readdir', path: relPath, show_hidden: 1 }
        })
        return (res.entries ?? []).map((entry) => ({
          name: entry.name,
          isDirectory: entry.kind === 'directory',
          isSymlink: Boolean(entry.is_symlink)
        }))
      } catch (err) {
        if (err instanceof OrchHttpError && err.status === 404) {
          const all = await listFlatFilesFallback(projectId)
          const prefix = relPath ? `${relPath}/` : ''
          const seenDirs = new Set<string>()
          const items: DirEntry[] = []
          for (const p of all) {
            if (prefix && !p.startsWith(prefix)) continue
            const rest = prefix ? p.slice(prefix.length) : p
            if (!rest) continue
            const slash = rest.indexOf('/')
            if (slash > 0) {
              const dirName = rest.slice(0, slash)
              if (!seenDirs.has(dirName)) {
                seenDirs.add(dirName)
                items.push({
                  name: dirName,
                  isDirectory: true,
                  isSymlink: false
                })
              }
            } else {
              items.push({
                name: rest,
                isDirectory: false,
                isSymlink: false
              })
            }
          }
          return items
        }
        throw err
      }
    },
    readFile: async ({ filePath }) => {
      if (isOrchVirtualViewPath(filePath)) {
        return {
          content: '',
          isBinary: false,
          isImage: false,
          mimeType: 'text/plain',
          size: 0
        }
      }
      const { projectId, relPath } = resolveProjectAndRelPath(filePath)
      const mime = inferMimeType(relPath)
      const rawUrl = orchApiUrl('file-raw', { path: relPath }, { project: projectId })
      if (mime.isBinary) {
        if (mime.isImage) {
          const headers = projectId ? { 'X-Orch-Project': projectId } : undefined
          let resp = await fetch(rawUrl, { headers })
          let resolvedRawUrl = rawUrl
          if (!resp.ok && relPath) {
            const basename = relPath.split('/').pop() ?? relPath
            const assetsRel = `assets/${basename}`
            if (relPath !== assetsRel) {
              const assetsUrl = orchApiUrl('file-raw', { path: assetsRel }, { project: projectId })
              const assetsResp = await fetch(assetsUrl, { headers })
              if (assetsResp.ok) {
                resp = assetsResp
                resolvedRawUrl = assetsUrl
              }
            }
            if (!resp.ok && basename) {
              try {
                const found = await orchFetchJson<{
                  ok?: boolean
                  results?: Array<{ path?: string; kind?: string }>
                }>('hub/fs', {
                  project: projectId,
                  query: { action: 'search', mode: 'files', q: basename, limit: 10 }
                })
                const lowerBase = basename.toLowerCase()
                const hit = (found.results ?? []).find(
                  (r) =>
                    typeof r.path === 'string' &&
                    r.path.split('/').pop()?.toLowerCase() === lowerBase
                )
                if (hit?.path) {
                  const foundUrl = orchApiUrl('file-raw', { path: hit.path }, { project: projectId })
                  const foundResp = await fetch(foundUrl, { headers })
                  if (foundResp.ok) {
                    resp = foundResp
                    resolvedRawUrl = foundUrl
                  }
                }
              } catch {
                // Fall through to throw the original error below.
              }
            }
          }
          if (!resp.ok) {
            throw new Error(`HTTP ${resp.status} loading image ${relPath}`)
          }
          const buf = await resp.arrayBuffer()
          return {
            content: '',
            isBinary: true,
            binaryBytes: new Uint8Array(buf),
            mediaUrl: resolvedRawUrl,
            isImage: true,
            mimeType: resp.headers.get('content-type')?.split(';')[0]?.trim() || mime.mimeType,
            size: buf.byteLength
          }
        }
        return {
          content: '',
          isBinary: true,
          mediaUrl: rawUrl,
          isImage: mime.isImage,
          mimeType: mime.mimeType
        }
      }
      let res: {
        content?: string
        sha256?: string
        kind?: string
        size?: number
        is_binary?: boolean
      }
      try {
        res = await orchFetchJson<{
          content?: string
          sha256?: string
          kind?: string
          size?: number
          is_binary?: boolean
        }>('file', {
          project: projectId,
          query: { path: relPath }
        })
      } catch (err) {
        if (isMissingFileError(err) && getCanonicalOrchMdTemplate(relPath)) {
          const created = await ensureCanonicalOrchMdFile(projectId, relPath)
          if (created) {
            return {
              content: created.content,
              isBinary: false,
              mediaUrl: rawUrl,
              isImage: mime.isImage,
              mimeType: mime.mimeType,
              size: created.content.length,
              ...(created.sha256 ? { fileIdentity: created.sha256 } : {})
            }
          }
        }
        throw err
      }
      if (res.sha256) {
        sha256Cache.set(cacheKey(projectId, relPath), res.sha256)
      }
      if (res.is_binary || res.kind === 'binary' || res.kind === 'image') {
        const isImg = mime.isImage || res.kind === 'image'
        if (isImg) {
          const resp = await fetch(rawUrl, {
            headers: projectId ? { 'X-Orch-Project': projectId } : undefined
          })
          if (resp.ok) {
            const buf = await resp.arrayBuffer()
            return {
              content: '',
              isBinary: true,
              binaryBytes: new Uint8Array(buf),
              mediaUrl: rawUrl,
              isImage: true,
              mimeType: resp.headers.get('content-type')?.split(';')[0]?.trim() || mime.mimeType,
              size: buf.byteLength,
              fileIdentity: res.sha256
            }
          }
        }
        return {
          content: '',
          isBinary: true,
          mediaUrl: rawUrl,
          isImage: isImg,
          mimeType: mime.mimeType,
          size: res.size,
          fileIdentity: res.sha256
        }
      }
      return {
        content: typeof res.content === 'string' ? res.content : '',
        isBinary: false,
        mediaUrl: rawUrl,
        isImage: mime.isImage,
        mimeType: mime.mimeType,
        size: res.size ?? (res.content?.length ?? 0),
        fileIdentity: res.sha256
      }
    },
    readFileChunk: async ({ filePath, offset, length }) => {
      if (isOrchVirtualViewPath(filePath)) {
        return {
          content: '',
          bytesRead: 0,
          totalSize: 0,
          eof: true
        } as never
      }
      const { projectId, relPath } = resolveProjectAndRelPath(filePath)
      let full = ''
      try {
        const res = await orchFetchJson<{ content?: string }>('file', {
          project: projectId,
          query: { path: relPath }
        })
        full = res.content ?? ''
      } catch (err) {
        if (isMissingFileError(err) && getCanonicalOrchMdTemplate(relPath)) {
          const created = await ensureCanonicalOrchMdFile(projectId, relPath)
          if (created) {
            full = created.content
          } else {
            throw err
          }
        } else {
          throw err
        }
      }
      const slice = full.slice(offset, offset + length)
      return {
        content: slice,
        bytesRead: slice.length,
        totalSize: full.length,
        eof: offset + length >= full.length
      } as never
    },
    grantRuntimeFilePreview: async (args) => {
      const rawTarget = (args as { filePath?: string; relativePath?: string }).filePath ??
        (args as { relativePath?: string }).relativePath ??
        ''
      const { projectId, relPath } = resolveProjectAndRelPath(rawTarget)
      const mime = inferMimeType(relPath)
      return {
        content: '',
        isBinary: true as const,
        mimeType: mime.mimeType,
        mediaUrl: orchApiUrl('file-raw', { path: relPath }, { project: projectId }),
        ...(mime.isImage ? { isImage: true as const } : {})
      }
    },
    readPreviewRange: async ({ url, offset, length }) => {
      const resp = await fetch(url, {
        headers: { Range: `bytes=${offset}-${offset + length - 1}` }
      })
      return new Uint8Array(await resp.arrayBuffer())
    },
    writeFile: async ({ filePath, content }) => {
      const { projectId, relPath } = resolveProjectAndRelPath(filePath)
      const expected = sha256Cache.get(cacheKey(projectId, relPath))
      try {
        const res = await orchFetchJson<{ ok: boolean; sha256?: string; mtime?: number }>('hub/fs', {
          method: 'POST',
          project: projectId,
          body: {
            action: 'write',
            path: relPath,
            content,
            ...(expected ? { expected_sha256: expected } : {})
          }
        })
        if (res.sha256) sha256Cache.set(cacheKey(projectId, relPath), res.sha256)
        return {
          status: 'written',
          fileIdentity: res.sha256,
          mtimeMs: typeof res.mtime === 'number' ? res.mtime * 1000 : Date.now()
        } as never
      } catch (err) {
        if (err instanceof OrchHttpError && (err.status === 404 || err.status === 403)) {
          const fallback = await orchFetchJson<{ ok: boolean; sha256?: string }>('file-save', {
            method: 'POST',
            project: projectId,
            body: {
              path: relPath,
              content,
              ...(expected ? { expected_sha256: expected } : {})
            }
          })
          if (fallback.sha256) sha256Cache.set(cacheKey(projectId, relPath), fallback.sha256)
          return {
            status: 'written',
            fileIdentity: fallback.sha256,
            mtimeMs: Date.now()
          } as never
        }
        throw err
      }
    },
    createFile: async ({ filePath }) => {
      const { projectId, relPath } = resolveProjectAndRelPath(filePath)
      await orchFetchJson('hub/fs', {
        method: 'POST',
        project: projectId,
        body: { action: 'create_file', path: relPath }
      })
    },
    createDir: async ({ dirPath }) => {
      const { projectId, relPath } = resolveProjectAndRelPath(dirPath)
      await orchFetchJson('hub/fs', {
        method: 'POST',
        project: projectId,
        body: { action: 'mkdir', path: relPath }
      })
    },
    rename: async ({ oldPath, newPath }) => {
      const src = resolveProjectAndRelPath(oldPath)
      const dst = resolveProjectAndRelPath(newPath, src.workspaceRoot)
      await orchFetchJson('hub/fs', {
        method: 'POST',
        project: src.projectId,
        body: { action: 'rename', path: src.relPath, new_path: dst.relPath }
      })
      return { status: 'renamed' } as never
    },
    copy: async ({ sourcePath, destinationPath }) => {
      const src = resolveProjectAndRelPath(sourcePath)
      const dst = resolveProjectAndRelPath(destinationPath, src.workspaceRoot)
      const read = await orchFetchJson<{ content?: string }>('file', {
        project: src.projectId,
        query: { path: src.relPath }
      })
      await orchFetchJson('hub/fs', {
        method: 'POST',
        project: src.projectId,
        body: { action: 'write', path: dst.relPath, content: read.content ?? '' }
      })
    },
    deletePath: async ({ targetPath }) => {
      const { projectId, relPath } = resolveProjectAndRelPath(targetPath)
      await orchFetchJson('hub/fs', {
        method: 'POST',
        project: projectId,
        body: { action: 'delete', path: relPath }
      })
    },
    stat: async (args) => {
      const filePath = args?.filePath ?? ''
      if (isOrchVirtualViewPath(filePath)) {
        return {
          isFile: true,
          isDirectory: false,
          isSymbolicLink: false,
          size: 0,
          mtimeMs: Date.now()
        } as never
      }
      const { projectId, relPath } = resolveProjectAndRelPath(
        filePath,
        extractWorktreeHintFromArgs(args)
      )
      let res: {
        ok: boolean
        exists: boolean
        entry?: { kind?: string; is_symlink?: boolean; size?: number; mtime?: number; sha256?: string }
      } | null = null
      try {
        res = await orchFetchJson<{
          ok: boolean
          exists: boolean
          entry?: { kind?: string; is_symlink?: boolean; size?: number; mtime?: number; sha256?: string }
        }>('hub/fs', {
          project: projectId,
          query: { action: 'stat', path: relPath }
        })
      } catch (err) {
        if (!isMissingFileError(err) || !getCanonicalOrchMdTemplate(relPath)) {
          throw err
        }
      }
      if (!res || !res.exists || !res.entry) {
        if (getCanonicalOrchMdTemplate(relPath)) {
          const created = await ensureCanonicalOrchMdFile(projectId, relPath)
          if (created) {
            return {
              isFile: true,
              isDirectory: false,
              isSymbolicLink: false,
              size: created.content.length,
              mtimeMs: created.mtimeMs,
              ...(created.sha256 ? { fileIdentity: created.sha256 } : {})
            } as never
          }
        }
        throw new Error(`ENOENT: no such file or directory, stat '${filePath}'`)
      }
      return {
        isFile: res.entry.kind !== 'directory',
        isDirectory: res.entry.kind === 'directory',
        isSymbolicLink: Boolean(res.entry.is_symlink),
        size: res.entry.size ?? 0,
        mtimeMs: typeof res.entry.mtime === 'number' ? res.entry.mtime * 1000 : Date.now(),
        ...(res.entry.sha256 ? { fileIdentity: res.entry.sha256 } : {})
      } as never
    },
    pathExists: async ({ filePath }) => {
      if (isOrchVirtualViewPath(filePath)) {
        return true
      }
      const { projectId, relPath } = resolveProjectAndRelPath(filePath)
      try {
        const res = await orchFetchJson<{ exists?: boolean }>('hub/fs', {
          project: projectId,
          query: { action: 'stat', path: relPath }
        })
        return Boolean(res.exists)
      } catch {
        return false
      }
    },
    pathsExist: async ({ filePaths }) => {
      const results = await Promise.all(
        filePaths.map(async (filePath) => {
          const { projectId, relPath } = resolveProjectAndRelPath(filePath)
          try {
            const res = await orchFetchJson<{ exists?: boolean; entry?: { kind?: string } }>(
              'hub/fs',
              { project: projectId, query: { action: 'stat', path: relPath } }
            )
            return {
              filePath,
              exists: Boolean(res.exists),
              isDirectory: res.entry?.kind === 'directory'
            }
          } catch {
            return { filePath, exists: false, isDirectory: false }
          }
        })
      )
      return results as never
    },
    listFiles: async (args) => {
      const { projectId } = resolveProjectAndRelPath(
        args?.rootPath,
        extractWorktreeHintFromArgs(args)
      )
      const q = (args?.searchQuery ?? args?.nameFilter ?? '').trim()
      const limit = args?.maxResults ?? 200
      if (!q) {
        try {
          const flat = await listFlatFilesFallback(projectId)
          return flat.slice(0, limit)
        } catch {
          return []
        }
      }
      try {
        const res = await orchFetchJson<{
          matches?: Array<string | { path?: string; file?: string; kind?: string }>
          results?: Array<string | { path?: string; file?: string; kind?: string }>
          entries?: Array<string | { path?: string; file?: string; kind?: string }>
          files?: Array<string | { path?: string; file?: string; kind?: string }>
        }>('hub/fs', {
          project: projectId,
          query: { op: 'search', action: 'search', mode: 'files', q, limit }
        })
        const rawList = res.matches ?? res.results ?? res.entries ?? res.files ?? []
        const unique = new Set<string>()
        for (const item of rawList) {
          const p = typeof item === 'string' ? item : (item?.path ?? item?.file)
          if (typeof p === 'string' && p.length > 0) unique.add(p.replace(/^\/+/, ''))
        }
        if (unique.size > 0) {
          return [...unique].slice(0, limit)
        }
      } catch {
        // Fallback to flat files endpoint below.
      }
      try {
        const flat = await listFlatFilesFallback(projectId, q)
        const low = q.toLowerCase()
        return flat.filter((p) => p.toLowerCase().includes(low)).slice(0, limit)
      } catch {
        return []
      }
    },
    listMarkdownDocuments: async (args) => {
      const { projectId, workspaceRoot } = resolveProjectAndRelPath(
        args?.rootPath,
        extractWorktreeHintFromArgs(args)
      )
      let paths: string[] = []
      try {
        const res = await orchFetchJson<{
          matches?: Array<{ path?: string; file?: string }>
          results?: Array<{ path?: string; file?: string }>
        }>('hub/fs', {
          project: projectId,
          query: { op: 'search', action: 'search', mode: 'files', q: '.md', limit: 200 }
        })
        paths = (res.matches ?? res.results ?? [])
          .map((r) => r?.path ?? r?.file ?? '')
          .filter((p): p is string => p.endsWith('.md'))
      } catch {
        paths = (await listFlatFilesFallback(projectId)).filter((p) => p.endsWith('.md'))
      }
      return Array.from(new Set(paths)).map((rel) => {
        const basename = rel.split('/').pop() ?? rel
        return {
          name: basename,
          basename,
          relativePath: rel,
          filePath: `${workspaceRoot}/${rel}`
        }
      })
    },
    cancelListFiles: async () => {},
    cancelSearch: async () => {},
    search: async (args) => {
      const { projectId, workspaceRoot } = resolveProjectAndRelPath(
        args?.rootPath,
        extractWorktreeHintFromArgs(args)
      )
      const q = args?.query?.trim() ?? ''
      if (!q) {
        return { files: [], totalMatches: 0, truncated: false } satisfies SearchResult
      }
      const limit = args?.maxResults ?? 100
      const extraOpts = (args ?? {}) as {
        caseSensitive?: boolean
        wholeWord?: boolean
        isRegex?: boolean
        regex?: boolean
      }
      type RawSearchHit = {
        path?: string
        file?: string
        line?: number
        column?: number
        match_length?: number
        matchLength?: number
        preview?: string
        lineContent?: string
        kind?: string
      }
      let hits: RawSearchHit[] = []
      let truncated = false
      type RawSearchResponse = {
        matches?: RawSearchHit[]
        results?: RawSearchHit[]
        entries?: RawSearchHit[]
        files?: Array<string | RawSearchHit>
        truncated?: boolean
      }
      const res: RawSearchResponse = await orchFetchJson<RawSearchResponse>('hub/fs', {
        project: projectId,
        query: {
          op: 'search',
          action: 'search',
          mode: 'content',
          q,
          limit,
          ...(extraOpts.caseSensitive ? { case_sensitive: 1 } : {}),
          ...(extraOpts.wholeWord ? { whole_word: 1 } : {}),
          ...(extraOpts.isRegex || extraOpts.regex ? { regex: 1 } : {})
        }
      }).catch((): RawSearchResponse => ({ matches: [], truncated: false }))
      const rawList = res.matches ?? res.results ?? res.entries ?? res.files ?? []
      hits = rawList
        .map((entry) =>
          typeof entry === 'string'
            ? { path: entry, line: 0, preview: entry, kind: 'file' }
            : entry
        )
        .filter((entry) => entry.kind !== 'file' && (typeof entry.line !== 'number' || entry.line > 0))
      truncated = Boolean(res.truncated)
      const grouped = new Map<
        string,
        Array<{ line: number; column: number; lineContent: string; matchLength: number }>
      >()
      let totalMatches = 0
      const qNeedle = extraOpts.caseSensitive ? q : q.toLowerCase()
      for (const hit of hits) {
        const rawRel =
          typeof hit?.path === 'string'
            ? hit.path
            : typeof hit?.file === 'string'
              ? hit.file
              : ''
        const rel = rawRel.replace(/^\/+/, '')
        if (!rel) continue
        const full = `${workspaceRoot}/${rel}`
        let arr = grouped.get(full)
        if (!arr) {
          arr = []
          grouped.set(full, arr)
        }
        const preview =
          typeof hit.lineContent === 'string'
            ? hit.lineContent
            : typeof hit.preview === 'string'
              ? hit.preview
              : ''
        const haystack = extraOpts.caseSensitive ? preview : preview.toLowerCase()
        const foundIdx = haystack.indexOf(qNeedle)
        const reportedCol =
          typeof hit.column === 'number' && Number.isFinite(hit.column) && hit.column > 0
            ? Math.trunc(hit.column)
            : null
        const reportedLen =
          typeof hit.match_length === 'number' && hit.match_length > 0
            ? Math.trunc(hit.match_length)
            : typeof hit.matchLength === 'number' && hit.matchLength > 0
              ? Math.trunc(hit.matchLength)
              : null
        const column = reportedCol ?? (foundIdx >= 0 ? foundIdx + 1 : 1)
        const matchLength =
          reportedLen ??
          (foundIdx >= 0 ? Math.min(q.length, Math.max(0, preview.length - foundIdx)) : 0)
        arr.push({
          line: typeof hit.line === 'number' && hit.line > 0 ? hit.line : 1,
          column,
          lineContent: preview,
          matchLength
        })
        totalMatches += 1
      }
      return {
        files: Array.from(grouped.entries()).map(([filePath, matches]) => ({
          filePath,
          relativePath: filePath.startsWith(`${workspaceRoot}/`)
            ? filePath.slice(workspaceRoot.length + 1)
            : filePath,
          matches,
          matchCount: matches.length
        })),
        totalMatches,
        truncated
      } satisfies SearchResult
    },
    readLocalLogTail: async () => {
      throw new Error('Local log tailing is unavailable')
    },
    startLocalLogTail: async () => {},
    stopLocalLogTail: async () => {},
    onLocalLogTailChanged: () => noopUnsubscribe,
    downloadFile: async () => ({ canceled: true as const }),
    saveDownloadedFile: async () => ({ canceled: true as const }),
    startDownloadedFile: async () => ({ canceled: true as const }),
    appendDownloadedFileChunk: async () => ({ ok: true as const }),
    finishDownloadedFile: async () => ({ canceled: false as const, destinationPath: '' }),
    cancelDownloadedFile: async () => ({ ok: true as const }),
    importExternalPaths: async () => ({ results: [] }),
    stageExternalPathsForRuntimeUpload: async () => ({ sources: [] }),
    uploadExternalFileToRuntime: async () => {
      throw new Error('Direct host upload is unavailable')
    },
    resolveDroppedPathsForAgent: async () => ({ resolvedPaths: [], skipped: [], failed: [] }),
    uploadPathsToAgentSessionAttachments: async () => ({ results: [] }) as never,
    abortAgentSessionAttachmentUpload: async () => {},
    onAgentSessionAttachmentUploadProgress: () => noopUnsubscribe,
    findSymlinkBelowRoot: () => Promise.resolve(null),
    resolveSymlinkedFiles: ({ filePaths }) => Promise.resolve(filePaths.map(() => null)),
    watchWorktree: async () => undefined,
    unwatchWorktree: async () => undefined,
    onFsChanged: (cb) => {
      fsChangedListeners.add(cb)
      return () => fsChangedListeners.delete(cb)
    },
    watchFile: async (args: FileWatchArgs) => {
      if (isOrchVirtualViewPath(args.filePath)) {
        return { status: 'watching' as const }
      }
      const { projectId, relPath } = resolveProjectAndRelPath(args.filePath)
      if (relPath) {
        fileWatchById.set(args.id, { projectId, relPath })
        let set = watchedRelPathsByProject.get(projectId)
        if (!set) {
          set = new Set<string>()
          watchedRelPathsByProject.set(projectId, set)
        }
        set.add(relPath)
        wsWatchPusher?.(projectId, [...set])
      }
      return { status: 'watching' as const }
    },
    unwatchFile: async (id: string) => {
      const rec = fileWatchById.get(id)
      if (!rec) return
      fileWatchById.delete(id)
      const stillWatched = Array.from(fileWatchById.values()).some(
        (v) => v.projectId === rec.projectId && v.relPath === rec.relPath
      )
      const set = watchedRelPathsByProject.get(rec.projectId)
      if (set && !stillWatched) {
        set.delete(rec.relPath)
        wsWatchPusher?.(rec.projectId, [...set])
      }
    },
    onFileChanged: (cb) => {
      fileChangedListeners.add(cb)
      return () => fileChangedListeners.delete(cb)
    },
    onWatchPaused: () => noopUnsubscribe
  }
}

function mapPorcelainLetterToGitStatus(letter: string, untracked: boolean): GitFileStatus {
  if (untracked || letter === '?') return 'untracked'
  switch (letter.trim().toUpperCase()) {
    case 'A':
      return 'added'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    case 'C':
      return 'copied'
    default:
      return 'modified'
  }
}

export function createOrchGitApi(): NonNullable<Partial<PreloadApi>['git']> {
  return {
    status: async ({ worktreePath }) => {
      const { projectId, project } = resolveProjectAndRelPath(worktreePath)
      try {
        const res = await orchFetchJson<{
          ok: boolean
          is_git: boolean
          branch?: string
          head_commit?: string
          ahead?: number
          behind?: number
          entries?: Array<{
            path: string
            orig_path?: string
            index_status?: string
            worktree_status?: string
            staged?: boolean
            untracked?: boolean
          }>
        }>('hub/git', {
          project: projectId,
          query: { action: 'status' }
        })
        const entries: GitStatusEntry[] = []
        for (const raw of res.entries ?? []) {
          if (raw.untracked) {
            entries.push({
              path: raw.path,
              status: 'untracked',
              area: 'untracked'
            })
            continue
          }
          const idx = (raw.index_status ?? ' ').trim()
          const wt = (raw.worktree_status ?? ' ').trim()
          if (idx && idx !== '?') {
            entries.push({
              path: raw.path,
              status: mapPorcelainLetterToGitStatus(idx, false),
              area: 'staged',
              ...(raw.orig_path ? { oldPath: raw.orig_path } : {})
            })
          }
          if (wt && wt !== '?') {
            entries.push({
              path: raw.path,
              status: mapPorcelainLetterToGitStatus(wt, false),
              area: 'unstaged',
              ...(raw.orig_path ? { oldPath: raw.orig_path } : {})
            })
          }
          if (!idx && !wt && raw.staged !== undefined) {
            entries.push({
              path: raw.path,
              status: 'modified',
              area: raw.staged ? 'staged' : 'unstaged'
            })
          }
        }
        return {
          entries,
          conflictOperation: 'unknown',
          head: res.head_commit ?? '',
          branch: res.branch || project?.branch || 'main',
          upstreamStatus: {
            hasUpstream: (res.ahead ?? 0) > 0 || (res.behind ?? 0) > 0,
            ahead: res.ahead ?? 0,
            behind: res.behind ?? 0
          }
        } satisfies GitStatusResult
      } catch {
        return {
          entries: [],
          conflictOperation: 'unknown',
          head: '',
          branch: project?.branch || 'main'
        } satisfies GitStatusResult
      }
    },
    cancelStatus: async () => {},
    setStatusUpstreamRefWatch: async () => {},
    submoduleStatus: async () => ({ entries: [], conflictOperation: 'unknown' }),
    checkIgnored: async () => [],
    atRiskLocalFiles: async () => ({ untracked: [], ignored: [], modified: [] }) as never,
    cancelAtRiskLocalFiles: async () => {},
    findHugeFoldersToIgnore: async () => [],
    refs: async ({ worktreePath }) => {
      const { project } = resolveProjectAndRelPath(worktreePath)
      const branch = project?.branch || 'main'
      return [{ name: branch, kind: 'branch', isHead: true }] as never
    },
    history: async () => ({ commits: [], hasMore: false }) as never,
    conflictOperation: async () => 'unknown',
    mutationInFlight: async () => ({ inFlight: false }) as never,
    diff: async ({ worktreePath, filePath, staged, base }: { worktreePath: string; filePath: string; staged: boolean; base?: string }) => {
      const { projectId, relPath } = resolveProjectAndRelPath(filePath, worktreePath)
      const res = await orchFetchJson<{
        ok: boolean
        path: string
        is_binary?: boolean
        original_content?: string
        modified_content?: string
        unified_diff?: string
        raw_old_url?: string
        raw_new_url?: string
      }>('hub/git', {
        project: projectId,
        query: {
          action: 'diff',
          path: relPath,
          staged: staged ? 1 : 0,
          ...(base ? { base } : {})
        }
      })
      if (res.is_binary) {
        const mime = inferMimeType(relPath)
        const oldUrl = res.raw_old_url
          ? res.raw_old_url.startsWith('http') || res.raw_old_url.startsWith('/')
            ? res.raw_old_url.replace(/^\/+api\//, orchApiUrl('', undefined, { omitProject: true }))
            : res.raw_old_url
          : ''
        const newUrl = res.raw_new_url
          ? res.raw_new_url.startsWith('http') || res.raw_new_url.startsWith('/')
            ? res.raw_new_url.replace(/^\/+api\//, orchApiUrl('', undefined, { omitProject: true }))
            : res.raw_new_url
          : orchApiUrl('file-raw', { path: relPath }, { project: projectId })
        return {
          kind: 'binary',
          originalContent: oldUrl,
          modifiedContent: newUrl,
          originalIsBinary: true,
          modifiedIsBinary: true,
          isImage: mime.isImage,
          mimeType: mime.mimeType
        } satisfies GitDiffResult
      }
      return {
        kind: 'text',
        originalContent: res.original_content ?? '',
        modifiedContent: res.modified_content ?? '',
        originalIsBinary: false,
        modifiedIsBinary: false
      } satisfies GitDiffResult
    },
    branchCompare: async ({ worktreePath, baseRef }) => {
      const { project } = resolveProjectAndRelPath(worktreePath)
      return {
        summary: {
          baseRef,
          baseOid: null,
          compareRef: project?.branch || 'HEAD',
          headOid: null,
          mergeBase: null,
          changedFiles: 0,
          status: 'ready'
        },
        entries: []
      } satisfies GitBranchCompareResult
    },
    commitCompare: async ({ commitId }) => ({
      summary: {
        commitOid: commitId,
        parentOid: null,
        compareRef: commitId,
        baseRef: '',
        changedFiles: 0,
        status: 'ready'
      },
      entries: []
    }),
    upstreamStatus: async () => ({ hasUpstream: false, ahead: 0, behind: 0 }) as never,
    branchDiff: async ({ worktreePath, filePath, compare }) => {
      const { projectId, relPath } = resolveProjectAndRelPath(filePath, worktreePath)
      const res = await orchFetchJson<{
        is_binary?: boolean
        original_content?: string
        modified_content?: string
      }>('hub/git', {
        project: projectId,
        query: { action: 'diff', path: relPath, staged: 0, base: compare.baseRef }
      })
      return {
        kind: 'text',
        originalContent: res.original_content ?? '',
        modifiedContent: res.modified_content ?? '',
        originalIsBinary: false,
        modifiedIsBinary: false
      } satisfies GitDiffResult
    },
    commitDiff: async ({ worktreePath, filePath, commitOid }) => {
      const { projectId, relPath } = resolveProjectAndRelPath(filePath, worktreePath)
      const res = await orchFetchJson<{
        original_content?: string
        modified_content?: string
      }>('hub/git', {
        project: projectId,
        query: { action: 'diff', path: relPath, staged: 0, base: commitOid }
      })
      return {
        kind: 'text',
        originalContent: res.original_content ?? '',
        modifiedContent: res.modified_content ?? '',
        originalIsBinary: false,
        modifiedIsBinary: false
      } satisfies GitDiffResult
    },
    discoverCommitMessageModels: async () => ({
      success: false as const,
      error: 'Commit message generation disabled in Phase 1'
    }),
    remoteFileUrl: async () => null,
    remoteCommitUrl: async () => null,
    blame: async () => ({ lines: [] }) as never
  } as unknown as NonNullable<Partial<PreloadApi>['git']>
}
