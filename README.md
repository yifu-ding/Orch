# Orch v2

## Mac integration branch

Use a fresh checkout and virtual environment for this branch. Install with
`python3 -m venv .venv` and `.venv/bin/python -m pip install -e .`.
To share a trusted Mac catalog, set `ORCH_MODEL_SETTINGS` to its absolute YAML
path or link it as `settings.yaml` in the checkout. Run `tools/orch-mac serve`
from the checkout. The launcher uses the existing CLI logins and provider
wrappers. Keep the catalog private. Per-project model IDs override shared IDs.
The standard `orch` command still works without a shared catalog.

- Open Inspector → Notification sounds to preview and select local sounds.
  Night mode suppresses alerts. The six bundled VS Code accessibility sounds
  are covered by the MIT license in `sounds/LICENSE.txt`.
- In chat, the controller uses Ollama on loopback with `qwen3:1.7b`. Toggle
  automatic Chinese translations per project. Translating a draft to English
  leaves it in the composer for editing or undo.
- The document button on a task or milestone requests a report through Chat.
  The responsible worker reads `~/.codex/skills/report/SKILL.md` on the host.
  Existing reports are updated in place. A queued request still needs a
  running agent to write the document.
- When importing a parallel v1 plan, the project uses a single goal. The old
  graph becomes parent assignments with the original IDs, dependencies and
  statuses. Checklist tasks become children with their own rubrics. Expand
  subtasks on the Assignment Board. Mark each parent complete after review
  to release its successors. Sequential v1 plans keep their milestones.
- Before an actual upgrade, drain active turns and background jobs, resolve
  pending decisions, disable automatic restarts of the old controller, and
  back up the project’s entire `.orch` directory. First writable open upgrades
  the run. Never point two controllers at one run.

**Orch** is a multi-project orchestrator and web workbench for teams of CLI coding agents (**Claude Code**, **Codex**, **OpenCode**, **Qwen Code**, **Antigravity (`agy`)**, and **Qoder**).

Orch keeps each agent's CLI session alive across turns, routes messages and reviews, manages DAG assignments and mind-map rubrics, switches primary/backup models live without restarting the controller, and ships a complete prebuilt browser workbench inside the Python package.

---

## Zero-Node Quick Install

Regular users only need **Python 3.9+** and whichever logged-in CLI coding harnesses they want to run (`claude`, `codex`, `opencode`, `qwen`, `agy`, `qoder`). **Node.js is not required**—the web workbench (`orch/runtime/page/dist/`) is prebuilt and packaged directly with Python.

### Option A — Direct Git install (recommended for users)

```bash
pip install "git+https://github.com/zihao-jing/Orch.git"
```

### Option B — Editable local clone

```bash
git clone https://github.com/zihao-jing/Orch.git
cd Orch
pip install -e .
```

Runtime Python dependencies (`aiohttp>=3.8`, `pyyaml>=5.4`, and `tomli>=1` on Python < 3.11) are installed automatically by `pip`.

> **Legacy Orch v1 (`v1-legacy`)**: Orch v2 is the default on `main`. The previous Orch v1 codebase is preserved on the `v1-legacy` branch (`git checkout v1-legacy` or `pip install "git+https://github.com/zihao-jing/Orch.git@v1-legacy"`).

---

## Startup & Project Onboarding

### 1. UI-First Startup (no manual YAML required)

Launch the Multi-Project Hub web workbench directly from any directory:

```bash
# Serve the Multi-Project Hub UI on http://127.0.0.1:8765 and open in your browser
orch serve --open

# Or start a project run + web workbench together
orch run --serve --open
```

Useful startup flags:

- `--port 8765` — HTTP/WebSocket port (default `8765`; `orch run` picks the next free port if busy).
- `--host 127.0.0.1` — bind address (default `127.0.0.1`, local machine only).
- `--project /path/to/repo` — register additional project workspaces in the Hub (repeatable on `orch serve`).
- `--hub-registry /path/to/hub_projects.json` — custom Multi-Project Hub registry path (default `~/.orch/hub_projects.json`).

Inside the Web UI:

1. Click **`+ Add Project`** in the left sidebar to register any local folder.
2. New projects start **Paused** and open the **Project Setup** modal once on creation:
   - Edit `.orch/goal.md` directly in the modal (or skip and add later).
   - **Manager is optional**—you can run a single-Worker or Advisor-only project, or configure a full team.
   - **Auxiliary Naming Model is optional**—select a lightweight model or `"None"` to disable LLM naming calls.
3. Add or edit agents live from the **Team Roster** (`Advisor`, `Manager`, `Worker` + optional paired `Critic`, `Fixer`, `Monitor`, `Auditor`), then click **Resume** when ready.

### 2. Optional CLI Project Scaffolding

If you prefer creating `.orch/` files from the terminal first:

```bash
cd ~/code/my-project
orch init . --project                  # scaffolds .orch/settings.yaml and .orch/agents/*
$EDITOR .orch/agents/manager/goal.md   # write the project goal
orch validate                          # validate config and print resolved agents
orch run --resume --serve --open       # run (or resume) with the web workbench
orch stop .                            # stop Orch (agents keep running unless --agents)
orch stop . --agents                   # stop Orch and all running agent CLIs/jobs
```

Commands default to `./.orch` when run inside a project root.

---

## Remote & Mobile Browser Access

The web workbench works over LAN, VPN, reverse proxies, and mobile browsers (`390×844` responsive layout with collapsible drawers):

