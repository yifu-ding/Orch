"""Regression tests for automatic FIFO cleanup on CLI process exit/stop."""
from __future__ import annotations

import os
import stat
import subprocess
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

from orch.runtime.adapters.agy import AgyAdapter
from orch.runtime.adapters.base import AdapterError
from orch.runtime.adapters.claude import ClaudeAdapter
from orch.runtime.contracts import AgentSpec, Choice, ProcRef


class _Clock:
    def now(self) -> float:
        return 1000.0


def _make_fifo(path: Path) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    os.mkfifo(path)
    return str(path)


def test_claude_adapter_unlinks_fifo_on_stop_and_died_but_not_detach(tmp_path: Path) -> None:
    cli_dir = tmp_path / "cli" / "auditor"
    fifo1 = _make_fifo(cli_dir / "in-0001.fifo")
    fifo2 = _make_fifo(cli_dir / "in-0002.fifo")
    regular = cli_dir / "out-0001.jsonl"
    regular.write_text("", encoding="utf-8")

    adapter = ClaudeAdapter(_Clock())
    adapter._dir = str(cli_dir)
    adapter._fifo = fifo1
    adapter._out = str(regular)
    adapter._pid = 999999

    # detach must never unlink the FIFO because the process keeps running across controller restarts.
    adapter.detach()
    assert os.path.exists(fifo1)

    # stop on a dead/killed process unlinks its FIFO only.
    adapter._joined = True
    with patch.object(adapter, "_alive", return_value=False):
        adapter.stop()
    assert not os.path.exists(fifo1)
    assert os.path.exists(fifo2)
    assert regular.exists()

    # _died() unlinks its FIFO.
    adapter._fifo = fifo2
    adapter._died()
    assert not os.path.exists(fifo2)
    assert regular.exists()

    # _cleanup_stale_fifos removes leftover FIFOs while preserving keep and non-FIFO files.
    stale = _make_fifo(cli_dir / "in-0003.fifo")
    keep = _make_fifo(cli_dir / "in-0004.fifo")
    adapter._cleanup_stale_fifos(keep=keep)
    assert not os.path.exists(stale)
    assert os.path.exists(keep)
    assert regular.exists()
    os.unlink(keep)


def test_claude_adapter_unlinks_fifo_when_popen_fails(tmp_path: Path) -> None:
    run_dir = tmp_path / "run"
    adapter = ClaudeAdapter(_Clock())
    spec = AgentSpec(
        agent="auditor",
        role="auditor",
        choice=Choice(backend="claude", model="fake-model", options={"executable": "/nonexistent-orch-bin"}),
        cwd=str(tmp_path),
        run_dir=str(run_dir),
    )
    with pytest.raises(AdapterError):
        adapter.start(spec, None)
    cli_dir = run_dir / "cli" / "auditor"
    fifos = [p for p in cli_dir.rglob("*") if stat.S_ISFIFO(os.lstat(p).st_mode)]
    assert fifos == []


def test_agy_adapter_unlinks_fifo_on_stop_exit_and_dead_reconnect_but_not_detach(tmp_path: Path) -> None:
    cli_dir = tmp_path / "cli" / "worker"
    fifo = _make_fifo(cli_dir / "in.fifo")
    out_file = cli_dir / "out-deadbeef.jsonl"
    out_file.write_text("", encoding="utf-8")

    adapter = AgyAdapter(_Clock())
    adapter.fifo_path = fifo
    adapter.out_path = str(out_file)
    adapter.err_path = str(cli_dir / "out-deadbeef.err")
    adapter.pid = 999999

    # detach preserves the FIFO for live reconnect.
    adapter.detach()
    assert os.path.exists(fifo)

    # stop unlinks when no live pid owns the directory.
    adapter.stop()
    assert not os.path.exists(fifo)

    # _exit_events unlinks dead FIFO.
    fifo = _make_fifo(cli_dir / "in.fifo")
    adapter.fifo_path = fifo
    list(adapter._exit_events())
    assert not os.path.exists(fifo)

    # dead reconnect unlinks stale FIFO.
    fifo = _make_fifo(cli_dir / "in.fifo")
    proc = ProcRef(pid=999999, started=1.0, endpoint=fifo, output_file=str(out_file), stream="out-deadbeef", read_pos="0")
    assert adapter.reconnect(proc) is False
    assert not os.path.exists(fifo)

    # live pid guard: if a live pid owns the directory, _unlink_fifo must NOT delete the FIFO.
    fifo = _make_fifo(cli_dir / "in.fifo")
    adapter.fifo_path = fifo
    (cli_dir / "pid").write_text(f"{os.getpid()}\n", encoding="utf-8")
    with patch("orch.runtime.adapters.agy._alive", return_value=True):
        adapter._unlink_fifo()
    assert os.path.exists(fifo)
    os.unlink(fifo)


def test_agy_adapter_unlinks_fifo_when_popen_fails(tmp_path: Path) -> None:
    run_dir = tmp_path / "run"
    adapter = AgyAdapter(_Clock())
    spec = AgentSpec(
        agent="worker",
        role="worker",
        choice=Choice(backend="agy", model="fake-model", options={"executable": "/nonexistent-agy-bin"}),
        cwd=str(tmp_path),
        run_dir=str(run_dir),
    )
    with pytest.raises(AdapterError):
        adapter.start(spec, None)
    cli_dir = run_dir / "cli" / "worker"
    fifos = [p for p in cli_dir.rglob("*") if stat.S_ISFIFO(os.lstat(p).st_mode)]
    assert fifos == []


def test_agy_adapter_write_times_out_instead_of_deadlocking_on_full_fifo(tmp_path: Path) -> None:
    fifo = _make_fifo(tmp_path / "in.fifo")
    fd = os.open(fifo, os.O_RDWR | os.O_NONBLOCK)
    try:
        # Fill the kernel pipe buffer completely so the next write would block forever without O_NONBLOCK.
        chunk = b"x" * 4096
        while True:
            try:
                os.write(fd, chunk)
            except BlockingIOError:
                break

        adapter = AgyAdapter(_Clock())
        adapter.joined = True
        adapter.fifo_in = fd
        adapter.write_timeout = 0.2
        with patch.object(adapter, "_alive_now", return_value=True):
            with pytest.raises(AdapterError, match="does not read its input"):
                adapter._write("hello")
    finally:
        os.close(fd)
        os.unlink(fifo)

