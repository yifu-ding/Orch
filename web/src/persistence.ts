// Adapted from Orca Mobile DeviceStore. Index keys let pruning skip the compressed values.
// Account and evict in the same read/write transaction across all tabs.
import { caps, evictLeastRecentlyUsed, type Entry } from './device-store-eviction.ts'
import { type State } from './structured-agent-session-reducer.ts'
import { encodeStoredChatTranscript, decodeStoredChatTranscript } from './mobile-native-chat-transcript-encode.ts'

const DRAFT_TTL_MS = 30 * 86400000
type Store = keyof typeof caps
type RecordValue = { data: Uint8Array | string; bytes: number; usedAt: number; savedAt: number }
let database: Promise<IDBDatabase> | undefined
function open() {
  return database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('orch.v2', 1)
    request.onupgradeneeded = () => {
      for (const name of Object.keys(caps))
        request.result.createObjectStore(name).createIndex('age', ['usedAt', 'bytes'])
    }
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => { db.close(); database = undefined }
      resolve(db)
    }
    request.onerror = () => reject(request.error)
  })
}

function request<T>(r: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
}

async function transaction<T>(name: Store, work: (store: IDBObjectStore) => Promise<T>) {
  const tx = (await open()).transaction(name, 'readwrite')
  const committed = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? Error('Storage aborted'))
  })
  const [result] = await Promise.all([work(tx.objectStore(name)), committed])
  return result
}

function entries(store: IDBObjectStore) {
  return new Promise<Entry[]>((resolve, reject) => {
    const rows: Entry[] = []
    const r = store.index('age').openKeyCursor()
    r.onerror = () => reject(r.error)
    r.onsuccess = () => {
      const c = r.result
      if (!c) return resolve(rows)
      const [usedAt, bytes] = c.key as number[]
      rows.push({ key: String(c.primaryKey), usedAt, bytes })
      c.continue()
    }
  })
}

async function put(name: Store, key: string, data: string | Uint8Array, savedAt: number) {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data).length : data.byteLength
  const write = () => transaction(name, async store => {
    const previous: RecordValue | undefined = await request(store.get(key))
    if (previous && previous.savedAt > savedAt) return
    const rows = (await entries(store)).filter(row => row.key !== key)
    const usedAt = Date.now()
    if (name === 'drafts') {
      let total = bytes
      for (const row of rows) {
        if (usedAt - row.usedAt > DRAFT_TTL_MS) store.delete(row.key)
        else total += row.bytes
      }
      if (total > caps.drafts) throw new RangeError('Draft store full')
    } else {
      for (const old of evictLeastRecentlyUsed(rows, bytes)) store.delete(old)
    }
    await request(store.put({ data, bytes, savedAt, usedAt }, key))
  })
  try { await write() }
  catch (error) {
    if ((error as Error).name !== 'QuotaExceededError') throw error
    await transaction('transcripts', async store => {
      for (const old of evictLeastRecentlyUsed(await entries(store), 0, true)) store.delete(old)
    })
    await write()
  }
}

function read(name: Store, key: string) {
  return transaction(name, async store => {
    const row: RecordValue | undefined = await request(store.get(key))
    if (!row) return
    if (name === 'drafts' && Date.now() - row.usedAt > DRAFT_TTL_MS) {
      store.delete(key)
      return
    }
    if (name === 'transcripts') store.put({ ...row, usedAt: Date.now() }, key)
    return row.data
  })
}

export const saveDraft = (key: string, value: unknown) => put('drafts', key, JSON.stringify(value), Date.now())
export const loadDraft = async (key: string) => {
  const data = await read('drafts', key)
  return typeof data === 'string' ? JSON.parse(data) : undefined
}
export async function persist(key: string, state: State) {
  if (!state.cursor) return
  const savedAt = performance.timeOrigin + performance.now()
  const data = await encodeStoredChatTranscript(state)
  if (data) await put('transcripts', key, data, savedAt)
}
export async function restore(key: string): Promise<State | undefined> {
  const data = await read('transcripts', key)
  if (data instanceof Uint8Array) return decodeStoredChatTranscript(data)
}
