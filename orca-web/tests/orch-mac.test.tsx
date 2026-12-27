import { expect, it } from 'vitest'
import { nextSound } from '@/web/orch-ui/TalkSounds'

it('consumes muted arrivals, starts silently and chooses the newest audible sender', () => {
  const snap = { audible_inbox: { worker: 2, manager: 3 }, agents: {
    manager: { role: 'manager' }, worker: { role: 'worker' }
  } }
  expect(nextSound(snap, undefined, {})).toBeUndefined()
  expect(nextSound(snap, 1, {})).toBe('terminalBell')
  expect(nextSound(snap, 1, { manager: 'mute' })).toBe('responseReceived1')
  expect(nextSound(snap, 3, {})).toBeUndefined()
  expect(nextSound({ ...snap, settings: { night: true } }, 1, {})).toBeUndefined()
})
