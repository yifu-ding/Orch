import { expect, it } from 'vitest'
import { nextSound } from '@/web/orch-ui/TalkSounds'
import {
  buildOrchAgentMessageSource,
  isInternalOrchCheckPrompt,
  isSilentOrchReplyText,
  resolveOrchInputAttribution,
  shouldHideOrchMessage
} from '@/web/orch-ui/OrchInputAttribution'
import { formatOrchJobElapsed } from '@/web/orch-ui/orch-ui-primitives'
import { htmlTableToMarkdown } from '@/components/native-chat/markdown/native-chat-table-markdown'
import { transitiveReduction } from '@/web/orch-ui/phase2/assignment-dag'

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

it('formats running job elapsed time in hours and minutes without seconds', () => {
  expect(formatOrchJobElapsed(0)).toBe('<1m')
  expect(formatOrchJobElapsed(59)).toBe('<1m')
  expect(formatOrchJobElapsed(60)).toBe('1m')
  expect(formatOrchJobElapsed(2700)).toBe('45m')
  expect(formatOrchJobElapsed(3600)).toBe('1h')
  expect(formatOrchJobElapsed(8100)).toBe('2h 15m')
})

it('detects silent replies and internal fixer check prompts', () => {
  expect(isSilentOrchReplyText('<silent/>')).toBe(true)
  expect(isSilentOrchReplyText('  <silent />  ')).toBe(true)
  expect(isSilentOrchReplyText('Real output')).toBe(false)
  expect(isInternalOrchCheckPrompt('Inspect this Orch run for critical runtime faults. Repair a confirmed critical fault and briefly report what changed. Otherwise reply exactly <silent/>.')).toBe(true)
  expect(isInternalOrchCheckPrompt('Regular user message')).toBe(false)
})

it('converts rendered html tables to GFM markdown preserving alignment and inline syntax', () => {
  const table = document.createElement('table')
  table.innerHTML = [
    '<thead><tr><th>Name</th><th align="center">Score</th><th align="right">Note</th></tr></thead>',
    '<tbody>',
    '<tr><td><strong>Alpha</strong></td><td><code>98%</code></td><td>a | b</td></tr>',
    '<tr><td><a href="https://example.com">Beta</a></td><td>92%</td><td>ok</td></tr>',
    '</tbody>'
  ].join('')
  expect(htmlTableToMarkdown(table)).toBe(
    [
      '| Name | Score | Note |',
      '| --- | :---: | ---: |',
      '| **Alpha** | `98%` | a \\| b |',
      '| [Beta](https://example.com) | 92% | ok |'
    ].join('\n')
  )
})

it('removes transitive skip-level edges from the assignment DAG', () => {
  const reduced = transitiveReduction({
    ids: ['a', 'b', 'c', 'd'],
    after: {
      a: [],
      b: ['a'],
      c: ['a', 'b'],
      d: ['a', 'c']
    }
  })
  expect(reduced.after).toEqual({
    a: [],
    b: ['a'],
    c: ['b'],
    d: ['c']
  })
})
