# Orch v2 Disposable Real-Model Toy Project & Live E2E Harness (`port 8768`)

Air-gapped real-model E2E verification harness for Orch v2 (`Task 34` / `Task 35`).

## Isolation Guarantees

- Creates a fresh disposable git repository exclusively under `/tmp/orch-toy-8768/toy_repo`.
- Uses an isolated Hub registry at `/tmp/orch-toy-8768/hub_projects.json` with `sibling_ports=()` and `enable_sibling_probe=False`.
- Never touches `/root/.orch/hub_projects.json`, `/chatgpt_nas/jingzihao/lctx_agent/Orch`, `x_case_factory`, `nature`, `prune`, or ports `8765`, `8766`, and `8767`.
- Preserves `home_dir=Path("/root")` so real logged-in CLI harnesses (`claude`, `codex`, `agy`, `qwen`) execute genuine streaming turns, MCP `ask()` gates, cross-harness model switches, and background `sleep 30` jobs.
- Includes a local reverse-proxy wrapper (`127.0.0.1:8769/proxy/8768/`) forwarding HTTP and WebSockets to test subpath proxy compatibility with zero root `/api/...` leaks.

## Files

- `toy_project_launcher.py` — Disposable git Toy Project scaffolder (including deterministic `command.local.failover-probe` for real Backup Model Fallback testing), `Engine` + `board.serve` launcher on `127.0.0.1:8768`, `/proxy/8768/` reverse-proxy wrapper, and deterministic child-process teardown.
- `browser_click_every_button.py` + `pass2_checks.py` — Headless Chromium (Playwright) click-every-button driver covering all 8 Pass-1 areas and all 7 Pass-2 UI-driven regression/discovery areas across desktop (`1440×900`), subpath proxy (`/proxy/8768/`), and mobile (`390×844`).
- `run_live_toy_e2e.py` — One-command orchestrator supporting Pass-1 (`--strict-round2`) and Pass-2 (`--audit-pass2` discovery mode and `--strict-pass2` final release gate), writing screenshots and JSON reports while verifying clean port teardown and global registry invariance.

## Usage

Pass-2 discovery audit mode (`Task 36`, executes every Pass-1 + Pass-2 check without aborting early, writes `/root/nas_work/docs/screenshots/v2-toy-pass2-audit/pass2-audit-report.json` + all desktop/mobile screenshots):

```bash
PYTHONPATH=/root/nas_work/orch-v2 python3 /root/nas_work/orch-v2/tests/e2e_toy/run_live_toy_e2e.py --audit-pass2
```

Pass-2 strict final release gate (fails non-zero if any Pass-1 or Pass-2 check fails):

```bash
PYTHONPATH=/root/nas_work/orch-v2 python3 /root/nas_work/orch-v2/tests/e2e_toy/run_live_toy_e2e.py --strict-pass2
```

Pass-1 strict Round-2 gate:

```bash
PYTHONPATH=/root/nas_work/orch-v2 python3 /root/nas_work/orch-v2/tests/e2e_toy/run_live_toy_e2e.py --strict-round2
```

Standalone server for interactive manual inspection:

```bash
PYTHONPATH=/root/nas_work/orch-v2 python3 /root/nas_work/orch-v2/tests/e2e_toy/toy_project_launcher.py
```
