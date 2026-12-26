"""Antigravity PreInvocation hook. Runs in the CLI process environment, once per model step."""
import json
import re
import sys
import time
from pathlib import Path


def _append_receipt(root: Path, mid: str, conv: str) -> None:
    try:
        with open(root / "steer-receipts.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps({
                "id": mid,
                "at": time.time(),
                "backend": "agy",
                "conversation_id": conv,
                "delivery_target": "steer",
                "receipt": "claimed_mid_turn",
            }) + "\n")
            f.flush()
    except OSError:
        pass


def insert_steps(root: Path, event: dict) -> list:
    # A new turn (or a subagent) must never collect an earlier turn's request.
    conv = event.get("conversationId")
    if not conv or event.get("invocationNum", 0) < 1 or event.get("rootConversationId", conv) != conv:
        return []
    agent_dir = root.parent
    agent = agent_dir.name
    steps = []
    seen = set()

    # 1. Adapter-local steer queue (<hook_root>/steer-queue.json)
    q_path = root / "steer-queue.json"
    if q_path.is_file():
        try:
            q_data = json.loads(q_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            q_data = {}
        for row in (q_data.get("items") or []) if isinstance(q_data, dict) else []:
            if not isinstance(row, dict):
                continue
            mid = str(row.get("id") or "").strip()
            body = str(row.get("text") or "")
            if not mid or mid in seen or not body or not re.fullmatch(r"[a-zA-Z0-9_-]+", mid):
                continue
            seen.add(mid)
            try:
                (root / ("claim-" + mid)).touch(exist_ok=False)
            except FileExistsError:
                continue
            _append_receipt(root, mid, str(conv))
            steps.append({"userMessage": f"[Orch message {mid}]\n{body}"})

    # 2. Controller state.json `insert_turn` messages (<run_dir>/state.json)
    state_file = agent_dir.parents[1] / "state.json" if len(agent_dir.parents) >= 2 else None
    if state_file is None or not state_file.is_file():
        return steps
    snap = json.loads(state_file.read_text())["runtime"]["snap"]
    a = snap["agents"][agent]
    turn = snap["turns"].get(agent, {})
    session = a["sessions"].get(a["session_key"], {})
    if (turn.get("status") != "running" or session.get("session_id") != conv
            or (a.get("proc") or {}).get("stream", "") + ".insert" != root.name
            or a["holds"] or a["stopped_by_user"] or a.get("switch") or a.get("retry")
            or a["lifecycle"] != "open" or agent in snap["terminals"]):
        return steps
    for m in sorted(snap["messages"].values(), key=lambda row: row["seq"]):
        mid = m["id"]
        if (mid in seen or m.get("insert_turn") != turn["id"] or m["recipient"] != agent or m["status"] != "waiting"
                or m.get("when_idle") or m["holds"] or m["drop"] or m["sent_at"]
                or not re.fullmatch(r"[a-zA-Z0-9_-]+", mid)):
            continue
        seen.add(mid)
        try:
            (root / ("claim-" + mid)).touch(exist_ok=False)
        except FileExistsError:
            continue
        _append_receipt(root, mid, str(conv))
        steps.append({"userMessage": f"[Orch message {mid}]\n{m['rendered']}"})
    return steps


if __name__ == "__main__":
    print(json.dumps({"injectSteps": insert_steps(Path(sys.argv[1]), json.load(sys.stdin))}))
