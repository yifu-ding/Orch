"""Human explanations of background work, independent of the CLI's command preview."""
from __future__ import annotations

import re
import shlex

from .contracts import Snapshot, USER, redact


def shell_body(command: str) -> str:
    """Unwrap the executed shell that Codex records, without evaluating any shell code."""
    for _ in range(3):
        if re.match(r"\s*#", command):
            break
        try:
            args = shlex.split(command)
        except ValueError:
            break
        if not args or args[0].rsplit("/", 1)[-1] not in ("sh", "bash", "zsh", "dash", "ksh"):
            break
        index = next((i for i, arg in enumerate(args[1:], 1)
                      if re.fullmatch(r"-[a-zA-Z]*c[a-zA-Z]*", arg)), None)
        if index is None or index + 1 >= len(args):
            break
        command = args[index + 1]
    return command


def description(command: str, supplied: str = "") -> str:
    """Use a native tool description or the worker's explicit shell comment."""
    text = supplied
    if not text.strip():
        # A worker may prepare files before the actual background command. The final
        # standalone annotation describes that command, including a script it just wrote.
        matches = re.findall(r"^[ \t]*#[ \t]*job:[ \t]*(.+)$", shell_body(command), re.I | re.M)
        text = matches[-1] if matches else ""
    return redact(" ".join(text.split()))[:600]


def language(snap: Snapshot) -> str:
    """Language hint from the user's goal and messages, without sharing their contents with workers."""
    manager = snap.manager
    messages = [m.body for m in snap.messages.values()
                if m.sender == USER and manager and m.recipient == manager.id]
    return "Chinese" if re.search(r"[\u3400-\u9fff]", snap.run.goal + "\n" + "\n".join(messages)) else "English"


def instructions(snap: Snapshot) -> str:
    return (f"Describe each background job in one sentence in {language(snap)} before starting it: its purpose and, "
            "for a watcher, polling interval and exit condition. Always put it on the command's first line as "
            "`# job: explanation`; also set the tool's `description` when available.")
