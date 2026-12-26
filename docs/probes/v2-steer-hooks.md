# Probe: Qoder `1.2.4` & Qwen `0.29.8` Tool Hooks for Mid-Turn `Steer` (`FQ-5 — A`, `TC-8`)

Date: 2026-12-26
Host: Linux x86_64 (`/tmp/orch-v2-steer-probe`, isolated disposable project & queue directories; cleaned up after verification)
Binaries tested:
- `qodercli 1.2.4` (`/root/.qoder/bin/qodercli/qodercli-1.2.4`, model `GLM-5.3-Flash`)
- `qwen 0.29.8` (`/root/.local/lib/qwen-code-0.29.8/cli-entry.js`, model `z-ai/glm-5.3-flash`)

Scope (`Task 7`, `D4`, `OQ-4`, `FQ-5 — A`): Empirically test whether `Qoder` (`1.2.4`) and `Qwen` (`0.29.8`) tool hooks can inject mid-turn `Steer` instructions into a running headless `stream-json` FIFO turn with deterministic receipt tracking, zero duplicate delivery, and intact `--resume` session history—without mutating `~/.qoder/settings.json`, `~/.qwen/settings.json`, or project workspace directories.

---

## 1. Summary Matrix & `FQ-5 — A` Decision for Task 9

| Capability / Check | `qodercli 1.2.4` | `qwen 0.29.8` | Status |
| :--- | :--- | :--- | :--- |
| Headless `stream-json` FIFO transport retained | Yes (`-p --input-format stream-json --output-format stream-json --replay-user-messages`) | Yes (`--input-format stream-json --output-format stream-json`) | **Verified live** |
| Per-process isolated hook injection (zero `$HOME` or `<workspace>` edits) | `--settings <run_dir>/cli/<agent>/qoder-settings.json` | `QWEN_CODE_SYSTEM_SETTINGS_PATH=<run_dir>/cli/<agent>/qwen-system-settings.json` | **Verified live** |
| Hook fires mid-turn during headless tool execution | Yes (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`) | Yes (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`) | **Verified live** |
| `hookSpecificOutput.additionalContext` injected into **current running turn** before `result` | **Yes** (`QODER_STEER_VERIFIED_901` answered inside Turn 1, `num_turns: 2`, `13.14s`) | **Yes** (`QWEN_STEER_VERIFIED_902` answered inside Turn 1, `num_turns: 4`, `37.93s`) | **Verified live** |
| Atomic `O_CREAT \| O_EXCL` receipt tracking (`claim-<mid>` + `receipts.jsonl`) | **Yes** (`1` claim, `0` duplicates across turn) | **Yes** (`1` claim, `0` duplicates across 4 subsequent hook calls in the same turn) | **Verified live** |
| Unclaimed late steer (after last tool call) stays unclaimed for next-turn FIFO fallback | **Yes** (`late_claimed_while_idle: false`) | **Yes** (`late_claimed_while_idle: false`) | **Verified live** |
| Session transcript persists steered context across `--resume <session_id>` | **Yes** (`rc=0`, recalled `QODER_STEER_VERIFIED_901` in `1.76s`) | **Yes** (`rc=0`, recalled `QWEN_STEER_VERIFIED_902`) | **Verified live** |

### Verdict for `Task 9` (`FQ-5 — A`)

**Enable tool-hook mid-turn `Steer` on BOTH `QoderAdapter` (`qodercli >= 1.2.4`) and `QwenAdapter` (`qwen >= 0.29.8`)** while keeping restart-resilient `stream-json` FIFO transport:
1. While a turn is running, display actual delivery target **`"Waiting for next tool step (current turn)"`** (do **not** write the steer message to `in-N.fifo` yet, because raw `stream-json` stdin queues messages until `result`).
2. Claim and inject pending steer messages inside **`PostToolUse` / `PostToolUseFailure`** (see §3.2 for why `PostToolUse` is safer than `PreToolUse`). Emit `Received(message_id=mid, taken=True)` as soon as the adapter observes the hook's `steer-receipts.jsonl` entry.
3. If the active turn reaches `result` (`TurnEnded`) before another tool runs, the adapter atomically creates `claim-<mid>` itself (`O_CREAT | O_EXCL`), updates the pending badge explicitly to **`"Waiting for next user turn"`**, and writes the message once to `in-N.fifo`.

---

## 2. Per-Process Hook Configuration (Zero Global or Workspace Side Effects)

### 2.1 `qodercli 1.2.4` (`--settings <path>`)

`qodercli 1.2.4` supports `--settings <file-or-json>` alongside `-p --input-format stream-json --output-format stream-json`. Passing `<run_dir>/cli/<agent>/qoder-settings.json` loads hooks exclusively for that child process (`system/hook_diagnostics` reported `"read_status": "complete", "diagnostics": []` in `out.jsonl`):

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/usr/bin/python3 /abs/path/to/steer_hook.py /abs/path/to/run/cli/worker-1",
            "timeout": 10
          }
        ]
      }
    ],
    "PostToolUseFailure": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/usr/bin/python3 /abs/path/to/steer_hook.py /abs/path/to/run/cli/worker-1",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

