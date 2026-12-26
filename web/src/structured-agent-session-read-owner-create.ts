import { compact, empty, MiB, type State } from './structured-agent-session-reducer.ts'
import { measureWarmReadSnapshot } from './structured-agent-session-warm-snapshot.ts'

export const MAX_WARM_SNAPSHOT_ENTRY_BYTES = MiB
export type WarmReadSnapshot = { snapshot: State; bytes: number }
export function buildCompactWarmReadSnapshot(current: State, maxBytes = MAX_WARM_SNAPSHOT_ENTRY_BYTES) {
  if (!current.cursor) return null
  for (const ownLimit of [75, 40, 20, 10, 4, 1]) {
    const snapshot = compact(current, ownLimit, maxBytes)
    const bytes = measureWarmReadSnapshot(snapshot, maxBytes)
    if (bytes <= maxBytes && snapshot.items.length) return { snapshot, bytes }
  }
  return null
}

export class ReadOwner {
  state: State
  sends = 0
  active = true
  bytes = 0
  constructor(seed = empty()) { this.state = seed }
  trackSend(done: () => void) {
    this.sends++
    let released = false
    return () => {
      if (!released) {
        released = true
        this.sends--
        done()
      }
    }
  }
  isParked() { return this.state.browsing }
  trimReleasedHistory(parked = false) {
    this.state = compact(this.state, parked ? 10000 : 300, (parked ? 8 : 3) * MiB, parked)
    this.bytes = measureWarmReadSnapshot(this.state)
  }
}
