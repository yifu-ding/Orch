import { useEffect, useRef, useState } from 'react'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal } from '@xterm/xterm'
import { Terminal as TerminalIcon } from 'lucide-react'
import '@xterm/xterm/css/xterm.css'
import { apiUrl, uid } from './api'
import { Button } from './Button'
import { cn } from './lib/cn'

function installLinks(terminal: Terminal) {
  const activate = (event: MouseEvent, uri: string) => {
    if (!(event.metaKey || event.ctrlKey) || !/^https?:\/\//i.test(uri)) return
    event.preventDefault()
    window.open(uri, '_blank', 'noopener,noreferrer')
    terminal.clearSelection()
  }
  const hover = (_: MouseEvent, uri: string) => terminal.element?.setAttribute('title', uri)
  const leave = () => terminal.element?.removeAttribute('title')
  terminal.loadAddon(new WebLinksAddon(activate, { hover, leave }))
  terminal.options.linkHandler = { activate, hover, leave }
}

export default function Shell({ run }: { run: string }) {
  const el = useRef<HTMLDivElement>(null)
  const ws = useRef<WebSocket>(null)
  const terminal = useRef<Terminal>(null)
  const ctrl = useRef(false)
  const [armed, arm] = useState(false)
  const [status, set] = useState('Connecting')
  const [generation, restart] = useState(0)

  function send(data: object) {
    if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify(data))
  }

  useEffect(() => {
    const key = 'orch.pty.' + run
    let session = sessionStorage.getItem(key) || uid()
    const term = new Terminal({
      fontSize: 13,
      fontFamily: "'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace",
      cursorBlink: true,
      scrollback: 10000,
      theme: {
        background: '#111316',
        foreground: '#e5e7eb',
        cursor: '#7fdcb4',
        selectionBackground: 'rgba(127, 220, 180, 0.24)'
      }
    })
    terminal.current = term
    const fit = new FitAddon()
    term.loadAddon(fit)
    installLinks(term)
    term.open(el.current!)
    const observer = new ResizeObserver(() => {
      if (el.current?.clientWidth) fit.fit()
    })
    observer.observe(el.current!)
    let closed = false
    let timer: ReturnType<typeof setTimeout>
    let delay = 500
    const resize = () => send({ type: 'resize', cols: term.cols, rows: term.rows })
    term.onResize(resize)
    term.onData((data) => {
      if (ctrl.current) {
        ctrl.current = false
        arm(false)
        if (/^[a-z]$/i.test(data))
          data = String.fromCharCode(data.toUpperCase().charCodeAt(0) - 64)
      }
      send({ type: 'input', data })
    })

    function open() {
      if (closed) return
      clearTimeout(timer)
      ws.current?.close()
      const url = new URL(apiUrl('ws/terminal'), location.href)
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
      url.searchParams.set('session', session)
      const socket = (ws.current = new WebSocket(url))
      socket.onmessage = (event) => {
        if (ws.current !== socket) return
        const msg = JSON.parse(event.data)
        if (msg.type === 'ready') {
          session = msg.session
          sessionStorage.setItem(key, session)
          delay = 500
          term.reset()
          term.clear()
          fit.fit()
          resize()
          set('Connected')
          if (el.current?.clientWidth) term.focus()
        } else if (msg.type === 'output') {
          term.write(msg.data)
        } else if (msg.type === 'exit') {
          closed = true
          set('Exited · ' + msg.code)
          sessionStorage.removeItem(key)
          socket.close()
        }
      }
      socket.onclose = () => {
        if (ws.current !== socket || closed) return
        set('Reconnecting')
        timer = setTimeout(open, delay)
        delay = Math.min(15000, delay * 2)
      }
    }

    const wake = () => {
      if (!document.hidden) open()
    }
    open()
    document.addEventListener('visibilitychange', wake)
    return () => {
      closed = true
      clearTimeout(timer)
      observer.disconnect()
      document.removeEventListener('visibilitychange', wake)
      ws.current?.close()
      ws.current = null
      terminal.current = null
      term.dispose()
    }
  }, [generation, run])

  const connected = status === 'Connected'
  const exited = status.startsWith('Exited')

  return (
    <div className="terminal-pane-frame" data-pane-title-surface="dark">
      <div className="terminal-pane-header">
        <div className="flex min-w-0 items-center gap-2">
          <TerminalIcon className="size-3.5 shrink-0 opacity-75" aria-hidden="true" />
          <span className="truncate font-medium">Workspace Shell</span>
          <span
            className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-2 py-0.5 text-3xs font-medium"
          >
            <span
              aria-hidden="true"
              className={cn(
                'size-1.5 rounded-full',
                connected
                  ? 'bg-emerald-400'
                  : exited
                    ? 'bg-neutral-400'
                    : 'bg-amber-400'
              )}
            />
            <small className="text-3xs">{status}</small>
          </span>
        </div>
        <div>
          {exited ? (
            <Button
              word="New"
              label="New shell"
              variant="ghost"
              size="xs"
              className="text-white/80 hover:bg-white/10 hover:text-white"
              onClick={() => restart(generation + 1)}
            />
          ) : (
            <Button
              word="Close"
              label="Close workspace shell"
              variant="ghost"
              size="xs"
              className="text-white/70 hover:bg-white/10 hover:text-white"
              onClick={() => send({ type: 'close' })}
            />
          )}
        </div>
      </div>

      <div className="terminal-keybar scrollbar-none">
        <Button
          word="Ctrl"
          label="Control next key"
          variant="outline"
          size="xs"
          active={armed}
          onClick={() => {
            ctrl.current = !armed
            arm(ctrl.current)
            terminal.current?.focus()
          }}
        />
        <Button
          word="Paste"
          label="Paste into terminal"
          variant="outline"
          size="xs"
          onClick={async () => {
            try {
              terminal.current?.paste(await navigator.clipboard.readText())
            } catch {
              set('Use the system paste command')
            }
          }}
        />
        {Object.entries({
          Esc: '\x1b',
          Tab: '\t',
          Interrupt: '\x03',
          Up: '\x1b[A',
          Down: '\x1b[B',
          Left: '\x1b[D',
          Right: '\x1b[C'
        }).map(([word, data]) => (
          <Button
            key={word}
            word={word}
            label={'Terminal ' + word}
            variant="outline"
            size="xs"
            onClick={() => send({ type: 'input', data })}
          />
        ))}
      </div>

      <div className="terminalHost" ref={el} />
    </div>
  )
}