### 2.2 `qwen 0.29.8` (`QWEN_CODE_SYSTEM_SETTINGS_PATH`)

`QwenAdapter._env()` (`orch/runtime/adapters/claude.py:1105`) already sets `QWEN_CODE_SYSTEM_SETTINGS_PATH`. Generating a per-agent `<run_dir>/cli/<agent>/qwen-system-settings.json` that combines `memory` suppression with `hooks` loads the hooks per-process with zero `~/.qwen/settings.json` or `<workspace>/.qwen/` modifications and triggers zero interactive hook-trust prompts:

```json
{
  "memory": {
    "enableManagedAutoMemory": false,
    "enableManagedAutoDream": false
  },
  "hooks": {
    "PostToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/usr/bin/python3 /abs/path/to/steer_hook.py /abs/path/to/run/cli/worker-1",
            "timeout": 10
          }
        ]
      }
    ],
    "PostToolUseFailure": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/usr/bin/python3 /abs/path/to/steer_hook.py /abs/path/to/run/cli/worker-1",
            "timeout": 10
          }
        ]
      }
    ]
  },
  "$version": 4
}
```

---

## 3. Verified Hook Wire Payloads & Critical Implementation Constraints

### 3.1 Observed Hook Stdin JSON Fields

- **`qodercli 1.2.4` `PostToolUse` stdin keys:**
  `["cwd", "hook_event_name", "model", "permission_mode", "session_id", "tool_input", "tool_name", "tool_response", "tool_use_id", "transcript_path", "workspace_dirs"]`
- **`qwen 0.29.8` `PostToolUse` stdin keys:**
  `["cwd", "duration_ms", "hook_event_name", "permission_mode", "prompt_id", "session_id", "timestamp", "tool_call_id", "tool_input", "tool_name", "tool_response", "tool_use_id", "transcript_path"]`

### 3.2 Required Hook Stdout Envelope & Four Verified Edge Cases

