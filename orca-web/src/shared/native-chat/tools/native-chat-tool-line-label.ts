import { getRuntimePathBasename } from '../../file-access/cross-platform-path'
import { firstMarkdownPlainLine } from '../../markdown/markdown-plain-line'
import { clipAtWord, sliceAtCodeUnitLimit } from '../../text/surrogate-safe-text-slice'
import { extractString } from '../../text/trimmed-string'
import { nativeChatCommandLanguage } from './native-chat-command-language'
import { isNativeChatFileCountPath } from './native-chat-edit-patch-files'
import { nativeChatToolCategory } from './native-chat-tool-icon'
import { nativeChatCommandRow } from './native-chat-command-row'
import { nativeChatPlainCommandInput, nativeChatToolInputText } from './native-chat-tool-input-text'
import { createNormalizedToolInputDisplay, normalizeToolInput } from './native-chat-tool-summary'
import { MAX_TOOL_PREVIEW_LENGTH } from './native-chat-tool-preview-prefix'
import {
  ANTIGRAVITY_SUBAGENT_ROW_NAMES,
  ANTIGRAVITY_SUBAGENT_ROWS,
  withoutSerializedInput
} from './native-chat-subagent-tool-rows'
import { isCodexCollabToolRowName } from '../../agent-hook-listener/providers/codex/codex-collab-agent-tools'
import type { NativeChatToolCallBlock, NativeChatToolResultBlock } from '../native-chat-types'
import { isPlainRecord } from '../../validation/plain-record'

/** Shared desktop/mobile tool verbs; desktop translates the English record. */
export const NATIVE_CHAT_TOOL_ROW_VERB_COPY = {
  running: 'Running',
  ran: 'Ran',
  reading: 'Reading',
  read: 'Read',
  triedRead: 'Tried to read',
  editing: 'Editing',
  edited: 'Edited',
  triedEdit: 'Tried to edit',
  added: 'Added',
  deleted: 'Deleted',
  renamed: 'Renamed',
  subagent: 'Subagent',
  searching: 'Searching',
  searched: 'Searched',
  triedSearch: 'Tried to search',
  listing: 'Listing',
  listed: 'Listed',
  triedList: 'Tried to list',
  fetching: 'Fetching',
  fetched: 'Fetched',
  triedFetch: 'Tried to fetch',
  searchingWeb: 'Searching the web',
  searchedWeb: 'Searched the web',
  triedSearchWeb: 'Tried to search the web',
  updatingPlan: 'Updating the plan',
  updatedPlan: 'Updated the plan',
  task: 'Task',
  scheduling: 'Scheduling',
  scheduled: 'Scheduled',
  checkingSubagents: 'Checking on subagents',
  checkedSubagents: 'Checked on subagents',
  stoppingSubagent: 'Stopping a subagent',
  stoppedSubagent: 'Stopped a subagent',
  stoppingSubagents: 'Stopping all subagents',
  stoppedSubagents: 'Stopped all subagents',
  sendingMessage: 'Sending message',
  sentMessage: 'Sent message',
  failedSendMessage: 'Failed to send'
} as const

export type NativeChatToolRowVerb = keyof typeof NATIVE_CHAT_TOOL_ROW_VERB_COPY

export type NativeChatToolLineLabel = {
  verb: NativeChatToolRowVerb | null
  target: string
  title: string
  command: boolean
  /** `target` is the agent's description of the command, not the command. */
  described?: boolean
  filePath: string | null
  /** The whole command a command row ran; null when its input names none. */
  fullCommand: string | null
  /** The whole command, when the row had to shorten it. */
  commandDetail: string | null
  /** Grammar of `commandDetail`; null when the row holds no command text. */
  commandLanguage: string | null
}

function phaseVerb<T extends NativeChatToolRowVerb>(
  phase: { running: boolean; completed: boolean; failed: boolean },
  verbs: { running: T; completed: T; failed: T }
): T | null {
  if (phase.running) {
    return verbs.running
  }
  if (phase.completed) {
    return verbs.completed
  }
  return phase.failed ? verbs.failed : null
}

const FINISHED_PLAN_STEP_STATUSES = new Set(['done', 'completed', 'skipped', 'failed'])

// Reuse parsed plan step across re-renders (e.g. result arrival or BotLookSteps) for immutable input objects.
const planStepByInput = new WeakMap<object, string | null>()

