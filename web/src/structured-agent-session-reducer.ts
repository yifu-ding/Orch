// Orca live-read reducer adapted to the append-only Orch event journal.
import { trimRetainedItems, MAX_RETAINED_ITEMS, MAX_RETAINED_OWN_ITEMS,
  LIVE_TRIM_SLACK_OWN_ITEMS } from './structured-agent-session-item-retention.ts'

export const MiB = 1024 ** 2
export const BROWSE_LIMIT = 10000
export type Cursor = { epoch: string | number; seq: number }
export type Item = { seq: number; type: string; parent?: string; parentId?: string;
  text?: string; output_head?: string; tool?: string; turn_id?: string; [key:string]: unknown }
export type State = { items: Item[]; cursor: Cursor | null; working: boolean; browsing: boolean;
  hasOlder: boolean; scrollTop?: number }
export const empty = (): State => ({ items: [], cursor: null, working: false, browsing: false, hasOlder: false })
export type Page = { cursor: Cursor; items: Item[]; working?: boolean; hasOlder?: boolean }
type Action = { type: 'trim-history' | 'browse' } |
  { type: 'older-page'; requestedCursor: Cursor; page: Page } |
  { type: 'snapshot' | 'reset' | 'batch'; page: Page }

const sizes = new WeakMap<Item, number>()
const encoder = new TextEncoder()
export function boundedTail(items: Item[], limit: number, budget: number) {
  let start = items.length
  let remaining = budget - 2
  while (start > Math.max(0, items.length - limit)) {
    const item = items[start - 1]
    let bytes = sizes.get(item)
    if (bytes === undefined) {
      bytes = encoder.encode(JSON.stringify(item)).length + 1
      sizes.set(item, bytes)
    }
    if ((remaining -= bytes) < 0) break
    start--
  }
  return start ? items.slice(start) : items
}

export function compact(state: State, limit: number, budget: number, parked = false): State {
  const items = boundedTail(state.items, limit, budget)
  return { ...state, items, browsing: parked, working: false,
    scrollTop: parked && items === state.items ? state.scrollTop : undefined,
    hasOlder: state.hasOlder || items.length < state.items.length }
}

function retain(state: State, live = false): State {
  const rows = state.browsing ? state.items :
    trimRetainedItems(state.items, MAX_RETAINED_OWN_ITEMS, MAX_RETAINED_ITEMS,
      live ? LIVE_TRIM_SLACK_OWN_ITEMS : 0)
  const items = boundedTail(rows, BROWSE_LIMIT, (state.browsing ? 64 : 32) * MiB)
  return { ...state, items, hasOlder: state.hasOlder || items.length < state.items.length }
}

export function reduceStructuredAgentSession(state: State, action: Action): State {
  if (action.type === 'trim-history') {
    return retain({ ...state, browsing: false, scrollTop: undefined })
  }
  if (action.type === 'browse') return { ...state, browsing: true }
  if (!('page' in action)) return state
  const { page } = action
  const { cursor } = page
  if (action.type === 'older-page') {
    const requested = action.requestedCursor
    if (!state.browsing || state.cursor?.epoch !== requested.epoch ||
        cursor.epoch !== requested.epoch || state.items[0]?.seq !== requested.seq) return state
    const items = page.items.filter(i => i.seq < requested.seq).concat(state.items)
    return retain({ ...state, items, hasOlder: !!page.hasOlder })
  }
  if (action.type === 'snapshot' || action.type === 'reset') {
    return retain({ ...empty(), ...page, working: !!page.working, hasOlder: !!page.hasOlder })
  }
  if (!state.cursor || state.cursor.epoch !== cursor.epoch || cursor.seq < state.cursor.seq) return state
  let last = state.cursor.seq
  const liveItems = page.items.filter(item => {
    if (item.seq <= last || item.seq > cursor.seq) return false
    last = item.seq
    return true
  })
  const working = page.working ?? liveItems.reduce((active, item) =>
    item.type === 'turn_start' ? true : item.type === 'turn_end' ? false : active, state.working)
  return retain({ ...state, cursor, working, items: state.items.concat(liveItems) }, true)
}