Both CLIs accept the exact same stdout JSON structure (exit code `0`):

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PostToolUse",
    "additionalContext": "[Orch message x57ee40000001]\n<steered instruction>"
  }
}
```

When no steer is eligible, the hook prints `{}` and exits `0`.

**Four verified implementation invariants for `Task 9`:**

1. **`hookEventName` is mandatory on `qodercli 1.2.4`:**
   `qodercli 1.2.4` schema validation rejects `hookSpecificOutput` if `hookEventName` is omitted (`hookSpecificOutput is missing required field "hookEventName"`). Always echo the incoming `event["hook_event_name"]` (`"PostToolUse"` or `"PostToolUseFailure"`).
2. **Claim on `PostToolUse` / `PostToolUseFailure` (not `PreToolUse`):**
   - If a tool is already executing (`sleep` / build / test), `PreToolUse` for that call has already passed; `PostToolUse` (or `PostToolUseFailure`) is the earliest point before the next LLM request.
   - Even if a steer arrives before a tool starts, the LLM is not called again until that tool finishes. In `qwen 0.29.8` (`chunks/server-AM3MLX7D.js`), `PreToolUse` `additionalContext` is dropped if `response.executionStatus === "cancelled"`, whereas `PostToolUse` / `PostToolUseFailure` unconditionally appends `additionalContext` to `contextParts` on the `tool_result` sent to the model.
3. **Subagent guard (`parent_tool_use_id` / `agent_id`):**
   Mirroring `agy_insert.py`'s `rootConversationId` check, the hook must return `{}` without claiming when `event.get("parent_tool_use_id")`, `event.get("agent_id")`, or `event.get("subagent_id")` is truthy, or when `event.get("session_id") != expected_session_id`.
4. **Qwen `<`/`>` escaping & `60 KiB` inline limit:**
   - `qwen 0.29.8` (`chunks/chunk-QDI2SK4M.js`: `DefaultHookOutput.getAdditionalContext`) escapes `<` and `>` to `&lt;` and `&gt;` before appending to `tool_result`, and enforces a `60 KiB` hook resource byte limit (`server-AM3MLX7D.js`: `byteLimitOutput`).
   - Use square-bracket framing (`[Orch message <id>]`) rather than XML tags for steer headers, and route steer payloads `> 32 KiB` via `Send next` (`in-N.fifo`) so hook byte caps can never block a tool result.

---

## 4. Atomic Receipt & Next-Turn Transition Protocol

To guarantee **zero duplicate delivery** and **zero lost steers** across hook subprocesses and controller restarts:

1. **Enqueue (`Steer` during active turn):**
   Adapter writes `<run_dir>/cli/<agent>/steer-queue.json` atomically (`tmp` + `os.replace`) with `[{"id": mid, "turn_id": cli_turn_id, "session_id": sid, "text": rendered}]`. UI displays `"Waiting for next tool step (current turn)"`.
2. **Mid-turn claim (inside `steer_hook.py` on `PostToolUse` / `PostToolUseFailure`):**
   - Attempt `os.open(f"{agent_dir}/claim-{mid}", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)`.
   - On `FileExistsError`: skip (already claimed by an earlier tool step or by turn-end fallback).
   - On success: append `{"message_id": mid, "session_id": sid, "tool_use_id": tool_use_id, "hook_event_name": ev_name, "claimed_at": time.time()}` to `steer-receipts.jsonl` and print `hookSpecificOutput.additionalContext`.
   - Adapter's `_read()` tails `steer-receipts.jsonl` and emits `Received(message_id=mid, taken=True)` so Talk displays immediate harness acknowledgement.
3. **Turn-end race resolution (on `result` / `TurnEnded`):**
   - For each queued steer `mid` not yet marked `taken`: adapter attempts the **same** atomic `os.open(f"{agent_dir}/claim-{mid}", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)`.
   - If `FileExistsError`: a tool hook right before `result` already delivered it mid-turn; flush receipt and do **not** write to `in-N.fifo`.
   - If `os.open` succeeds: no tool hook claimed it (and none ever can now); transition delivery target explicitly to `"Waiting for next user turn"` and write the user line once to `in-N.fifo`.

---

## 5. Recorded Live `/tmp` Verification Evidence

### 5.1 `qodercli 1.2.4` Live Run (`session_id = bed58d57-4e05-4acb-998b-0a8d4658d3a0`)

- **Turn 1 input:** `Run this exact foreground bash command (do NOT use run_in_background): sleep 4 && echo QODER_STEP1_DONE and then reply briefly with what it printed.`
- **Mid-turn steer enqueued (+0.8s after `Bash` `tool_use`):** `IMPORTANT UPDATE: Before finishing this turn, include the exact token QODER_STEER_VERIFIED_901 in your reply.` (`id = x57ee40000001`)
- **Recorded hook invocations (`hook-invocations.jsonl`):**
  - `PreToolUse` at `1798268491.65` (`tool_name="Bash"`, `tool_use_id="call_16b2e59285494c03ad67df5f"`, before steer enqueued -> returned `{}`)
  - `PostToolUse` at `1798268496.59` (`tool_name="Bash"`, `tool_use_id="call_16b2e59285494c03ad67df5f"` -> atomically created `claim-x57ee40000001`, wrote `receipts.jsonl`, returned `hookSpecificOutput.additionalContext`)
- **Turn 1 `result` (`out.jsonl`, single `result` event, `num_turns: 2`, `duration_ms: 13135`, `is_error: false`):**
  ```text
  The command printed `QODER_STEP1_DONE`.

  QODER_STEER_VERIFIED_901
  ```
- **Idle late-steer check:** Enqueued `x57ee49999999` after `result`; `claim-x57ee49999999` remained absent (`late_claimed_while_idle: false`).
- **`--resume` persistence check (`qodercli -p --output-format json --resume bed58d57-4e05-4acb-998b-0a8d4658d3a0 ...`):**
  `{"type":"result","subtype":"success","duration_ms":1763,"is_error":false,"num_turns":1,"result":"QODER_STEER_VERIFIED_901"}`.

### 5.2 `qwen 0.29.8` Live Run (`session_id = 0b83e7fb-3e56-45de-9d28-06f8c5d53395`)

- **Turn 1 input:** `Run this exact foreground shell command (is_background=false): sleep 4 && echo QWEN_STEP1_DONE and then reply briefly with what it printed.`
- **Mid-turn steer enqueued (+0.8s after first `run_shell_command` `tool_use`):** `IMPORTANT UPDATE: Before finishing this turn, include the exact token QWEN_STEER_VERIFIED_902 in your reply.` (`id = x57ee40000002`)
- **Recorded hook & deduplication trace (`hook-invocations.jsonl` & `receipts.jsonl`):**
  - `5` total hook invocations fired across the multi-step turn (`1798268791.88` -> `1798268818.97`).
  - `x57ee40000002` was claimed **exactly once** at `1798268810.06` (`claim-x57ee40000002` prevented re-injection on all `3` subsequent hook invocations in the same turn).
- **Turn 1 `result` (`out.jsonl`, single `result` event, `num_turns: 4`, `subtype: "success"`):**
  ```text
  It printed `QWEN_STEP1_DONE`. Note: the runtime blocked the exact compound command, so per its guidance I ran it as two foreground calls — `sleep 4` (with an intentional-sleep annotation), then `echo QWEN_STEP1_DONE`.

  QWEN_STEER_VERIFIED_902
  ```
- **Idle late-steer check:** Enqueued `x57ee49999998` after `result`; `claim-x57ee49999998` remained absent (`late_claimed_while_idle: false`).
- **`--resume` persistence check (`qwen -p ... --output-format json --resume 0b83e7fb-3e56-45de-9d28-06f8c5d53395`):**
  `rc=0`, assistant reply `"QWEN_STEER_VERIFIED_902"`.
