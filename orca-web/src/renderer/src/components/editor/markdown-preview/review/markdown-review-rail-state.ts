import { useSyncExternalStore } from 'react'

type Entry = {
  open: boolean
  count: number
  available: boolean
}

const DEFAULT_ENTRY: Entry = { open: false, count: 0, available: false }
const entries = new Map<string, Entry>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getEntry(key: string): Entry {
  return (key ? entries.get(key) : undefined) ?? DEFAULT_ENTRY
}

export function setMarkdownReviewRailOpen(key: string, open: boolean): void {
  if (!key) return
  const prev = getEntry(key)
  if (prev.open === open) return
  entries.set(key, { ...prev, open })
  emit()
}

export function toggleMarkdownReviewRailOpen(key: string): void {
  if (!key) return
  const prev = getEntry(key)
  entries.set(key, { ...prev, open: !prev.open })
  emit()
}

export function syncMarkdownReviewRailMeta(key: string, meta: { count: number; available: boolean }): void {
  if (!key) return
  const prev = getEntry(key)
  if (prev.count === meta.count && prev.available === meta.available) return
  entries.set(key, { ...prev, count: meta.count, available: meta.available })
  emit()
}

export function useMarkdownReviewRailState(key: string): Entry {
  return useSyncExternalStore(subscribe, () => getEntry(key))
}
