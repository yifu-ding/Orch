"""Task 9 verification suite: Orch MCP server, stdio proxy, 6-harness adapters, model_picker & CLI terminal wait."""
from __future__ import annotations

import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
from pathlib import Path
from typing import Any, Dict, List, Tuple
from unittest.mock import patch

import yaml

from orch import cli, config
from orch.runtime import contracts as C, models, recovery, terminal
from orch.runtime.adapters.agy import AgyAdapter
from orch.runtime.adapters.agy_insert import insert_steps as agy_insert_steps
from orch.runtime.adapters.base import describe_delivery_target
from orch.runtime.adapters.claude import COMPACT_ID, ClaudeAdapter, QoderAdapter, QwenAdapter, to_uuid
from orch.runtime.adapters.codex import CodexAdapter
from orch.runtime.adapters.mock import FakeClock, MockAdapter, MockCLI, Reply
from orch.runtime.adapters.opencode import OpenCodeAdapter
from orch.runtime.adapters.steer_hook import claim_pending_steers
from orch.runtime.mcp_server import McpCallContext, OrchMcpHost, validate_tool_call
from orch.runtime.store import Store, append_reply


_DIRECT_HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _http_mcp_post(url: str, token: str, payload: Any) -> Tuple[int, Any]:
    data = json.dumps(payload).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with _DIRECT_HTTP.open(req, timeout=5) as resp:
            raw = resp.read()
            return resp.status, (json.loads(raw.decode("utf-8")) if raw.strip() else None)
    except urllib.error.HTTPError as exc:
        raw = exc.read()
        return exc.code, (json.loads(raw.decode("utf-8")) if raw.strip() else None)


