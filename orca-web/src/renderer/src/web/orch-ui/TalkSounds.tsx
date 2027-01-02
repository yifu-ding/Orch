import { useEffect, useRef, useState } from 'react'
import { Volume2, VolumeX } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useIntlLocale } from '@/i18n/use-translate'
import { getOrchBasePath } from '../orch-bridge/orch-url'
import type { OrchRosterMember } from '../orch-bridge/orch-roster'

const options = {
  terminalBell: 'Terminal bell', responseReceived1: 'Digital reply', warning: 'Warning pulse',
  foldedAreas: 'Fold sweep', diffLineInserted: 'Bright chime', error: 'Low alert', mute: 'Mute'
}
type Choices = Record<string, string>
type Snapshot = {
  run?: { id: string }
  agents?: Record<string, { role: string }>
  settings?: { night?: boolean }
  audible_inbox?: Record<string, number>
  latest_seq?: number
}
function readChoices(): Choices {
  try { return JSON.parse(localStorage.getItem('orch-agent-sounds') || '{}') || {} }
  catch { return {} }
}
function soundFor(id: string, role: string, choices: Choices) {
  const custom = choices[id]
  if (Object.hasOwn(options, custom)) return custom
  if (role === 'manager') return 'terminalBell'
  if (role === 'critic') return 'warning'
  if (role === 'advisor') return 'foldedAreas'
  if (role === 'fixer') return 'diffLineInserted'
  const index = Number(id.match(/-(\d+)$/)?.[1] || 1)
  return ['responseReceived1', 'diffLineInserted', 'foldedAreas', 'error'][(index - 1) % 4] ?? 'responseReceived1'
}

let context: AudioContext | undefined
let source: AudioBufferSourceNode | undefined
let epoch = 0
function unlock() {
  try {
    context ??= new AudioContext()
    if (context.state === 'suspended') void context.resume().catch(() => {})
  } catch { /* Browsers without Web Audio remain silent. */ }
}
function stop() {
  epoch++
  source?.stop()
  source = undefined
}
const buffers = new Map<string, AudioBuffer>()
async function play(sound: string) {
  stop()
  if (!context || sound === 'mute') return
  const token = epoch
  try {
    let buffer = buffers.get(sound)
    if (!buffer) {
      const response = await fetch(getOrchBasePath() + 'sounds/' + sound + '.mp3')
      buffer = await context.decodeAudioData(await response.arrayBuffer())
      buffers.set(sound, buffer)
    }
    if (token !== epoch || context.state !== 'running') return
    source = context.createBufferSource()
    source.buffer = buffer
    source.connect(context.destination)
    source.start()
  } catch { /* Failed audio must not interrupt chat. */ }
}

export function nextSound(snap: Snapshot, previous: number | undefined, choices: Choices) {
  if (previous === undefined || snap.settings?.night) return
  for (const [id, seq] of Object.entries(snap.audible_inbox ?? {}).sort((a, b) => b[1] - a[1])) {
    if (seq <= previous) break
    const sound = soundFor(id, snap.agents?.[id]?.role ?? '', choices)
    if (sound !== 'mute') return sound
  }
}

function isSoundMuted(): boolean {
  try {
    return localStorage.getItem('orch-sound-muted') !== 'false'
  } catch {
    return true
  }
}

export function useTalkSounds(states: Record<string, Snapshot>) {
  const cursors = useRef(new Map<string, { seq: number; night: boolean }>())
  useEffect(() => {
    window.addEventListener('pointerdown', unlock)
    window.addEventListener('keydown', unlock)
    return () => {
      window.removeEventListener('pointerdown', unlock)
      window.removeEventListener('keydown', unlock)
      stop()
    }
  }, [])
  useEffect(() => {
    for (const [project, snap] of Object.entries(states)) {
      if (!snap?.run?.id || !snap.audible_inbox) continue
      const key = JSON.stringify([project, snap.run.id])
      const prev = cursors.current.get(key)
      const night = !!snap.settings?.night
      const seq = Math.max(prev?.seq ?? 0, snap.latest_seq ?? 0, ...Object.values(snap.audible_inbox))
      cursors.current.set(key, { seq, night })
      if (night && !prev?.night) stop()
      if (prev && seq > prev.seq && !isSoundMuted()) {
        const sound = nextSound(snap, prev.seq, readChoices())
        if (sound) void play(sound)
      }
    }
  }, [states])
}

export function SoundSettings({ members, night }: { members: OrchRosterMember[]; night: boolean }) {
  const zh = useIntlLocale().startsWith('zh')
  const [open, setOpen] = useState(false)
  const [choices, setChoices] = useState(readChoices)
  const [mute, setMute] = useState(isSoundMuted)
  const label = zh ? '提示音' : 'Notification sounds'
  const Icon = night || mute || members.every(m => soundFor(m.id, m.role, choices) === 'mute') ? VolumeX : Volume2
  function close() {
    stop()
    setChoices(readChoices())
    setMute(isSoundMuted())
    setOpen(false)
  }
  return <>
    <Button variant="outline" size="icon-xs" className="shrink-0" title={label} aria-label={label} onClick={() => setOpen(true)}><Icon /></Button>
    <Dialog open={open} onOpenChange={value => { if (!value) close() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{label}</DialogTitle>
          <DialogDescription>{night ? (zh ? '夜间模式下暂停播放和试听。' : 'Night mode silences alerts and previews.')
            : (zh ? '选择声音即可试听，保存后生效。' : 'Select a sound to preview it. Save to apply.')}</DialogDescription>
        </DialogHeader>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={mute}
          onChange={e => setMute(e.target.checked)} />{zh ? '全部静音' : 'Mute all'}</label>
        <div className="max-h-[50vh] space-y-2 overflow-auto">
          {members.map(m => <label key={m.id} className="flex items-center justify-between gap-3 text-sm">
            <span className="truncate">{m.alias || m.display || m.id}</span>
            <select className="rounded-md border bg-background p-1" value={soundFor(m.id, m.role, choices)}
              onChange={e => {
                const value = e.target.value
                setChoices({ ...choices, [m.id]: value })
                if (!night) { unlock(); void play(value) }
              }}>
              {Object.entries(options).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>)}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={close}>{zh ? '取消' : 'Cancel'}</Button>
          <Button onClick={() => {
            localStorage.setItem('orch-agent-sounds', JSON.stringify(choices))
            localStorage.setItem('orch-sound-muted', String(mute))
            close()
          }}>{zh ? '保存' : 'Save'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}
