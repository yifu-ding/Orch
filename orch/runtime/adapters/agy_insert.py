"""Antigravity PreInvocation hook. Runs in the CLI process environment, once per model step."""
import json
import re
import sys
from pathlib import Path


def insert_steps(root: Path, event: dict) -> list:
    # A new turn (or a subagent) must never collect an earlier turn's request.
    conv = event.get("conversationId")
    if not conv or event.get("invocationNum", 0) < 1 or event.get("rootConversationId", conv) != conv:
        return []
    agent_dir = root.parent
    agent = agent_dir.name
    snap = json.loads((agent_dir.parents[1] / "state.json").read_text())["runtime"]["snap"]
    a = snap["agents"][agent]
    turn = snap["turns"].get(agent, {})
    session = a["sessions"].get(a["session_key"], {})
    if (turn.get("status") != "running" or session.get("session_id") != conv
            or (a.get("proc") or {}).get("stream", "") + ".insert" != root.name
            or a["holds"] or a["stopped_by_user"] or a.get("switch") or a.get("retry")
            or a["lifecycle"] != "open" or agent in snap["terminals"]):
        return []
    steps = []
    for m in sorted(snap["messages"].values(), key=lambda row: row["seq"]):
        if (m.get("insert_turn") != turn["id"] or m["recipient"] != agent or m["status"] != "waiting"
                or m.get("when_idle") or m["holds"] or m["drop"] or m["sent_at"] or not re.fullmatch(r"[a-zA-Z0-9_-]+", m["id"])):
            continue
        mid = m["id"]
        try:
            (root / ("claim-" + mid)).touch(exist_ok=False)
        except FileExistsError:
            continue
        steps.append({"userMessage": f"[Orch message {mid}]\n{m['rendered']}"})
    return steps


if __name__ == "__main__":
    print(json.dumps({"injectSteps": insert_steps(Path(sys.argv[1]), json.load(sys.stdin))}))