/** The titled step a plan update is on: the in-progress one, else the first unfinished one, or '' for a finished/empty list. */
function currentPlanStep(input: Record<string, unknown>): string | null {
  const cached = planStepByInput.get(input)
  if (cached !== undefined) {
    return cached
  }
  // Antigravity's transcript sends `steps` as the list's JSON text.
  const steps = normalizeToolInput(input.steps)
  let result: string | null = null
  if (Array.isArray(steps)) {
    let firstUnfinished: string | null = null
    for (const entry of steps) {
      if (!isPlainRecord(entry)) {
        continue
      }
      const status = entry.status
      if (status === 'in_progress') {
        const title = extractString(entry.title)
        if (title !== null) {
          firstUnfinished = title
          break
        }
        continue
      }
      if (
        firstUnfinished === null &&
        (typeof status !== 'string' || !FINISHED_PLAN_STEP_STATUSES.has(status))
      ) {
        const title = extractString(entry.title)
        if (title !== null) {
          firstUnfinished = title
        }
      }
    }
    result = firstUnfinished ?? ''
  }
  planStepByInput.set(input, result)
  return result
}

function taskIdOrAction(input: Record<string, unknown>): string | null {
  const taskId = extractString(input.TaskId)
  return taskId ? getRuntimePathBasename(taskId) || taskId : extractString(input.Action)
}

