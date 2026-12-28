import { OrchRequestFeedback } from '@/components/settings/orch/OrchRequestFeedback'
import { getUiLanguageTag } from '@/i18n/i18n'
import {
  ORCH_RUBRIC_OUTLINE_STORAGE_KEY,
  readOrchBooleanPreference,
  writeOrchBooleanPreference
} from '../orch-ui-primitives'
import { useTranslate } from '@/i18n/use-translate'
import { createPortal } from 'react-dom'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Bell,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  Focus,
  GitCompare,
  History,
  ListTree,
  Maximize2,
  Minimize2,
  Network,
  Pencil,
  Plus,
  Redo2,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
  Undo2
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList
} from '@/components/ui/command'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { ShortcutKeyCombo } from '@/components/ui/ShortcutKeyCombo'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/class-names'
import { refreshOrchProjectState, useOrchHubStore } from '../../orch-bridge/orch-hub-store'
import { orchFetchJson, OrchHttpError } from '../../orch-bridge/orch-url'
import MindElixir, { type MindElixirInstance, type NodeObj } from './vendor/mind-elixir/dist/MindElixir.js'
import './vendor/mind-elixir/dist/MindElixir.css'
import './vendor/mind-elixir/orch-mind-theme.css'

export type OrchRubricTabProps = {
  projectId?: string
  initialAssignmentId?: string
  onOpenAssignmentBoard?: () => void
}

export type OrchRubricNode = {
  id: string
  parent: string
  text: string
  order: number
  done: boolean
}

export type OrchRubricNodes = Record<string, OrchRubricNode>

export type OrchRubricDiff = {
  added?: string[]
  removed?: string[]
  edited?: string[]
  moved?: string[]
  [kind: string]: string[] | undefined
}

export type OrchRubricVersion = {
  rubric_version: number
  nodes: OrchRubricNodes
  diff?: OrchRubricDiff
  author: string
  night: boolean
  reason: string
  approved_by?: string
  approved_at?: number
  created?: number
  base_version: number
}

export type OrchRubricVerdict = {
  rubric_version: number
  node_id: string
  verdict: 'PASS' | 'FAIL' | 'UNVERIFIED' | string
  critic: string
  detail: string
  at?: number
}

export type OrchRubricDraft = {
  nodes: OrchRubricNodes
  base_version: number
  reason?: string
  markdown_path?: string
}

export type OrchRubricRecord = {
  id?: string
  assignment_id: string
  active_version: number
  pending_version: number
  versions: OrchRubricVersion[]
  verdicts?: OrchRubricVerdict[]
  draft?: OrchRubricDraft | null
}

export type OrchRubricAssignmentItem = {
  id: string
  title: string
  parent?: string
  milestone_id?: string
  status?: string
  order?: number
  rubric_id?: string
}

type OrchRubricMilestoneItem = {
  id: string
  title?: string
  status?: string
}

type OrchRubricSnapshot = {
  rev?: number
  settings?: { night?: boolean }
  milestones?: OrchRubricMilestoneItem[]
  work_board?: {
    items?: Record<string, OrchRubricAssignmentItem>
    flow_revision?: string
  }
  rubrics?: Record<string, OrchRubricRecord>
}

const ROOT_NODE_ID = 'orch-assignment'

