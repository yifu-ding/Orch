"""Independent workspace shell PTY manager (`OQ-4`, `D4`, `D14`).

Implements Task 7 (`orch/runtime/pty_host.py`):
- Spawns independent interactive workspace shells via `pty.openpty()` with non-blocking master I/O
  (`O_NONBLOCK`) and controlling-terminal process groups (`setsid` + `TIOCSCTTY`) so `SIGINT`
  (`^C`), job control, and interactive TUIs work cleanly over SSH port-forwarding.
- Supports `termios.TIOCSWINSZ` terminal resize (`SIGWINCH` propagation).
- Maintains a `256 KiB` byte-accurate scrollback ring buffer per session with monotonic stream
  offsets so browser refreshes, mobile sleep/wake transitions, and SSH tunnel reconnects restore
  recent terminal output seamlessly without killing the shell.
- Strictly decoupled from Orch agent CLIs (`OQ-4`): zero agent CLI takeover and zero `Agent.holds`
  interference.
- Clean idempotent session close (`SIGHUP`/`SIGTERM` -> bounded grace wait -> `SIGKILL` fallback,
  FD close, and child reaping without zombie processes).
"""
from __future__ import annotations

import errno
import fcntl
import os
import pty
import selectors
import shutil
import signal
import struct
import subprocess
import termios
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple, Union

DEFAULT_SCROLLBACK_BYTES = 256 * 1024  # 256 KiB
DEFAULT_COLS = 120
DEFAULT_ROWS = 32
MIN_COLS, MAX_COLS = 2, 1000
MIN_ROWS, MAX_ROWS = 1, 500
READ_CHUNK_BYTES = 16 * 1024


class PtyError(Exception):
    """Base error raised by PTY host operations."""


class PtyNotFoundError(PtyError):
    """Raised when referencing an unknown PTY session ID."""


class PtyClosedError(PtyError):
    """Raised when writing to or resizing an already-closed PTY session."""


class PtyLimitError(PtyError):
    """Raised when opening a new PTY session would exceed max_sessions."""


@dataclass(frozen=True)
class ScrollbackSlice:
    """Snapshot or delta slice from a PTY session's 256 KiB scrollback ring buffer."""

    data: bytes
    start_offset: int
    end_offset: int
    truncated: bool


class ScrollbackRingBuffer:
    """Thread-safe byte-capped ring buffer tracking monotonic stream byte offsets."""

    def __init__(self, max_bytes: int = DEFAULT_SCROLLBACK_BYTES) -> None:
        if max_bytes <= 0:
            raise ValueError("max_bytes must be positive.")
        self.max_bytes = int(max_bytes)
        self._buf = bytearray()
        self._total_written = 0
        self._lock = threading.Lock()

    @property
    def total_written(self) -> int:
        with self._lock:
            return self._total_written

    @property
    def buffered_bytes(self) -> int:
        with self._lock:
            return len(self._buf)

    @property
    def start_offset(self) -> int:
        with self._lock:
            return self._total_written - len(self._buf)

    def append(self, chunk: bytes) -> Tuple[int, int]:
        """Append `chunk` and return `(chunk_start_offset, chunk_end_offset)`."""
        if not chunk:
            with self._lock:
                return self._total_written, self._total_written
        raw = bytes(chunk)
        with self._lock:
            start = self._total_written
            self._total_written += len(raw)
            if len(raw) >= self.max_bytes:
                self._buf[:] = raw[-self.max_bytes:]
            else:
                overflow = len(self._buf) + len(raw) - self.max_bytes
                if overflow > 0:
                    del self._buf[:overflow]
                self._buf.extend(raw)
            return start, self._total_written

    def snapshot(self) -> ScrollbackSlice:
        """Return the entire retained tail (`<= max_bytes`)."""
        with self._lock:
            end = self._total_written
            start = end - len(self._buf)
            return ScrollbackSlice(
                data=bytes(self._buf),
                start_offset=start,
                end_offset=end,
                truncated=start > 0,
            )

    def slice_since(self, since_offset: Optional[int] = None) -> ScrollbackSlice:
        """Return bytes written since `since_offset`, or the retained tail with `truncated=True` if evicted."""
        with self._lock:
            end = self._total_written
            buf_start = end - len(self._buf)
            if since_offset is None or since_offset < 0:
                return ScrollbackSlice(
                    data=bytes(self._buf),
                    start_offset=buf_start,
                    end_offset=end,
                    truncated=buf_start > 0,
                )
            if since_offset >= end:
                return ScrollbackSlice(
                    data=b"",
                    start_offset=end,
                    end_offset=end,
                    truncated=False,
                )
            if since_offset < buf_start:
                return ScrollbackSlice(
                    data=bytes(self._buf),
                    start_offset=buf_start,
                    end_offset=end,
                    truncated=True,
                )
            rel = since_offset - buf_start
            return ScrollbackSlice(
                data=bytes(self._buf[rel:]),
                start_offset=since_offset,
                end_offset=end,
                truncated=False,
            )


