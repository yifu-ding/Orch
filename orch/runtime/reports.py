"""Generate and revise project reports through the existing Orch chat queue."""
from __future__ import annotations

import hashlib
import re
from pathlib import Path


def describe(state: dict, scope: str, key: str) -> dict:
    run = state.get("run") or {}
    rid = run.get("id") or ""
    if not run.get("workspace") or not all(isinstance(x, str) and re.fullmatch(r"[\w][\w.-]*", x)
                                           for x in (rid, key)):
        raise ValueError("Invalid run or report ID")
    root = Path(run["workspace"]).resolve(strict=True)
    if scope == "assignment":
        item = (state.get("work_board") or {}).get("items", {}).get(key)
        stages = [x for x in state["work_board"]["items"].values() if not x.get("parent")]
        legacy = root / "reports" / rid / f"{key}.md"
        path = (legacy if not state.get("milestones") and re.fullmatch(r"m[0-9]+", key)
                else root / "reports" / rid / "assignments" / f"{key}.md")
    elif scope == "milestone":
        stages = [m for m in state.get("milestones", []) if m.get("status") != "dropped"]
        item = next((m for m in stages if m["id"] == key), None)
        path = root / "reports" / rid / f"{key}.md"
    elif scope == "project" and key == "project":
        item = {"title": "Project goal"}
        path = root / "reports" / rid / "project" / "report.md"
    else:
        raise ValueError("Unknown report scope")
    if not item or item.get("status") == "dropped":
        raise ValueError("Unknown task or milestone")
    if scope != "project" and path.parent == root / "reports" / rid and not path.exists():
        # Preserve unambiguous, title-based v1 reports.
        matches = []
        for folder in (root / "reports", root / "subpages"):
            if folder.is_symlink() or not folder.is_dir():
                continue
            for candidate in folder.iterdir():
                suffix = re.search(r"[-_ ](?:实验报告|报告|report)\.md$", candidate.name, re.I)
                if suffix and not candidate.name.startswith("."):
                    stem = candidate.name[:suffix.start()].strip().casefold()
                    if stem and stem == item["title"].strip().casefold():
                        matches.append(candidate)
        if matches:
            if len(matches) != 1 or sum(m["title"].strip().casefold() == item["title"].strip().casefold() for m in stages) != 1:
                raise ValueError("Ambiguous legacy report")
            path = matches[0]
    if path.resolve() != path or path.is_symlink() or (path.exists() and not path.is_file()):
        raise ValueError("Unsafe report path")
    version = ""
    if path.exists():
        if path.stat().st_size > 4 << 20:
            raise ValueError("Report exceeds 4 MiB")
        version = hashlib.sha256(path.read_bytes()).hexdigest()
    return {"run": rid, "path": path.relative_to(root).as_posix(), "version": version,
            "title": item.get("title") or key, "checklist": item.get("checklist_path") or "",
            "skill": (Path.home() / ".codex/skills/report/SKILL.md").is_file()}


def request_command(state: dict, body: dict) -> dict:
    if not isinstance(body, dict) or not all(isinstance(body.get(k), str)
                                             for k in ("id", "scope", "key", "request")) or not body["id"]:
        raise ValueError("Invalid report request")
    scope, key = body["scope"], body["key"]
    info = describe(state, scope, key)
    if not info["skill"]:
        raise ValueError("Install ~/.codex/skills/report/SKILL.md on the controller first")
    if any(body.get(k) != info[k] for k in ("run", "version", "path", "title")):
        raise ValueError("Report or task changed. Reopen the report menu.")
    agents = state.get("agents") or {}
    manager = next((aid for aid, a in agents.items() if a.get("role") == "manager" and a.get("lifecycle", "open") == "open"), None)
    workers = [aid for aid, a in agents.items() if a.get("role") == "worker" and a.get("lifecycle", "open") == "open"]
    if scope == "assignment":
        assigned = state["work_board"]["items"][key].get("assignees") or []
        workers = [aid for aid in workers if aid in assigned] or workers
    recipient = manager or (workers[0] if len(workers) == 1 else None)
    if not recipient or recipient in (state.get("discussions") or {}):
        raise ValueError("A manager or one responsible worker must be available")
    task = ("请将要求原样转给负责此项工作的 Worker。" if manager else "")
    if scope == "assignment":
        children = [x["id"] for x in state["work_board"]["items"].values() if x.get("parent") == key]
        if children:
            task += "本任务组包含以下子任务，请逐项查看任务与评分标准。" + "、".join(children) + "。"
    action = ("先读原报告，在原文件中补充上次成稿后新完成的内容和结果，保留未涉及的段落和图表引用，不另建文件。"
              if info["version"] else "按当前进度新建报告。如果已有文件，停止并说明，勿覆盖。")
    text = (f"[{scope} {key} · {info['title']}]\n{task}请先通读 ~/.codex/skills/report/SKILL.md 并按其要求"
            f"阅读相关章节，写中文 Markdown 报告。项目内路径为 {info['path']}。{action}\n"
            f"对照任务清单 {info['checklist']} 和现有证据，区分已完成、进行中和计划中的工作。"
            "图片用相对路径。不启动或重跑实验，不改变任务或里程碑状态。配对 Critic 只检查格式和文风。"
            "完成后告知修改内容和路径。")
    if body["request"].strip():
        text += "\n用户补充要求\n" + body["request"].strip()
    return {"type": "Chat", "id": body["id"], "agent": recipient, "text": text, "delivery": "send_next"}
