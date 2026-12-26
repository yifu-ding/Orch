import { BoundedMap } from './bounded-map.ts'
import { MiB } from './structured-agent-session-reducer.ts'
import { ReadOwner, type WarmReadSnapshot, MAX_WARM_SNAPSHOT_ENTRY_BYTES,
  buildCompactWarmReadSnapshot } from './structured-agent-session-read-owner-create.ts'

export function createRegistry() {
  const owners = new Map<string, ReadOwner>()
  const KEPT_RELEASED_READ_OWNERS = 6
  const KEPT_PARKED_RELEASED_READ_OWNERS = 2
  const KEPT_WARM_TAIL_SNAPSHOTS = 16
  const MAX_WARM_SNAPSHOT_TOTAL_BYTES = 8 * MiB
  const TARGET_WARM_SNAPSHOT_SHARE_BYTES = Math.floor(
    MAX_WARM_SNAPSHOT_TOTAL_BYTES / KEPT_WARM_TAIL_SNAPSHOTS
  )
  const released = new Map<string, ReadOwner>()

  const warmSnapshots = new BoundedMap<string, WarmReadSnapshot>({
    maxEntries: KEPT_WARM_TAIL_SNAPSHOTS,
    maxBytes: MAX_WARM_SNAPSHOT_TOTAL_BYTES,
    maxEntryBytes: MAX_WARM_SNAPSHOT_ENTRY_BYTES,
    sizeOf: (entry) => entry.bytes
  })

  function fairShare(entry: WarmReadSnapshot): WarmReadSnapshot {
    if (entry.bytes <= TARGET_WARM_SNAPSHOT_SHARE_BYTES) {
      return entry
    }
    return buildCompactWarmReadSnapshot(entry.snapshot, TARGET_WARM_SNAPSHOT_SHARE_BYTES) ?? entry
  }

  function admitWarmSnapshot(key: string, candidate: WarmReadSnapshot): void {
    warmSnapshots.delete(key)
    if (warmSnapshots.retainedBytes + candidate.bytes > MAX_WARM_SNAPSHOT_TOTAL_BYTES) {
      // Rewrite in LRU order so a smaller tier can save a chat without changing eviction priority.
      for (const [storedKey, stored] of warmSnapshots.entries()) {
        warmSnapshots.set(storedKey, fairShare(stored))
      }
      candidate = fairShare(candidate)
    }
    warmSnapshots.set(key, candidate)
  }
  function enforceParkedReleasedReadOwnerLimit(): void {
    let keptParked = 0
    const entries = [...released.values()]
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const candidate = entries[index]!
      if (!candidate.isParked?.()) {
        continue
      }
      keptParked += 1
      if (keptParked > KEPT_PARKED_RELEASED_READ_OWNERS) {
        candidate.trimReleasedHistory?.()
      }
    }
  }

  const hotBytes = () => [...released.values()].reduce((sum, owner) => sum + owner.bytes, 0)
  function releaseUnused(key: string, owner: ReadOwner) {
    if (owner.active || owner.sends || owners.get(key) !== owner) return
    released.delete(key)
    owner.trimReleasedHistory(owner.isParked())
    released.set(key, owner)
    enforceParkedReleasedReadOwnerLimit()
    for (const [oldKey, oldOwner] of released) {
      if (released.size <= KEPT_RELEASED_READ_OWNERS && hotBytes() <= 48 * MiB) break
      released.delete(oldKey)
      owners.delete(oldKey)
      const candidate = buildCompactWarmReadSnapshot(oldOwner.state)
      if (candidate) admitWarmSnapshot(oldKey, candidate)
    }
  }
  return {
    acquire(key: string) {
      const owner = owners.get(key) ?? new ReadOwner(warmSnapshots.get(key)?.snapshot)
      warmSnapshots.delete(key)
      released.delete(key)
      owners.set(key, owner)
      owner.active = true
      return owner
    },
    release(key: string) {
      const owner = owners.get(key)
      if (!owner) return
      owner.active = false
      releaseUnused(key, owner)
    },
    trackSend(key: string) {
      const owner = owners.get(key)
      if (!owner) throw new Error('Acquire before sending')
      released.delete(key)
      return owner.trackSend(() => releaseUnused(key, owner))
    },
    stats: () => ({ hot: released.size, hotBytes: hotBytes(), warm: warmSnapshots.size,
      warmBytes: warmSnapshots.retainedBytes, parked: [...released.values()].filter(o => o.isParked()).length })
  }
}