def _clamp_winsize(cols: int, rows: int) -> Tuple[int, int]:
    c = max(MIN_COLS, min(MAX_COLS, int(cols)))
    r = max(MIN_ROWS, min(MAX_ROWS, int(rows)))
    return c, r


def _set_nonblocking(fd: int) -> None:
    flags = fcntl.fcntl(fd, fcntl.F_GETFL)
    fcntl.fcntl(fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)


def _apply_winsize(fd: int, cols: int, rows: int, xpixel: int = 0, ypixel: int = 0) -> None:
    packed = struct.pack("HHHH", rows, cols, max(0, int(xpixel)), max(0, int(ypixel)))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, packed)


def _default_shell() -> List[str]:
    env_shell = (os.environ.get("SHELL") or "").strip()
    if env_shell and (os.path.isfile(env_shell) or shutil.which(env_shell)):
        return [env_shell]
    for candidate in ("/bin/bash", "/bin/zsh", "/bin/sh"):
        if os.path.isfile(candidate):
            return [candidate]
    return ["/bin/sh"]


SubscriberCallback = Callable[[bytes, int, int, bool], None]
# Callback signature: `(chunk_bytes, start_offset, end_offset, is_eof)`


class PtySession:
    """Single independent workspace shell PTY session (`OQ-4`)."""

    def __init__(
        self,
        *,
        session_id: str,
        cwd: Union[str, Path],
        cols: int = DEFAULT_COLS,
        rows: int = DEFAULT_ROWS,
        shell: Optional[Union[str, List[str], Tuple[str, ...]]] = None,
        env: Optional[Dict[str, str]] = None,
        scrollback_bytes: int = DEFAULT_SCROLLBACK_BYTES,
        label: str = "",
    ) -> None:
        self.session_id = session_id
        self.cwd = str(Path(cwd).expanduser().resolve())
        if not os.path.isdir(self.cwd):
            raise PtyError(f"Workspace directory does not exist: {self.cwd}")

        self.cols, self.rows = _clamp_winsize(cols, rows)
        self.label = label or f"shell:{session_id[:8]}"
        self.created_at = time.time()
        self.last_activity = self.created_at
        self.scrollback = ScrollbackRingBuffer(max_bytes=scrollback_bytes)

        if shell is None:
            cmd = _default_shell()
        elif isinstance(shell, str):
            cmd = [shell]
        else:
            cmd = [str(x) for x in shell if str(x)]
        if not cmd:
            raise PtyError("Shell command must not be empty.")
        self.command = tuple(cmd)

        master_fd, slave_fd = pty.openpty()
        try:
            _set_nonblocking(master_fd)
            _apply_winsize(slave_fd, self.cols, self.rows)
        except BaseException:
            os.close(master_fd)
            os.close(slave_fd)
            raise

        child_env = dict(os.environ)
        # Always present a real 256-color/truecolor xterm to interactive TUIs (vim, claude, etc.)
        # and strip inherited TMUX vars so tools don't emit tmux-wrapped sequences or degraded colors.
        child_env.pop("TMUX", None)
        child_env.pop("TMUX_PANE", None)
        child_env["TERM"] = "xterm-256color"
        child_env["COLORTERM"] = "truecolor"
        if env:
            for k, v in env.items():
                if v is not None:
                    child_env[str(k)] = str(v)

        def _preexec() -> None:
            os.setsid()
            try:
                fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            except OSError:
                pass

        try:
            self._proc = subprocess.Popen(
                list(self.command),
                stdin=slave_fd,
                stdout=slave_fd,
                stderr=slave_fd,
                cwd=self.cwd,
                env=child_env,
                preexec_fn=_preexec,
                close_fds=True,
            )
        except BaseException:
            os.close(master_fd)
            os.close(slave_fd)
            raise
        finally:
            # Parent never holds slave_fd open so child exit delivers clean EOF/EIO on master_fd.
            try:
                os.close(slave_fd)
            except OSError:
                pass

        self._master_fd: Optional[int] = master_fd
        self._fd_lock = threading.Lock()
        self._sub_lock = threading.Lock()
        self._subscribers: Dict[str, SubscriberCallback] = {}
        self._closed = False
        self._exit_code: Optional[int] = None
        self._stop_event = threading.Event()
        self._eof_event = threading.Event()

        self._reader_thread = threading.Thread(
            target=self._reader_loop,
            name=f"orch-pty-{self.session_id[:8]}",
            daemon=True,
        )
        self._reader_thread.start()

    @property
    def pid(self) -> int:
        return self._proc.pid

    @property
    def alive(self) -> bool:
        if self._closed:
            return False
        rc = self._proc.poll()
        if rc is not None:
            self._exit_code = rc
            return False
        return True

    @property
    def exit_code(self) -> Optional[int]:
        if self._exit_code is None:
            rc = self._proc.poll()
            if rc is not None:
                self._exit_code = rc
        return self._exit_code

    def _reader_loop(self) -> None:
        sel = selectors.DefaultSelector()
        fd = self._master_fd
        if fd is None:
            self._eof_event.set()
            return
        try:
            sel.register(fd, selectors.EVENT_READ)
        except (OSError, ValueError):
            sel.close()
            self._eof_event.set()
            return

        try:
            while not self._stop_event.is_set():
                events = sel.select(timeout=0.15)
                if not events:
                    if self._proc.poll() is not None:
                        # Drain any final kernel PTY bytes before exiting reader loop.
                        self._drain_available(fd)
                        break
                    continue
                eof = self._drain_available(fd)
                if eof:
                    break
        finally:
            try:
                sel.unregister(fd)
            except Exception:  # noqa: BLE001
                pass
            sel.close()
            rc = self._proc.poll()
            if rc is not None:
                self._exit_code = rc
            end_off = self.scrollback.total_written
            self._notify_subscribers(b"", end_off, end_off, True)
            self._eof_event.set()

    def _drain_available(self, fd: int) -> bool:
        """Read all non-blocking bytes currently ready on `fd`; return True on EOF/close."""
        while True:
            try:
                chunk = os.read(fd, READ_CHUNK_BYTES)
            except BlockingIOError:
                return False
            except OSError as exc:
                if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                    return False
                # Linux PTY master raises EIO when the last slave FD closes; EBADF if closed concurrently.
                if exc.errno in (errno.EIO, errno.EBADF):
                    return True
                return True
            if not chunk:
                return True
            self.last_activity = time.time()
            start_off, end_off = self.scrollback.append(chunk)
            self._notify_subscribers(chunk, start_off, end_off, False)

    def _notify_subscribers(self, chunk: bytes, start_off: int, end_off: int, is_eof: bool) -> None:
        with self._sub_lock:
            callbacks = list(self._subscribers.values())
        for cb in callbacks:
            try:
                cb(chunk, start_off, end_off, is_eof)
            except Exception:  # noqa: BLE001
                # A faulty subscriber callback must never crash the PTY reader thread.
                continue

    def subscribe(
        self,
        callback: SubscriberCallback,
        *,
        since_offset: Optional[int] = None,
    ) -> Tuple[str, ScrollbackSlice]:
        """Atomically capture scrollback catch-up and register a live output callback."""
        sub_id = uuid.uuid4().hex
        with self._sub_lock:
            catch_up = self.scrollback.slice_since(since_offset)
            self._subscribers[sub_id] = callback
        return sub_id, catch_up

    def unsubscribe(self, sub_id: str) -> None:
        with self._sub_lock:
            self._subscribers.pop(sub_id, None)

    def read_nonblocking(self, since_offset: Optional[int] = None) -> ScrollbackSlice:
        """Non-blocking read of buffered terminal output since `since_offset`."""
        return self.scrollback.slice_since(since_offset)

    def reconnect_snapshot(self, since_offset: Optional[int] = None) -> Dict[str, Any]:
        """Return reconnect state + scrollback slice (`<= 256 KiB`) after sleep/tunnel drop."""
        sl = self.scrollback.slice_since(since_offset)
        return {
            "session_id": self.session_id,
            "label": self.label,
            "cwd": self.cwd,
            "cols": self.cols,
            "rows": self.rows,
            "pid": self.pid,
            "alive": self.alive,
            "exit_code": self.exit_code,
            "data": sl.data,
            "start_offset": sl.start_offset,
            "end_offset": sl.end_offset,
            "truncated": sl.truncated,
            "last_activity": self.last_activity,
        }

    def write(self, data: Union[bytes, str], timeout_s: float = 2.0) -> int:
        """Write user input bytes to the non-blocking PTY master cleanly."""
        payload = data.encode("utf-8") if isinstance(data, str) else bytes(data)
        if not payload:
            return 0
        deadline = time.monotonic() + max(0.05, float(timeout_s))
        written = 0
        while written < len(payload):
            with self._fd_lock:
                fd = self._master_fd
                if fd is None or self._closed:
                    raise PtyClosedError(f"PTY session {self.session_id} is closed.")
                try:
                    n = os.write(fd, payload[written:])
                    written += n
                    self.last_activity = time.time()
                    continue
                except BlockingIOError:
                    pass
                except OSError as exc:
                    if exc.errno not in (errno.EAGAIN, errno.EWOULDBLOCK):
                        raise PtyClosedError(f"PTY write failed: {exc}") from exc
            if time.monotonic() >= deadline:
                break
            sel = selectors.DefaultSelector()
            try:
                with self._fd_lock:
                    fd = self._master_fd
                    if fd is None or self._closed:
                        raise PtyClosedError(f"PTY session {self.session_id} is closed.")
                    sel.register(fd, selectors.EVENT_WRITE)
                sel.select(timeout=min(0.05, max(0.005, deadline - time.monotonic())))
            finally:
                sel.close()
        return written

    def resize(self, cols: int, rows: int, xpixel: int = 0, ypixel: int = 0) -> Tuple[int, int]:
        """Resize the PTY via `TIOCSWINSZ` and signal `SIGWINCH` to the shell process group."""
        new_cols, new_rows = _clamp_winsize(cols, rows)
        with self._fd_lock:
            fd = self._master_fd
            if fd is None or self._closed:
                raise PtyClosedError(f"PTY session {self.session_id} is closed.")
            _apply_winsize(fd, new_cols, new_rows, xpixel=xpixel, ypixel=ypixel)
            self.cols, self.rows = new_cols, new_rows
            self.last_activity = time.time()

        if self._proc.poll() is None:
            try:
                os.killpg(self._proc.pid, signal.SIGWINCH)
            except OSError:
                pass
        return self.cols, self.rows

    def wait_eof(self, timeout: float = 2.0) -> bool:
        return self._eof_event.wait(timeout=timeout)

    def close(self, grace_timeout: float = 1.5) -> Optional[int]:
        """Idempotently terminate the workspace shell process group, close master FD, and reap."""
        with self._fd_lock:
            if self._closed and self._master_fd is None:
                return self.exit_code
            self._closed = True
            self._stop_event.set()
            fd = self._master_fd
            self._master_fd = None

        # Signal shell process group cleanly (SIGHUP + SIGTERM -> bounded wait -> SIGKILL)
        if self._proc.poll() is None:
            for sig in (signal.SIGHUP, signal.SIGTERM):
                try:
                    os.killpg(self._proc.pid, sig)
                except OSError:
                    try:
                        self._proc.terminate()
                    except OSError:
                        pass
            deadline = time.monotonic() + max(0.05, float(grace_timeout))
            while self._proc.poll() is None and time.monotonic() < deadline:
                time.sleep(0.02)
            if self._proc.poll() is None:
                try:
                    os.killpg(self._proc.pid, signal.SIGKILL)
                except OSError:
                    try:
                        self._proc.kill()
                    except OSError:
                        pass

        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass

        try:
            self._exit_code = self._proc.wait(timeout=1.0)
        except subprocess.TimeoutExpired:
            pass

        if self._reader_thread.is_alive() and threading.current_thread() is not self._reader_thread:
            self._reader_thread.join(timeout=1.0)

        with self._sub_lock:
            self._subscribers.clear()

        return self._exit_code

    def to_dict(self) -> Dict[str, Any]:
        return {
            "session_id": self.session_id,
            "label": self.label,
            "cwd": self.cwd,
            "cols": self.cols,
            "rows": self.rows,
            "pid": self.pid,
            "alive": self.alive,
            "exit_code": self.exit_code,
            "created_at": self.created_at,
            "last_activity": self.last_activity,
            "buffered_bytes": self.scrollback.buffered_bytes,
            "end_offset": self.scrollback.total_written,
        }


