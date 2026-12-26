# Orch v2 Disposable Real-Model Toy Project & Live E2E Harness (`port 8768`)

Air-gapped real-model E2E verification harness for Orch v2 (`Task 34` / `Task 35`).

## Isolation Guarantees

- Creates a fresh disposable git repository exclusively under `/tmp/orch-toy-8768/toy_repo`.
- Uses an isolated Hub registry at `/tmp/orch-toy-8768/hub_projects.json` with `sibling_ports=()` and `enable_sibling_probe=False`.
- Never touches `/root/.orch/hub_projects.json`, `/chatgpt_nas/jingzihao/lctx_agent/Orch`, `x_case_factory`, `nature`, `prune`, or ports `8765`, `8766`, and `8767`.
- Preserves `home_dir=Path("/root")` so real logged-in CLI harnesses (`claude`, `codex`, `agy`, `qwen`) execute genuine streaming turns, MCP `ask()` gates, cross-harness model switches, and background `sleep 30` jobs.
- Includes a local reverse-proxy wrapper (`127.0.0.1:8769/proxy/8768/`) forwarding HTTP and WebSockets to test subpath proxy compatibility with zero root `/api/...` leaks.

## Files

- `toy_project_launcher.py` — Disposable git Toy Project scaffolder, `Engine` + `board.serve` launcher on `127.0.0.1:8768`, `/proxy/8768/` reverse-proxy wrapper, and deterministic child-process teardown.
- `browser_click_every_button.py` — Headless Chromium (Playwright) + API/WS driver covering all 8 live areas across desktop (`1440×900`), subpath proxy (`/proxy/8768/`), and mobile (`390×844`).
- `run_live_toy_e2e.py` — One-command orchestrator that boots the Toy Project, runs the live E2E suite, captures screenshots to `/root/nas_work/docs/screenshots/v2-toy-live-e2e/`, writes `e2e-report.json`, and verifies clean port teardown and global registry invariance.

## Usage

Pre-merge dry-run (gracefully classifies post-merge Round-2 checks as `pre_merge_pending`):

```bash
PYTHONPATH=/root/nas_work/orch-v2 python3 /root/nas_work/orch-v2/tests/e2e_toy/run_live_toy_e2e.py
```

Post-merge strict Round-2 gate (`Task 35`, after merging Packages 1–4 and running `vite build`):

```bash
PYTHONPATH=/root/nas_work/orch-v2 python3 /root/nas_work/orch-v2/tests/e2e_toy/run_live_toy_e2e.py --strict-round2
```

Standalone server for interactive manual inspection:

```bash
PYTHONPATH=/root/nas_work/orch-v2 python3 /root/nas_work/orch-v2/tests/e2e_toy/toy_project_launcher.py
```