function createCriterionUid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(8)
    crypto.getRandomValues(bytes)
    return Array.from(bytes, (n) => n.toString(16).padStart(2, '0')).join('')
  }
  return `crit_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

function isMobileViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  try {
    return window.matchMedia('(max-width: 768px)').matches
  } catch {
    return false
  }
}

function isRootMindNodeTarget(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : null
  if (!el) return false
  if (el.closest('me-root') || el.closest('[data-nodeid="meroot"]')) return true
  const tpc = el.closest('me-tpc') as (Element & { nodeObj?: { id?: string } }) | null
  return tpc?.nodeObj?.id === ROOT_NODE_ID
}

export function tree(
  nodes: OrchRubricNodes,
  title: string,
  tags: Record<string, string[]> = {}
): NodeObj {
  function children(parent: string): NodeObj[] {
    return Object.values(nodes)
      .filter((n) => (n.parent ?? '') === parent)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id))
      .map((n) => ({
        id: n.id,
        topic: n.text,
        children: children(n.id),
        tags: tags[n.id] ?? []
      }))
  }
  return {
    id: ROOT_NODE_ID,
    topic: title,
    children: children('')
  }
}

export function flatten(root: NodeObj, prior: OrchRubricNodes): OrchRubricNodes {
  const result: OrchRubricNodes = Object.create(null) as OrchRubricNodes
  function visit(node: NodeObj, parent: string): void {
    node.children?.forEach((child, order) => {
      const id = child.id
      const prev = prior[id]
      result[id] = {
        ...prev,
        id,
        text: child.topic,
        parent,
        order,
        done: prev?.done ?? false
      }
      visit(child, id)
    })
  }
  visit(root, '')
  return result
}

export function computeRubricNodesDiff(
  baseNodes: OrchRubricNodes,
  nextNodes: OrchRubricNodes
): Required<Pick<OrchRubricDiff, 'added' | 'removed' | 'edited' | 'moved'>> {
  const added: string[] = []
  const removed: string[] = []
  const edited: string[] = []
  const moved: string[] = []

  const baseKeys = Object.keys(baseNodes)
  const nextKeys = Object.keys(nextNodes)
  const baseSet = new Set(baseKeys)
  const nextSet = new Set(nextKeys)

  for (const key of nextKeys) {
    if (!baseSet.has(key)) {
      added.push(key)
      continue
    }
    const prev = baseNodes[key]!
    const curr = nextNodes[key]!
    if ((prev.text ?? '').trim() !== (curr.text ?? '').trim()) {
      edited.push(key)
    }
    if ((prev.parent ?? '') !== (curr.parent ?? '') || (prev.order ?? 0) !== (curr.order ?? 0)) {
      moved.push(key)
    }
  }

  for (const key of baseKeys) {
    if (!nextSet.has(key)) {
      removed.push(key)
    }
  }

  return { added, removed, edited, moved }
}

function diffTagBadgeVariant(
  tag: string
): 'success' | 'destructive' | 'warning' | 'compactOutline' | 'compactMuted' {
  const norm = tag.toUpperCase()
  if (norm === 'PASS' || tag === 'added') return 'success'
  if (norm === 'FAIL' || tag === 'removed') return 'destructive'
  if (norm === 'UNVERIFIED' || tag === 'edited') return 'warning'
  if (tag === 'moved') return 'compactOutline'
  return 'compactMuted'
}

function activeAssignmentsFromSnapshot(snap: OrchRubricSnapshot | undefined): OrchRubricAssignmentItem[] {
  const items = Object.values(snap?.work_board?.items ?? {})
  return items
    .filter((card) => Boolean(card?.id) && card.status !== 'dropped')
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id))
}

function findRubricForAssignment(
  snap: OrchRubricSnapshot | undefined,
  card: OrchRubricAssignmentItem
): OrchRubricRecord | undefined {
  const rubrics = snap?.rubrics ?? {}
  if (card.rubric_id && rubrics[card.rubric_id]) {
    return rubrics[card.rubric_id]
  }
  return Object.values(rubrics).find((r) => r?.assignment_id === card.id)
}

export function OrchRubricMindMap({
  data,
  changed,
  editable
}: {
  data: NodeObj
  changed: (root: NodeObj) => void
  editable: boolean
}): React.JSX.Element {
  const tr = useTranslate()
  const hostRef = useRef<HTMLDivElement>(null)
  const mindRef = useRef<MindElixirInstance | null>(null)
  const initialDataRef = useRef<NodeObj>(data)
  initialDataRef.current = data
  const lockedTitleRef = useRef<string>(data.topic)
  lockedTitleRef.current = data.topic
  const changedRef = useRef(changed)
  changedRef.current = changed

  const fitMind = useCallback((instance: MindElixirInstance | null) => {
    if (!instance) return
    try {
      instance.scale(1)
      instance.toCenter()
      const hostEl = hostRef.current
      const nodesEl = hostEl?.querySelector('me-nodes')
      if (!hostEl || !nodesEl) return
      const box = hostEl.getBoundingClientRect()
      const treeBox = nodesEl.getBoundingClientRect()
      if (box.width > 40 && treeBox.width > 0 && treeBox.height > 0) {
        const scale = Math.min(
          1,
          (box.width - 28) / treeBox.width,
          (box.height - 28) / treeBox.height
        )
        if (scale < 1) {
          instance.scale(Math.max(0.55, scale))
        }
        const after = nodesEl.getBoundingClientRect()
        const dx = box.left + box.width / 2 - (after.left + after.width / 2)
        const dy = box.top + box.height / 2 - (after.top + after.height / 2)
        instance.move(dx, dy)
      }
    } catch {
      // Ignore layout measurement fallbacks in headless test DOM
    }
  }, [])

  useEffect(() => {
    const hostEl = hostRef.current
    if (!hostEl) return

    // Native capture guards prevent MindElixir's own dblclick/F2 listeners from editing the root Assignment title.
    const blockRootDblClick = (event: MouseEvent) => {
      if (isRootMindNodeTarget(event.target)) {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
      }
    }
    const blockRootF2 = (event: KeyboardEvent) => {
      if (event.key !== 'F2') return
      const cur = mindRef.current?.currentNode
      if (cur?.nodeObj?.id === ROOT_NODE_ID || isRootMindNodeTarget(event.target)) {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
      }
    }
    hostEl.addEventListener('dblclick', blockRootDblClick, true)
    hostEl.addEventListener('keydown', blockRootF2, true)
    window.addEventListener('keydown', blockRootF2, true)

    const instance = new MindElixir({
      el: hostEl,
      direction: MindElixir.RIGHT,
      toolBar: false,
      contextMenu: false,
      keypress: true,
      allowUndo: true,
      editable,
      compact: true,
      newTopicName: tr('orch.rubrics.criterion', "Criterion")
    })
    // Hard-lock the root Assignment node against any programmatic, dblclick, or F2 beginEdit.
    const origBeginEdit = instance.beginEdit.bind(instance)
    instance.beginEdit = ((el?: Parameters<typeof instance.beginEdit>[0]) => {
      const targetEl = el ?? instance.currentNode
      if (!targetEl || targetEl.nodeObj?.id === ROOT_NODE_ID || isRootMindNodeTarget(targetEl)) {
        return
      }
      return origBeginEdit(el)
    }) as typeof instance.beginEdit
    // Translate only the vendor view. The outline still needs stable diff and verdict codes.
    function localizedNode(node: NodeObj): NodeObj {
      return {
        ...node,
        tags: node.tags?.map((tag) =>
          typeof tag === 'string' ? tr('orch.terms.' + tag.toLowerCase(), tag) : tag
        ),
        children: node.children?.map(localizedNode)
      }
    }
    const initErr = instance.init({ nodeData: localizedNode(initialDataRef.current) })
    if (initErr) {
      hostEl.removeEventListener('dblclick', blockRootDblClick, true)
      hostEl.removeEventListener('keydown', blockRootF2, true)
      window.removeEventListener('keydown', blockRootF2, true)
      throw initErr
    }
    mindRef.current = instance
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => fitMind(instance))
    }
    instance.bus.addListener('operation', (op: { name?: string }) => {
      if (op?.name === 'beginEdit') return
      const rootData = instance.getData().nodeData
      if (rootData && rootData.topic !== lockedTitleRef.current) {
        rootData.topic = lockedTitleRef.current
        if (instance.nodeData) {
          instance.nodeData.topic = lockedTitleRef.current
        }
        const rootTextEl = hostEl.querySelector('me-root me-tpc .text')
        if (rootTextEl) {
          rootTextEl.textContent = lockedTitleRef.current
        }
      }
      changedRef.current(rootData)
    })
    return () => {
      hostEl.removeEventListener('dblclick', blockRootDblClick, true)
      hostEl.removeEventListener('keydown', blockRootF2, true)
      window.removeEventListener('keydown', blockRootF2, true)
      instance.destroy()
      mindRef.current = null
    }
  }, [editable, fitMind, tr])

  const handleAddChild = (): void => {
    const inst = mindRef.current
    if (!inst) return
    const target = inst.currentNode ?? inst.findEle(ROOT_NODE_ID)
    if (target) {
      void inst.addChild(target)
    }
  }

  const handleAddSibling = (): void => {
    const inst = mindRef.current
    if (!inst) return
    const cur = inst.currentNode
    if (!cur || cur.nodeObj?.id === ROOT_NODE_ID) {
      const rootEl = inst.findEle(ROOT_NODE_ID)
      if (rootEl) void inst.addChild(rootEl)
      return
    }
    void inst.insertSibling('after')
  }

  const handleBeginEdit = (): void => {
    const inst = mindRef.current
    if (!inst) return
    const cur = inst.currentNode
    if (!cur || cur.nodeObj?.id === ROOT_NODE_ID) return
    void inst.beginEdit()
  }

  const handleDeleteSelected = (): void => {
    const inst = mindRef.current
    if (!inst) return
    const removable = (inst.currentNodes ?? []).filter((n) => n.nodeObj?.id !== ROOT_NODE_ID)
    if (removable.length > 0) {
      void inst.removeNodes(removable)
    }
  }

  const handleUndo = (): void => {
    const inst = mindRef.current
    if (!inst) return
    inst.undo()
    changedRef.current(inst.getData().nodeData)
  }

  const handleRedo = (): void => {
    const inst = mindRef.current
    if (!inst) return
    inst.redo()
    changedRef.current(inst.getData().nodeData)
  }

  const handleHostDoubleClickCapture = (event: React.MouseEvent<HTMLDivElement>): void => {
    if (isRootMindNodeTarget(event.target)) {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  const handleHostDoubleClick = (event: React.MouseEvent<HTMLDivElement>): void => {
    const inst = mindRef.current
    if (!editable || !inst) return
    if (isRootMindNodeTarget(event.target)) return
    if (hostRef.current?.querySelector('#input-box')) return
    const target = event.target as Element | null
    const tpc = target?.closest?.('me-tpc')
    if (!tpc) return
    const topicEl = tpc as unknown as Parameters<MindElixirInstance['selectNode']>[0]
    if (topicEl.nodeObj?.id === ROOT_NODE_ID) return
    inst.selectNode(topicEl)
    void inst.beginEdit(topicEl)
  }

  // The vendor cancels almost every keydown. Leave browser shortcuts and native
  // text editing intact by keeping modified keys out of its bubble listeners.
  function guardShortcut(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.metaKey || event.ctrlKey || event.altKey) {
      event.stopPropagation()
      return
    }
    if (event.key === 'F2') {
      const cur = mindRef.current?.currentNode
      if (cur?.nodeObj?.id === ROOT_NODE_ID || isRootMindNodeTarget(event.target)) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
  }

  return (
    <div className="space-y-2" data-testid="orch-rubric-mindmap-panel">
      <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 shadow-xs">
        {editable ? (
          <>
            <Button
              type="button"
              variant="outline"
              size="xs"
              aria-label={tr('orch.rubrics.addChildTab', "Add child (Tab)")}
              onClick={handleAddChild}
            >
              <Plus className="size-3" />
              {tr('orch.rubrics.child', "Child")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              aria-label={tr('orch.rubrics.addSiblingEnter', "Add sibling (Enter)")}
              onClick={handleAddSibling}
            >
              <Plus className="size-3" />
              {tr('orch.rubrics.sibling', "Sibling")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              aria-label={tr('orch.rubrics.editCriterionF2', "Edit criterion (F2)")}
              onClick={handleBeginEdit}
            >
              <Pencil className="size-3" />
              {tr('orch.rubrics.edit', "Edit")}
            </Button>
            <Button
              type="button"
              variant="ghost-destructive"
              size="xs"
              aria-label={tr('orch.rubrics.deleteSelectedCriteria', "Delete selected criteria")}
              onClick={handleDeleteSelected}
            >
              <Trash2 className="size-3" />
              {tr('orch.rubrics.delete', "Delete")}
            </Button>
            <Separator orientation="vertical" className="mx-0.5 h-4" />
            <Button
              type="button"
              variant="ghost-muted"
              size="xs"
              aria-label={tr('orch.rubrics.undoEdit', "Undo edit")}
              onClick={handleUndo}
            >
              <Undo2 className="size-3" />
              {tr('orch.rubrics.undo', "Undo")}
            </Button>
            <Button
              type="button"
              variant="ghost-muted"
              size="xs"
              aria-label={tr('orch.rubrics.redoEdit', "Redo edit")}
              onClick={handleRedo}
            >
              <Redo2 className="size-3" />
              {tr('orch.rubrics.redo', "Redo")}
            </Button>
          </>
        ) : null}

        <Button
          type="button"
          variant="ghost-muted"
          size="xs"
          aria-label={tr('orch.rubrics.centerMindMap', "Center mind map")}
          onClick={() => fitMind(mindRef.current)}
        >
          <Focus className="size-3" />
          {tr('orch.rubrics.center', "Center")}
        </Button>

        {editable ? (
          <div className="ml-auto hidden items-center gap-2.5 text-2xs text-muted-foreground md:flex">
            <span className="inline-flex items-center gap-1">
              <ShortcutKeyCombo size="compact" keys={['Tab']} /> {tr('orch.rubrics.childLabel', "child")}
            </span>
            <span className="inline-flex items-center gap-1">
              <ShortcutKeyCombo size="compact" keys={['Enter']} /> {tr('orch.rubrics.siblingLabel', "sibling")}
            </span>
            <span className="inline-flex items-center gap-1">
              <ShortcutKeyCombo size="compact" keys={['F2']} /> {tr('orch.rubrics.dblClickEdit', "/ dbl-click edit")}
            </span>
            <span className="inline-flex items-center gap-1">
              <ShortcutKeyCombo size="compact" keys={['Del']} /> {tr('orch.rubrics.remove', "remove")}
            </span>
          </div>
        ) : null}
      </div>

      <div
        ref={hostRef}
        className="orch-rubric-mind"
        data-testid="orch-rubric-mind-canvas"
        onDoubleClickCapture={handleHostDoubleClickCapture}
        onDoubleClick={handleHostDoubleClick}
        onKeyDownCapture={guardShortcut}
        onKeyUpCapture={guardShortcut}
      />
    </div>
  )
}

export function OrchRubricTab({
  projectId,
  initialAssignmentId,
  onOpenAssignmentBoard
}: OrchRubricTabProps): React.JSX.Element {
  const tr = useTranslate()
  const { activeProjectId, stateSnapshotsByProject } = useOrchHubStore()
  const pid = projectId || activeProjectId
  const rawSnap = pid ? stateSnapshotsByProject[pid] : undefined
  const snap = rawSnap as OrchRubricSnapshot | undefined

  // Move a stable portal host so changing viewport never remounts the editor or loses drafts.
  const dock = useRef<HTMLDivElement>(null)
  const [host] = useState(() => document.createElement('div'))
  const [fullscreen, setFullscreen] = useState(false)
  useLayoutEffect(() => {
    const parent = fullscreen ? document.body : dock.current
    host.className = 'contents'
    parent?.appendChild(host)
    if (fullscreen) {
      host.querySelector<HTMLButtonElement>('[data-fullscreen-toggle]')?.focus({ preventScroll: true })
    }
    return () => host.remove()
  }, [fullscreen, host, pid])
  useEffect(() => {
    if (!fullscreen) return
    function exit(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (event.key === 'Escape') setFullscreen(false)
    }
    window.addEventListener('keydown', exit, true)
    return () => window.removeEventListener('keydown', exit, true)
  }, [fullscreen])

  const [selectedAssignmentId, setSelectedAssignmentId] = useState<string>(
    initialAssignmentId ?? ''
  )

  useEffect(() => {
    if (initialAssignmentId) {
      setSelectedAssignmentId(initialAssignmentId)
    }
  }, [initialAssignmentId])

  useEffect(() => {
    if (pid && !stateSnapshotsByProject[pid]) {
      void refreshOrchProjectState(pid)
    }
  }, [pid, stateSnapshotsByProject])

  if (!pid) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-muted-foreground">
        <Network className="size-7 text-muted-foreground/60" aria-hidden="true" />
        <p className="text-sm font-medium text-foreground">
          {tr('orch.rubrics.noActiveProjectSelected', "No active project selected")}
        </p>
        <p className="text-xs text-muted-foreground">
          {tr('orch.rubrics.selectOrOpenAProjectWorkspace', "Select or open a project workspace from the top-left switcher.")}
        </p>
      </div>
    )
  }

  const cards = activeAssignmentsFromSnapshot(snap)
  const activeCard =
    cards.find((c) => c.id === selectedAssignmentId) ??
    (initialAssignmentId ? cards.find((c) => c.id === initialAssignmentId) : undefined) ??
    cards[0]

  const isNight = snap?.settings?.night === true

  const content = (
    <TooltipProvider>
      <div
        className={cn(
          'flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground tabular-nums',
          fullscreen && 'fixed inset-0 z-50 orch-rubric-fullscreen'
        )}
        data-testid="orch-rubric-tab"
      >
        {activeCard ? (
          <RubricEditor
            key={`${pid}:${activeCard.id}`}
            projectId={pid}
            cards={cards}
            activeCard={activeCard}
            onSelectAssignment={setSelectedAssignmentId}
            onOpenAssignmentBoard={onOpenAssignmentBoard}
            onRefresh={() => void refreshOrchProjectState(pid)}
            fullscreen={fullscreen}
            onToggleFullscreen={() => setFullscreen((prev) => !prev)}
            rubric={findRubricForAssignment(snap, activeCard)}
            rubrics={snap?.rubrics}
            milestones={snap?.milestones}
            night={isNight}
          />
        ) : (
          <>
            <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-muted/20 px-3 py-1.5">
              <div className="ml-auto flex items-center gap-1.5">
                {onOpenAssignmentBoard ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={onOpenAssignmentBoard}
                  >
                    {tr('orch.rubrics.openAssignmentBoard', "Open Assignment Board")}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  aria-label={tr('orch.rubrics.refreshRubricState', "Refresh rubric state")}
                  onClick={() => void refreshOrchProjectState(pid)}
                >
                  <RefreshCw className="size-3.5" />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  data-fullscreen-toggle
                  aria-pressed={fullscreen}
                  title={
                    fullscreen
                      ? tr('orch.rubrics.exitFullscreenEsc', "Exit fullscreen (Esc)")
                      : tr('orch.rubrics.fullscreen', "Fullscreen")
                  }
                  aria-label={
                    fullscreen
                      ? tr('orch.rubrics.exitFullscreen', "Exit fullscreen")
                      : tr('orch.rubrics.fullscreen', "Fullscreen")
                  }
                  onClick={() => setFullscreen(!fullscreen)}
                >
                  {fullscreen ? <Minimize2 /> : <Maximize2 />}
                </Button>
              </div>
            </header>
            <div
              data-testid="orch-rubric-empty"
              className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
            >
              <Network className="size-7 text-muted-foreground" aria-hidden />
              <p className="text-sm font-medium">{tr('orch.rubrics.noAssignmentsYet', "No assignments yet")}</p>
              <p className="text-xs text-muted-foreground">
                {tr('orch.rubrics.createAnAssignmentOnTheAssignment', "Create an assignment on the Assignment Board to author or review rubric criteria.")}
              </p>
            </div>
          </>
        )}
      </div>
    </TooltipProvider>
  )
  return (
    <div className="contents" ref={dock}>
      {createPortal(content, host)}
    </div>
  )
}

function RubricEditor({
  projectId,
  cards,
  activeCard,
  onSelectAssignment,
  onOpenAssignmentBoard,
  onRefresh,
  fullscreen,
  onToggleFullscreen,
  rubric,
  rubrics,
  milestones,
  night
}: {
  projectId: string
  cards: OrchRubricAssignmentItem[]
  activeCard: OrchRubricAssignmentItem
  onSelectAssignment: (assignmentId: string) => void
  onOpenAssignmentBoard?: () => void
  onRefresh: () => void
  fullscreen: boolean
  onToggleFullscreen: () => void
  rubric?: OrchRubricRecord
  rubrics?: Record<string, OrchRubricRecord>
  milestones?: OrchRubricMilestoneItem[]
  night: boolean
}): React.JSX.Element {
  const tr = useTranslate()
  const chinese = getUiLanguageTag()?.startsWith('zh')
  const assignmentId = activeCard.id
  const assignmentTitle = activeCard.title || activeCard.id
  const parentCard = activeCard.parent ? cards.find((c) => c.id === activeCard.parent) : undefined
  const activeMilestone = !parentCard && activeCard.milestone_id
    ? milestones?.find((m) => m.id === activeCard.milestone_id)
    : undefined
  const childCards = cards.filter((c) => c.parent === activeCard.id)

  const [pickerOpen, setPickerOpen] = useState(false)
  const [outline, setOutline] = useState<boolean>(() =>
    readOrchBooleanPreference(ORCH_RUBRIC_OUTLINE_STORAGE_KEY, isMobileViewport())
  )
  const [selectedVersion, setSelectedVersion] = useState<number>(0)
  const [reason, setReason] = useState<string>(() => rubric?.draft?.reason ?? '')
  const reasonTouchedRef = useRef(false)
  const [draft, setDraft] = useState<{ base: number; nodes: OrchRubricNodes } | undefined>(undefined)
  const [busy, setBusy] = useState<boolean>(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [saved, setStatusNotice] = useState<{
    action: 'save_draft' | 'notify_manager' | 'approve' | 'reject'
    version: number
  } | null>(null)
  const [mindResetEpoch, setMindResetEpoch] = useState<number>(0)
  const [diffOpen, setDiffOpen] = useState<boolean>(() => Boolean(rubric?.pending_version))

  const versions = rubric?.versions ?? []
  const latest = versions.length
  const number =
    draft?.base ?? (selectedVersion > 0 && selectedVersion <= latest ? selectedVersion : latest)
  const version = number > 0 ? versions[number - 1] : undefined
  const viewingHistorical = !draft && selectedVersion > 0 && selectedVersion < latest
  const serverDraft =
    !viewingHistorical && rubric?.draft && typeof rubric.draft === 'object' && rubric.draft.nodes
      ? rubric.draft
      : undefined

  const serverNodes = serverDraft ? serverDraft.nodes : (version?.nodes ?? {})
  const nodes = draft?.nodes ?? serverNodes
  const hasLocalDraft = Boolean(draft)
  const hasSavedDraft = Boolean(serverDraft) && !hasLocalDraft
  const hasLocalOrSavedDraft = hasLocalDraft || hasSavedDraft
  const baseVersionForDraft = draft?.base ?? serverDraft?.base_version ?? number
  const stale = hasLocalDraft ? draft!.base !== latest : number !== latest
  const editable = !stale && !busy

  const statusNotice = !saved
    ? null
    : saved.action === 'approve'
      ? tr('orch.rubrics.approvedRubricV', 'Approved rubric v{{value0}}.', { value0: saved.version })
      : saved.action === 'reject'
        ? tr('orch.rubrics.rejectedPendingRubricV', 'Rejected pending rubric v{{value0}}.', {
            value0: saved.version
          })
        : saved.action === 'notify_manager'
          ? chinese
            ? '已通知管理者查看评分标准草稿与反馈。'
            : 'Notified Manager with rubric draft and feedback.'
          : chinese
            ? '已保存评分标准草稿。'
            : 'Saved rubric draft.'

  useEffect(() => {
    if (rubric?.pending_version && rubric.pending_version === number) {
      setDiffOpen(true)
    }
  }, [rubric?.pending_version, number])

  useEffect(() => {
    if (serverDraft && !hasLocalDraft && !reasonTouchedRef.current) {
      setReason(serverDraft.reason ?? '')
    }
  }, [serverDraft, hasLocalDraft])

  const priorVersionNodes = useMemo<OrchRubricNodes>(() => {
    if (draft) {
      return versions[draft.base - 1]?.nodes ?? {}
    }
    if (serverDraft) {
      const baseVer = serverDraft.base_version ?? number
      return baseVer > 0 ? (versions[baseVer - 1]?.nodes ?? {}) : {}
    }
    const baseVer = version?.base_version ?? 0
    return baseVer > 0 ? (versions[baseVer - 1]?.nodes ?? {}) : {}
  }, [draft, serverDraft, number, version?.base_version, versions])

  const effectiveDiff = useMemo<OrchRubricDiff>(() => {
    if (draft) {
      return computeRubricNodesDiff(versions[draft.base - 1]?.nodes ?? {}, draft.nodes)
    }
    if (serverDraft) {
      const baseVer = serverDraft.base_version ?? number
      return computeRubricNodesDiff(
        baseVer > 0 ? (versions[baseVer - 1]?.nodes ?? {}) : {},
        serverDraft.nodes
      )
    }
    return version?.diff ?? {}
  }, [draft, serverDraft, number, version?.diff, versions])

  const verdictsForVersion = useMemo<OrchRubricVerdict[]>(
    () => (rubric?.verdicts ?? []).filter((v) => v.rubric_version === number),
    [rubric?.verdicts, number]
  )

  const nodeTags = useMemo<Record<string, string[]>>(() => {
    const map: Record<string, string[]> = Object.create(null) as Record<string, string[]>
    for (const [kind, ids] of Object.entries(effectiveDiff)) {
      if (!Array.isArray(ids)) continue
      for (const id of ids) {
        ;(map[id] ??= []).push(kind)
      }
    }
    for (const v of verdictsForVersion) {
      ;(map[v.node_id] ??= []).push(v.verdict)
    }
    return map
  }, [effectiveDiff, verdictsForVersion])

  const root = useMemo<NodeObj>(
    () => tree(nodes, assignmentTitle, nodeTags),
    [nodes, assignmentTitle, nodeTags]
  )

  const nightAuditVersions = useMemo<OrchRubricVersion[]>(
    () => versions.filter((v) => v.night).slice().reverse(),
    [versions]
  )

  const hasEmptyCriterion = useMemo<boolean>(
    () => Object.values(nodes).some((n) => !(n.text ?? '').trim()),
    [nodes]
  )

  const diffCounts = useMemo(() => {
    const added = effectiveDiff.added?.length ?? 0
    const edited = effectiveDiff.edited?.length ?? 0
    const removed = effectiveDiff.removed?.length ?? 0
    const moved = effectiveDiff.moved?.length ?? 0
    return { added, edited, removed, moved, total: added + edited + removed + moved }
  }, [effectiveDiff])

  const applyDraftNodes = useCallback(
    (nextNodes: OrchRubricNodes) => {
      setErrorMessage(null)
      setStatusNotice(null)
      // Preserve whitespace during typing, even though the audit diff trims it.
      const baseline = serverNodes
      const next = Object.values(nextNodes)
      const changed =
        next.length !== Object.keys(baseline).length ||
        next.some((node) => {
          const old = baseline[node.id]
          return (
            !old ||
            old.text !== node.text ||
            old.parent !== node.parent ||
            old.order !== node.order
          )
        })
      if (changed) {
        setDraft({ base: serverDraft?.base_version ?? number, nodes: nextNodes })
      } else {
        setDraft(undefined)
        if (!serverDraft) {
          reasonTouchedRef.current = false
          setReason('')
        }
      }
    },
    [number, serverDraft, serverNodes]
  )

  const addOutlineCriterion = (parent: string): void => {
    const id = createCriterionUid()
    const siblingCount = Object.values(nodes).filter((n) => (n.parent ?? '') === parent).length
    applyDraftNodes({
      ...nodes,
      [id]: {
        id,
        parent,
        order: siblingCount,
        text: tr('orch.rubrics.criterion', "Criterion"),
        done: false
      }
    })
  }

  const removeOutlineCriterion = (key: string): void => {
    const deleted = new Set<string>([key])
    for (const cur of deleted) {
      for (const n of Object.values(nodes)) {
        if (n.parent === cur) deleted.add(n.id)
      }
    }
    applyDraftNodes(Object.fromEntries(Object.entries(nodes).filter(([k]) => !deleted.has(k))))
  }

  const discardDraft = (): void => {
    setDraft(undefined)
    setSelectedVersion(0)
    setErrorMessage(null)
    reasonTouchedRef.current = false
    setReason(serverDraft?.reason ?? '')
    setMindResetEpoch((c) => c + 1)
  }

  const submitRubricAction = async (
    action: 'save_draft' | 'notify_manager' | 'approve' | 'reject'
  ): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErrorMessage(null)
    setStatusNotice(null)
    try {
      const body =
        action === 'save_draft' || action === 'notify_manager'
          ? {
              action,
              assignment_id: assignmentId,
              nodes,
              base_version: baseVersionForDraft,
              reason
            }
          : action === 'approve'
            ? {
                action: 'approve',
                assignment_id: assignmentId,
                version: number,
                reason,
                ...(hasLocalOrSavedDraft
                  ? { nodes, base_version: baseVersionForDraft }
                  : {})
              }
            : {
                action: 'reject',
                assignment_id: assignmentId,
                version: number,
                reason
              }

      await orchFetchJson('rubrics', {
        method: 'POST',
        project: projectId,
        body
      })
      setDraft(undefined)
      reasonTouchedRef.current = false
      if (action !== 'save_draft') {
        setReason('')
      }
      setSelectedVersion(0)
      setMindResetEpoch((c) => c + 1)
      await refreshOrchProjectState(projectId)
      setStatusNotice({ action, version: number })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setErrorMessage(msg)
      if (err instanceof OrchHttpError && err.status === 409) {
        void refreshOrchProjectState(projectId)
      }
    } finally {
      setBusy(false)
    }
  }

  function renderOutlineRows(parent: NodeObj): React.ReactNode {
    if (!parent.children || parent.children.length === 0) return null
    return parent.children.map((child) => (
      <div
        key={child.id}
        className="mt-2 min-w-0 space-y-1.5 border-l-2 border-border pl-2 sm:pl-3"
        data-testid={`orch-rubric-outline-node-${child.id}`}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <Textarea
            rows={1}
            className="min-h-10 flex-[1_1_24rem] field-sizing-content [overflow-wrap:anywhere]"
            aria-label={tr('orch.rubrics.criterionLabel', "Criterion {{value0}}", { value0: child.id })}
            readOnly={!editable}
            value={child.topic}
            onChange={(e) =>
              applyDraftNodes({
                ...nodes,
                [child.id]: {
                  ...nodes[child.id]!,
                  id: child.id,
                  parent: nodes[child.id]?.parent ?? '',
                  order: nodes[child.id]?.order ?? 0,
                  done: nodes[child.id]?.done ?? false,
                  text: e.target.value
                }
              })
            }
          />
          {editable ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="xs"
                aria-label={tr('orch.rubrics.addChildTo', "Add child to {{value0}}", {
                  value0: child.topic
                })}
                onClick={() => addOutlineCriterion(child.id)}
              >
                {tr('orch.rubrics.child', "Child")}
              </Button>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost-destructive"
                    size="icon-xs"
                    aria-label={tr('orch.rubrics.deleteLabel', "Delete {{value0}}", {
                      value0: child.topic
                    })}
                    onClick={() => removeOutlineCriterion(child.id)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{tr('orch.rubrics.delete', "Delete")}</TooltipContent>
              </Tooltip>
            </>
          ) : null}
        </div>
        {child.tags && child.tags.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {child.tags.map((tag, idx) => {
              const label = typeof tag === 'string' ? tag : tag.text
              return (
                <Badge key={`${label}-${idx}`} variant={diffTagBadgeVariant(label)}>
                  {tr('orch.terms.' + (label ?? '').toLowerCase(), label ?? '')}
                </Badge>
              )
            })}
          </div>
        ) : null}
        {renderOutlineRows(child)}
      </div>
    ))
  }

  const showPendingDayApproval = !night && number > 0 && rubric?.pending_version === number
  const canSaveDraft =
    editable &&
    !hasEmptyCriterion &&
    (hasLocalDraft ||
      (hasSavedDraft && reason !== (serverDraft?.reason ?? '')) ||
      Boolean(reason.trim()))
  const canNotifyManager = editable && !hasEmptyCriterion
  const canApprove = hasLocalOrSavedDraft
    ? editable && !hasEmptyCriterion && (!night || Boolean(reason.trim()))
    : showPendingDayApproval && !busy

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Single-Row Merged Top Toolbar */}
      <header
        data-testid="orch-rubric-toolbar"
        className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-muted/20 px-3 py-1.5"
      >
        <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="xs"
              role="combobox"
              aria-expanded={pickerOpen}
              aria-label={tr('orch.rubrics.assignmentRubric', "Assignment rubric")}
              className="min-w-40 max-w-xs justify-between gap-1.5 font-normal"
            >
              <span className="truncate">{assignmentTitle}</span>
              <ChevronsUpDown className="size-3 shrink-0 opacity-60" aria-hidden="true" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-72 p-0" tone="menu">
            <Command>
              <CommandInput
                variant="menu"
                placeholder={chinese ? '搜索任务 ID 或标题…' : 'Search assignment by ID or title…'}
                aria-label={chinese ? '搜索任务' : 'Search assignments'}
              />
              <CommandList>
                <CommandEmpty>
                  {chinese ? '未找到匹配任务' : 'No matching assignment.'}
                </CommandEmpty>
                <CommandGroup>
                  {cards.map((card) => {
                    const selected = card.id === activeCard.id
                    return (
                      <CommandItem
                        key={card.id}
                        value={`${card.id} ${card.title || ''}`}
                        onSelect={() => {
                          onSelectAssignment(card.id)
                          setPickerOpen(false)
                        }}
                      >
                        <Check
                          className={cn(
                            'size-3.5 shrink-0',
                            selected ? 'opacity-100' : 'opacity-0'
                          )}
                          aria-hidden="true"
                        />
                        <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                          {card.parent
                            ? `${card.parent} / ${card.id}`
                            : card.milestone_id
                              ? `${card.milestone_id} / ${card.id}`
                              : card.id}
                        </span>
                        <span className="truncate">{card.title || card.id}</span>
                      </CommandItem>
                    )
                  })}
                </CommandGroup>
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>

        {versions.length > 0 ? (
          <Select
            disabled={hasLocalDraft}
            value={String(number)}
            onValueChange={(val) => {
              setSelectedVersion(Number(val))
              setMindResetEpoch((c) => c + 1)
            }}
          >
            <SelectTrigger
              size="xs"
              density="compact"
              aria-label={tr('orch.rubrics.rubricVersion', "Rubric version")}
              className="min-w-36"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {versions.map((v) => (
                <SelectItem key={v.rubric_version} value={String(v.rubric_version)}>
                  {`v${v.rubric_version} · ${v.author}${
                    v.night ? tr('orch.rubrics.night', " · night") : ''
                  }${
                    v.rubric_version === rubric?.active_version
                      ? tr('orch.rubrics.active', " · active")
                      : ''
                  }${
                    v.rubric_version === rubric?.pending_version
                      ? tr('orch.rubrics.pending', " · pending")
                      : ''
                  }`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <Badge variant="compactMuted">{tr('orch.rubrics.draftV0', "Draft v0")}</Badge>
        )}

        {rubric?.pending_version === number && number > 0 ? (
          <Badge variant="warning">{tr('orch.rubrics.pendingApproval', "Pending approval")}</Badge>
        ) : null}
        {rubric?.active_version === number && number > 0 && !hasLocalOrSavedDraft ? (
          <Badge variant="success">{tr('orch.rubrics.activeLabel', "Active")}</Badge>
        ) : null}
        {hasSavedDraft ? (
          <Badge variant="compactWarning">{chinese ? '已保存草稿' : 'Saved draft'}</Badge>
        ) : null}
        {hasLocalDraft ? (
          <Badge variant="compactOutline">{chinese ? '未保存修改' : 'Unsaved edits'}</Badge>
        ) : null}
        {version?.night && !hasLocalOrSavedDraft ? (
          <Badge variant="compactWarning">{tr('orch.rubrics.nightRevision', "Night revision")}</Badge>
        ) : null}
        {stale && !hasLocalDraft ? (
          <Badge variant="compactMuted">
            {tr('orch.rubrics.historicalSnapshotReadOnly', "Historical snapshot (read-only)")}
          </Badge>
        ) : null}

        <div className="ml-auto flex items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="xs"
            aria-label={tr('orch.rubrics.toggleOutline', "Toggle outline")}
            aria-pressed={outline}
            onClick={() =>
              setOutline((prev) => {
                const next = !prev
                writeOrchBooleanPreference(ORCH_RUBRIC_OUTLINE_STORAGE_KEY, next)
                return next
              })
            }
          >
            {outline ? <Network className="size-3.5" /> : <ListTree className="size-3.5" />}
            {outline ? tr('orch.rubrics.mindMap', "Mind Map") : tr('orch.rubrics.outline', "Outline")}
          </Button>
          {onOpenAssignmentBoard ? (
            <Button type="button" variant="outline" size="xs" onClick={onOpenAssignmentBoard}>
              {tr('orch.rubrics.assignmentBoard', "Assignment Board")}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-xs"
            aria-label={tr('orch.rubrics.refreshRubricState', "Refresh rubric state")}
            onClick={onRefresh}
          >
            <RefreshCw className="size-3.5" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            data-fullscreen-toggle
            aria-pressed={fullscreen}
            title={
              fullscreen
                ? tr('orch.rubrics.exitFullscreenEsc', "Exit fullscreen (Esc)")
                : tr('orch.rubrics.fullscreen', "Fullscreen")
            }
            aria-label={
              fullscreen
                ? tr('orch.rubrics.exitFullscreen', "Exit fullscreen")
                : tr('orch.rubrics.fullscreen', "Fullscreen")
            }
            onClick={onToggleFullscreen}
          >
            {fullscreen ? <Minimize2 /> : <Maximize2 />}
          </Button>
        </div>
      </header>

      <div className="scrollbar-sleek flex-1 space-y-3 overflow-y-auto p-3">
        {/* Conflict / Error / Success Alerts */}
        {stale && hasLocalDraft ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <span className="inline-flex items-center gap-1.5">
              <AlertTriangle className="size-3.5 shrink-0" />
              {tr('orch.rubrics.aNewerRubricVersionV', "A newer rubric version (v")}
              {latest}
              {tr(
                'orch.rubrics.arrivedDiscardLocalEditsToReload',
                ") arrived. Discard local edits to reload the latest version."
              )}
            </span>
            <Button type="button" variant="outline" size="xs" onClick={discardDraft}>
              {tr('orch.rubrics.reloadV', "Reload v")}
              {latest}
            </Button>
          </div>
        ) : null}

        {errorMessage ? (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <AlertTriangle className="size-3.5 shrink-0" />
            <OrchRequestFeedback detail={errorMessage} />
          </div>
        ) : null}

        {statusNotice ? (
          <div
            role="status"
            className="flex items-center gap-2 rounded-lg border border-status-success-border bg-status-success-background px-3 py-2 text-xs text-status-success"
          >
            <CheckCircle2 className="size-3.5 shrink-0" />
            <span>{statusNotice}</span>
          </div>
        ) : null}

        {parentCard ? (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-1.5 text-xs text-muted-foreground">
            <span>{chinese ? '所属任务组：' : 'Parent group:'}</span>
            <Button
              type="button"
              variant="secondary"
              size="xs"
              className="h-5 px-2 text-[11px]"
              onClick={() => onSelectAssignment(parentCard.id)}
            >
              {parentCard.id} · {parentCard.title || parentCard.id}
            </Button>
          </div>
        ) : activeMilestone ? (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-1.5 text-xs text-muted-foreground">
            <span>{chinese ? '所属里程碑：' : 'Milestone:'}</span>
            <Badge variant="secondary" className="h-5 px-2 text-[11px] font-normal">
              {activeMilestone.id} · {activeMilestone.title || activeMilestone.id}
            </Badge>
          </div>
        ) : null}

        {childCards.length > 0 ? (
          <Card size="sm" className="gap-2 p-3">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-foreground">
                {chinese ? '子任务评分标准' : 'Subtask rubrics'} ({childCards.length})
              </span>
              {!rubric ? (
                <span className="text-muted-foreground">
                  {chinese
                    ? '当前任务组本身没有评分标准，请点击下方子任务查看。'
                    : 'This task group has no rubric of its own. Pick a subtask below.'}
                </span>
              ) : null}
            </div>
            <div className="grid gap-1 sm:grid-cols-2">
              {childCards.map((child) => {
                const childRubric =
                  (child.rubric_id && rubrics?.[child.rubric_id]) ||
                  Object.values(rubrics ?? {}).find((r) => r?.assignment_id === child.id)
                const childNodes = childRubric?.versions?.at(-1)?.nodes ?? {}
                const nodeList = Object.values(childNodes)
                const doneCount = nodeList.filter((n) => n.done).length
                return (
                  <button
                    key={child.id}
                    type="button"
                    className="flex min-w-0 items-center gap-2 rounded-md border border-border/70 bg-background px-2.5 py-1.5 text-left text-xs hover:border-primary/50 hover:bg-muted/30"
                    onClick={() => onSelectAssignment(child.id)}
                  >
                    <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
                      {child.id}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{child.title || child.id}</span>
                    {nodeList.length > 0 ? (
                      <Badge
                        variant={doneCount === nodeList.length ? 'success' : 'compactMuted'}
                        className="shrink-0 tabular-nums"
                      >
                        {doneCount}/{nodeList.length}
                      </Badge>
                    ) : (
                      <Badge variant="compactMuted" className="shrink-0">
                        {chinese ? '空' : 'empty'}
                      </Badge>
                    )}
                  </button>
                )
              })}
            </div>
          </Card>
        ) : null}

        {/* Collapsible Structural/Text Diff & Critic Verdicts Card */}
        {version || hasLocalOrSavedDraft ? (
          <Card size="sm" className="gap-0 overflow-hidden py-0">
            <Collapsible open={diffOpen} onOpenChange={setDiffOpen}>
              <CollapsibleTrigger
                variant="summary"
                className="rounded-none px-3 py-2 text-xs font-medium text-foreground"
              >
                <span className="flex flex-wrap items-center gap-2">
                  {diffOpen ? (
                    <ChevronDown className="size-3.5 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="size-3.5 text-muted-foreground" />
                  )}
                  <GitCompare className="size-3.5 text-muted-foreground" />
                  <span>
                    {hasLocalOrSavedDraft
                      ? tr('orch.rubrics.localCoEditChangesFromV', "Local co-edit changes from v{{value0}}", {
                          value0: baseVersionForDraft
                        })
                      : tr('orch.rubrics.changesFromV', "Changes from v{{value0}} · {{value1}}", {
                          value0: version?.base_version ?? 0,
                          value1: version?.night
                            ? tr('orch.rubrics.nightLabel', 'Night')
                            : tr('orch.rubrics.day', 'Day')
                        })}
                  </span>
                  {diffCounts.added > 0 ? (
                    <Badge variant="success">
                      +{diffCounts.added} {tr('orch.rubrics.added', "added")}
                    </Badge>
                  ) : null}
                  {diffCounts.edited > 0 ? (
                    <Badge variant="warning">
                      ~{diffCounts.edited} {tr('orch.rubrics.edited', "edited")}
                    </Badge>
                  ) : null}
                  {diffCounts.moved > 0 ? (
                    <Badge variant="compactOutline">
                      {diffCounts.moved} {tr('orch.rubrics.moved', "moved")}
                    </Badge>
                  ) : null}
                  {diffCounts.removed > 0 ? (
                    <Badge variant="destructive">
                      -{diffCounts.removed} {tr('orch.rubrics.removed', "removed")}
                    </Badge>
                  ) : null}
                </span>
              </CollapsibleTrigger>
              <CollapsibleContent className="border-t border-border px-3 py-2.5">
                <div className="space-y-2 text-xs">
                  {!hasLocalOrSavedDraft && (version?.reason || version?.approved_by) ? (
                    <p className="text-muted-foreground">
                      {version.reason || tr('orch.rubrics.noRevisionNote', "No revision note")}
                      {version.approved_by
                        ? tr('orch.rubrics.approvedBy', " · Approved by {{value0}}", {
                            value0: version.approved_by
                          })
                        : ''}
                    </p>
                  ) : null}

                  {diffCounts.total === 0 ? (
                    <p className="text-muted-foreground">
                      {tr('orch.rubrics.noStructuralOrTextChangesIn', "No structural or text changes in this revision.")}
                    </p>
                  ) : (
                    <div className="space-y-1">
                      {Object.entries(effectiveDiff).map(([kind, ids]) =>
                        (ids ?? []).map((key) => {
                          const beforeNode = priorVersionNodes[key]
                          const afterNode = nodes[key]
                          return (
                            <div
                              key={`${kind}:${key}`}
                              className="flex flex-wrap items-center gap-1.5 rounded-md bg-muted/30 px-2 py-1"
                            >
                              <Badge variant={diffTagBadgeVariant(kind)} className="font-mono">
                                {tr('orch.terms.' + (kind ?? '').toLowerCase(), kind ?? '')}
                              </Badge>
                              <span className="font-mono text-2xs text-muted-foreground">
                                {key}
                              </span>
                              <span className="text-foreground">
                                {beforeNode?.text}
                                {beforeNode && afterNode && beforeNode.text !== afterNode.text
                                  ? ' → '
                                  : ''}
                                {!beforeNode || beforeNode.text !== afterNode?.text
                                  ? afterNode?.text
                                  : ''}
                              </span>
                            </div>
                          )
                        })
                      )}
                    </div>
                  )}

                  {verdictsForVersion.length > 0 ? (
                    <div className="space-y-1 pt-1">
                      <p className="text-2xs font-semibold tracking-wider text-muted-foreground uppercase">
                        {tr('orch.rubrics.criticVerdictsV', "Critic Verdicts (v")}
                        {number})
                      </p>
                      {verdictsForVersion.map((v, idx) => (
                        <div
                          key={`${v.critic}-${v.node_id}-${idx}`}
                          className="flex flex-wrap items-center gap-1.5 rounded-md border border-border bg-muted/35 px-2 py-1 font-mono text-2xs text-foreground"
                        >
                          <Badge variant={diffTagBadgeVariant(v.verdict)}>
                            {tr('orch.terms.' + (v.verdict ?? '').toLowerCase(), v.verdict ?? '')}
                          </Badge>
                          <span>
                            {v.critic} · {v.node_id} · {v.detail}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              </CollapsibleContent>
            </Collapsible>
          </Card>
        ) : null}

        {/* Interactive Mind-Map Co-Editor vs. Mobile/Accessible Outline View */}
        {outline ? (
          <Card
            size="sm"
            className="w-full min-w-0 space-y-2 p-3 [overflow-wrap:anywhere]"
            data-testid="orch-rubric-outline-panel"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">{assignmentTitle}</span>
              {editable ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  aria-label={tr('orch.rubrics.addCriterion', "Add criterion")}
                  onClick={() => addOutlineCriterion('')}
                >
                  <Plus className="size-3" />
                  {tr('orch.rubrics.addCriterion', "Add criterion")}
                </Button>
              ) : null}
            </div>
            {Object.keys(nodes).length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">
                {tr(
                  'orch.rubrics.zeroCriteriaDefinedYetClickAdd',
                  "Zero criteria defined yet. Click “Add criterion” to author the first acceptance check."
                )}
              </p>
            ) : (
              renderOutlineRows(root)
            )}
          </Card>
        ) : (
          <OrchRubricMindMap
            key={`${assignmentId}:${number}:${hasSavedDraft ? 'draft' : 'ver'}:${mindResetEpoch}`}
            data={root}
            editable={editable}
            changed={(nextRoot) => applyDraftNodes(flatten(nextRoot, nodes))}
          />
        )}

        {/* Night-Mode Autonomous Create/Revise Audit List (OQ-8) */}
        {night || nightAuditVersions.length > 0 ? (
          <Card size="sm" className="space-y-2.5 p-3" data-testid="orch-rubric-night-audit">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <History className="size-3.5 text-muted-foreground" />
                <span className="text-xs font-semibold text-foreground">
                  {tr('orch.rubrics.nightModeRevisionAudit', "Night-Mode Revision Audit")}
                </span>
              </div>
              <Badge variant="compactMuted">
                {nightAuditVersions.length}{' '}
                {nightAuditVersions.length === 1
                  ? tr('orch.rubrics.autonomousEntry', "autonomous entry")
                  : tr('orch.rubrics.autonomousEntries', "autonomous entries")}
              </Badge>
            </div>

            {nightAuditVersions.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {tr(
                  'orch.rubrics.noAutonomousNightModeRubricCreations',
                  "No autonomous Night-Mode rubric creations or revisions recorded for this assignment yet."
                )}
              </p>
            ) : (
              <div className="divide-y divide-border rounded-lg border border-border">
                {nightAuditVersions.map((nv) => {
                  const nvDiff = nv.diff ?? {}
                  const nvVerdicts = (rubric?.verdicts ?? []).filter(
                    (vd) => vd.rubric_version === nv.rubric_version
                  )
                  const isAutoCreated = (nv.base_version ?? 0) === 0
                  const isSelected = number === nv.rubric_version
                  return (
                    <div
                      key={nv.rubric_version}
                      className={cn(
                        'flex flex-wrap items-start justify-between gap-2 px-3 py-2 text-xs',
                        isSelected && 'bg-accent/35'
                      )}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono font-semibold text-foreground">
                            v{nv.rubric_version}
                          </span>
                          <Badge variant="compactWarning">
                            {isAutoCreated
                              ? tr('orch.rubrics.autoCreated', "Auto-created")
                              : tr('orch.rubrics.autoRevisedFromV', "Auto-revised from v{{value0}}", {
                                  value0: nv.base_version
                                })}
                          </Badge>
                          <span className="text-muted-foreground">
                            {tr('orch.rubrics.by', "by")} {nv.author}
                          </span>
                          {nv.rubric_version === rubric?.active_version ? (
                            <Badge variant="success">{tr('orch.rubrics.activeLabel', "Active")}</Badge>
                          ) : null}
                          {(nvDiff.added?.length ?? 0) > 0 ? (
                            <Badge variant="compactOutline">
                              +{nvDiff.added!.length} {tr('orch.rubrics.added', "added")}
                            </Badge>
                          ) : null}
                          {(nvDiff.edited?.length ?? 0) > 0 ? (
                            <Badge variant="compactOutline">
                              ~{nvDiff.edited!.length} {tr('orch.rubrics.edited', "edited")}
                            </Badge>
                          ) : null}
                          {(nvDiff.moved?.length ?? 0) > 0 ? (
                            <Badge variant="compactOutline">
                              {nvDiff.moved!.length} {tr('orch.rubrics.moved', "moved")}
                            </Badge>
                          ) : null}
                          {(nvDiff.removed?.length ?? 0) > 0 ? (
                            <Badge variant="compactOutline">
                              -{nvDiff.removed!.length} {tr('orch.rubrics.removed', "removed")}
                            </Badge>
                          ) : null}
                        </div>
                        <p className="text-muted-foreground">
                          {nv.reason ||
                            tr(
                              'orch.rubrics.noAutonomousRevisionReasonRecorded',
                              "No autonomous revision reason recorded"
                            )}
                        </p>
                        {nvVerdicts.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1 pt-0.5">
                            <span className="text-2xs text-muted-foreground">
                              {tr('orch.rubrics.verdicts', "Verdicts:")}
                            </span>
                            {nvVerdicts.map((vd, idx) => (
                              <Badge
                                key={`${vd.critic}-${vd.node_id}-${idx}`}
                                variant={diffTagBadgeVariant(vd.verdict)}
                              >
                                {vd.node_id}:{' '}
                                {tr('orch.terms.' + (vd.verdict ?? '').toLowerCase(), vd.verdict ?? '')}
                              </Badge>
                            ))}
                          </div>
                        ) : null}
                      </div>

                      {!isSelected ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={hasLocalDraft}
                          aria-label={tr('orch.rubrics.inspectV', "Inspect v{{value0}}", {
                            value0: nv.rubric_version
                          })}
                          onClick={() => {
                            setSelectedVersion(nv.rubric_version)
                            setDiffOpen(true)
                            setMindResetEpoch((c) => c + 1)
                          }}
                        >
                          {tr('orch.rubrics.inspectVLabel', "Inspect v")}
                          {nv.rubric_version}
                        </Button>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            )}
          </Card>
        ) : null}
      </div>

      {/* Decoupled Draft / Notify Manager / Approve Footer */}
      {(!stale || hasLocalDraft) && (
        <footer className="shrink-0 space-y-2 border-t border-border bg-muted/25 px-3 py-2.5">
          <Input
            density="compact"
            aria-label={tr('orch.rubrics.reason', "Reason")}
            placeholder={
              night
                ? tr(
                    'orch.rubrics.reasonForNightModeRevisionRequired',
                    "Reason for Night Mode revision (required to save)"
                  )
                : tr('orch.rubrics.reasonForCoEditOrReview', "Reason for co-edit or review note")
            }
            value={reason}
            onChange={(e) => {
              reasonTouchedRef.current = true
              setReason(e.target.value)
            }}
          />

          {hasEmptyCriterion && hasLocalOrSavedDraft ? (
            <p className="text-2xs text-destructive">
              {tr(
                'orch.rubrics.everyCriterionMustHaveNonEmpty',
                "Every criterion must have non-empty text before saving."
              )}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {showPendingDayApproval && !hasLocalDraft ? (
                <span className="font-semibold text-status-warning-text">
                  {tr('orch.rubrics.dayApprovalRequiredV', "Day approval required · v")}
                  {number}
                </span>
              ) : hasLocalOrSavedDraft ? (
                <span>
                  {Object.keys(nodes).length}{' '}
                  {Object.keys(nodes).length === 1
                    ? tr('orch.rubrics.one', 'criterion')
                    : tr('orch.rubrics.many', 'criteria')}{' '}
                  {tr('orch.rubrics.inDraftBaseV', "in draft (base v")}
                  {baseVersionForDraft})
                </span>
              ) : null}
              {serverDraft?.markdown_path ? (
                <span className="truncate font-mono text-2xs text-muted-foreground" title={serverDraft.markdown_path}>
                  {serverDraft.markdown_path}
                </span>
              ) : null}
            </div>

            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              {hasLocalDraft ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="toolbar"
                  aria-label={tr('orch.rubrics.discardLocalEdits', "Discard local edits")}
                  disabled={busy}
                  onClick={discardDraft}
                >
                  <RotateCcw className="size-3.5" />
                  {tr('orch.rubrics.discard', "Discard")}
                </Button>
              ) : null}

              {showPendingDayApproval && !hasLocalDraft ? (
                <Button
                  type="button"
                  variant="outline"
                  size="toolbar"
                  aria-label={tr('orch.rubrics.rejectPendingVersion', "Reject pending version")}
                  disabled={busy}
                  onClick={() => void submitRubricAction('reject')}
                >
                  {tr('orch.rubrics.reject', "Reject")}
                </Button>
              ) : null}

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="toolbar"
                    disabled={!canSaveDraft}
                    onClick={() => void submitRubricAction('save_draft')}
                  >
                    <Save className="size-3.5" />
                    {chinese ? '保存' : 'Save'}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {chinese ? '保存非生效草稿（不通知管理者）' : 'Save draft without activating or notifying Manager'}
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="toolbar"
                    disabled={!canNotifyManager}
                    onClick={() => void submitRubricAction('notify_manager')}
                  >
                    <Bell className="size-3.5" />
                    {chinese ? '通知管理者' : 'Notify Manager'}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {chinese ? '同步草稿文件并附反馈通知管理者修改' : 'Sync draft file and notify Manager with feedback'}
                </TooltipContent>
              </Tooltip>

              <Button
                type="button"
                variant="default"
                size="toolbar"
                disabled={!canApprove}
                onClick={() => void submitRubricAction('approve')}
              >
                <CheckCircle2 className="size-3.5" />
                {chinese ? '批准' : 'Approve'}
              </Button>
            </div>
          </div>
        </footer>
      )}
    </div>
  )
}
