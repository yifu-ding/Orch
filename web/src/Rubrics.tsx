import { useContext, useEffect, useRef, useState } from 'react'
import { Network } from 'lucide-react'
import MindElixir, { type NodeObj } from 'mind-elixir'
import 'mind-elixir/style.css'
import { activeCards, api, UI, uid, useTask, type Nodes, type Rubric, type Snapshot } from './api'
import { Button } from './Button'
import { Badge } from './components/ui/badge'
import { CollapsibleDetails } from './components/ui/collapsible'
import { Input } from './components/ui/input'
import { ShortcutKeyCombo } from './components/ui/LoadingSpinner'
import { Select } from './components/ui/select'

export function tree(
  nodes: Nodes,
  title: string,
  tags: Record<string, string[]> = {}
): NodeObj {
  function children(parent: string): NodeObj[] {
    return Object.values(nodes)
      .filter((n) => n.parent === parent)
      .sort((a, b) => a.order - b.order)
      .map((n) => ({
        id: n.id,
        topic: n.text,
        children: children(n.id),
        tags: tags[n.id] ?? []
      }))
  }
  return { id: 'orch-assignment', topic: title, children: children('') }
}

export function flatten(root: NodeObj, prior: Nodes) {
  const result: Nodes = Object.create(null)
  function visit(node: NodeObj, parent: string) {
    node.children?.forEach((child, order) => {
      const id = child.id
      result[id] = {
        ...prior[id],
        id,
        text: child.topic,
        parent,
        order,
        done: prior[id]?.done ?? false
      }
      visit(child, id)
    })
  }
  visit(root, '')
  return result
}

export function Mind({
  data,
  changed,
  editable
}: {
  data: NodeObj
  changed: (root: NodeObj) => void
  editable: boolean
}) {
  const host = useRef<HTMLDivElement>(null)
  const mind = useRef<MindElixir>(null)
  const listener = useRef(changed)
  listener.current = changed

  function fitMind(instance: MindElixir | null) {
    if (!instance) return
    try {
      instance.scale(1)
      instance.toCenter()
      const hostEl = host.current
      const nodesEl = hostEl?.querySelector('me-nodes')
      if (!hostEl || !nodesEl) return
      const box = hostEl.getBoundingClientRect()
      const treeBox = nodesEl.getBoundingClientRect()
      if (box.width > 40 && treeBox.width > 0 && treeBox.height > 0) {
        const s = Math.min(
          1,
          (box.width - 28) / treeBox.width,
          (box.height - 28) / treeBox.height
        )
        if (s < 1) instance.scale(Math.max(0.55, s))
        const after = nodesEl.getBoundingClientRect()
        const dx = box.left + box.width / 2 - (after.left + after.width / 2)
        const dy = box.top + box.height / 2 - (after.top + after.height / 2)
        ;(instance as unknown as { move(x: number, y: number): void }).move(dx, dy)
      }
    } catch {
      /* ignore in headless test DOM */
    }
  }

  useEffect(() => {
    const instance = new MindElixir({
      el: host.current!,
      direction: MindElixir.RIGHT,
      toolBar: false,
      contextMenu: false,
      keypress: true,
      allowUndo: true,
      editable,
      compact: true,
      newTopicName: 'Criterion'
    })
    const error = instance.init({ nodeData: data })
    if (error) throw error
    mind.current = instance
    requestAnimationFrame(() => fitMind(instance))
    instance.bus.addListener('operation', () =>
      listener.current(instance.getData().nodeData)
    )
    return () => {
      instance.destroy()
      mind.current = null
    }
  }, [editable])

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-card px-2 py-1.5 shadow-2xs">
        {editable && (
          <>
            <Button
              word="Child"
              label="Add child (Tab)"
              variant="outline"
              size="xs"
              onClick={() =>
                mind.current?.addChild(
                  mind.current.currentNode ?? mind.current.findEle(data.id)
                )
              }
            />
            <Button
              word="Sibling"
              label="Add sibling (Enter)"
              variant="outline"
              size="xs"
              onClick={() => mind.current?.insertSibling('after')}
            />
            <Button
              word="Edit"
              label="Edit criterion (F2)"
              variant="outline"
              size="xs"
              onClick={() => mind.current?.beginEdit()}
            />
            <Button
              word="Delete"
              label="Delete selected criteria"
              variant="ghost-destructive"
              size="xs"
              onClick={() => mind.current?.removeNodes(mind.current.currentNodes)}
            />
            <span className="mx-0.5 h-3.5 w-px bg-border" aria-hidden="true" />
            <Button
              word="Undo"
              label="Undo edit"
              variant="ghost-muted"
              size="xs"
              onClick={() => mind.current?.undo()}
            />
            <Button
              word="Redo"
              label="Redo edit"
              variant="ghost-muted"
              size="xs"
              onClick={() => mind.current?.redo()}
            />
          </>
        )}
        <Button
          word="Center"
          label="Center mind map"
          variant="ghost-muted"
          size="xs"
          onClick={() => fitMind(mind.current)}
        />
        {editable && (
          <div className="ml-auto hidden sm:flex items-center gap-2 text-3xs text-muted-foreground">
            <span className="inline-flex items-center gap-1">
              <ShortcutKeyCombo keys={['Tab']} /> child
            </span>
            <span className="inline-flex items-center gap-1">
              <ShortcutKeyCombo keys={['Enter']} /> sibling
            </span>
            <span className="inline-flex items-center gap-1">
              <ShortcutKeyCombo keys={['F2']} /> edit
            </span>
            <span className="inline-flex items-center gap-1">
              <ShortcutKeyCombo keys={['Del']} /> remove
            </span>
          </div>
        )}
      </div>
      <div className="mind" ref={host} />
    </div>
  )
}

