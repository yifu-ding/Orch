// Adapted from Orca's useNativeChatTranscriptWindow for one visible surface.
import { useCallback, useLayoutEffect, useRef } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { measureExactRowElementHeight, useBoundedVirtualizerRowMeasure } from './use-native-chat-row-measure.ts'

export const NATIVE_CHAT_WINDOW_OVERSCAN = 6
const estimateSize = () => 72
// Only keep the previous viewport, never its DOM or transcript objects.
let kept = new Map<string, number>()
export function useNativeChatTranscriptWindow(itemKeys: string[], browsing: boolean, top?: number) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const getItemKey = useCallback((index: number) => itemKeys[index] ?? index, [itemKeys])
  const virtualizer = useVirtualizer({
    count: itemKeys.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: index => kept.get(itemKeys[index]) ?? estimateSize(),
    getItemKey,
    measureElement: measureExactRowElementHeight,
    overscan: NATIVE_CHAT_WINDOW_OVERSCAN,
    gap: 8,
    initialOffset: top ?? 0,
    anchorTo: 'end',
    followOnAppend: false,
    scrollEndThreshold: -1
  })
  const measureRow = useBoundedVirtualizerRowMeasure(virtualizer)
  const virtualItems = virtualizer.getVirtualItems()
  const total = virtualizer.getTotalSize()
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (!browsing) el.scrollTop = el.scrollHeight
    const offset = el.scrollTop
    kept = new Map(virtualItems.filter(i => i.end >= offset && i.start < offset + el.clientHeight)
      .map(i => [String(i.key), i.size]))
  }, [total, browsing, virtualItems])
  return { scrollRef, measureRow, virtualItems, total }
}