class PtyHost:
    """Manager for independent workspace shell PTY sessions (`OQ-4`, zero agent CLI takeover)."""

    def __init__(
        self,
        default_cwd: Optional[Union[str, Path]] = None,
        *,
        max_sessions: int = 32,
        scrollback_bytes: int = DEFAULT_SCROLLBACK_BYTES,
    ) -> None:
        self.default_cwd = str(Path(default_cwd).expanduser().resolve()) if default_cwd else os.getcwd()
        self.max_sessions = max(1, int(max_sessions))
        self.scrollback_bytes = max(4096, int(scrollback_bytes))
        self._sessions: Dict[str, PtySession] = {}
        self._lock = threading.Lock()

    def open_session(
        self,
        *,
        cwd: Optional[Union[str, Path]] = None,
        cols: int = DEFAULT_COLS,
        rows: int = DEFAULT_ROWS,
        shell: Optional[Union[str, List[str], Tuple[str, ...]]] = None,
        env: Optional[Dict[str, str]] = None,
        session_id: Optional[str] = None,
        label: str = "",
        agent_takeover: bool = False,
        initial_command: Optional[str] = None,
    ) -> PtySession:
        """Open a fresh independent workspace shell PTY (`OQ-4`: rejects agent CLI takeover)."""
        if agent_takeover:
            raise PtyError("Agent CLI takeover is disabled in Orch v2 (OQ-4); PtyHost hosts independent workspace shells only.")

        sid = (session_id or "").strip() or f"pty-{uuid.uuid4().hex[:12]}"
        target_cwd = str(Path(cwd).expanduser().resolve()) if cwd else self.default_cwd

        with self._lock:
            existing = self._sessions.get(sid)
            if existing is not None:
                if existing.alive:
                    return existing
                self._sessions.pop(sid, None)
                existing.close(grace_timeout=0.2)

            # Reap exited sessions if we are at capacity before enforcing max_sessions.
            if len(self._sessions) >= self.max_sessions:
                dead_ids = [k for k, s in self._sessions.items() if not s.alive]
                for did in dead_ids:
                    dead = self._sessions.pop(did, None)
                    if dead is not None:
                        dead.close(grace_timeout=0.1)

            if len(self._sessions) >= self.max_sessions:
                raise PtyLimitError(
                    f"Maximum workspace PTY sessions ({self.max_sessions}) reached; close an unused terminal tab first."
                )

            session = PtySession(
                session_id=sid,
                cwd=target_cwd,
                cols=cols,
                rows=rows,
                shell=shell,
                env=env,
                scrollback_bytes=self.scrollback_bytes,
                label=label,
            )
            self._sessions[sid] = session
        init_cmd = (initial_command or "").strip()
        if init_cmd:
            try:
                session.write((init_cmd + "\n").encode("utf-8"))
            except Exception:
                pass
        return session

    def get_session(self, session_id: str) -> PtySession:
        with self._lock:
            session = self._sessions.get(session_id)
        if session is None:
            raise PtyNotFoundError(f"Unknown PTY session {session_id!r}.")
        return session

    def list_sessions(self) -> List[Dict[str, Any]]:
        with self._lock:
            sessions = list(self._sessions.values())
        return [s.to_dict() for s in sessions]

    def write(self, session_id: str, data: Union[bytes, str]) -> int:
        return self.get_session(session_id).write(data)

    def resize(self, session_id: str, cols: int, rows: int, xpixel: int = 0, ypixel: int = 0) -> Tuple[int, int]:
        return self.get_session(session_id).resize(cols=cols, rows=rows, xpixel=xpixel, ypixel=ypixel)

    def reconnect(self, session_id: str, since_offset: Optional[int] = None) -> Dict[str, Any]:
        return self.get_session(session_id).reconnect_snapshot(since_offset=since_offset)

    def close_session(self, session_id: str, grace_timeout: float = 1.5) -> Optional[int]:
        with self._lock:
            session = self._sessions.pop(session_id, None)
        if session is None:
            return None
        return session.close(grace_timeout=grace_timeout)

    def close_all(self, grace_timeout: float = 1.5) -> None:
        with self._lock:
            sessions = list(self._sessions.values())
            self._sessions.clear()
        for s in sessions:
            try:
                s.close(grace_timeout=grace_timeout)
            except Exception:  # noqa: BLE001
                continue