export default function Rubrics({
  snap,
  id,
  visible
}: {
  snap: Snapshot
  id: string
  visible: boolean
}) {
  const cards = activeCards(snap)
  const ui = useContext(UI)
  const card = cards.find((c) => c.id === id) ?? cards[0]
  if (!card) {
    return (
      <div className="empty">
        <Network className="size-7 text-muted-foreground/60" aria-hidden="true" />
        <p className="text-sm font-medium text-foreground">No assignments yet</p>
        <p className="text-xs text-muted-foreground">
          Create an assignment on the Board to author rubric criteria.
        </p>
      </div>
    )
  }
  const rubric = Object.values(snap.rubrics ?? {}).find((r) => r.assignment_id === card.id)
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/20 px-3 py-2">
        <span className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
          Assignment
        </span>
        <Select
          size="xs"
          wrapperClassName="flex-1"
          aria-label="Assignment rubric"
          value={card.id}
          onChange={(e) => ui.rubric(e.target.value)}
        >
          {cards.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title}
            </option>
          ))}
        </Select>
      </div>
      <Editor
        key={card.id}
        id={card.id}
        title={card.title}
        rubric={rubric}
        night={!!snap.settings?.night}
        visible={visible}
      />
    </div>
  )
}

function Editor({
  id,
  title,
  rubric,
  night,
  visible
}: {
  id: string
  title: string
  rubric?: Rubric
  night: boolean
  visible: boolean
}) {
  const ui = useContext(UI)
  const { run, busy } = useTask()
  const [outline, toggle] = useState(() => matchMedia('(max-width: 768px)').matches)
  const [selected, select] = useState(0)
  const [reason, explain] = useState('')
  const [draft, edit] = useState<{ base: number; nodes: Nodes }>()
  const versions = rubric?.versions ?? []
  const latest = versions.length
  const number = draft?.base ?? (selected || latest)
  const version = versions[number - 1]
  const nodes = draft?.nodes ?? version?.nodes ?? {}
  const stale = number !== latest
  const editable = !stale && !busy
  const prior = versions[(version?.base_version ?? 0) - 1]?.nodes ?? {}
  const tags: Record<string, string[]> = Object.create(null)
  const verdicts = rubric?.verdicts?.filter((v) => v.rubric_version === number) ?? []
  for (const [kind, ids] of Object.entries(version?.diff ?? {}))
    for (const key of ids) (tags[key] ??= []).push(kind)
  for (const v of verdicts) (tags[v.node_id] ??= []).push(v.verdict)
  const root = tree(nodes, title, tags)

  function update(next: Nodes) {
    edit({ nodes: next, base: number })
  }

  function add(parent: string) {
    const key = uid()
    update({
      ...nodes,
      [key]: {
        id: key,
        parent,
        order: Object.keys(nodes).length,
        text: 'Criterion',
        done: false
      }
    })
  }

  function remove(key: string) {
    const deleted = new Set([key])
    for (const cur of deleted)
      for (const n of Object.values(nodes)) if (n.parent === cur) deleted.add(n.id)
    update(Object.fromEntries(Object.entries(nodes).filter(([k]) => !deleted.has(k))))
  }

  function rows(parent: NodeObj): React.ReactNode {
    return parent.children?.map((n) => (
      <div
        className="mt-2 space-y-1.5 border-l-2 border-border pl-3"
        key={n.id}
      >
        <div className="flex items-center gap-1.5">
          <Input
            density="compact"
            aria-label={'Criterion ' + n.id}
            readOnly={!editable}
            value={n.topic}
            onChange={(e) =>
              update({ ...nodes, [n.id]: { ...nodes[n.id], text: e.target.value } })
            }
          />
          {editable && (
            <>
              <Button
                word="Child"
                label={'Add child to ' + n.topic}
                variant="outline"
                size="xs"
                onClick={() => add(n.id)}
              />
              <Button
                word="Delete"
                label={'Delete ' + n.topic}
                variant="ghost-destructive"
                size="xs"
                onClick={() => remove(n.id)}
              />
            </>
          )}
        </div>
        {n.tags && n.tags.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {n.tags.map((tag, idx) => {
              const label = typeof tag === 'string' ? tag : tag.text
              return (
                <Badge key={`${label}-${idx}`} variant="compactMuted">
                  {label}
                </Badge>
              )
            })}
          </div>
        )}
        {rows(n)}
      </div>
    ))
  }

  function submit(action: string) {
    void run(async () => {
      await api('rubrics', {
        action,
        assignment_id: id,
        reason,
        ...(action === 'edit' ? { nodes, base_version: number } : { version: number })
      })
      edit(undefined)
      explain('')
      select(0)
      ui.refresh()
    })
  }

  return (
    <div className="rubrics flex min-h-0 flex-1 flex-col">
      <div className="scrollbar-sleek flex-1 space-y-3 overflow-y-auto p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {versions.length > 0 ? (
              <Select
                size="xs"
                aria-label="Rubric version"
                disabled={!!draft}
                value={number}
                onChange={(e) => select(+e.target.value)}
              >
                {versions.map((v) => (
                  <option key={v.rubric_version} value={v.rubric_version}>
                    v{v.rubric_version} · {v.author}
                    {v.rubric_version === rubric?.active_version ? ' · active' : ''}
                  </option>
                ))}
              </Select>
            ) : (
              <Badge variant="compactMuted">Draft v0</Badge>
            )}
            {rubric?.pending_version === number && !!number && (
              <Badge variant="warning">Pending approval</Badge>
            )}
            {rubric?.active_version === number && !!number && (
              <Badge variant="success">Active</Badge>
            )}
          </div>
          <Button
            word={outline ? 'Map' : 'Outline'}
            label="Toggle outline"
            variant="outline"
            size="xs"
            onClick={() => toggle(!outline)}
          />
        </div>

        {version && (
          <CollapsibleDetails
            variant="card"
            open={!!rubric?.pending_version}
            summary={`Changes from v${version.base_version} · ${version.night ? 'Night' : 'Day'}`}
          >
            <div className="space-y-1.5 text-xs">
              {(version.reason || version.approved_by) && (
                <p className="text-muted-foreground">
                  {version.reason}
                  {version.approved_by && ' · Approved by ' + version.approved_by}
                </p>
              )}
              {Object.entries(version.diff ?? {}).map(([kind, ids]) =>
                ids.map((key) => (
                  <p key={kind + key} className="flex flex-wrap items-center gap-1.5">
                    <b className="rounded bg-secondary px-1.5 py-0.5 font-mono text-2xs text-foreground">
                      {kind}
                    </b>
                    <span>
                      {prior[key]?.text}
                      {prior[key] && version.nodes[key] ? ' → ' : ''}
                      {version.nodes[key]?.text}
                    </span>
                  </p>
                ))
              )}
              {verdicts.map((v, i) => (
                <p
                  key={i}
                  className="rounded-md border border-border bg-muted/35 px-2 py-1 font-mono text-2xs text-foreground"
                >
                  {v.critic} · {v.node_id} · {v.verdict} · {v.detail}
                </p>
              ))}
            </div>
          </CollapsibleDetails>
        )}

        {stale && draft && (
          <p
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
          >
            A newer version is available. Discard local edits to reload.
          </p>
        )}

        {outline ? (
          <div className="space-y-2 rounded-xl border border-border bg-card p-3 shadow-xs">
            {editable && (
              <Button
                word="Add"
                label="Add criterion"
                variant="outline"
                size="xs"
                onClick={() => add('')}
              />
            )}
            {rows(root)}
          </div>
        ) : (
          visible && (
            <Mind
              key={number}
              data={root}
              editable={!stale}
              changed={(next) => update(flatten(next, nodes))}
            />
          )
        )}
      </div>

      <div className="shrink-0 space-y-2 border-t border-border bg-muted/30 px-3 py-2.5">
        <Input
          density="compact"
          aria-label="Reason"
          placeholder="Reason for change"
          value={reason}
          onChange={(e) => explain(e.target.value)}
        />
        {(draft || (!night && !!number && rubric?.pending_version === number)) && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            {draft ? (
              <div className="ml-auto flex items-center gap-1.5">
                <Button
                  word="Discard"
                  label="Discard local edits"
                  variant="ghost"
                  size="toolbar"
                  onClick={() => {
                    edit(undefined)
                    select(0)
                  }}
                />
                <Button
                  word="Save"
                  label="Save rubric revision"
                  variant="default"
                  size="toolbar"
                  disabled={!editable || (night && !reason.trim())}
                  onClick={() => submit('edit')}
                />
              </div>
            ) : null}
            {!night && !!number && rubric?.pending_version === number && (
              <>
                <b className="text-xs font-semibold text-status-warning-text">
                  Day approval · v{number}
                </b>
                <div className="ml-auto flex items-center gap-1.5">
                  <Button
                    word="Reject"
                    label="Reject pending version"
                    variant="outline"
                    size="toolbar"
                    disabled={!!draft || busy}
                    onClick={() => submit('reject')}
                  />
                  <Button
                    word="Approve"
                    label="Approve pending version"
                    variant="default"
                    size="toolbar"
                    disabled={!!draft || busy}
                    onClick={() => submit('approve')}
                  />
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
