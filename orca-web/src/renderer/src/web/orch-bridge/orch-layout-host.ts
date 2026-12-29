import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import { publishWorkspaceLayout } from '../../../../shared/workspace-layout/published-layout/workspace-layout-published'
import type { WorkspaceLayoutStreamFrame } from '../../../../shared/workspace-layout/published-layout/workspace-layout-stream-frames'
import type {
  LayoutApplyReply,
  LayoutCommand,
  LayoutContext,
  RenameTabsCommand
} from '../../../../shared/workspace-layout/workspace-layout-command-types'
import {
  applyLayoutCommand,
  renameTabCommandsOf
} from '../../../../shared/workspace-layout/workspace-layout-commands'
import type { WorkspaceLayoutModel } from '../../../../shared/workspace-layout/workspace-layout-model'
import { readJson, writeJson } from '../preload-api/web-storage'

const LAYOUT_STORAGE_KEY = 'orch.orca.workspaceLayout.v1'
const LAYOUT_EPOCH = 'orch-layout-epoch-1'

type StoredLayoutState = Pick<WorkspaceLayoutModel, 'workspaces' | 'records'>

function loadInitialLayoutModel(): WorkspaceLayoutModel {
  const saved = readJson<StoredLayoutState | null>(LAYOUT_STORAGE_KEY, null)
  return {
    hostId: LOCAL_EXECUTION_HOST_ID,
    workspaces: saved?.workspaces && typeof saved.workspaces === 'object' ? saved.workspaces : {},
    records: saved?.records && typeof saved.records === 'object' ? saved.records : {},
    legacy: { terminalRowOwners: {} }
  }
}

let layoutModel: WorkspaceLayoutModel = loadInitialLayoutModel()
let layoutSeq = 1
let idCounter = 1
const subscribers = new Set<(frame: WorkspaceLayoutStreamFrame) => void>()

function persistLayoutModel(): void {
  writeJson(LAYOUT_STORAGE_KEY, {
    workspaces: layoutModel.workspaces,
    records: layoutModel.records
  } satisfies StoredLayoutState)
}

function makeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const hex = (Date.now() + idCounter++).toString(16).padStart(12, '0').slice(-12)
  return `00000000-0000-4000-8000-${hex}`
}

function createLayoutContext(): LayoutContext {
  return {
    mintId: () => `tab_${Date.now().toString(36)}_${(idCounter++).toString(36)}`,
    mintLeafId: () => makeUuid(),
    now: () => Date.now()
  }
}

function buildSnapshotFrame(): WorkspaceLayoutStreamFrame {
  return {
    type: 'snapshot',
    epoch: LAYOUT_EPOCH,
    seq: layoutSeq,
    workspaces: Object.entries(layoutModel.workspaces).map(([key, ws]) => ({
      key,
      layout: publishWorkspaceLayout(ws, LOCAL_EXECUTION_HOST_ID)
    }))
  }
}

function emitWorkspaceChange(workspaceKey: string): void {
  const ws = layoutModel.workspaces[workspaceKey]
  const frame: WorkspaceLayoutStreamFrame = ws
    ? {
        type: 'workspace',
        key: workspaceKey,
        layout: publishWorkspaceLayout(ws, LOCAL_EXECUTION_HOST_ID),
        seq: layoutSeq
      }
    : {
        type: 'removed',
        key: workspaceKey,
        seq: layoutSeq
      }
  for (const sub of subscribers) {
    sub(frame)
  }
}

export function subscribeOrchLayout(
  callback: (frame: WorkspaceLayoutStreamFrame) => void
): () => void {
  subscribers.add(callback)
  queueMicrotask(() => {
    if (subscribers.has(callback)) {
      callback(buildSnapshotFrame())
    }
  })
  return () => {
    subscribers.delete(callback)
  }
}

export function applyOrchLayoutCommand(command: LayoutCommand): LayoutApplyReply {
  // Desktop RPC normalizes the guarded wire alias `setDrawnGroupRatios` to `setGroupRatios` via Zod.
  const normalizedCommand: LayoutCommand =
    (command as { type?: string }).type === 'setDrawnGroupRatios'
      ? ({ ...(command as Record<string, unknown>), type: 'setGroupRatios' } as LayoutCommand)
      : command
  const outcome = applyLayoutCommand(layoutModel, normalizedCommand, createLayoutContext())
  if (!outcome.ok) {
    return { ok: false, code: outcome.code, frameSeq: layoutSeq }
  }
  if (outcome.model !== layoutModel) {
    layoutModel = outcome.model
    layoutSeq += 1
    persistLayoutModel()
    emitWorkspaceChange(normalizedCommand.workspace)
  }
  return {
    ok: true,
    result: outcome.result,
    frameSeq: layoutSeq
  }
}

export function applyOrchRenameTabsCommand(command: RenameTabsCommand): LayoutApplyReply {
  const untitled: Array<{ workspace: string; tabId: string; code: LayoutApplyReply extends { ok: false; code: infer C } ? C : never }> = []
  const touched = new Set<string>()
  const ctx = createLayoutContext()
  for (const step of renameTabCommandsOf(command)) {
    const outcome = applyLayoutCommand(layoutModel, step, ctx)
    if (!outcome.ok) {
      untitled.push({ workspace: step.workspace, tabId: step.tabId, code: outcome.code as never })
      continue
    }
    if (outcome.model !== layoutModel) {
      layoutModel = outcome.model
      touched.add(step.workspace)
    }
  }
  if (touched.size > 0) {
    persistLayoutModel()
    for (const wsKey of touched) {
      layoutSeq += 1
      emitWorkspaceChange(wsKey)
    }
  }
  return {
    ok: true,
    result: { untitled: untitled as never },
    frameSeq: layoutSeq
  }
}

export function getOrchPublishedLayouts(): WorkspaceLayoutStreamFrame {
  return buildSnapshotFrame()
}

export function bindOrchLayoutLeafPty(
  workspaceKey: string,
  leafId: string,
  ptyId: string,
  incarnationId?: string
): number {
  const ws = layoutModel.workspaces[workspaceKey]
  if (!ws) return layoutSeq
  const prevLeaf = ws.leaves?.[leafId]
  layoutModel = {
    ...layoutModel,
    workspaces: {
      ...layoutModel.workspaces,
      [workspaceKey]: {
        ...ws,
        leaves: {
          ...ws.leaves,
          [leafId]: {
            ...prevLeaf,
            ptyId,
            incarnationId,
            ptyGeneration: (prevLeaf?.ptyGeneration ?? 0) + 1
          }
        }
      }
    }
  }
  layoutSeq += 1
  persistLayoutModel()
  emitWorkspaceChange(workspaceKey)
  return layoutSeq
}
