"""Persist report completion receipts independently of Markdown modification times."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import fcntl
import json
from pathlib import Path
import re
import time

from .milestones import read_checklist


def completed(root: Path, checklist: str) -> list[str]:
    if not checklist:
        raise ValueError("Task board unavailable")
    path = (root / checklist).resolve(strict=True)
    path.relative_to(root.resolve())
    board = read_checklist(checklist, path.read_text(encoding="utf-8-sig"))
    if board.error:
        raise ValueError("Task board unavailable")
    counts: dict[str, int] = {}
    result = []
    for step in board.steps:
        for checked, text in step.items:
            identity = json.dumps([step.title, text], ensure_ascii=False)
            counts[identity] = counts.get(identity, 0) + 1
            if checked:
                result.append(identity + ":" + str(counts[identity]))
        if not step.items and step.done:
            result.append(json.dumps([step.title, "heading"], ensure_ascii=False))
    return result


@contextmanager
def history(root: Path, run: str):
    if not re.fullmatch(r"[\w][\w.-]*", run):
        raise ValueError("Invalid run")
    folder = root / ".orch" / "report-history"
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / (run + ".json")
    with (folder / (run + ".lock")).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            data = json.loads(path.read_text()) if path.exists() else {}
            before = json.dumps(data, sort_keys=True)
            yield data
            after = json.dumps(data, sort_keys=True, ensure_ascii=False)
            if json.dumps(data, sort_keys=True) != before:
                temp = path.with_suffix(".tmp")
                temp.write_text(after, encoding="utf-8")
                temp.replace(path)
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


def _observe(entry: dict, checked: list[str], now: float) -> None:
    previous = set(entry.get("checked", []))
    times = entry.setdefault("completed_at", {})
    for key in checked:
        if key not in previous:
            times[key] = now
    entry["checked"] = checked


def observe(state: dict) -> None:
    run = state.get("run", {})
    if not run.get("workspace") or not run.get("id"):
        return
    root = Path(run["workspace"]).resolve()
    boards = []
    for item in state.get("milestones", []):
        if item.get("status") == "dropped":
            continue
        try:
            boards.append((item["id"], completed(root, item.get("checklist_path", ""))))
        except (OSError, ValueError):
            continue
    if boards:
        with history(root, run["id"]) as data:
            for key, checked in boards:
                _observe(data.setdefault(key, {}), checked, time.time())


def labels(items: list[str]) -> list[str]:
    result = []
    for item in items:
        identity = item.rsplit(":", 1)[0] if not item.endswith("]") else item
        section, text = json.loads(identity)
        result.append(section + ": " + text)
    return result


def freshness(root: Path, run: str, key: str, path: str, checklist: str) -> dict:
    try:
        checked = completed(root, checklist)
    except (OSError, ValueError):
        return {"generated_at": None, "update_available": False, "update_reason": "Task board unavailable."}
    with history(root, run) as data:
        entry = data.setdefault(key, {})
        _observe(entry, checked, time.time())
        receipt = entry.get("report", {})
        if receipt.get("path") != path or not receipt.get("generated_at"):
            return {"generated_at": None, "update_available": True,
                    "new_completed_items": labels(checked),
                    "update_reason": "No generation record for this report; update once to establish it."}
        generated = receipt["generated_at"]
        new = [key for key in checked if entry["completed_at"].get(key, 0) > generated]
        return {"generated_at": generated, "update_available": bool(new), "new_completed_count": len(new),
                "new_completed_items": labels(new),
                "update_reason": "Newly completed rubric items are available." if new else "Report is up to date."}


def record(root: Path, run: str, key: str, path: str, checklist: str) -> None:
    from .reports import _inside, MAX_REPORT
    root = root.resolve(strict=True)
    report = _inside(root, root / path)
    if report.suffix.lower() != ".md" or not report.is_file() or report.stat().st_size > MAX_REPORT:
        raise ValueError("Report unavailable")
    report.read_text(encoding="utf-8-sig")
    try:
        checked = completed(root, checklist)
    except (OSError, ValueError):
        checked = []  # Reports can be generated before a task board exists.
    with history(root, run) as data:
        entry = data.setdefault(key, {})
        now = time.time()
        _observe(entry, checked, now)
        receipt = {"path": report.relative_to(root).as_posix(), "generated_at": now, "checked": checked}
        entry.setdefault("generations", []).append(receipt)
        entry["report"] = receipt


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("workspace", "run", "milestone", "path", "checklist"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    record(Path(args.workspace), args.run, args.milestone, args.path, args.checklist)


if __name__ == "__main__":
    main()
