"""Milestone reports live in the project, separate from the controller's run logs."""
from __future__ import annotations

import mimetypes
import json
import re
import shlex
import sys
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote, urlsplit

from ..boards import digest
from . import report_history


MAX_REPORT = 4 << 20
MAX_IMAGE = 20 << 20
IMAGE_TYPES = (".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif")
EMBED = re.compile(r"!\[\[([^\]\n|]+)(?:\|[^\]\n]*)?\]\]|!\[[^\]\n]*\]\((<[^>\n]+>|[^)\n]+)\)")
REPORT_SUFFIX = re.compile(r"[-_ ](?:实验报告|报告|report)\.md$", re.I)
REQUEST = "Ask the worker responsible for this milestone to summarize the results so far and write the report with the report skill."


def _inside(root: Path, path: Path) -> Path:
    try:
        relative = path.resolve().relative_to(root)
    except (OSError, RuntimeError, ValueError) as exc:
        raise ValueError("Invalid report path") from exc
    if not relative.parts or any(part.startswith(".") for part in relative.parts):
        raise ValueError("Invalid report path")
    return root / relative


@dataclass(frozen=True)
class Report:
    root: Path
    path: Path
    status: str
    run: str = ""
    milestone: str = ""
    checklist: str = ""

    def metadata(self) -> dict:
        return {"path": self.path.relative_to(self.root).as_posix(), "status": self.status}

    def read(self) -> str:
        if self.status != "ready" or not self.path.is_file() or self.path.stat().st_size > MAX_REPORT:
            raise ValueError("Report unavailable")
        return self.path.read_text(encoding="utf-8-sig")

    def document(self) -> dict:
        metadata = self.metadata()
        text = self.read()
        return {**metadata, "text": text, "digest": digest(metadata["path"] + "\0" + text),
                **report_history.freshness(self.root, self.run, self.milestone, metadata["path"], self.checklist)}

    def image(self, target: str) -> tuple[bytes, str]:
        if not any((match[1] or match[2]).strip(" <>") == target for match in EMBED.finditer(self.read())):
            raise ValueError("Not embedded")
        link = urlsplit(target)
        name = Path(unquote(link.path))
        if link.scheme or link.netloc or name.is_absolute() or not name.name:
            raise ValueError("Not a local image")
        for folder in (self.path.parent, self.root, self.root / "assets"):
            for ext in (("",) if name.suffix else IMAGE_TYPES):
                path = _inside(self.root, folder / (str(name) + ext))
                if path.suffix.lower() in IMAGE_TYPES and path.is_file() and path.stat().st_size <= MAX_IMAGE:
                    return path.read_bytes(), mimetypes.guess_type(path.name)[0] or "image/avif"
        raise ValueError("Image unavailable")


def catalog(state: dict, run_id: str) -> dict[str, Report]:
    run = state["run"]
    if run.get("id") != run_id or not re.fullmatch(r"[\w][\w.-]*", run_id) or not run.get("workspace"):
        raise ValueError("Unknown run")
    root = Path(run["workspace"]).resolve(strict=True)
    milestones = [item for item in state.get("milestones", []) if item["status"] != "dropped"]
    matches = {item["id"]: [] for item in milestones}
    for folder in ("reports", "subpages"):
        directory = root / folder
        if not directory.is_dir() or directory.is_symlink():
            continue
        for path in directory.iterdir():
            suffix = REPORT_SUFFIX.search(path.name)
            if not suffix or path.name.startswith("."):
                continue
            stem = path.name[:suffix.start()].strip().casefold()
            exact = [item for item in milestones if item["title"].strip().casefold() == stem]
            candidates = exact or [item for item in milestones if len(stem) >= 3 and
                                   re.match(re.escape(stem) + r"(?![a-z0-9])", item["title"].strip().casefold())]
            # A broad legacy name shared by several milestones does not identify
            # a report for any of them. Leave their run-scoped paths available.
            if len(candidates) == 1:
                matches[candidates[0]["id"]].append(path)
    entries = {}
    for key, candidates in matches.items():
        if not re.fullmatch(r"[\w][\w.-]*", key):
            continue
        default = root / "reports" / run_id / f"{key}.md"
        try:
            path = default
            if not default.exists() and candidates:
                if len(candidates) != 1 or candidates[0] is None:
                    raise ValueError("Ambiguous report")
                path = candidates[0]
            if _inside(root, path) != path:
                raise ValueError("Report is a symlink")
            status = "missing"
            if path.exists():
                status = "ready" if path.is_file() and path.stat().st_size <= MAX_REPORT else "blocked"
            item = next(item for item in milestones if item["id"] == key)
            entries[key] = Report(root, path, status, run_id, key, item.get("checklist_path") or "")
        except (OSError, ValueError):
            entries[key] = Report(root, default, "blocked")
    return entries


def request_command(state: dict, body: dict) -> dict:
    if not isinstance(body, dict) or not all(isinstance(body.get(field), str) and body[field].strip()
                                            for field in ("id", "run", "milestone", "request")):
        raise ValueError("Invalid request")
    key = body["milestone"]
    report = catalog(state, body["run"]).get(key)
    item = next((item for item in state["milestones"] if item["id"] == key), None)
    manager = next((agent for agent in state["agents"].values() if agent["role"] == "manager"), None)
    if not report or not item:
        raise ValueError("Unknown milestone")
    if not manager or manager["id"] in state.get("discussions", {}):
        raise ValueError("The manager is unavailable or in a discussion.")
    action = body.get("action", "generate")
    prompts = Path(__file__).with_name("prompts")
    if action == "generate" and report.status == "missing":
        template = prompts / "milestone-report.md"
    elif action in ("revise", "update") and report.status == "ready":
        document = report.document()
        if body.get("base") != document["digest"]:
            raise ValueError("Report changed")
        if action == "update" and not document["update_available"]:
            raise ValueError("Report is up to date")
        template = prompts / ("milestone-report-update.md" if action == "update" else "milestone-report-changes.md")
    else:
        raise ValueError("Request does not match report status")
    text = template.read_text(encoding="utf-8").strip().format(
        key=key, title=item["title"], request=body["request"].strip(), path=report.metadata()["path"],
        checklist=item.get("checklist_path") or "", generated_at=(
            document.get("generated_at") if action == "update" else None),
        new_items=json.dumps(document.get("new_completed_items", []), ensure_ascii=False) if action == "update" else "")
    if action in ("generate", "update"):
        command = ["env", "PYTHONPATH=" + str(Path(__file__).resolve().parents[2]), sys.executable,
                   "-m", "orch.runtime.report_history", "--workspace", str(report.root), "--run", body["run"],
                   "--milestone", key, "--path", report.metadata()["path"], "--checklist", report.checklist]
        text += ("\nHave the worker run this command immediately after finishing the report, before review "
                 "(and again immediately after any review edits), to record the actual report completion time; "
                 "do not run it when merely assigning "
                 "the work or after manual user edits:\n" + shlex.join(command))
    return {"type": "Chat", "id": body["id"], "agent": manager["id"], "text": text}
