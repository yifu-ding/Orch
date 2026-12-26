import { getOrchHubSnapshot } from './orch-hub-store'
import { orchFetchJson, OrchHttpError } from './orch-url'

const manifest = '.orch/artifacts.json'
const listeners = new Set<(project: string) => void>()
const writes = new Map<string, Promise<string[]>>()

export function isArtifactPath(path: unknown): path is string {
  return typeof path === 'string' && /\.(md|html?)$/i.test(path) &&
    !path.includes('\\') && !path.split('/').some((part) => !part || part === '..' || part === '.')
}

function activeProject() {
  return getOrchHubSnapshot().activeProjectId
}

async function readManifest(project: string): Promise<{ paths: string[]; sha256?: string }> {
  try {
    const file = await orchFetchJson<{ content: string; sha256: string }>('file', {
      project, query: { path: manifest }
    })
    const data = JSON.parse(file.content)
    if (!Array.isArray(data) || !data.every(isArtifactPath)) {
      throw new Error('Invalid artifact paths in ' + manifest)
    }
    return { paths: [...new Set<string>(data)], sha256: file.sha256 }
  } catch (error) {
    if (error instanceof OrchHttpError && error.status === 404) return { paths: [] }
    throw error
  }
}

// Serialize split-pane clicks per project. Re-read before each update and use
// the server hash so a concurrent external edit produces a visible conflict.
function update(path: string, marked: boolean, project: string) {
  if (!isArtifactPath(path)) return Promise.reject(new Error('Choose a workspace Markdown or HTML file'))
  const previous = writes.get(project)
  const pending = (async () => {
    if (previous) await previous.catch(() => {})
    const { paths, sha256 } = await readManifest(project)
    if (paths.includes(path) !== marked) {
      const next = marked ? [...paths, path] : paths.filter((entry) => entry !== path)
      await orchFetchJson('file-save', {
        project, method: 'POST',
        body: { path: manifest, content: JSON.stringify(next, null, 2) + '\n', expected_sha256: sha256 }
      })
      return next
    }
    return paths
  })()
  writes.set(project, pending)
  return pending.finally(() => {
    if (writes.get(project) === pending) writes.delete(project)
    for (const listener of listeners) listener(project)
  })
}

export function createOrchArtifactsPreloadApi() {
  return {
    list: async (project = activeProject()) => (await readManifest(project)).paths,
    mark: (path: string, project = activeProject()) => update(path, true, project),
    unmark: (path: string, project = activeProject()) => update(path, false, project),
    async files(project = activeProject()) {
      const result = await orchFetchJson<{ files: (string | { path: string })[] }>('files', { project })
      return result.files.map((entry) => typeof entry === 'string' ? entry : entry.path)
        .filter(isArtifactPath).sort()
    },
    async preview(path: string, project = activeProject(), signal?: AbortSignal) {
      if (!isArtifactPath(path)) throw new Error('Invalid artifact path')
      const file = await orchFetchJson<{ content: string }>('file', { project, query: { path }, signal })
      if (typeof file.content !== 'string') throw new Error('No text preview available')
      return file.content
    },
    subscribe(listener: (project: string) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }
  }
}
