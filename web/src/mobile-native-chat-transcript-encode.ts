import { Gzip, strToU8, gunzipSync, strFromU8 } from 'fflate'
import { compact, MiB, type State } from './structured-agent-session-reducer.ts'

const DEVICE_STORE_MAX_VALUE_LENGTH = 2 * MiB
const MAX_RAW = 12 * MiB
type EncodePause = () => Promise<void>
const yieldTask = () => new Promise<void>(resolve => setTimeout(resolve, 0))
const rowsOf = (state: State) => state.items
const windowOf = (state: State, rows: number) => compact(state, rows, MAX_RAW - 1024)
const ROWS_TOKEN = '"items":null'
const frameJson = (state: State) => JSON.stringify({ ...state, items: null })
const MAX_STORED_ROWS = 500
// A sliced encode hands the page back its thread this often, so a big chat never costs a dropped frame run.
const SLICE_MS = 8
// Gzip input per push; small enough to stay well inside one slice on a phone.
const GZIP_CHUNK_BYTES = 64 * 1024
// The window aimed for after a value came out too big, under the cap so the next try fits.
const REFIT_SHARE = 0.9
const MAX_ATTEMPTS = 4
export async function encodeStoredChatTranscript(
  stored: State,
  pause: EncodePause = yieldTask
): Promise<Uint8Array | null> {
  let sliceStart = performance.now()
  const breathe = async (): Promise<void> => {
    if (pause && performance.now() - sliceStart >= SLICE_MS) {
      await pause()
      sliceStart = performance.now()
    }
  }
  const all = rowsOf(stored)
  const json = new Map<unknown, string>()
  for (const row of all.slice(-MAX_STORED_ROWS)) {
    json.set(row, JSON.stringify(row))
    await breathe()
  }
  let rows = Math.min(all.length, MAX_STORED_ROWS)
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const window = windowOf(stored, rows)
    const kept = rowsOf(window).map((row) => json.get(row) ?? JSON.stringify(row))
    const frame = frameJson(window)
    const text = frame.replace(ROWS_TOKEN, () => `"items":[${kept.join(',')}]`)
    const value = await gzipInSlices(strToU8(text), breathe)
    if (value.length <= DEVICE_STORE_MAX_VALUE_LENGTH) {
      return value
    }
    // This attempt's encoded bytes per JSON byte say how many of the newest rows fit.
    const perJsonByte = value.length / text.length
    let budget = (DEVICE_STORE_MAX_VALUE_LENGTH * REFIT_SHARE) / perJsonByte - frame.length
    let fit = 0
    for (let at = kept.length - 1; at >= 0 && budget >= kept[at]!.length + 1; at -= 1) {
      budget -= kept[at]!.length + 1
      fit += 1
    }
    if (fit === 0) {
      return null
    }
    rows = Math.min(fit, rows - 1)
    await breathe()
  }
  return null
}

async function gzipInSlices(input: Uint8Array, breathe: () => Promise<void>): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  const gzip = new Gzip({ level: 1 }, (chunk) => parts.push(chunk))
  for (let offset = 0; offset < input.length; offset += GZIP_CHUNK_BYTES) {
    const end = Math.min(offset + GZIP_CHUNK_BYTES, input.length)
    gzip.push(input.subarray(offset, end), end === input.length)
    await breathe()
  }
  if (input.length === 0) {
    gzip.push(input, true)
  }
  if (parts.length === 1) {
    return parts[0]!
  }
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

export function decodeStoredChatTranscript(bytes: Uint8Array): State {
  if (bytes.length > DEVICE_STORE_MAX_VALUE_LENGTH) throw Error('Oversize cache entry')
  const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(bytes.length - 4, true)
  if (size > MAX_RAW) throw Error('Oversize transcript')
  const state: State = JSON.parse(strFromU8(gunzipSync(bytes, { out: new Uint8Array(size) })))
  if (!state.cursor || !Array.isArray(state.items) || state.items.length > MAX_STORED_ROWS)
    throw Error('Invalid transcript')
  return { ...state, working: false }
}
