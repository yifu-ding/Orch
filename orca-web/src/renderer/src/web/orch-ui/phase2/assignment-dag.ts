import { translate } from '@/i18n/i18n'
export type Assignment = {
  id: string
  title: string
  order: number
  parent?: string
  milestone_id?: string
  description?: string
  status?: string
  kind?: string
  flow_after?: string[] | null
  artifacts?: string[]
  assignees?: string[]
}

export type Edges = Record<string, string[]>
export type MoveMode = 'before' | 'parallel' | 'after'

// Older runs may leave predecessors implicit. An explicit [] always starts a new root.
export function dependencies(items: readonly Pick<Assignment, 'id' | 'kind' | 'status' | 'flow_after'>[]): Edges {
  const after: Edges = Object.create(null)
  let active: string[] = []
  let previous: string[] = []
  let peer = ''
  for (const item of items) {
    if (item.status === 'dropped') continue
    let inherited = previous
    if (item.kind === 'parallel' && peer) {
      if (!active.length) active = [peer]
      inherited = after[peer]
      active.push(item.id)
    } else if (item.status === 'current') {
      active.push(item.id)
    } else {
      inherited = active.length ? active : previous
      previous = [item.id]
      active = []
    }
    after[item.id] = [...(item.flow_after ?? inherited)]
    peer = item.id
  }
  return after
}

// Longest predecessor path determines the column. Keep presentation order within it.
export function stages(ids: string[], after: Edges): string[][] {
  const children = new Map(ids.map((id) => [id, [] as string[]]))
  if (children.size !== ids.length || Object.keys(after).length !== ids.length) {
    throw new Error(translate('orch.board.includeEachLiveAssignmentExactlyOnce', "Include each live assignment exactly once."))
  }
  const pending = new Map<string, number>()
  const queue: string[] = []
  for (const id of ids) {
    const parents = after[id]
    if (!Array.isArray(parents) || new Set(parents).size !== parents.length) {
      throw new Error(translate('orch.board.missingOrDuplicateDependenciesForPrefix', "Missing or duplicate dependencies for ") + id)
    }
    for (const parent of parents) {
      const next = children.get(parent)
      if (!next) throw new Error(translate('orch.board.missingDependencyPrefix', "Missing dependency ") + parent + translate('orch.board.forPrefix', " for ") + id)
      next.push(id)
    }
    pending.set(id, parents.length)
    if (!parents.length) queue.push(id)
  }

  const levels = new Map<string, number>()
  for (const id of queue) {
    const level = after[id].reduce((n, p) => Math.max(n, levels.get(p)! + 1), 0)
    levels.set(id, level)
    for (const child of children.get(id)!) {
      const count = pending.get(child)! - 1
      pending.set(child, count)
      if (!count) queue.push(child)
    }
  }
  if (levels.size !== ids.length) throw new Error(translate('orch.board.circularFlowRemoveADependency', "Circular flow. Remove a dependency."))
  const groups: string[][] = []
  for (const id of ids) {
    const level = levels.get(id)!
    ;(groups[level] ??= []).push(id)
  }
  return groups
}

export function moveStage(
  ids: string[],
  after: Edges,
  source: string,
  target: string,
  mode: MoveMode
): { ids: string[]; after: Edges } {
  const peers = stages(ids, after).find((group) => group.includes(target))
  if (!peers || !ids.includes(source)) throw new Error(translate('orch.board.assignmentRemovedReloadTheBoard', "Assignment removed. Reload the board."))
  if (source === target) return { ids, after }

  const parallel = mode === 'parallel'
  const reorderPeers = parallel && peers.includes(source)
  const edges = Object.fromEntries(ids.map((id) => [id, [...after[id]]]))
  if (!reorderPeers) {
    // Bypass the source only at its children. Other lanes in the same column
    // may have entirely different parents (see orch.boards.move_stage).
    for (const id of ids) {
      if (!edges[id].includes(source)) continue
      const rest = edges[id].filter((p) => p !== source)
      const inherited = edges[source].filter(
        (p) => !rest.some((r) => r === p || edges[r].includes(p))
      )
      edges[id] = [...rest, ...inherited]
    }
    if (mode === 'before') {
      edges[source] = edges[target]
      edges[target] = [source]
    } else {
      edges[source] = parallel ? [...edges[target]] : [target]
      for (const id of ids) {
        if (id === source || !edges[id].includes(target)) continue
        edges[id] = edges[id].flatMap((p) =>
          p !== target ? [p] : parallel ? [target, source] : [source]
        )
      }
    }
  }

  const slots = reorderPeers ? peers : ids
  const selected = new Set(slots)
  const rows = slots.filter((id) => id !== source)
  rows.splice(rows.indexOf(target) + Number(mode !== 'before'), 0, source)
  let next = 0
  const order = ids.map((id) => (selected.has(id) ? rows[next++] : id))
  stages(order, edges)
  return { ids: order, after: edges }
}

export function assignmentLane(status = 'pending'): 'pending' | 'current' | 'done' {
  if (['done', 'completed', 'passed'].includes(status)) return 'done'
  if (['current', 'active', 'in_progress', 'running', 'in-progress'].includes(status)) return 'current'
  return 'pending'
}

// Filter only the displayed graph. Reordering still uses the complete revision, including hidden cards.
export function hideDone(graph: { ids: string[]; after: Edges }, cards: Record<string, Assignment>) {
  const ids = graph.ids.filter(id => assignmentLane(cards[id]?.status) !== 'done')
  const visible = new Set(ids)
  const after: Edges = Object.create(null)
  for (const id of ids) {
    const seen = new Set<string>()
    const parents = new Set<string>()
    const visit = (parent: string) => {
      if (seen.has(parent)) return
      seen.add(parent)
      if (visible.has(parent)) parents.add(parent)
      else graph.after[parent]?.forEach(visit)
    }
    graph.after[id].forEach(visit)
    after[id] = [...parents]
  }
  return { ids, after }
}

/**
 * Remove transitive (skip-level) edges from the displayed DAG so Level 1 -> Level 3
 * is not drawn when a path Level 1 -> Level 2 -> Level 3 already exists.
 */
export function transitiveReduction(graph: { ids: string[]; after: Edges }): { ids: string[]; after: Edges } {
  const reachableFrom = (start: string): Set<string> => {
    const visited = new Set<string>()
    const stack = [...(graph.after[start] ?? [])]
    while (stack.length > 0) {
      const cur = stack.pop()!
      if (visited.has(cur)) continue
      visited.add(cur)
      for (const next of graph.after[cur] ?? []) {
        if (!visited.has(next)) stack.push(next)
      }
    }
    return visited
  }
  const cache = new Map<string, Set<string>>()
  const getReach = (id: string) => {
    let hit = cache.get(id)
    if (!hit) {
      hit = reachableFrom(id)
      cache.set(id, hit)
    }
    return hit
  }
  const after: Edges = Object.create(null)
  for (const id of graph.ids) {
    const parents = graph.after[id] ?? []
    after[id] = parents.filter((p) => !parents.some((other) => other !== p && getReach(other).has(p)))
  }
  return { ids: graph.ids, after }
}
