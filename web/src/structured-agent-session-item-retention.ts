import type { Item as AgentJournalRenderItem } from './structured-agent-session-reducer.ts'
const isRootAgentJournalItem = (item: AgentJournalRenderItem) => item.parent == null && item.parentId == null

// Above initial 300-row reads plus a page; trims remain pageable. Count own rows so hidden child output cannot crowd out the conversation.
export const MAX_RETAINED_OWN_ITEMS = 1024
// Bounds the memory and the rows every live delta re-derives the transcript over.
export const MAX_RETAINED_ITEMS = 4 * MAX_RETAINED_OWN_ITEMS

export function ownItemCount(items: readonly AgentJournalRenderItem[]): number {
  return items.reduce((count, item) => (isRootAgentJournalItem(item) ? count + 1 : count), 0)
}

// Live commits trim only past the limits by this margin, so most appends keep every row's position for incremental projection.
export const LIVE_TRIM_SLACK_OWN_ITEMS = 128

/** Whether trimming to `(ownLimit, cap)` would drop at least one row. */
export function hasExcessRetainedItems(
  items: readonly AgentJournalRenderItem[],
  ownLimit: number,
  cap: number
): boolean {
  return retainedStart(items, ownLimit, cap) > 0
}

/** Trim only through an own row; paged-in child rows at the head survive until an own row pushes them out. */
export function trimRetainedItems(
  items: AgentJournalRenderItem[],
  ownLimit: number,
  cap: number,
  slack = 0
): AgentJournalRenderItem[] {
  if (slack > 0 && retainedStart(items, ownLimit + slack, cap + 4 * slack) === 0) {
    return items
  }
  const start = retainedStart(items, ownLimit, cap)
  return start === 0 ? items : items.slice(start)
}

function retainedStart(
  items: readonly AgentJournalRenderItem[],
  ownLimit: number,
  cap: number
): number {
  const start = Math.max(0, items.length - cap)
  let own = 0
  for (let index = items.length - 1; index >= start; index -= 1) {
    if (!isRootAgentJournalItem(items[index])) {
      continue
    }
    own += 1
    if (own > ownLimit) {
      return wholeSequenceStart(items, index + 1)
    }
  }
  return wholeSequenceStart(items, start)
}

// Why: older pages are read before the oldest kept sequence, so a sequence cut in half could never be read back.
function wholeSequenceStart(items: readonly AgentJournalRenderItem[], start: number): number {
  if (start === 0 || start >= items.length) {
    return start
  }
  const cut = items[start - 1]!.seq
  let next = start
  while (next < items.length && items[next]!.seq === cut) {
    next += 1
  }
  if (next < items.length) {
    return next
  }
  // One sequence fills the whole window: keep it whole rather than empty the transcript.
  let back = start
  while (back > 0 && items[back - 1]!.seq === cut) {
    back -= 1
  }
  return back
}
