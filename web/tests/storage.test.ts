import 'fake-indexeddb/auto'
import { expect, test, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { sample } from './core'
import { persist, restore, saveDraft, loadDraft } from '../src/persistence'
import { encodeStoredChatTranscript, decodeStoredChatTranscript } from '../src/mobile-native-chat-transcript-encode'
import { MiB } from '../src/structured-agent-session-reducer'

test('IndexedDB refresh keeps the newest 500 and clears working', async () => {
  await persist('a', sample(701,'你好'))
  const state = await restore('a')
  expect(state?.items).toHaveLength(500)
  expect(state?.items[0]).toMatchObject({text:'你好',seq:202})
  expect(state?.working).toBe(false)
})
test('incompressible output is refitted to 2 MiB and keeps the cursor', async () => {
  const state = sample(500)
  for (const item of state.items) item.text = randomBytes(6000).toString('base64')
  const encoded = await encodeStoredChatTranscript(state)
  expect(encoded!.length).toBeLessThanOrEqual(2*MiB)
  expect(decodeStoredChatTranscript(encoded!).items.at(-1)?.seq).toBe(500)
})
test('quota retry leaves drafts intact and oversize draft is refused', async () => {
  await saveDraft('a',{text:'unsent'})
  const original = IDBObjectStore.prototype.put
  const mock = vi.spyOn(IDBObjectStore.prototype,'put').mockImplementationOnce(function(this: IDBObjectStore, value, key) {
    if (this.name === 'transcripts') throw new DOMException('full','QuotaExceededError')
    return original.call(this,value,key)
  })
  try { await persist('quota',sample(1)) } finally { mock.mockRestore() }
  expect((await restore('quota'))?.items).toHaveLength(1)
  await expect(saveDraft('b','x'.repeat(16*MiB))).rejects.toMatchObject({name:'RangeError'})
  expect(await loadDraft('a')).toEqual({text:'unsent'})
})