// The row shows only the opening words, so it reads only the field's start, which also bounds the
// Markdown pass on a huge plan or reason.
const PLAN_OPENING_SCAN_LIMIT = 1_000
// Lines that hold only Markdown structure: a code fence, a rule, an HTML tag or comment, a table row.
const PLAN_STRUCTURE_LINE = /^\s*(?:`{3,}|~{3,}|<|\||(?:[-*_]\s*){3,}$)/

/** First line of words in a plan review's Markdown field, or '' when absent (e.g. Grok). */
function markdownOpeningLine(field: 'plan' | 'reason') {
  return (input: Record<string, unknown>): string => {
    const text = input[field]
    return typeof text === 'string'
      ? firstMarkdownPlainLine(sliceAtCodeUnitLimit(text, PLAN_OPENING_SCAN_LIMIT), {
          skipLine: PLAN_STRUCTURE_LINE
        })
      : ''
  }
}

const planOpeningLine = markdownOpeningLine('plan')
const reasonOpeningLine = markdownOpeningLine('reason')

export type NativeChatTaskRow = {
  running: NativeChatToolRowVerb
  completed: NativeChatToolRowVerb
  target: (input: Record<string, unknown>) => string | null
  /** Verbs that depend on the input, such as the action a call took; null keeps the pair above. */
  verbs?: (
    input: Record<string, unknown>
  ) => { running: NativeChatToolRowVerb; completed: NativeChatToolRowVerb } | null
}

// Antigravity's plan, task and schedule tools name a step, a task or a prompt rather than prose.
const ANTIGRAVITY_TASK_ROWS = new Map<string, NativeChatTaskRow>([
  ['update_steps', { running: 'updatingPlan', completed: 'updatedPlan', target: currentPlanStep }],
  // agy sends the review reason as Markdown in `reason`; an absent reason falls back to the bare verb.
  [
    'enter_plan_mode',
    { running: 'updatingPlan', completed: 'updatedPlan', target: reasonOpeningLine }
  ],
  // agy and Qwen Code send the plan as Markdown in `plan`; Grok's input carries none.
  [
    'exit_plan_mode',
    { running: 'updatingPlan', completed: 'updatedPlan', target: planOpeningLine }
  ],
  ['manage_task', { running: 'task', completed: 'task', target: taskIdOrAction }],
  [
    'schedule',
    {
      running: 'scheduling',
      completed: 'scheduled',
      target: (input) => extractString(input.Prompt)
    }
  ],
  ...ANTIGRAVITY_SUBAGENT_ROWS
])

// Claude's WebFetch and Antigravity's read_url_content fetch one URL rather than search.
const WEB_FETCH_ROW_WORDS = new Set(['webfetch', 'read_url_content'])

export type OrchSendMessagePayload = {
  to: string
  body?: string
  review?: boolean
  critic_instructions?: string
  skills?: string[]
  truncated?: boolean
}

export function isOrchSendMessageToolName(name: string | null | undefined): boolean {
  if (typeof name !== 'string') return false
  const clean = name.trim()
  return (
    clean === 'send_message' ||
    clean === 'mcp__orch__send_message' ||
    /(?:^|__|[:/.])send_message$/i.test(clean)
  )
}

function unescapePartialJsonString(raw: string): string {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
}

function normalizeSkillsList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out = raw
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter(Boolean)
  return out.length > 0 ? out : undefined
}

function parseSendMessageObject(rec: Record<string, unknown>): OrchSendMessagePayload | null {
  const rawTo =
    typeof rec.to === 'string'
      ? rec.to.trim()
      : typeof rec.recipient === 'string'
        ? rec.recipient.trim()
        : ''
  const rawBody = typeof rec.body === 'string' ? rec.body : undefined
  const rawReview = typeof rec.review === 'boolean' ? rec.review : undefined
  const rawCriticInstructions =
    typeof rec.critic_instructions === 'string' ? rec.critic_instructions : undefined
  const rawSkills = normalizeSkillsList(rec.skills)
  if (
    !rawTo &&
    rawBody === undefined &&
    rawReview === undefined &&
    rawCriticInstructions === undefined &&
    rawSkills === undefined
  ) {
    return null
  }
  const bodyClipped =
    typeof rawBody === 'string' && (rawBody.trimEnd().endsWith('…') || rawBody.trimEnd().endsWith('...'))
  return {
    to: rawTo,
    ...(rawBody !== undefined ? { body: rawBody } : {}),
    ...(rawReview !== undefined ? { review: rawReview } : {}),
    ...(rawCriticInstructions !== undefined ? { critic_instructions: rawCriticInstructions } : {}),
    ...(rawSkills !== undefined ? { skills: rawSkills } : {}),
    ...(bodyClipped ? { truncated: true } : {})
  }
}

function parseSendMessageText(raw: string): OrchSendMessagePayload {
  const trimmed = raw.trim()
  if (!trimmed) return { to: '', truncated: true }

  // 1. Try direct JSON or JSON embedded inside `send_message({...})`
  const candidates: string[] = [trimmed]
  const braceStart = trimmed.indexOf('{')
  const braceEnd = trimmed.lastIndexOf('}')
  if (braceStart >= 0 && braceEnd > braceStart) {
    const slice = trimmed.slice(braceStart, braceEnd + 1)
    if (slice !== trimmed) candidates.push(slice)
  }
  for (const candidate of candidates) {
    if (!candidate.startsWith('{')) continue
    try {
      const parsed = JSON.parse(candidate) as unknown
      if (isPlainRecord(parsed)) {
        const extracted = parseSendMessageObject(parsed)
        if (extracted) return extracted
      }
    } catch {
      // Truncated or non-JSON syntax; fall through to defensive extraction.
    }
  }

  // 2. Defensive regex fallback for truncated JSON or `send_message(to="worker-1", review=true)` syntax
  const toMatch =
    /"(?:to|recipient)"\s*:\s*"([^"]+)"/.exec(trimmed) ??
    /\b(?:to|recipient)\s*=\s*["']([^"']+)["']/.exec(trimmed)
  const reviewMatch =
    /"review"\s*:\s*(true|false)/i.exec(trimmed) ??
    /\breview\s*=\s*(true|false)/i.exec(trimmed)
  const bodyMatch =
    /"body"\s*:\s*"((?:\\.|[^"\\])*)/.exec(trimmed) ??
    /\bbody\s*=\s*"((?:\\.|[^"\\])*)/.exec(trimmed)
  const criticMatch =
    /"critic_instructions"\s*:\s*"((?:\\.|[^"\\])*)/.exec(trimmed) ??
    /\bcritic_instructions\s*=\s*"((?:\\.|[^"\\])*)/.exec(trimmed)
  const skillsMatch = /"skills"\s*:\s*\[([^\]]*)\]/.exec(trimmed)
  let skills: string[] | undefined
  if (skillsMatch?.[1]) {
    const items = Array.from(skillsMatch[1].matchAll(/"([^"]+)"/g), (m) => m[1]!.trim()).filter(
      Boolean
    )
    if (items.length > 0) skills = items
  }
  const body = bodyMatch?.[1] !== undefined ? unescapePartialJsonString(bodyMatch[1]) : undefined
  const criticInstructions =
    criticMatch?.[1] !== undefined ? unescapePartialJsonString(criticMatch[1]) : undefined

  return {
    to: toMatch?.[1]?.trim() ?? '',
    ...(body !== undefined ? { body } : {}),
    ...(reviewMatch ? { review: reviewMatch[1]!.toLowerCase() === 'true' } : {}),
    ...(criticInstructions !== undefined ? { critic_instructions: criticInstructions } : {}),
    ...(skills ? { skills } : {}),
    truncated: true
  }
}

export function parseOrchSendMessageInput(
  rawInput: unknown,
  rawCall?: string
): OrchSendMessagePayload {
  const normalized = normalizeToolInput(rawInput)
  let fromInput: OrchSendMessagePayload | null = null
  if (isPlainRecord(normalized)) {
    fromInput = parseSendMessageObject(normalized)
    if (!fromInput && typeof normalized.command === 'string') {
      fromInput = parseSendMessageText(normalized.command)
    }
  } else if (typeof normalized === 'string' && normalized.trim()) {
    fromInput = parseSendMessageText(normalized)
  }

  const fromCall = typeof rawCall === 'string' && rawCall.trim() ? parseSendMessageText(rawCall) : null
  if (!fromInput && !fromCall) return { to: '', truncated: true }
  if (!fromInput) return fromCall!
  if (!fromCall) return fromInput

  const body =
    (fromInput.body && fromInput.body.length >= (fromCall.body?.length ?? 0)
      ? fromInput.body
      : fromCall.body) ?? fromInput.body
  const criticInstructions = fromInput.critic_instructions ?? fromCall.critic_instructions
  const skills = fromInput.skills ?? fromCall.skills
  const review = fromInput.review ?? fromCall.review
  const to = fromInput.to || fromCall.to
  const truncated =
    fromInput.body && !fromInput.truncated
      ? false
      : fromCall.body && !fromCall.truncated
        ? false
        : Boolean(fromInput.truncated ?? fromCall.truncated)

  return {
    to,
    ...(body !== undefined ? { body } : {}),
    ...(review !== undefined ? { review } : {}),
    ...(criticInstructions !== undefined ? { critic_instructions: criticInstructions } : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(truncated ? { truncated: true } : {})
  }
}

export function formatOrchSendMessageBody(args: {
  body?: string
  review?: boolean
  critic_instructions?: string
  skills?: readonly string[]
}): string {
  const parts: string[] = []
  const mainBody = (args.body ?? '').trim()
  if (mainBody) {
    parts.push(mainBody)
  }
  if (args.skills && args.skills.length > 0) {
    parts.push(`**Skills:** ${args.skills.join(', ')}`)
  }
  if (args.review === true) {
    const ci = (args.critic_instructions ?? '').trim()
    parts.push(
      ci
        ? `[Paired Critic Review Instructions]\n\n${ci}`
        : '[Paired Critic Review Instructions]\n\nPaired critic review requested.'
    )
  }
  return parts.join('\n\n').trim()
}

/** What a tool row says: the verb for its category and state, and the target it names. */
export function nativeChatToolLineLabel(
  call: NativeChatToolCallBlock,
  result?: NativeChatToolResultBlock
): NativeChatToolLineLabel {
  const category = nativeChatToolCategory(call.name, call.mcpIdentity)
  const command = category === 'unknown'
  const taskRow =
    category === 'mcpToolCall'
      ? undefined
      : ANTIGRAVITY_TASK_ROWS.get(call.name.trim().toLowerCase())
  const running = call.state === 'running'
  const completed =
    call.state !== 'failed' &&
    !result?.isError &&
    (call.state === 'completed' || result !== undefined)
  const failed = call.state === 'failed' || result?.isError === true

  if (isOrchSendMessageToolName(call.name)) {
    const parsed = parseOrchSendMessageInput(call.input)
    const phase = { running, completed, failed }
    const verb =
      phaseVerb(phase, {
        running: 'sendingMessage',
        completed: 'sentMessage',
        failed: 'failedSendMessage'
      }) ?? 'sentMessage'
    const target = parsed.to
      ? parsed.review
        ? `→ ${parsed.to} · review`
        : `→ ${parsed.to}`
      : parsed.review
        ? '· review'
        : ''
    return {
      verb,
      target,
      title: target,
      command: false,
      filePath: null,
      fullCommand: null,
      commandDetail: null,
      commandLanguage: null
    }
  }

  if (taskRow) {
    const input = normalizeToolInput(call.input)
    const verbs = (isPlainRecord(input) && taskRow.verbs?.(input)) || taskRow
    const verb = running ? verbs.running : completed ? verbs.completed : null
    const taskTarget = isPlainRecord(input) ? taskRow.target(input) : null
    if (taskTarget !== null) {
      const target = taskTarget ? clipAtWord(taskTarget, MAX_TOOL_PREVIEW_LENGTH) : ''
      return {
        verb,
        target,
        title: target,
        command: false,
        filePath: null,
        fullCommand: null,
        commandDetail: null,
        commandLanguage: null
      }
    }
    const fallback = createNormalizedToolInputDisplay(input)
    const label = withoutSerializedInput(
      fallback.label,
      input,
      ANTIGRAVITY_SUBAGENT_ROW_NAMES.has(call.name.trim().toLowerCase())
    )
    return {
      verb,
      target: label,
      title: fallback.filePath ?? label,
      command: false,
      filePath: null,
      fullCommand: null,
      commandDetail: null,
      commandLanguage: null
    }
  }

  const input = normalizeToolInput(call.input)
  const display = createNormalizedToolInputDisplay(input)
  const phase = { running, completed, failed }
  let fullCommand: string | null = null
  let commandDetail: string | null = null
  let commandLanguage: string | null = null
  let verb: NativeChatToolRowVerb | null = null
  const quiet = category === 'subAgentActivity' || isCodexCollabToolRowName(call.name)
  let target = withoutSerializedInput(display.label, input, quiet)
  let described = command && target !== '' && target !== display.label
  let title = display.filePath ?? target
  // Only reads/edits target files; Codex Diff’s N files summary names no openable path.
  const filePath =
    (category === 'read' || category === 'fileChange') &&
    display.filePath !== null &&
    !(call.name === 'Diff' && isNativeChatFileCountPath(display.filePath))
      ? display.filePath
      : null

  if (command) {
    const row = nativeChatCommandRow(call.name, input)
    title = row?.command ?? target
    if (row !== null) {
      commandLanguage = nativeChatCommandLanguage(call.name, input)
      fullCommand = row.command
      target = row.text
      described = row.described
      commandDetail = row.detail
    }
    if (running) {
      verb = 'running'
    } else if (completed || result !== undefined || call.exitCode !== undefined) {
      verb = 'ran'
    }
  } else if (category === 'read' || category === 'fileChange') {
    const read = category === 'read'
    if (running) {
      verb = read ? 'reading' : 'editing'
    } else if (failed) {
      verb = read ? 'triedRead' : 'triedEdit'
    } else if (completed) {
      verb = read ? 'read' : 'edited'
    }
    target = (filePath && getRuntimePathBasename(filePath)) || target
  } else if (category === 'subAgentActivity') {
    verb = 'subagent'
    target = nativeChatToolInputText(input, 'description') ?? target
    title = target
  } else if (category === 'search') {
    verb = phaseVerb(phase, { running: 'searching', completed: 'searched', failed: 'triedSearch' })
  } else if (category === 'listFiles') {
    verb = phaseVerb(phase, { running: 'listing', completed: 'listed', failed: 'triedList' })
  } else if (category === 'webSearch') {
    if (WEB_FETCH_ROW_WORDS.has(call.name.trim().toLowerCase())) {
      const url = nativeChatToolInputText(input, 'url') ?? target
      target = url.replace(/^[a-z][a-z\d+.-]*:\/\//i, '')
      title = url
      verb = phaseVerb(phase, { running: 'fetching', completed: 'fetched', failed: 'triedFetch' })
    } else {
      verb = phaseVerb(phase, {
        running: 'searchingWeb',
        completed: 'searchedWeb',
        failed: 'triedSearchWeb'
      })
    }
  } else if (category === null) {
    // A generic call (e.g. an ACP title) that carries a command opens to it, not just its clipped preview.
    const plainCommand = nativeChatPlainCommandInput(input)?.trim()
    if (plainCommand && plainCommand !== target) {
      commandDetail = plainCommand
      title = plainCommand
    }
  }
  return {
    verb,
    target,
    title,
    command,
    described,
    filePath,
    fullCommand,
    commandDetail,
    commandLanguage
  }
}