- **Subpath reverse proxies**: All assets, REST APIs, and WebSockets automatically support reverse-proxy subpaths such as `/proxy/<port>/`.
- **Secure remote access (recommended)**:
  - **SSH port forwarding** (keep `--host 127.0.0.1`):
    ```bash
    ssh -L 8765:127.0.0.1:8765 user@your-host
    ```
    Then open `http://127.0.0.1:8765` locally.
  - **Tailscale / WireGuard / private VPN**: bind to your VPN interface IP (`--host <vpn-ip>`).
  - **Authenticated HTTPS reverse proxy**: place Nginx / Caddy / Traefik with TLS and authentication in front of `127.0.0.1:8765`.
- **Security warning**: **Never** expose an unauthenticated `--host 0.0.0.0` Orch port to the public internet—anyone who reaches the board can steer agents, edit workspace files, and open terminals.

---

## Orch v2 Capabilities Overview

- **Multi-Project Hub**: Manage multiple workspaces from a single browser window with isolated per-project runs, terminals, and file explorers.
- **Role Roster & Team Controls**:
  - `Advisor` (sorts above `Manager`, direct user discussion + periodic check timer), `Manager`, `Worker` (paired with an independent `Critic` or standalone `worker_only`), `Fixer` (configurable `check_minutes` + custom `check_prompt`), `Monitor`, and `Auditor`.
  - **Night Mode** (autonomous unattended execution), **Pause / Resume**, and **Discussion** mode.
- **Auto-Discovered Multi-Provider Model Catalog**:
  - Automatically discovers installed CLIs and configured providers across Claude, Codex, OpenCode, Qwen Code, Antigravity (`agy`), and Qoder with reasoning effort selection (`low` / `medium` / `high` / `xhigh`).
  - Live **Primary & Backup** model hot-switching and automatic rate-limit/error failover with zero controller restart.
- **Assignment Board & Unified Kanban**:
  - Interactive DAG canvas (`task-board.md` auto-sync) with direct drag-and-drop dependency edges, in-place Card Detail editing, and synchronized native 3-column Kanban view.
- **Mind-Map Rubrics (`mind-elixir`)**:
  - Visual tree + outline editor with decoupled **Save** (draft synced to `.orch/runs/.../rubrics/<id>.md`), **Notify Manager** (concise Markdown file path), and **Approve** workflow.
- **Single-Round Mirror**:
  - Side-by-side single-turn comparison across 2–4 candidate models.
- **Message Log**:
  - Multi-select Agent Filter and clickable **Message Info** modal displaying full **Input Received** and **Output Produced**.
- **Artifacts**:
  - Mark deliverables from the workspace, inspect `.md` and `.html` previews, and jump straight to the editor.
- **Skills (`All / Global / Project / Built-in`)**:
  - Discover native harness skills read-only, create/edit Orch Global (`~/.orch/skills`) and Project (`<workspace>/.orch/skills`) skills, and **import/preview directly from any local Markdown (`.md`) file path**.
- **Interactive Terminal & Live CLI Session Attach**:
  - Integrated PTY web terminal plus **`Open a copy in terminal`** to attach/resume an agent's live CLI session (`claude --resume`, `codex resume`, `agy --conversation`, `qwen --resume`, `opencode -s`, `qodercli --resume`).
- **Status Bar Telemetry & Auto-Update**:
  - Native 5-hour / 7-day subscription quota monitoring (Claude, Codex, Antigravity, OpenCode), real host & per-workspace CPU/RAM/PTY resource monitor, harness CLI version checker/updater, and clean `origin/main` self-update.

---

## CLI Reference

| Command | Description | Key Flags |
| --- | --- | --- |
| `orch init [path]` | Write an example config or scaffold `.orch/` | `--project`, `--force` |
| `orch validate [config]` | Validate `.orch/` or YAML config and print resolved agents | — |
| `orch run [config]` | Start orchestration engine (optionally with Web UI) | `--serve`, `--open`, `--resume`, `--port`, `--host`, `--hub-registry`, `-m/--monitor` |
| `orch serve [target]` | Start the Web UI Hub for saved runs or plain workspaces | `--open`, `--port`, `--host`, `--project`, `--hub-registry`, `-m/--monitor` |
| `orch stop <target>` | Stop Orch controller cleanly | `--agents` (also stop running agent CLIs & jobs), `-m/--monitor` |
| `orch approve [target]` | Approve or request revisions on an open plan/milestone gate | `--note`, `--revise <text>`, `-m/--monitor` |
| `orch answer <target> <qid> <msg>` | Answer an open agent question gate | `-m/--monitor` |
| `orch status <target>` | List runs for a project or output directory | `--latest` |
| `orch show <target>` | Print rounds/turns or inspect a single turn | `--round <n>`, `--turn <id>`, `--width <n>`, `-m/--monitor` |
| `orch audit [target]` | Queue an Auditor pass or print the audit digest | `--digest`, `-m/--monitor` |
| `orch terminal [target] [agent]` | Open an agent's CLI session in your local terminal | `--stop-job`, `-m/--monitor` |
| `orch report <target>` | Regenerate static HTML run reports | `-m/--monitor` |

---

## Contributor & Frontend Development

Only contributors modifying the React/TypeScript workbench (`orca-web/`) need **Node.js 20+**:

```bash
# Build the web workbench directly into orch/runtime/page/dist/
cd orca-web
npm ci
npm run build

# Run frontend Vitest unit tests
npx vitest run
```

Run the Python backend & packaging test suite from the repository root:

```bash
python3 tests/run.py -j 8
PYTHONPATH=. python3 -m unittest tests/test_v2_packaging.py
```
