import { MiB } from './structured-agent-session-reducer.ts'
export const caps = { transcripts: 128 * MiB, drafts: 16 * MiB }
export type Entry = { key: string; bytes: number; usedAt: number }

export function evictLeastRecentlyUsed(rows: Entry[], added: number, recovery = false) {
  let total = rows.reduce((n, r) => n + r.bytes, added)
  const remove: string[] = []
  if (recovery || total > caps.transcripts) {
    for (const row of rows) {
      if (total <= caps.transcripts * (recovery ? 0.5 : 0.9)) break
      remove.push(row.key)
      total -= row.bytes
    }
  }
  return remove
}

