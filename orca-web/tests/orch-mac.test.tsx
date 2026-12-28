import { expect, it } from 'vitest'
import { nextSound } from '@/web/orch-ui/TalkSounds'
import {
  buildOrchAgentMessageSource,
  resolveOrchInputAttribution,
  shouldHideOrchMessage
} from '@/web/orch-ui/OrchInputAttribution'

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

it('filters system and other agent messages independently while keeping user messages', () => {
  const sysSrc = buildOrchAgentMessageSource(
    resolveOrchInputAttribution({ sender: 'orch', sender_role: 'system' }),
    'p1'
  )
  const workerSrc = buildOrchAgentMessageSource(
    resolveOrchInputAttribution({ sender: 'worker-1', sender_role: 'worker' }),
    'p1'
  )
  const criticSrc = buildOrchAgentMessageSource(
    resolveOrchInputAttribution({ sender: 'critic-1', sender_role: 'critic' }),
    'p1'
  )
  const advisorSrc = buildOrchAgentMessageSource(
    resolveOrchInputAttribution({ sender: 'advisor-1', sender_role: 'advisor' }),
    'p1'
  )
  expect(shouldHideOrchMessage(undefined, { hideSystemMessages: true, hideOtherAgentMessages: true })).toBe(false)
  expect(shouldHideOrchMessage(sysSrc, { hideSystemMessages: true, hideOtherAgentMessages: false })).toBe(true)
  expect(shouldHideOrchMessage(workerSrc, { hideSystemMessages: true, hideOtherAgentMessages: false })).toBe(false)
  expect(shouldHideOrchMessage(sysSrc, { hideSystemMessages: false, hideOtherAgentMessages: true })).toBe(false)
  expect(shouldHideOrchMessage(workerSrc, { hideSystemMessages: false, hideOtherAgentMessages: true })).toBe(true)
  expect(shouldHideOrchMessage(criticSrc, { hideSystemMessages: false, hideOtherAgentMessages: true })).toBe(true)
  expect(shouldHideOrchMessage(advisorSrc, { hideSystemMessages: false, hideOtherAgentMessages: true })).toBe(true)
})