class TestOrchMcpHostAndStdioProxy(unittest.TestCase):
    def setUp(self) -> None:
        self.calls: List[Tuple[McpCallContext, str, Dict[str, Any]]] = []

        def handler(ctx: McpCallContext, name: str, args: Dict[str, Any]) -> Dict[str, Any]:
            self.calls.append((ctx, name, dict(args)))
            return {"ok": True, "tool": name, "agent": ctx.agent, "role": ctx.role.value, "args": args}

        self.host = OrchMcpHost(handler)
        self.url = self.host.start()
        self.addCleanup(self.host.stop)

    def test_http_auth_revocation_and_context_updates(self) -> None:
        code, _ = _http_mcp_post(self.url, "", {"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
        self.assertEqual(code, 401)
        code, _ = _http_mcp_post(self.url, "bad-token", {"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
        self.assertEqual(code, 401)

        mgr_tok = self.host.issue_token("manager", C.Role.MANAGER, session_id="s-mgr")
        wrk_tok = self.host.issue_token("worker-1", C.Role.WORKER, session_id="s-w1")

        # Notifications return 202 with empty body.
        n_code, n_body = _http_mcp_post(self.url, mgr_tok, {"jsonrpc": "2.0", "method": "notifications/initialized"})
        self.assertEqual((n_code, n_body), (202, None))

        # GET /mcp returns 405 Method Not Allowed per Streamable HTTP spec.
        get_req = urllib.request.Request(self.url, method="GET")
        with self.assertRaises(urllib.error.HTTPError) as ctx_err:
            _DIRECT_HTTP.open(get_req, timeout=5)
        self.assertEqual(ctx_err.exception.code, 405)

        self.host.update_agent_context("worker-1", session_id="s-w1-new", turn_id="t-42")
        code, resp = _http_mcp_post(
            self.url,
            wrk_tok,
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "ask", "arguments": {"question": "Proceed?"}}},
        )
        self.assertEqual(code, 200)
        self.assertFalse(resp["result"]["isError"])
        self.assertEqual((self.calls[-1][0].session_id, self.calls[-1][0].turn_id), ("s-w1-new", "t-42"))

        # Revoking worker-1 invalidates wrk_tok immediately while keeping mgr_tok alive.
        self.host.revoke_agent("worker-1")
        code_revoked, _ = _http_mcp_post(self.url, wrk_tok, {"jsonrpc": "2.0", "id": 3, "method": "tools/list"})
        self.assertEqual(code_revoked, 401)
        code_mgr, _ = _http_mcp_post(self.url, mgr_tok, {"jsonrpc": "2.0", "id": 4, "method": "tools/list"})
        self.assertEqual(code_mgr, 200)

    def test_role_scoped_tool_visibility_and_role_blind_ask_schema(self) -> None:
        mgr_tok = self.host.issue_token("manager", C.Role.MANAGER)
        wrk_tok = self.host.issue_token("worker-1", C.Role.WORKER)
        crt_tok = self.host.issue_token("critic-1", C.Role.CRITIC)

        _, mgr_list = _http_mcp_post(self.url, mgr_tok, {"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
        mgr_names = [t["name"] for t in mgr_list["result"]["tools"]]
        self.assertEqual(mgr_names, ["send_message", "ask", "upsert_assignment", "propose_rubric"])

        for tok in (wrk_tok, crt_tok):
            _, sub_list = _http_mcp_post(self.url, tok, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
            tools = sub_list["result"]["tools"]
            self.assertEqual([t["name"] for t in tools], ["ask"])
            desc = tools[0]["description"].lower()
            for forbidden in ("manager", "critic", "worker", "user"):
                self.assertNotIn(forbidden, desc)

            # Calling any Manager-only tool as Worker or Critic returns an actionable error and never invokes handler.
            before = len(self.calls)
            for forbidden_tool, sample_args in (
                ("send_message", {"to": "worker-2", "body": "hi"}),
                ("upsert_assignment", {"title": "Unauthorized"}),
                ("propose_rubric", {"assignment_id": "a1", "markdown": "- check"}),
            ):
                _, err_resp = _http_mcp_post(
                    self.url,
                    tok,
                    {"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": forbidden_tool, "arguments": sample_args}},
                )
                self.assertTrue(err_resp["result"]["isError"])
                self.assertIn("not available", err_resp["result"]["content"][0]["text"])
            self.assertEqual(len(self.calls), before)

    def test_schema_validation_for_all_four_tools(self) -> None:
        # 1. send_message: no assignment_id, critic_instructions coupled with review=true.
        with self.assertRaisesRegex(ValueError, "assignment_id"):
            validate_tool_call(C.Role.MANAGER, "send_message", {"to": "worker-1", "body": "x", "assignment_id": "a1"})
        with self.assertRaisesRegex(ValueError, "critic_instructions"):
            validate_tool_call(C.Role.MANAGER, "send_message", {"to": "worker-1", "body": "x", "review": True})
        with self.assertRaisesRegex(ValueError, "review=true"):
            validate_tool_call(
                C.Role.MANAGER,
                "send_message",
                {"to": "worker-1", "body": "x", "review": False, "critic_instructions": "verify"},
            )
        valid_send = validate_tool_call(
            C.Role.MANAGER,
            "send_message",
            {
                "to": " worker-1 ",
                "body": "Implement feature",
                "skills": ["skill-a", "skill-b", "skill-a"],
                "review": True,
                "critic_instructions": "Run unit tests and check edge cases.",
            },
        )
        self.assertEqual(valid_send["to"], "worker-1")
        self.assertEqual(valid_send["skills"], ["skill-a", "skill-b"])
        self.assertTrue(valid_send["review"])

        # 2. ask: 2..6 options, optional (Recommended) suffix, or omitted options.
        self.assertEqual(validate_tool_call(C.Role.WORKER, "ask", {"question": " Which port? "}), {"question": "Which port?"})
        valid_ask = validate_tool_call(
            C.Role.CRITIC,
            "ask",
            {"question": "Pick DB", "options": ["SQLite (Recommended)", "Postgres"]},
        )
        self.assertEqual(valid_ask["options"], ["SQLite (Recommended)", "Postgres"])
        for bad_opts in (["Only one"], ["1", "2", "3", "4", "5", "6", "7"], ["A", "a"], ["A (Recommended)", "B (Recommended)"]):
            with self.assertRaises(ValueError):
                validate_tool_call(C.Role.WORKER, "ask", {"question": "Q?", "options": bad_opts})

        # 3. upsert_assignment: rejects review/pipeline/critic_instructions, normalizes kind & status aliases.
        for bad_field in ("review", "pipeline", "critic_instructions"):
            with self.assertRaisesRegex(ValueError, "send_message"):
                validate_tool_call(C.Role.MANAGER, "upsert_assignment", {"title": "T", bad_field: True})
        with self.assertRaisesRegex(ValueError, "title"):
            validate_tool_call(C.Role.MANAGER, "upsert_assignment", {"status": "active"})
        norm_asg = validate_tool_call(
            C.Role.MANAGER,
            "upsert_assignment",
            {"id": "a1", "kind": "stage", "status": "active", "assignees": ["worker-1"], "flow_after": []},
        )
        self.assertEqual(norm_asg, {"id": "a1", "kind": "parallel", "status": "current", "assignees": ["worker-1"], "flow_after": []})

        # 4. propose_rubric: empty markdown="" explicitly valid for 0-criterion rubrics.
        zero_rubric = validate_tool_call(
            C.Role.MANAGER, "propose_rubric", {"assignment_id": "a1", "markdown": "", "reason": "Simple fix", "base_version": 0}
        )
        self.assertEqual(zero_rubric, {"assignment_id": "a1", "markdown": "", "reason": "Simple fix", "base_version": 0})

    def test_fixer_and_advisor_mcp_send_message_manager_only(self) -> None:
        fxr_tok = self.host.issue_token("fixer-1", C.Role.FIXER)
        adv_tok = self.host.issue_token("advisor-1", C.Role.ADVISOR)

        for role, tok in ((C.Role.FIXER, fxr_tok), (C.Role.ADVISOR, adv_tok)):
            _, lst = _http_mcp_post(self.url, tok, {"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
            tools = lst["result"]["tools"]
            self.assertEqual([t["name"] for t in tools], ["send_message"])
            self.assertEqual(tools[0]["inputSchema"]["properties"]["to"]["enum"], ["manager"])

            # Valid calls: explicit to="manager" or omitted to.
            self.assertEqual(
                validate_tool_call(role, "send_message", {"to": "manager", "body": "Stale job"}),
                {"to": "manager", "body": "Stale job"},
            )
            self.assertEqual(
                validate_tool_call(role, "send_message", {"body": "Check status"}),
                {"to": "manager", "body": "Check status"},
            )

            # Reject any non-manager recipient or extra fields.
            for bad_to in ("worker-1", "critic-1", "user", "fixer-1", "advisor-1", ""):
                with self.assertRaisesRegex(ValueError, "manager"):
                    validate_tool_call(role, "send_message", {"to": bad_to, "body": "hi"})
            for bad_args in (
                {"to": "manager", "body": "hi", "review": True},
                {"to": "manager", "body": "hi", "skills": ["s1"]},
                {"to": "manager", "body": "hi", "critic_instructions": "verify"},
            ):
                with self.assertRaises(ValueError):
                    validate_tool_call(role, "send_message", bad_args)

            # JSON-RPC tools/call succeeds for manager and blocks non-manager & other tools.
            before = len(self.calls)
            _, ok_resp = _http_mcp_post(
                self.url,
                tok,
                {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "send_message", "arguments": {"to": "manager", "body": "ping"}}},
            )
            self.assertFalse(ok_resp["result"]["isError"])
            self.assertEqual(len(self.calls), before + 1)
            self.assertEqual(self.calls[-1][2], {"to": "manager", "body": "ping"})

            for bad_tool, bad_args in (
                ("send_message", {"to": "worker-1", "body": "nope"}),
                ("ask", {"question": "Blocked?"}),
                ("upsert_assignment", {"title": "No"}),
                ("propose_rubric", {"assignment_id": "a1", "markdown": "- x"}),
            ):
                _, err_resp = _http_mcp_post(
                    self.url,
                    tok,
                    {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": bad_tool, "arguments": bad_args}},
                )
                self.assertTrue(err_resp["result"]["isError"])
            self.assertEqual(len(self.calls), before + 1)

    def test_stdio_proxy_subprocess_roundtrip_line_and_lsp_framing_with_poisoned_proxy(self) -> None:
        tok = self.host.issue_token("manager", C.Role.MANAGER, session_id="s1")
        cfg = self.host.client_config_for("claude", tok, "/tmp/run", "manager")
        self.assertEqual(cfg["command"], os.path.abspath(sys.executable))

        env = {
            **os.environ,
            **cfg["env"],
            "HTTP_PROXY": "http://127.0.0.1:9",
            "HTTPS_PROXY": "http://127.0.0.1:9",
            "http_proxy": "http://127.0.0.1:9",
        }
        proc = subprocess.Popen(
            [cfg["command"], *cfg["args"]],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )
        self.addCleanup(lambda: (proc.kill(), proc.wait()) if proc.poll() is None else None)
        assert proc.stdin and proc.stdout

        # 1) Newline-delimited JSON initialize + notification + tools/list
        init_req = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}})
        notif = json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"})
        list_req = json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        proc.stdin.write((init_req + "\n" + notif + "\n" + list_req + "\n").encode("utf-8"))
        proc.stdin.flush()

        r1 = json.loads(proc.stdout.readline().decode("utf-8"))
        r2 = json.loads(proc.stdout.readline().decode("utf-8"))
        self.assertEqual(r1["id"], 1)
        self.assertEqual(r1["result"]["serverInfo"]["name"], "orch")
        self.assertEqual(r2["id"], 2)
        self.assertEqual(len(r2["result"]["tools"]), 4)

        # 2) Content-Length LSP framing tools/call
        call_bytes = json.dumps({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {"name": "ask", "arguments": {"question": "Approve rollout?"}},
        }).encode("utf-8")
        proc.stdin.write(f"Content-Length: {len(call_bytes)}\r\n\r\n".encode("ascii") + call_bytes)
        proc.stdin.flush()

        hdr = proc.stdout.readline().decode("ascii")
        self.assertTrue(hdr.lower().startswith("content-length:"))
        length = int(hdr.split(":", 1)[1].strip())
        blank = proc.stdout.readline()
        self.assertIn(blank, (b"\r\n", b"\n"))
        body = proc.stdout.read(length)
        r3 = json.loads(body.decode("utf-8"))
        self.assertEqual(r3["id"], 3)
        self.assertFalse(r3["result"]["isError"])

        proc.stdin.close()
        self.assertEqual(proc.wait(timeout=5), 0)
        proc.stdout.close()
        if proc.stderr:
            proc.stderr.close()


class TestSixHarnessMcpMountingAndIsolation(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.fake_home = self.root / "home"
        self.workspace = self.root / "workspace"
        self.run_dir = self.root / "run"
        self.fake_home.mkdir()
        self.workspace.mkdir()
        self.run_dir.mkdir()
        self.host = OrchMcpHost(lambda ctx, n, a: {"ok": True})
        self.url = self.host.start()
        self.addCleanup(self.host.stop)
        self.clock = FakeClock()

    def _snapshot_tree(self, folder: Path) -> List[str]:
        return sorted(str(p.relative_to(folder)) for p in folder.rglob("*"))

    def _spec(self, backend: str, agent: str = "worker-1", role: C.Role = C.Role.WORKER, **extra_opts: Any) -> C.AgentSpec:
        tok = self.host.issue_token(agent, role, session_id="sid-1")
        mcp_cfg = self.host.client_config_for(backend, tok, str(self.run_dir), agent)
        choice = C.Choice(
            backend=backend,
            model="test-model",
            options={"orch_mcp": mcp_cfg, **extra_opts},
            env={"HOME": str(self.fake_home)},
        )
        return C.AgentSpec(
            agent=agent,
            role=role,
            choice=choice,
            cwd=str(self.workspace),
            system_prompt="Follow instructions.",
            run_dir=str(self.run_dir),
            mcp=mcp_cfg,
        )

    def test_all_six_harnesses_mount_per_process_mcp_without_mutating_home_or_workspace(self) -> None:
        abs_py = os.path.abspath(sys.executable)

        # 1. Claude
        c_spec = self._spec("claude", "mgr", C.Role.MANAGER)
        c_ad = ClaudeAdapter(self.clock)
        c_args = c_ad._args(c_spec, "sid-1", False, False)
        mcp_flags = [a for a in c_args if a.startswith("--mcp-config=")]
        self.assertEqual(len(mcp_flags), 1)
        c_mcp_path = Path(mcp_flags[0].split("=", 1)[1])
        self.assertTrue(str(c_mcp_path).startswith(str(self.run_dir)))
        c_mcp_json = json.loads(c_mcp_path.read_text())
        self.assertEqual(c_mcp_json["mcpServers"]["orch"]["command"], abs_py)
        self.assertIn("mcp__orch__*", c_args[c_args.index("--allowedTools") + 1])
        self.assertIn("AskUserQuestion", c_args[c_args.index("--disallowedTools") + 1])

        # 2. Qoder
        qd_spec = self._spec("qoder", "w-qoder")
        qd_ad = QoderAdapter(self.clock)
        qd_args = qd_ad._args(qd_spec, "sid-1", False, False)
        qd_mcp_path = Path([a for a in qd_args if a.startswith("--mcp-config=")][0].split("=", 1)[1])
        self.assertEqual(json.loads(qd_mcp_path.read_text())["mcpServers"]["orch"]["command"], abs_py)
        self.assertIn("mcp__orch__*", qd_args)
        self.assertIn("AskUserQuestion", qd_args)
        self.assertIn("--settings", qd_args)
        qd_settings = json.loads(Path(qd_args[qd_args.index("--settings") + 1]).read_text())
        self.assertIn("PostToolUse", qd_settings["hooks"])
        self.assertIn("PostToolUseFailure", qd_settings["hooks"])

        # 3. Qwen
        qw_spec = self._spec("qwen", "w-qwen")
        qw_ad = QwenAdapter(self.clock)
        qw_args = qw_ad._args(qw_spec, "sid-1", False, False)
        qw_env = qw_ad._env(qw_spec)
        qw_mcp_path = Path([a for a in qw_args if a.startswith("--mcp-config=")][0].split("=", 1)[1])
        qw_mcp_entry = json.loads(qw_mcp_path.read_text())["mcpServers"]["orch"]
        self.assertEqual((qw_mcp_entry["command"], qw_mcp_entry["trust"]), (abs_py, True))
        self.assertIn("ask_user_question", qw_args)
        qw_sys_settings = json.loads(Path(qw_env["QWEN_CODE_SYSTEM_SETTINGS_PATH"]).read_text())
        self.assertFalse(qw_sys_settings["memory"]["enableManagedAutoMemory"])
        self.assertIn("PostToolUse", qw_sys_settings["hooks"])

        # 4. Codex
        cx_spec = self._spec("codex", "w-codex")
        cx_c_args, cx_digest = CodexAdapter._mcp_toml_args(cx_spec)
        self.assertTrue(cx_digest)
        joined_cx = " ".join(cx_c_args)
        self.assertIn(f"mcp_servers.orch.command={json.dumps(abs_py)}", joined_cx)
        self.assertIn("orch.runtime.mcp_server", joined_cx)
        term_cx = CodexAdapter(self.clock).terminal_command(cx_spec, C.SessionRef("sid-1"))
        self.assertIn(f"mcp_servers.orch.command={json.dumps(abs_py)}", " ".join(term_cx))

        # 5. OpenCode
        oc_spec = self._spec("opencode", "w-oc")
        oc_cfg_str, _ = OpenCodeAdapter(self.clock)._server_config(oc_spec)
        oc_cfg = json.loads(oc_cfg_str)
        self.assertEqual(oc_cfg["mcp"]["orch"]["type"], "local")
        self.assertEqual(oc_cfg["mcp"]["orch"]["command"][0], abs_py)
        self.assertTrue(oc_cfg["mcp"]["orch"]["enabled"])

        # 6. AGY
        ag_exe = self.root / "fake-agy.sh"
        ag_exe.write_text("#!/bin/sh\ncat >/dev/null\n", encoding="utf-8")
        ag_exe.chmod(0o755)
        ag_spec = self._spec("agy", "w-agy", executable=str(ag_exe))
        ag_ad = AgyAdapter(self.clock)
        ag_ad.start(ag_spec, None)
        self.addCleanup(ag_ad.stop)
        assert ag_ad.hook_root is not None
        plugin_dir = ag_ad.hook_root / ".agents" / "plugins" / "orch"
        self.assertTrue((plugin_dir / "plugin.json").is_file())
        ag_mcp = json.loads((plugin_dir / "mcp_config.json").read_text())
        self.assertEqual(ag_mcp["mcpServers"]["orch"]["command"], abs_py)

        # Verify ZERO mutation of $HOME or <workspace>!
        self.assertEqual(self._snapshot_tree(self.fake_home), [])
        self.assertEqual(self._snapshot_tree(self.workspace), [])


class TestSteerHooksCompactContextCancelAndReload(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.run_dir = self.root / "run"
        self.workspace = self.root / "ws"
        self.run_dir.mkdir()
        self.workspace.mkdir()
        self.clock = FakeClock()

    def _wait_for_input(self, log: Path, marker: str) -> None:
        """Wait for the fake CLI process to flush a complete matching line."""
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            if log.exists():
                data = log.read_text(encoding="utf-8")
                if data.endswith("\n") and marker in data:
                    return
            time.sleep(0.01)
        self.fail(f"Missing {marker!r} in {log.name}")

    def _make_hold_open_cli(self, name: str = "fake-cli.py") -> Path:
        """Create a minimal stream-json CLI script that echoes stdin lines to a log and stays open."""
        script = self.root / name
        script.write_text(
            "#!/usr/bin/env python3\n"
            "import os, sys\n"
            "log = os.environ.get('FAKE_CLI_GOT', '')\n"
            "for line in sys.stdin:\n"
            "    if log:\n"
            "        with open(log, 'a', encoding='utf-8') as f:\n"
            "            f.write(line)\n",
            encoding="utf-8",
        )
        script.chmod(0o755)
        return script

    def test_qoder_and_qwen_mid_turn_steer_claim_subagent_guard_and_turn_end_fallback(self) -> None:
        exe = self._make_hold_open_cli()
        for idx, (cls, backend) in enumerate(((QoderAdapter, "qoder"), (QwenAdapter, "qwen")), start=1):
            with self.subTest(backend=backend):
                got_log = self.root / f"got-{backend}.jsonl"
                ad = cls(self.clock)
                spec = C.AgentSpec(
                    agent=f"w-{backend}",
                    role=C.Role.WORKER,
                    choice=C.Choice(
                        backend=backend,
                        model="glm-5.3-flash",
                        options={"executable": str(exe), "context_window": 100_000},
                        env={"FAKE_CLI_GOT": str(got_log)},
                    ),
                    cwd=str(self.workspace),
                    run_dir=str(self.run_dir),
                )
                proc = ad.start(spec, None)
                self.addCleanup(ad.stop)
                self.assertTrue(ad.caps.inserts_while_writing)

                # Simulate an active turn on stdout.
                sid = json.loads((Path(proc.output_file).parent / "pid.json").read_text())["session"]
                with open(proc.output_file, "a", encoding="utf-8") as out:
                    out.write(json.dumps({"type": "system", "subtype": "init", "session_id": sid, "model": "glm-5.3-flash"}) + "\n")
                    if backend == "qoder":
                        out.write(json.dumps({"type": "assistant", "message": {"model": "gfmodel", "content": [{"type": "text", "text": "Working..."}]}}) + "\n")
                evs = list(ad.events())
                self.assertTrue(any(isinstance(e, C.TurnStarted) for e in evs))

                # Queue a mid-turn Steer message.
                m_steer = f"x11111111110{idx}"
                ad.send(m_steer, "Check boundary condition", delivery="steer")
                info = ad.delivery_info(m_steer)
                self.assertEqual(info["delivery_target"], "steer")
                self.assertEqual(info["receipt"], "waiting_tool_step")
                self.assertIn("Waiting for next tool step", info["label"])

                insert_dir = Path(proc.output_file + ".insert")
                # Subagent call must NOT claim main agent's steer.
                sub_res = claim_pending_steers(
                    insert_dir,
                    {"session_id": sid, "hook_event_name": "PostToolUse", "parent_tool_use_id": "sub-1"},
                    backend=backend,
                )
                self.assertEqual(sub_res, {})

                # Main agent PostToolUse claims once with square-bracket header.
                claim_res = claim_pending_steers(
                    insert_dir,
                    {"session_id": sid, "hook_event_name": "PostToolUse", "tool_name": "Bash", "tool_use_id": "tu-1"},
                    backend=backend,
                )
                ctx_text = claim_res["hookSpecificOutput"]["additionalContext"]
                self.assertEqual(ctx_text, f"[Orch message {m_steer}]\nCheck boundary condition")
                # Second hook step finds it already claimed.
                self.assertEqual(
                    claim_pending_steers(insert_dir, {"session_id": sid, "hook_event_name": "PostToolUse"}, backend=backend),
                    {},
                )

                # Polling events emits Received(taken=True) and updates delivery_info.
                claim_evs = list(ad.events())
                self.assertTrue(any(isinstance(e, C.Received) and e.message_id == m_steer and e.taken for e in claim_evs))
                self.assertEqual(ad.delivery_info(m_steer)["receipt"], "claimed_mid_turn")

                # Queue a second Steer that gets NO tool step before the turn finishes -> turn-end FIFO fallback!
                m_late = f"x22222222220{idx}"
                ad.send(m_late, "Run after turn ends", delivery="steer")
                self.assertEqual(ad.delivery_info(m_late)["receipt"], "waiting_tool_step")

                usage_payload = (
                    {"context_usage_ratio": 0.425, "input_tokens": 42500, "output_tokens": 500}
                    if backend == "qoder"
                    else {"input_tokens": 31000, "output_tokens": 1500}
                )
                with open(proc.output_file, "a", encoding="utf-8") as out:
                    out.write(json.dumps({"type": "result", "subtype": "success", "result": "Done turn 1", "usage": usage_payload}) + "\n")

                end_evs = list(ad.events())
                turn_ended = [e for e in end_evs if isinstance(e, C.TurnEnded)][0]
                expected_pct = 42.5 if backend == "qoder" else 32.5
                self.assertAlmostEqual(turn_ended.meta["context_usage_pct"], expected_pct)
                self.assertAlmostEqual(ad.context_usage_pct or 0.0, expected_pct)

                # Late steer must now be claimed as fallback and written to the stdin pipe for the next turn!
                self.assertEqual((insert_dir / f"claim-{m_late}").read_bytes(), b"fallback")
                self._wait_for_input(got_log, "Run after turn ends")
                written = got_log.read_text(encoding="utf-8")
                self.assertIn("Run after turn ends", written)

    def test_qoder_and_qwen_compact_and_mid_turn_head_slot_schedule_compact(self) -> None:
        exe = self._make_hold_open_cli("fake-compact-cli.py")
        for cls, backend, slash in ((ClaudeAdapter, "claude", "/compact"), (QoderAdapter, "qoder", "/compact"), (QwenAdapter, "qwen", "/compress")):
            with self.subTest(backend=backend):
                got_log = self.root / f"compact-{backend}.jsonl"
                ad = cls(self.clock)
                spec = C.AgentSpec(
                    agent=f"c-{backend}",
                    role=C.Role.WORKER,
                    choice=C.Choice(backend=backend, model="test-m", options={"executable": str(exe)}, env={"FAKE_CLI_GOT": str(got_log)}),
                    cwd=str(self.workspace),
                    run_dir=str(self.run_dir),
                )
                proc = ad.start(spec, None)
                self.addCleanup(ad.stop)

                # Start a turn, schedule mid-turn compact AND a send_next message.
                with open(proc.output_file, "a", encoding="utf-8") as out:
                    out.write(json.dumps({"type": "system", "subtype": "init", "session_id": "s1", "model": "test-m"}) + "\n")
                    out.write(json.dumps({"type": "assistant", "message": {"model": "test-m", "content": [{"type": "text", "text": "Busy"}]}}) + "\n")
                list(ad.events())
                self.assertFalse(ad.compact())  # busy: direct compact() refuses without interrupting
                self.assertEqual(ad.schedule_compact(), "scheduled")
                ad.send("x333333333333", "After compact!", delivery="send_next")

                # Finish the running turn: head-slot /compact must be sent BEFORE "After compact!".
                with open(proc.output_file, "a", encoding="utf-8") as out:
                    out.write(json.dumps({"type": "result", "subtype": "success", "result": "Finished busy turn", "context_usage_pct": 55.0}) + "\n")
                list(ad.events())
                self.assertEqual(ad.context_usage_pct, 55.0)
                self._wait_for_input(got_log, slash)
                lines_after_turn = [ln for ln in got_log.read_text(encoding="utf-8").splitlines() if slash in ln or "After compact!" in ln]
                self.assertEqual(len(lines_after_turn), 1)
                self.assertIn(slash, lines_after_turn[0])

                # Now complete compaction: context_usage_pct clears to None AND queued send_next dispatches!
                with open(proc.output_file, "a", encoding="utf-8") as out:
                    out.write(json.dumps({"type": "result", "subtype": "success", "result": ""}) + "\n")
                compact_evs = list(ad.events())
                self.assertTrue(any(isinstance(e, C.SessionChanged) and e.change == C.SessionChange.COMPACTED for e in compact_evs))
                self.assertIsNone(ad.context_usage_pct)
                self._wait_for_input(got_log, "After compact!")
                final_lines = [ln for ln in got_log.read_text(encoding="utf-8").splitlines() if slash in ln or "After compact!" in ln]
                self.assertEqual(len(final_lines), 2)
                self.assertIn("After compact!", final_lines[1])

    def test_claude_question_guard_and_interrupt_turn_sparing_background_job(self) -> None:
        exe = self._make_hold_open_cli("fake-claude-guard.py")
        got_log = self.root / "claude-guard.jsonl"
        ad = ClaudeAdapter(self.clock)
        spec = C.AgentSpec(
            agent="w-claude",
            role=C.Role.WORKER,
            choice=C.Choice(backend="claude", model="sonnet", options={"executable": str(exe)}, env={"FAKE_CLI_GOT": str(got_log)}),
            cwd=str(self.workspace),
            run_dir=str(self.run_dir),
        )
        proc = ad.start(spec, None)
        self.addCleanup(ad.stop)

        m1 = "x444444444444"
        with open(proc.output_file, "a", encoding="utf-8") as out:
            out.write(json.dumps({"type": "command_lifecycle", "command_uuid": to_uuid(m1), "state": "started"}) + "\n")
            out.write(json.dumps({"type": "system", "subtype": "task_started", "task_id": "bg1", "is_backgrounded": True, "description": "sleep 60"}) + "\n")
            out.write(json.dumps({
                "type": "control_request",
                "request_id": "req-ask-1",
                "request": {"subtype": "can_use_tool", "tool_name": "AskUserQuestion"},
            }) + "\n")

        evs = list(ad.events())
        started = [e for e in evs if isinstance(e, C.TurnStarted)][0]
        self.assertEqual(len(ad.jobs()), 1)
        # Verify AskUserQuestion control_request was immediately denied on stdin so headless turn never hangs.
        self._wait_for_input(got_log, "control_response")
        written_objs = [json.loads(ln) for ln in got_log.read_text(encoding="utf-8").splitlines() if ln.strip()]
        deny_resp = [o for o in written_objs if o.get("type") == "control_response"][0]
        self.assertEqual(deny_resp["response"]["request_id"], "req-ask-1")
        self.assertEqual(deny_resp["response"]["response"]["behavior"], "deny")

        # Single-turn interrupt_turn succeeds even with a background job running, and leaves the process & job alive.
        self.assertTrue(ad.interrupt_turn(started.cli_turn_id))
        self._wait_for_input(got_log, "interrupt")
        written_objs = [json.loads(ln) for ln in got_log.read_text(encoding="utf-8").splitlines() if ln.strip()]
        self.assertTrue(any(o.get("type") == "control_request" and o.get("request", {}).get("subtype") == "interrupt" for o in written_objs))
        self.assertEqual(ad.jobs()[0].state, C.JobState.RUNNING)

        # Active-skill system prompt reload stages for next send when idle (no wakeup while idle).
        with open(proc.output_file, "a", encoding="utf-8") as out:
            out.write(json.dumps({"type": "result", "subtype": "error_during_execution", "terminal_reason": "aborted_streaming", "is_error": True}) + "\n")
        list(ad.events())
        old_pid = proc.pid
        self.assertTrue(ad.reload_system_prompt("Updated skill instructions"))
        self.assertEqual(ad.proc.pid, old_pid)  # no idle wakeup/restart yet!

    def test_agy_dynamic_skill_prompt_reload_and_steer_hook_receipts(self) -> None:
        ag_exe = self._make_hold_open_cli("fake-agy-cli.py")
        got_log = self.root / "agy-got.jsonl"
        ad = AgyAdapter(self.clock)
        spec = C.AgentSpec(
            agent="w-agy",
            role=C.Role.WORKER,
            choice=C.Choice(backend="agy", model="gemini-3.8-flash-low", options={"executable": str(ag_exe), "context_window": 200_000}, env={"FAKE_CLI_GOT": str(got_log)}),
            cwd=str(self.workspace),
            system_prompt="Initial prompt",
            run_dir=str(self.run_dir),
        )
        proc = ad.start(spec, None)
        self.addCleanup(ad.stop)

        ad.send("x555555555555", "Start work")
        with open(proc.output_file, "a", encoding="utf-8") as out:
            out.write(json.dumps({"event": "init", "conversation_id": "conv-1", "init": {"model": "gemini-3.8-flash-low"}}) + "\n")
            out.write(json.dumps({"event": "step_update", "step_update": {"step_type": "user_input", "state": "DONE", "step_index": 0}}) + "\n")
        list(ad.events())
        self.assertTrue(ad.turn_open)

        # Mid-turn steer via agy_insert.py
        ad.send("x666666666666", "Include benchmark table", delivery="steer")
        assert ad.hook_root is not None
        steps = agy_insert_steps(ad.hook_root, {"conversationId": "conv-1", "rootConversationId": "conv-1", "invocationNum": 1})
        self.assertEqual(steps, [{"userMessage": "[Orch message x666666666666]\nInclude benchmark table"}])

        with open(proc.output_file, "a", encoding="utf-8") as out:
            out.write(json.dumps({"event": "result", "result": {"status": "SUCCESS", "conversation_id": "conv-1", "response": "Done", "usage": {"input_tokens": 50000, "output_tokens": 10000}}}) + "\n")
        evs = list(ad.events())
        self.assertTrue(any(isinstance(e, C.Received) and e.message_id == "x666666666666" and e.taken for e in evs))
        ended = [e for e in evs if isinstance(e, C.TurnEnded)][0]
        self.assertAlmostEqual(ended.meta["context_usage_pct"], 30.0)

        # Dynamic active-skill reload writes rules/AGENTS.md in-place without restarting AGY (SC-8).
        pid_before = ad.pid
        self.assertTrue(ad.reload_system_prompt("Reloaded skill: strict benchmark rubric"))
        self.assertEqual(ad.pid, pid_before)
        rules_md = ad.hook_root / ".agents" / "plugins" / "orch" / "rules" / "AGENTS.md"
        self.assertEqual(rules_md.read_text(encoding="utf-8"), "Reloaded skill: strict benchmark rubric")

    def test_codex_question_guard_and_token_usage_pct(self) -> None:
        ad = CodexAdapter(self.clock)
        ad.agent = "w-codex"
        ad.thread_id = "th-1"
        sent_frames: List[Dict[str, Any]] = []

        class DummyWS:
            def send(self, obj: Dict[str, Any]) -> None:
                sent_frames.append(obj)

        ad._ws = DummyWS()  # type: ignore[assignment]
        ad._take([{"id": 77, "method": "item/tool/requestUserInput", "params": {"question": "Which?"}}])
        self.assertEqual(len(sent_frames), 1)
        self.assertEqual(sent_frames[0]["id"], 77)
        self.assertIn("ask", sent_frames[0]["error"]["message"])

        ad._note({
            "method": "thread/tokenUsage/updated",
            "params": {
                "threadId": "th-1",
                "tokenUsage": {"modelContextWindow": 200_000, "last": {"totalTokens": 75_000}},
            },
        })
        self.assertAlmostEqual(ad.context_usage_pct or 0.0, 37.5)

    def test_delivery_target_classification_matrix(self) -> None:
        claude_caps = ClaudeAdapter.caps
        qoder_caps = replace(QoderAdapter.caps, inserts_while_writing=True)
        unsteerable_caps = QoderAdapter.caps  # inserts_while_writing=False

        self.assertEqual(
            describe_delivery_target("claude", claude_caps, "steer", turn_running=True)["receipt"],
            "queued_mid_turn",
        )
        self.assertEqual(
            describe_delivery_target("qoder", qoder_caps, "steer", turn_running=True)["receipt"],
            "waiting_tool_step",
        )
        self.assertEqual(
            describe_delivery_target("qoder", unsteerable_caps, "steer", turn_running=True)["receipt"],
            "fallback_next_turn",
        )
        self.assertEqual(
            describe_delivery_target("claude", claude_caps, "send_next", turn_running=True)["delivery_target"],
            "send_next",
        )

    def test_opencode_context_usage_pct_reset_session_and_terminal_read_user_lines(self) -> None:
        ad = OpenCodeAdapter(self.clock)
        ad.agent = "w-oc"
        ad.sid = "ses_1"
        ad.spec = C.AgentSpec(
            agent="w-oc",
            role=C.Role.WORKER,
            choice=C.Choice(backend="opencode", provider="p", model="m1", options={"context_window": 100_000}),
            cwd=str(self.workspace),
            run_dir=str(self.run_dir),
        )
        evs = ad._process([
            {"id": "msg_x111111111111", "time": {"created": 1000}, "type": "user", "text": "Run check"},
            {
                "id": "asst_1",
                "time": {"created": 1010},
                "type": "assistant",
                "model": {"providerID": "p", "id": "m1"},
                "tokens": {"input": 25_000, "output": 5_000, "cache": {"read": 10_000, "write": 0}},
                "content": [{"type": "text", "text": "Checked."}],
            },
            {"id": "idle_1", "time": {"created": 1020}, "type": "idle", "outcome": "completed"},
        ])
        ended = [e for e in evs if isinstance(e, C.TurnEnded)][0]
        self.assertAlmostEqual(ended.meta["context_usage_pct"], 40.0)
        self.assertAlmostEqual(ad.context_usage_pct or 0.0, 40.0)

        # Clean reset_session clears context_usage_pct and queues while preserving archived files on disk.
        arch_dir = self.run_dir / "cli" / "w-oc" / "archive"
        arch_dir.mkdir(parents=True, exist_ok=True)
        archived_log = arch_dir / "out-0001.jsonl.gz"
        archived_log.write_bytes(b"archived")
        self.assertTrue(ad.reset_session())
        self.assertIsNone(ad.context_usage_pct)
        self.assertTrue(archived_log.is_file())

        # v2 file_backed TerminalRead records both USER and agent lines into Talk.
        snap = C.Snapshot(
            file_backed=True,
            agents={"worker-1": C.Agent("worker-1", C.Role.WORKER, holds=[C.HoldReason.TERMINAL])},
        )
        t_acts = terminal.module().decide(
            snap,
            C.TerminalRead(
                "worker-1",
                1050.0,
                said=(C.Said(C.USER, "Manual fix command", 1030.0), C.Said("worker-1", "Applied fix.", 1040.0)),
            ),
        )
        to_user = [a.message for a in t_acts if isinstance(a, C.ToUser)]
        self.assertEqual([(m.sender, m.recipient, m.body) for m in to_user], [
            (C.USER, "worker-1", "Manual fix command"),
            ("worker-1", C.USER, "Applied fix."),
        ])


class TestModelPickerRecoveryConfigAndCliTerminal(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def test_config_and_models_wire_model_picker_and_oq6_coupled_backups(self) -> None:
        orch_dir = self.root / "proj" / ".orch"
        for name, role in (("manager", "manager"), ("critic", "critic"), ("worker-1", "worker")):
            d = orch_dir / "agents" / name
            d.mkdir(parents=True)
        (orch_dir / "agents" / "manager" / "goal.md").write_text("Ship v2.\n", encoding="utf-8")

        settings_dict = {
            "idle_compact_after": 1800,
            "auto_compact_threshold_pct": 30,
            "batch_window_s": 30,
            "delegated_review": True,
            "summarizer": {"model": "flash"},
            "models": {
                "claude.opus": {
                    "backend": "claude",
                    "label": "Claude Opus",
                    "tier": "deep",
                    "context_window": 200000,
                    "backend_options": {"model": "opus", "effort": "high"},
                },
                "codex.gpt6": {
                    "backend": "codex",
                    "label": "GPT-6 Codex",
                    "aliases": ["astra"],
                    "tier": "deep",
                    "default_backup": ["claude.sonnet"],
                    "backend_options": {"model": "gpt-6", "effort": "high"},
                },
                "claude.sonnet": {
                    "backend": "claude",
                    "label": "Claude Sonnet",
                    "tier": "fast",
                    "backend_options": {"model": "sonnet"},
                },
            },
        }
        (orch_dir / "settings.yaml").write_text(yaml.safe_dump(settings_dict, sort_keys=False), encoding="utf-8")
        (orch_dir / "agents" / "manager" / "agent.yaml").write_text("role: manager\nmodel: claude.opus\n", encoding="utf-8")
        (orch_dir / "agents" / "critic" / "agent.yaml").write_text("role: critic\nmodel: claude.sonnet\n", encoding="utf-8")
        w_yaml = orch_dir / "agents" / "worker-1" / "agent.yaml"
        w_yaml.write_text(
            "# preserve worker header\nrole: worker\ntier: fast\nskills: [ skill-a ]\nmodel: claude.opus\nbackup: claude.sonnet\n",
            encoding="utf-8",
        )

        cfg = config.load_config(str(orch_dir.parent))
        w_cfg = cfg.monitors[0].agent("worker-1")
        self.assertEqual((w_cfg.tier, w_cfg.skills), ("fast", ["skill-a"]))
        self.assertEqual(w_cfg.backend_options["context_window"], 200000)

        hits = models.search_catalog(settings_dict, "astra")
        self.assertEqual(hits[0].model.id, "codex.gpt6")

        # Manual switch to codex.gpt6 applies configured default_backup: [claude.sonnet]
        plan1 = models.save_coupled_choice(
            w_yaml,
            C.Choice(backend="codex", model="gpt-6", effort="high", model_id="codex.gpt6"),
            settings=settings_dict,
        )
        self.assertEqual((plan1.source, list(plan1.backups)), ("default_backup", ["claude.sonnet"]))

        # Switching to claude.sonnet when codex.gpt6 was healthy rotates codex.gpt6 to front of backups.
        plan2 = models.save_coupled_choice(
            w_yaml,
            C.Choice(backend="claude", model="sonnet", model_id="claude.sonnet"),
            settings=settings_dict,
            old_primary_healthy=True,
        )
        self.assertEqual(list(plan2.backups), ["codex.gpt6"])
        saved_text = w_yaml.read_text(encoding="utf-8")
        self.assertIn("# preserve worker header", saved_text)
        self.assertEqual(yaml.safe_load(saved_text)["backup"], "codex.gpt6")

    def test_v2_recovery_uses_bounded_dead_model_excerpt_without_handover_gate_stall(self) -> None:
        c_primary = C.Choice("claude", model="opus", model_id="opus")
        c_backup = C.Choice("codex", model="gpt-6", model_id="gpt6", name="gpt6")
        w_agent = C.Agent(
            "worker-1",
            C.Role.WORKER,
            choice=c_primary,
            choices=[c_primary, c_backup],
            sessions={c_primary.session_key: C.SessionRef("s-dead", c_primary.session_key, c_primary, confirmed=True)},
            session_key=c_primary.session_key,
            assignment=C.Assignment("m-asg", "Implement parser and unit tests"),
        )
        m_agent = C.Agent("manager", C.Role.MANAGER, choice=c_primary, choices=[c_primary])
        snap = C.Snapshot(
            now=1000.0,
            file_backed=True,
            run=C.RunInfo("r1", "proj", workspace=str(self.root), run_dir=str(self.root / "run")),
            agents={"manager": m_agent, "worker-1": w_agent},
            turns={"worker-1": C.Turn("t1", "worker-1", started=900.0, ended=950.0, status=C.TurnStatus.ERROR, text="Partial progress on parser")},
            messages={"m-asg": C.Message("m-asg", "manager", "worker-1", body="Implement parser and unit tests\n<system-reminder>secret</system-reminder>", seq=1)},
        )
        rec = recovery.module()
        # Billing failure immediately starts backup switch -> TESTING.
        acts1 = rec.decide(snap, C.TurnEnded("worker-1", 1001.0, status=C.TurnStatus.ERROR, error=C.ErrorClass.BILLING, detail="quota exceeded"))
        sw = [a.switch for a in acts1 if isinstance(a, C.StartSwitch)][0]
        snap.agents["worker-1"].switch = sw

        # Smoke test passes -> OPENING (skips HANDOVER_WRITE because model failed).
        acts2 = rec.decide(snap, C.SmokeResult("worker-1", 1002.0, choice=c_backup, ok=True, switch_probe=sw.probe_key))
        sw2 = [a.switch for a in acts2 if isinstance(a, C.AdvanceSwitch)][0]
        self.assertEqual(sw2.step, C.SwitchStep.OPENING)
        snap.agents["worker-1"].switch = replace(sw2, new=C.SessionRef("s-new", c_backup.session_key, c_backup))

        # SessionChanged(NEW) -> sends <= 48 KiB HANDOVER_INSTRUCTION directly to worker-1 (CONFIRMING), NOT HANDOVER_REQUEST_CRITIC!
        acts3 = rec.decide(snap, C.SessionChanged("worker-1", 1003.0, session_id="s-new", change=C.SessionChange.NEW))
        sends = [a for a in acts3 if isinstance(a, C.Send)]
        self.assertEqual(len(sends), 1)
        self.assertEqual(sends[0].message.recipient, "worker-1")
        self.assertEqual(sends[0].message.key, C.TextKey.HANDOVER_INSTRUCTION)
        self.assertLessEqual(len(sends[0].message.body.encode("utf-8")), 48 * 1024)
        self.assertIn("Implement parser and unit tests", sends[0].message.body)
        self.assertNotIn("<system-reminder>", sends[0].message.body)
        sw3 = [a.switch for a in acts3 if isinstance(a, C.AdvanceSwitch)][0]
        self.assertEqual(sw3.step, C.SwitchStep.CONFIRMING)

    def test_orch_terminal_awaits_command_reply_and_aborts_on_refusal(self) -> None:
        run_dir = self.root / "term_run"
        clock = FakeClock()
        c = C.Choice("claude", model="sonnet")
        mgr = C.Agent(
            "manager",
            C.Role.MANAGER,
            choice=c,
            choices=[c],
            sessions={c.session_key: C.SessionRef("sid-mgr", c.session_key, c, cwd=str(self.root), confirmed=True)},
            session_key=c.session_key,
        )
        snap = C.Snapshot(
            file_backed=True,
            run=C.RunInfo("r1", "proj", workspace=str(self.root), run_dir=str(run_dir)),
            agents={"manager": mgr},
        )
        st = Store.create(run_dir, clock, snap)
        st.close()

        # Simulate a live controller holding locks/run.lock (using our own live PID).
        lock_dir = run_dir / "locks"
        lock_dir.mkdir(parents=True, exist_ok=True)
        (lock_dir / "run.lock").write_text(json.dumps({"pid": os.getpid()}), encoding="utf-8")

        # 1) Controller refuses TerminalOpen (e.g. ASK_JOB_TERMINAL) -> CLI aborts with rc=1, never runs subprocess or TerminalClose!
        def responder_refuse() -> None:
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                files = sorted((run_dir / "commands").glob("*.json"))
                if files:
                    cmd_obj = json.loads(files[0].read_text(encoding="utf-8"))
                    files[0].unlink(missing_ok=True)
                    append_reply(
                        run_dir,
                        cmd_obj["id"],
                        {
                            "ok": False,
                            "shown": "manager is currently writing a turn.",
                            "choices": [{"label": "stop", "set": {"stop_job": True}}],
                        },
                    )
                    return
                time.sleep(0.02)

        t1 = threading.Thread(target=responder_refuse, daemon=True)
        t1.start()
        launched: List[List[str]] = []
        err_buf = io.StringIO()
        with patch("orch.cli.subprocess.run", side_effect=lambda cmd, **kw: launched.append(list(cmd)) or 0), \
                redirect_stdout(io.StringIO()), redirect_stderr(err_buf):
            rc = cli.main(["terminal", str(run_dir), "manager"])
        t1.join(timeout=2)
        self.assertEqual(rc, 1)
        self.assertEqual(launched, [])
        self.assertIn("--stop-job", err_buf.getvalue())
        self.assertEqual(list((run_dir / "commands").glob("*.json")), [])  # no spurious TerminalClose written!

        # 2) Controller approves TerminalOpen (ok=True) -> CLI waits until reply arrives, runs subprocess, then writes TerminalClose!
        reply_written_at = [0.0]
        subproc_ran_at = [0.0]

        def responder_ok() -> None:
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                files = sorted((run_dir / "commands").glob("*.json"))
                if files:
                    cmd_obj = json.loads(files[0].read_text(encoding="utf-8"))
                    if cmd_obj.get("type") == "TerminalOpen":
                        time.sleep(0.12)
                        files[0].unlink(missing_ok=True)
                        reply_written_at[0] = time.monotonic()
                        append_reply(run_dir, cmd_obj["id"], {"ok": True, "shown": "", "data": {}})
                        return
                time.sleep(0.02)

        def fake_exec(cmd: List[str], **kw: Any) -> int:
            subproc_ran_at[0] = time.monotonic()
            launched.append(list(cmd))
            return 0

        t2 = threading.Thread(target=responder_ok, daemon=True)
        t2.start()
        with patch("orch.cli.subprocess.run", side_effect=fake_exec), redirect_stdout(io.StringIO()):
            rc2 = cli.main(["terminal", "--stop-job", str(run_dir), "manager"])
        t2.join(timeout=2)
        self.assertEqual(rc2, 0)
        self.assertEqual(len(launched), 1)
        self.assertGreaterEqual(subproc_ran_at[0], reply_written_at[0])
        remaining_cmds = [json.loads(p.read_text(encoding="utf-8"))["type"] for p in sorted((run_dir / "commands").glob("*.json"))]
        self.assertEqual(remaining_cmds, ["TerminalClose"])

    def test_mcp_token_never_starts_with_dash_and_cli_accepts_leading_dash(self) -> None:
        host = OrchMcpHost(lambda *_args, **_kw: {"ok": True}, host="127.0.0.1", port=0)
        for _ in range(128):
            tok = host.issue_token("manager", C.Role.MANAGER)
            self.assertFalse(tok.startswith("-"), tok)
        # Even if an older controller passes a leading-dash token, the stdio proxy must not fail argparse.
        env = {**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[1])}
        proc = subprocess.run(
            [sys.executable, "-m", "orch.runtime.mcp_server", "--url", "http://127.0.0.1:9/mcp", "--token", "-x0Yrm_test"],
            input=b"",
            capture_output=True,
            env=env,
            timeout=5,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr.decode("utf-8", errors="replace"))

    def test_agy_mount_orch_plugin_refreshes_stale_sibling_insert_dirs(self) -> None:
        agent_dir = self.root / "run_agy_mcp" / "cli" / "manager"
        stale_plug = agent_dir / "out-old00001.insert" / ".agents" / "plugins" / "orch"
        stale_plug.mkdir(parents=True)
        (stale_plug / "mcp_config.json").write_text(
            json.dumps({"mcpServers": {"orch": {"args": ["--url", "http://127.0.0.1:11111/mcp", "--token", "stale"]}}}),
            encoding="utf-8",
        )
        new_root = agent_dir / "out-new00002.insert"
        new_root.mkdir(parents=True)
        ad = AgyAdapter(FakeClock())
        spec = C.AgentSpec(
            agent="manager",
            role=C.Role.MANAGER,
            choice=C.Choice(backend="agy", model="gemini-4-neon-high"),
            cwd=str(self.root),
            run_dir=str(self.root / "run_agy_mcp"),
            mcp={"url": "http://127.0.0.1:22222/mcp", "token": "fresh_tok_123"},
        )
        ad._mount_orch_plugin(new_root, spec)
        for root_dir in (new_root, agent_dir / "out-old00001.insert"):
            cfg = json.loads((root_dir / ".agents" / "plugins" / "orch" / "mcp_config.json").read_text(encoding="utf-8"))
            args = cfg["mcpServers"]["orch"]["args"]
            self.assertIn("http://127.0.0.1:22222/mcp", args)
            self.assertIn("fresh_tok_123", args)


if __name__ == "__main__":
    unittest.main()
