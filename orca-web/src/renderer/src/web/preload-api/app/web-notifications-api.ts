import type { PreloadApi } from '../../../../../preload/api-types'
import { getBrowserPlatform } from '../web-storage'

export type WebDispatchedNotification = {
  id: string
  title: string
  body: string
  category?: string
  agentId?: string
  projectId?: string
  createdAt: number
  read: boolean
}

let nextDispatchSeq = 1
let dispatchedNotifications: WebDispatchedNotification[] = []
const dispatchListeners = new Set<() => void>()

function emitDispatchedNotifications(): void {
  for (const listener of dispatchListeners) {
    listener()
  }
}

export function readWebDispatchedNotifications(): readonly WebDispatchedNotification[] {
  return dispatchedNotifications
}

export function subscribeWebDispatchedNotifications(listener: () => void): () => void {
  dispatchListeners.add(listener)
  return () => {
    dispatchListeners.delete(listener)
  }
}

export function dismissWebDispatchedNotification(id: string): void {
  const next = dispatchedNotifications.filter((item) => item.id !== id)
  if (next.length !== dispatchedNotifications.length) {
    dispatchedNotifications = next
    emitDispatchedNotifications()
  }
}

export function markWebDispatchedNotificationRead(id: string, read = true): void {
  let changed = false
  const next = dispatchedNotifications.map((item) => {
    if (item.id !== id || item.read === read) return item
    changed = true
    return { ...item, read }
  })
  if (changed) {
    dispatchedNotifications = next
    emitDispatchedNotifications()
  }
}

export function resetWebDispatchedNotificationsForTests(): void {
  nextDispatchSeq = 1
  if (dispatchedNotifications.length > 0) {
    dispatchedNotifications = []
    emitDispatchedNotifications()
  }
}

export function createNotificationsApi(): NonNullable<Partial<PreloadApi>['notifications']> {
  return {
    getDesktopAwayState: async () => undefined,
    dispatch: (request?: unknown) => {
      const payload = (request && typeof request === 'object' ? request : {}) as Record<
        string,
        unknown
      >
      const title =
        typeof payload.title === 'string' && payload.title.trim()
          ? payload.title.trim()
          : 'Notification'
      const body = typeof payload.body === 'string' ? payload.body.trim() : ''
      const category = typeof payload.category === 'string' ? payload.category : undefined
      const id =
        typeof payload.dedupeKey === 'string' && payload.dedupeKey.trim()
          ? `dispatch:${payload.dedupeKey.trim()}`
          : typeof payload.id === 'string' && payload.id.trim()
            ? `dispatch:${payload.id.trim()}`
            : `dispatch:${nextDispatchSeq++}`
      const agentId =
        typeof payload.agentId === 'string'
          ? payload.agentId
          : typeof payload.agent === 'string'
            ? payload.agent
            : undefined
      const projectId = typeof payload.projectId === 'string' ? payload.projectId : undefined
      const item: WebDispatchedNotification = {
        id,
        title,
        body,
        category,
        agentId,
        projectId,
        createdAt: Date.now(),
        read: false
      }
      const existingIdx = dispatchedNotifications.findIndex((entry) => entry.id === id)
      if (existingIdx >= 0) {
        const next = dispatchedNotifications.slice()
        next[existingIdx] = item
        dispatchedNotifications = next
      } else {
        dispatchedNotifications = [item, ...dispatchedNotifications].slice(0, 100)
      }
      emitDispatchedNotifications()
      return Promise.resolve({ delivered: true, reason: 'in-app-inbox' } as never)
    },
    acknowledgeAttention: (request?: unknown) => {
      const payload = (request && typeof request === 'object' ? request : {}) as Record<
        string,
        unknown
      >
      const id = typeof payload.id === 'string' ? payload.id : null
      let dismissed = 0
      const next = dispatchedNotifications.map((item) => {
        if (item.read) return item
        if (!id || item.id === id || item.id === `dispatch:${id}`) {
          dismissed += 1
          return { ...item, read: true }
        }
        return item
      })
      if (dismissed > 0) {
        dispatchedNotifications = next
        emitDispatchedNotifications()
      }
      return Promise.resolve({ dismissed })
    },
    dismiss: (request?: unknown) => {
      const payload = (request && typeof request === 'object' ? request : {}) as Record<
        string,
        unknown
      >
      const id = typeof payload.id === 'string' ? payload.id : null
      const before = dispatchedNotifications.length
      if (id) {
        dispatchedNotifications = dispatchedNotifications.filter(
          (item) => item.id !== id && item.id !== `dispatch:${id}`
        )
      } else {
        dispatchedNotifications = []
      }
      const dismissed = before - dispatchedNotifications.length
      if (dismissed > 0) {
        emitDispatchedNotifications()
      }
      return Promise.resolve({ dismissed })
    },
    // The browser client relays nothing to phones, so there is nothing to settle.
    settleStructuredPrompts: () => Promise.resolve(),
    structuredChatClosed: () => Promise.resolve(),
    openSystemSettings: () => Promise.resolve(),
    getPermissionStatus: () =>
      Promise.resolve({ supported: true, platform: getBrowserPlatform(), requested: false }),
    probeDelivery: () => Promise.resolve({ state: 'unsupported' as const, authoritative: false }),
    playSound: () => Promise.resolve({ played: false, reason: 'missing-path' }),
    // The browser client's host never shows a native banner, so nothing asks it to play a sound.
    onPlayRequested: () => () => {}
  }
}
