import { createPortal } from 'react-dom'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitCompare,
  History,
  ListTree,
  Maximize2,
  Minimize2,
  Moon,
  Network,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Sun,
  Trash2,
  Undo2,
  Redo2,
  Focus,
  Pencil
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Textarea } from '@/components/ui/textarea'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { ShortcutKeyCombo } from '@/components/ui/ShortcutKeyCombo'
import { cn } from '@/lib/class-names'
import { refreshOrchProjectState, useOrchHubStore } from '../../orch-bridge/orch-hub-store'
import { orchFetchJson, OrchHttpError, sendOrchCommand } from '../../orch-bridge/orch-url'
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

export type OrchRubricRecord = {
  id?: string
  assignment_id: string
  active_version: number
  pending_version: number
  versions: OrchRubricVersion[]
  verdicts?: OrchRubricVerdict[]
}

export type OrchRubricAssignmentItem = {
  id: string
  title: string
  status?: string
  order?: number
  rubric_id?: string
}

type OrchRubricSnapshot = {
  rev?: number
  settings?: { night?: boolean }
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
  const hostRef = useRef<HTMLDivElement>(null)
  const mindRef = useRef<MindElixirInstance | null>(null)
  const initialDataRef = useRef<NodeObj>(data)
  initialDataRef.current = data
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
    const instance = new MindElixir({
      el: hostEl,
      direction: MindElixir.RIGHT,
      toolBar: false,
      contextMenu: false,
      keypress: true,
      allowUndo: true,
      editable,
      compact: true,
      newTopicName: 'Criterion'
    })
    const initErr = instance.init({ nodeData: initialDataRef.current })
    if (initErr) {
      throw initErr
    }
    mindRef.current = instance
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => fitMind(instance))
    }
    instance.bus.addListener('operation', (op: { name?: string }) => {
      if (op?.name === 'beginEdit') return
      changedRef.current(instance.getData().nodeData)
    })
    return () => {
      instance.destroy()
      mindRef.current = null
    }
  }, [editable, fitMind])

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
    if (cur && cur.nodeObj?.id === ROOT_NODE_ID) return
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

  const handleHostDoubleClick = (event: React.MouseEvent<HTMLDivElement>): void => {
    const inst = mindRef.current
    if (!editable || !inst) return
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
    if (event.metaKey || event.ctrlKey || event.altKey) event.stopPropagation()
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
              aria-label="Add child (Tab)"
              onClick={handleAddChild}
            >
              <Plus className="size-3" />
              Child
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              aria-label="Add sibling (Enter)"
              onClick={handleAddSibling}
            >
              <Plus className="size-3" />
              Sibling
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              aria-label="Edit criterion (F2)"
              onClick={handleBeginEdit}
            >
              <Pencil className="size-3" />
              Edit
            </Button>
            <Button
              type="button"
              variant="ghost-destructive"
              size="xs"
              aria-label="Delete selected criteria"
              onClick={handleDeleteSelected}
            >
              <Trash2 className="size-3" />
              Delete
            </Button>
            <Separator orientation="vertical" className="mx-0.5 h-4" />
            <Button
              type="button"
              variant="ghost-muted"
              size="xs"
              aria-label="Undo edit"
              onClick={handleUndo}
            >
              <Undo2 className="size-3" />
              Undo
            </Button>
            <Button
              type="button"
              variant="ghost-muted"
              size="xs"
              aria-label="Redo edit"
              onClick={handleRedo}
            >
              <Redo2 className="size-3" />
              Redo
            </Button>
          </>
        ) : null}

        <Button
          type="button"
          variant="ghost-muted"
          size="xs"
          aria-label="Center mind map"
          onClick={() => fitMind(mindRef.current)}
        >
          <Focus className="size-3" />
          Center
        </Button>

        {editable ? (
          <div className="ml-auto hidden items-center gap-2.5 text-2xs text-muted-foreground md:flex">
            <span className="inline-flex items-center gap-1">
              <ShortcutKeyCombo size="compact" keys={['Tab']} /> child
            </span>
            <span className="inline-flex items-center gap-1">
              <ShortcutKeyCombo size="compact" keys={['Enter']} /> sibling
            </span>
            <span className="inline-flex items-center gap-1">
              <ShortcutKeyCombo size="compact" keys={['F2']} /> / dbl-click edit
            </span>
            <span className="inline-flex items-center gap-1">
              <ShortcutKeyCombo size="compact" keys={['Del']} /> remove
            </span>
          </div>
        ) : null}
      </div>

      <div
        ref={hostRef}
        className="orch-rubric-mind"
        data-testid="orch-rubric-mind-canvas"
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
    if (fullscreen) host.querySelector<HTMLButtonElement>('[data-fullscreen-toggle]')?.focus({ preventScroll: true })
    return () => host.remove()
  }, [fullscreen, host, pid])
  const [switching, setSwitching] = useState(false)
  const [modeError, setModeError] = useState('')
  useEffect(() => {
    if (!fullscreen) return
    function exit(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (event.key === 'Escape') setFullscreen(false)
    }
    window.addEventListener('keydown', exit, true)
    return () => window.removeEventListener('keydown', exit, true)
  }, [fullscreen])

  async function changeMode(night: boolean) {
    setSwitching(true)
    setModeError('')
    try {
      await sendOrchCommand('ConfigureRun', { night }, pid)
      if (await refreshOrchProjectState(pid) === null) setModeError('Mode changed. Refresh to see it.')
    } catch (error) {
      setModeError(String(error))
    } finally {
      setSwitching(false)
    }
  }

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
        <p className="text-sm font-medium text-foreground">No active project selected</p>
        <p className="text-xs text-muted-foreground">
          Select or open a project workspace from the top-left switcher.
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
    <div
      className={cn('flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground tabular-nums',
        fullscreen && 'fixed inset-0 z-50 orch-rubric-fullscreen')}
      data-testid="orch-rubric-tab"
    >
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-muted/20 px-3 py-2">
        {activeCard && (
          <>
            <span className="text-2xs font-semibold tracking-wider text-muted-foreground uppercase">
              Assignment
            </span>
            <Select
              value={activeCard.id}
              onValueChange={(nextId) => setSelectedAssignmentId(nextId)}
            >
              <SelectTrigger
                size="xs"
                density="compact"
                aria-label="Assignment rubric"
                className="min-w-44 flex-1 sm:max-w-md"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {cards.map((card) => (
                  <SelectItem key={card.id} value={card.id}>
                    {card.title || card.id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </>
        )}

        <Button size="xs" variant="outline" disabled={!snap || switching} aria-pressed={isNight}
          title={isNight ? 'Switch to Day Mode' : 'Switch to Night Mode'}
          onClick={() => void changeMode(!isNight)}>
          {isNight ? <Moon className="size-3" /> : <Sun className="size-3" />}
          {isNight ? 'Night Mode' : 'Day Mode'}
        </Button>
        {modeError && <span role="alert" className="text-xs text-destructive">{modeError}</span>}

        <div className="ml-auto flex items-center gap-1.5">
          {onOpenAssignmentBoard ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={onOpenAssignmentBoard}
            >
              {activeCard ? 'Assignment Board' : 'Open Assignment Board'}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-xs"
            aria-label="Refresh rubric state"
            onClick={() => void refreshOrchProjectState(pid)}
          >
            <RefreshCw className="size-3.5" />
          </Button>
          <Button size="icon-xs" variant="ghost-muted" data-fullscreen-toggle aria-pressed={fullscreen}
            title={fullscreen ? 'Exit fullscreen (Esc)' : 'Fullscreen'}
            aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
            onClick={() => setFullscreen(!fullscreen)}>
            {fullscreen ? <Minimize2 /> : <Maximize2 />}
          </Button>
        </div>
      </header>

      {activeCard ? (
        <RubricEditor
          key={`${pid}:${activeCard.id}`}
          projectId={pid}
          assignmentId={activeCard.id}
          assignmentTitle={activeCard.title || activeCard.id}
          rubric={findRubricForAssignment(snap, activeCard)}
          night={isNight}
        />
      ) : (
        <div data-testid="orch-rubric-empty"
          className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
          <Network className="size-7 text-muted-foreground" aria-hidden />
          <p className="text-sm font-medium">No assignments yet</p>
          <p className="text-xs text-muted-foreground">
            Create an assignment on the Assignment Board to author or review rubric criteria.
          </p>
        </div>
      )}
    </div>
  )
  return <div className="contents" ref={dock}>{createPortal(content, host)}</div>
}

function RubricEditor({
  projectId,
  assignmentId,
  assignmentTitle,
  rubric,
  night
}: {
  projectId: string
  assignmentId: string
  assignmentTitle: string
  rubric?: OrchRubricRecord
  night: boolean
}): React.JSX.Element {
  const [outline, setOutline] = useState<boolean>(() => isMobileViewport())
  const [selectedVersion, setSelectedVersion] = useState<number>(0)
  const [reason, setReason] = useState<string>('')
  const [draft, setDraft] = useState<{ base: number; nodes: OrchRubricNodes } | undefined>(
    undefined
  )
  const [busy, setBusy] = useState<boolean>(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)
  const [mindResetEpoch, setMindResetEpoch] = useState<number>(0)
  const [diffOpen, setDiffOpen] = useState<boolean>(() => Boolean(rubric?.pending_version))

  const versions = rubric?.versions ?? []
  const latest = versions.length
  const number = draft?.base ?? (selectedVersion > 0 && selectedVersion <= latest ? selectedVersion : latest)
  const version = number > 0 ? versions[number - 1] : undefined
  const serverNodes = version?.nodes ?? {}
  const nodes = draft?.nodes ?? serverNodes
  const stale = number !== latest
  const editable = !stale && !busy

  useEffect(() => {
    if (rubric?.pending_version && rubric.pending_version === number) {
      setDiffOpen(true)
    }
  }, [rubric?.pending_version, number])

  const priorVersionNodes = useMemo<OrchRubricNodes>(() => {
    if (draft) {
      return versions[draft.base - 1]?.nodes ?? {}
    }
    const baseVer = version?.base_version ?? 0
    return baseVer > 0 ? (versions[baseVer - 1]?.nodes ?? {}) : {}
  }, [draft, version?.base_version, versions])

  const effectiveDiff = useMemo<OrchRubricDiff>(() => {
    if (draft) {
      return computeRubricNodesDiff(versions[draft.base - 1]?.nodes ?? {}, draft.nodes)
    }
    return version?.diff ?? {}
  }, [draft, version?.diff, versions])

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
      const base = version?.nodes ?? {}
      const next = Object.values(nextNodes)
      const changed = next.length !== Object.keys(base).length || next.some((node) => {
        const old = base[node.id]
        return !old || old.text !== node.text || old.parent !== node.parent || old.order !== node.order
      })
      if (changed) {
        setDraft({ base: number, nodes: nextNodes })
      } else {
        setDraft(undefined)
        setReason('')
      }
    },
    [number, version]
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
        text: 'Criterion',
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
    applyDraftNodes(
      Object.fromEntries(Object.entries(nodes).filter(([k]) => !deleted.has(k)))
    )
  }

  const discardDraft = (): void => {
    setDraft(undefined)
    setSelectedVersion(0)
    setErrorMessage(null)
    setMindResetEpoch((c) => c + 1)
  }

  const submitRubricAction = async (action: 'edit' | 'approve' | 'reject'): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErrorMessage(null)
    setStatusNotice(null)
    try {
      await orchFetchJson('rubrics', {
        method: 'POST',
        project: projectId,
        body: {
          action,
          assignment_id: assignmentId,
          reason,
          ...(action === 'edit' ? { nodes, base_version: number } : { version: number })
        }
      })
      setDraft(undefined)
      setReason('')
      setSelectedVersion(0)
      setMindResetEpoch((c) => c + 1)
      await refreshOrchProjectState(projectId)
      setStatusNotice(
        action === 'approve'
          ? `Approved rubric v${number}.`
          : action === 'reject'
            ? `Rejected pending rubric v${number}.`
            : 'Saved rubric co-edit revision.'
      )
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
            aria-label={`Criterion ${child.id}`}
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
                aria-label={`Add child to ${child.topic}`}
                onClick={() => addOutlineCriterion(child.id)}
              >
                Child
              </Button>
              <Button
                type="button"
                variant="ghost-destructive"
                size="xs"
                aria-label={`Delete ${child.topic}`}
                onClick={() => removeOutlineCriterion(child.id)}
              >
                Delete
              </Button>
            </>
          ) : null}
        </div>
        {child.tags && child.tags.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {child.tags.map((tag, idx) => {
              const label = typeof tag === 'string' ? tag : tag.text
              return (
                <Badge key={`${label}-${idx}`} variant={diffTagBadgeVariant(label)}>
                  {label}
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

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="scrollbar-sleek flex-1 space-y-3 overflow-y-auto p-3">
        {/* Version Selector, Status Pills & Mobile Outline Toggle */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {versions.length > 0 ? (
              <Select
                disabled={Boolean(draft)}
                value={String(number)}
                onValueChange={(val) => {
                  setSelectedVersion(Number(val))
                  setMindResetEpoch((c) => c + 1)
                }}
              >
                <SelectTrigger
                  size="xs"
                  density="compact"
                  aria-label="Rubric version"
                  className="min-w-40"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {versions.map((v) => (
                    <SelectItem key={v.rubric_version} value={String(v.rubric_version)}>
                      {`v${v.rubric_version} · ${v.author}${v.night ? ' · night' : ''}${
                        v.rubric_version === rubric?.active_version ? ' · active' : ''
                      }${
                        v.rubric_version === rubric?.pending_version ? ' · pending' : ''
                      }`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <Badge variant="compactMuted">Draft v0</Badge>
            )}

            {rubric?.pending_version === number && number > 0 ? (
              <Badge variant="warning">Pending approval</Badge>
            ) : null}
            {rubric?.active_version === number && number > 0 ? (
              <Badge variant="success">Active</Badge>
            ) : null}
            {version?.night ? (
              <Badge variant="compactWarning">Night revision</Badge>
            ) : null}
            {draft ? (
              <Badge variant="compactOutline">Unsaved co-edit</Badge>
            ) : null}
            {stale && !draft ? (
              <Badge variant="compactMuted">Historical snapshot (read-only)</Badge>
            ) : null}
          </div>

          <Button
            type="button"
            variant="outline"
            size="xs"
            aria-label="Toggle outline"
            aria-pressed={outline}
            onClick={() => setOutline((prev) => !prev)}
          >
            {outline ? <Network className="size-3.5" /> : <ListTree className="size-3.5" />}
            {outline ? 'Mind Map' : 'Outline'}
          </Button>
        </div>

        {/* Conflict / Error / Success Alerts */}
        {stale && draft ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <span className="inline-flex items-center gap-1.5">
              <AlertTriangle className="size-3.5 shrink-0" />
              A newer rubric version (v{latest}) arrived. Discard local edits to reload the latest version.
            </span>
            <Button type="button" variant="outline" size="xs" onClick={discardDraft}>
              Reload v{latest}
            </Button>
          </div>
        ) : null}

        {errorMessage ? (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <AlertTriangle className="size-3.5 shrink-0" />
            <span>{errorMessage}</span>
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

        {/* Collapsible Structural/Text Diff & Critic Verdicts Card */}
        {version || draft ? (
          <Card size="sm" className="gap-0 py-0 overflow-hidden">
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
                    {draft
                      ? `Local co-edit changes from v${draft.base}`
                      : `Changes from v${version?.base_version ?? 0} · ${
                          version?.night ? 'Night' : 'Day'
                        }`}
                  </span>
                  {diffCounts.added > 0 ? (
                    <Badge variant="success">+{diffCounts.added} added</Badge>
                  ) : null}
                  {diffCounts.edited > 0 ? (
                    <Badge variant="warning">~{diffCounts.edited} edited</Badge>
                  ) : null}
                  {diffCounts.moved > 0 ? (
                    <Badge variant="compactOutline">{diffCounts.moved} moved</Badge>
                  ) : null}
                  {diffCounts.removed > 0 ? (
                    <Badge variant="destructive">-{diffCounts.removed} removed</Badge>
                  ) : null}
                </span>
              </CollapsibleTrigger>
              <CollapsibleContent className="border-t border-border px-3 py-2.5">
                <div className="space-y-2 text-xs">
                  {!draft && (version?.reason || version?.approved_by) ? (
                    <p className="text-muted-foreground">
                      {version.reason || 'No revision note'}
                      {version.approved_by ? ` · Approved by ${version.approved_by}` : ''}
                    </p>
                  ) : null}

                  {diffCounts.total === 0 ? (
                    <p className="text-muted-foreground">No structural or text changes in this revision.</p>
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
                                {kind}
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
                        Critic Verdicts (v{number})
                      </p>
                      {verdictsForVersion.map((v, idx) => (
                        <div
                          key={`${v.critic}-${v.node_id}-${idx}`}
                          className="flex flex-wrap items-center gap-1.5 rounded-md border border-border bg-muted/35 px-2 py-1 font-mono text-2xs text-foreground"
                        >
                          <Badge variant={diffTagBadgeVariant(v.verdict)}>{v.verdict}</Badge>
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
                  aria-label="Add criterion"
                  onClick={() => addOutlineCriterion('')}
                >
                  <Plus className="size-3" />
                  Add criterion
                </Button>
              ) : null}
            </div>
            {Object.keys(nodes).length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">
                Zero criteria defined yet. Click &ldquo;Add criterion&rdquo; to author the first acceptance check.
              </p>
            ) : (
              renderOutlineRows(root)
            )}
          </Card>
        ) : (
          <OrchRubricMindMap
            key={`${assignmentId}:${number}:${mindResetEpoch}`}
            data={root}
            editable={editable}
            changed={(nextRoot) => applyDraftNodes(flatten(nextRoot, nodes))}
          />
        )}

        {/* Night-Mode Autonomous Create/Revise Audit List (OQ-8) */}
        {night || nightAuditVersions.length > 0 ? (
          <Card
            size="sm"
            className="space-y-2.5 p-3"
            data-testid="orch-rubric-night-audit"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <History className="size-3.5 text-muted-foreground" />
                <span className="text-xs font-semibold text-foreground">
                  Night-Mode Revision Audit
                </span>
              </div>
              <Badge variant="compactMuted">
                {nightAuditVersions.length}{' '}
                {nightAuditVersions.length === 1 ? 'autonomous entry' : 'autonomous entries'}
              </Badge>
            </div>

            {nightAuditVersions.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No autonomous Night-Mode rubric creations or revisions recorded for this assignment yet.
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
                              ? 'Auto-created'
                              : `Auto-revised from v${nv.base_version}`}
                          </Badge>
                          <span className="text-muted-foreground">by {nv.author}</span>
                          {nv.rubric_version === rubric?.active_version ? (
                            <Badge variant="success">Active</Badge>
                          ) : null}
                          {(nvDiff.added?.length ?? 0) > 0 ? (
                            <Badge variant="compactOutline">+{nvDiff.added!.length} added</Badge>
                          ) : null}
                          {(nvDiff.edited?.length ?? 0) > 0 ? (
                            <Badge variant="compactOutline">~{nvDiff.edited!.length} edited</Badge>
                          ) : null}
                          {(nvDiff.moved?.length ?? 0) > 0 ? (
                            <Badge variant="compactOutline">{nvDiff.moved!.length} moved</Badge>
                          ) : null}
                          {(nvDiff.removed?.length ?? 0) > 0 ? (
                            <Badge variant="compactOutline">-{nvDiff.removed!.length} removed</Badge>
                          ) : null}
                        </div>
                        <p className="text-muted-foreground">
                          {nv.reason || 'No autonomous revision reason recorded'}
                        </p>
                        {nvVerdicts.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1 pt-0.5">
                            <span className="text-2xs text-muted-foreground">Verdicts:</span>
                            {nvVerdicts.map((vd, idx) => (
                              <Badge
                                key={`${vd.critic}-${vd.node_id}-${idx}`}
                                variant={diffTagBadgeVariant(vd.verdict)}
                              >
                                {vd.node_id}: {vd.verdict}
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
                          disabled={Boolean(draft)}
                          aria-label={`Inspect v${nv.rubric_version}`}
                          onClick={() => {
                            setSelectedVersion(nv.rubric_version)
                            setDiffOpen(true)
                            setMindResetEpoch((c) => c + 1)
                          }}
                        >
                          Inspect v{nv.rubric_version}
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

      {/* Footer Co-Edit & Day-Mode Approval Bar */}
      {(draft || showPendingDayApproval) && (
        <footer className="shrink-0 space-y-2 border-t border-border bg-muted/25 px-3 py-2.5">
          <Input
            density="compact"
            aria-label="Reason"
            placeholder={
              night
                ? 'Reason for Night Mode revision (required to save)'
                : 'Reason for co-edit or review note'
            }
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />

          {hasEmptyCriterion && draft ? (
            <p className="text-2xs text-destructive">
              Every criterion must have non-empty text before saving.
            </p>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2">
            {showPendingDayApproval && !draft ? (
              <>
                <span className="text-xs font-semibold text-status-warning-text">
                  Day approval required · v{number}
                </span>
                <div className="ml-auto flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="toolbar"
                    aria-label="Reject pending version"
                    disabled={Boolean(draft) || busy}
                    onClick={() => void submitRubricAction('reject')}
                  >
                    Reject
                  </Button>
                  <Button
                    type="button"
                    variant="default"
                    size="toolbar"
                    aria-label="Approve Rubric"
                    disabled={Boolean(draft) || busy}
                    onClick={() => void submitRubricAction('approve')}
                  >
                    <CheckCircle2 className="size-3.5" />
                    Approve Rubric
                  </Button>
                </div>
              </>
            ) : null}

            {draft ? (
              <>
                <span className="text-xs text-muted-foreground">
                  {Object.keys(draft.nodes).length}{' '}
                  {Object.keys(draft.nodes).length === 1 ? 'criterion' : 'criteria'} in draft (base v
                  {draft.base})
                </span>
                <div className="ml-auto flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="toolbar"
                    aria-label="Discard local edits"
                    disabled={busy}
                    onClick={discardDraft}
                  >
                    <RotateCcw className="size-3.5" />
                    Discard
                  </Button>
                  <Button
                    type="button"
                    variant="default"
                    size="toolbar"
                    aria-label="Save Co-Edit"
                    disabled={!editable || hasEmptyCriterion || (night && !reason.trim())}
                    onClick={() => void submitRubricAction('edit')}
                  >
                    <Save className="size-3.5" />
                    Save Co-Edit
                  </Button>
                </div>
              </>
            ) : null}
          </div>
        </footer>
      )}
    </div>
  )
}
