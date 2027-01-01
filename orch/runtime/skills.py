"""Global + Project Orch-managed skill libraries, native harness discovery, catalog & resolver.

Implements Task 7 (D3, OQ-5, OQ-12 SC-8, FQ-6.2 — B, W6):
- Orch-managed skill CRUD in both Global (`~/.orch/skills/<name>/SKILL.md`) and Project
  (`<workspace>/.orch/skills/<name>/SKILL.md`) libraries with `Project > Global` precedence.
- Strict containment: edits and deletions are restricted exclusively to Orch's Global and Project
  skill libraries; native harness skills are strictly read-only.
- Read-only discovery of native harness skills across project and user home roots with distinct
  source tags (`orch_project`, `orch_global`, `claude`, `codex`, `agy`, `opencode`, `qwen`,
  `qoder`, `agents`, etc.).
- Compact Manager system-prompt catalog formatter (`format_manager_skill_catalog`).
- Cross-harness `SKILL.md` resolver (`resolve_skills_for_harness`) supporting per-agent active
  skills (`SC-8`) and per-message skill attachments across harness switches.
"""
from __future__ import annotations

import errno
import io
import os
import re
import shutil
import stat
import tempfile
import time
import zipfile
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence, Set, Tuple, Union

import yaml

SCOPE_PROJECT = "project"
SCOPE_GLOBAL = "global"
SCOPE_BUILTIN = "builtin"
MANAGED_SCOPES = (SCOPE_PROJECT, SCOPE_GLOBAL)

SOURCE_ORCH_PROJECT = "orch_project"
SOURCE_ORCH_GLOBAL = "orch_global"
SOURCE_ORCH_BUILTIN = "orch_builtin"
MANAGED_SOURCE_TAGS = (SOURCE_ORCH_PROJECT, SOURCE_ORCH_GLOBAL)

SOURCE_CATEGORY_USER = "user"
SOURCE_CATEGORY_ORCH_BUILTIN = "orch_builtin"
SOURCE_CATEGORY_HARNESS_BUILTIN = "harness_builtin"

SKILL_FILENAME = "SKILL.md"
SKILL_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")
MAX_SKILL_SOURCE_BYTES = 1_048_576
MAX_SKILL_ZIP_BYTES = 10 * 1024 * 1024
MAX_SKILL_ZIP_UNCOMPRESSED_BYTES = 32 * 1024 * 1024
MAX_SKILL_ZIP_FILES = 500
_SKILL_SLUG_SANITIZE_RE = re.compile(r"[^A-Za-z0-9_.-]+")
_FRONTMATTER_RE = re.compile(r"\A\ufeff?---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|\Z)", re.DOTALL)
_HEADING_RE = re.compile(r"^#\s+(.+?)\s*$")
_KEY_VALUE_RE = re.compile(r"^([A-Za-z0-9_-]+):\s*(.*)$")

CATALOG_MAX_CHARS = 12_000
DESCRIPTION_SUMMARY_MAX_CHARS = 220

HARNESS_IDS = ("claude", "codex", "agy", "opencode", "qwen", "qoder")
HARNESS_ALIASES: Dict[str, str] = {
    "claude": "claude",
    "claude-code": "claude",
    "codex": "codex",
    "codex-cli": "codex",
    "agy": "agy",
    "antigravity": "agy",
    "antigravity-cli": "agy",
    "gemini": "agy",
    "opencode": "opencode",
    "open-code": "opencode",
    "qwen": "qwen",
    "qwen-code": "qwen",
    "qoder": "qoder",
    "qodercli": "qoder",
    "qoder-cli": "qoder",
}


class SkillError(Exception):
    """Base error for skill validation, lookup, or filesystem operations."""


class SkillValidationError(SkillError):
    """Raised when a skill name, scope, path, or SKILL.md payload is invalid."""


class SkillNotFoundError(SkillError):
    """Raised when a requested skill does not exist."""


class SkillConflictError(SkillError):
    """Raised when creating/installing a skill that already exists without overwrite=True."""


class SkillPermissionError(SkillError):
    """Raised when attempting to modify or delete a non-Orch or escaped skill path."""


@dataclass(frozen=True)
class SkillRootSpec:
    """One skill root scanned during discovery, ordered from highest to lowest precedence."""

    source_tag: str
    source_label: str
    scope: str  # "project" | "global" | "native_project" | "native_home" | "native_builtin" | "custom"
    harness: str  # "orch" | "claude" | "codex" | "agy" | "opencode" | "qwen" | "qoder" | "shared"
    path: Path
    editable: bool = False
    precedence: int = 100


@dataclass(frozen=True)
class SkillEntry:
    """Metadata for a discovered or Orch-managed skill."""

    id: str
    name: str
    slug: str
    description: str
    path: str
    skill_file: str
    canonical_file: str
    scope: str
    source_tag: str
    source_label: str
    harness: str
    native_harnesses: Tuple[str, ...] = ()
    co_source_tags: Tuple[str, ...] = ()
    editable: bool = False
    manual_only: bool = False
    updated_at: float = 0.0
    shadowed: bool = False
    precedence: int = 100

    def to_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "slug": self.slug,
            "description": self.description,
            "path": self.path,
            "skill_file": self.skill_file,
            "canonical_file": self.canonical_file,
            "scope": normalize_skill_scope(self.scope, self.source_tag),
            "source_tag": self.source_tag,
            "source_category": classify_skill_source(self),
            "source_label": self.source_label,
            "harness": self.harness,
            "native_harnesses": list(self.native_harnesses),
            "co_source_tags": list(self.co_source_tags),
            "editable": self.editable,
            "manual_only": self.manual_only,
            "updated_at": self.updated_at,
            "shadowed": self.shadowed,
        }


@dataclass(frozen=True)
class ResolvedSkill:
    """Resolution outcome for an active or per-message skill on a target harness."""

    requested: str
    resolved: bool
    name: str = ""
    slug: str = ""
    description: str = ""
    skill_file: str = ""
    directory: str = ""
    source_tag: str = ""
    source_label: str = ""
    scope: str = ""
    target_harness: str = ""
    mode: str = ""  # "orch_project" | "orch_global" | "native" | "native_equivalent" | "cross_harness_file" | "unresolved"
    error: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return {
            "requested": self.requested,
            "resolved": self.resolved,
            "name": self.name,
            "slug": self.slug,
            "description": self.description,
            "skill_file": self.skill_file,
            "directory": self.directory,
            "source_tag": self.source_tag,
            "source_category": classify_skill_source(self),
            "source_label": self.source_label,
            "scope": normalize_skill_scope(self.scope, self.source_tag),
            "target_harness": self.target_harness,
            "mode": self.mode,
            "error": self.error,
        }


def normalize_skill_scope(scope: str, source_tag: str = "") -> str:
    """Normalize any raw skill scope/source_tag to 'global', 'project', or 'builtin'."""
    s = (scope or "").strip().lower()
    t = (source_tag or "").strip().lower()
    if t == SOURCE_ORCH_BUILTIN or t.endswith("_builtin") or s in (SCOPE_BUILTIN, "native_builtin", "orch_builtin"):
        return SCOPE_BUILTIN
    if s in (SCOPE_PROJECT, "native_project") or t.endswith("_project"):
        return SCOPE_PROJECT
    return SCOPE_GLOBAL


def classify_skill_source(entry: SkillEntry) -> str:
    """Classify a skill for UI filtering: 'user', 'orch_builtin', or 'harness_builtin'."""
    if entry.source_tag in MANAGED_SOURCE_TAGS or (entry.editable and entry.scope in MANAGED_SCOPES):
        return SOURCE_CATEGORY_USER
    if entry.source_tag == SOURCE_ORCH_BUILTIN or entry.scope == SOURCE_ORCH_BUILTIN:
        return SOURCE_CATEGORY_ORCH_BUILTIN
    return SOURCE_CATEGORY_HARNESS_BUILTIN


def normalize_harness(harness: str) -> str:
    raw = (harness or "").strip().lower()
    return HARNESS_ALIASES.get(raw, raw)


def validate_skill_name(name: str) -> str:
    """Validate a managed skill directory slug; prevents traversal and hidden/system collisions."""
    cleaned = (name or "").strip()
    if not cleaned:
        raise SkillValidationError("Skill name must not be empty.")
    if "/" in cleaned or "\\" in cleaned or "\x00" in cleaned or ".." in cleaned:
        raise SkillValidationError(
            f"Invalid skill name {name!r}: path separators and '..' are not allowed."
        )
    if not SKILL_NAME_RE.fullmatch(cleaned):
        raise SkillValidationError(
            f"Invalid skill name {name!r}: use 1-128 letters, digits, '.', '_' or '-', starting with a letter or digit."
        )
    return cleaned


def _validate_managed_scope(scope: str) -> str:
    norm = (scope or "").strip().lower()
    if norm in ("orch_project", "project", "repo", "workspace"):
        return SCOPE_PROJECT
    if norm in ("orch_global", "global", "home", "user"):
        return SCOPE_GLOBAL
    if norm in HARNESS_ALIASES or norm.startswith(("native", "claude", "codex", "agy", "opencode", "qwen", "qoder", "agents", "custom")):
        raise SkillPermissionError(
            f"Cannot modify skill in non-Orch scope {scope!r}: Orch edits and deletions are restricted to 'project' (<workspace>/.orch/skills) and 'global' (~/.orch/skills)."
        )
    raise SkillValidationError(
        f"Unknown skill scope {scope!r}; expected 'project' or 'global'."
    )


def _managed_root(
    scope: str,
    *,
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
) -> Tuple[str, Path]:
    norm_scope = _validate_managed_scope(scope)
    if norm_scope == SCOPE_PROJECT:
        if not workspace:
            raise SkillValidationError("workspace path is required for project-scoped Orch skills.")
        return SCOPE_PROJECT, Path(workspace).expanduser().resolve() / ".orch" / "skills"
    base_home = Path(home_dir).expanduser().resolve() if home_dir else Path.home().resolve()
    return SCOPE_GLOBAL, base_home / ".orch" / "skills"


def _is_strictly_inside(child: Path, parent: Path) -> bool:
    try:
        rel = child.relative_to(parent)
    except ValueError:
        return False
    return rel != Path(".") and ".." not in rel.parts


def _managed_roots_resolved(
    *,
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
) -> Dict[str, Path]:
    roots: Dict[str, Path] = {}
    if workspace:
        roots[SCOPE_PROJECT] = (Path(workspace).expanduser().resolve() / ".orch" / "skills").resolve()
    base_home = Path(home_dir).expanduser().resolve() if home_dir else Path.home().resolve()
    roots[SCOPE_GLOBAL] = (base_home / ".orch" / "skills").resolve()
    return roots


def _validate_relative_asset_path(rel_path: str) -> Path:
    raw = (rel_path or "").strip()
    if not raw or "\x00" in raw or raw.startswith(("/", "\\")):
        raise SkillValidationError(f"Invalid relative skill file path {rel_path!r}.")
    p = Path(raw)
    if p.is_absolute() or any(part in ("", ".", "..") for part in p.parts):
        raise SkillValidationError(f"Skill asset path {rel_path!r} must stay within the skill directory.")
    return p


def _fallback_frontmatter_dict(raw_yaml: str) -> Dict[str, Any]:
    """Lenient line parser when SKILL.md frontmatter contains unquoted colons that PyYAML rejects."""
    data: Dict[str, Any] = {}
    lines = raw_yaml.splitlines()
    idx = 0
    while idx < len(lines):
        m = _KEY_VALUE_RE.match(lines[idx])
        if not m:
            idx += 1
            continue
        key, val = m.group(1), m.group(2).strip()
        if val in ("|", ">", "|-", ">-", "|+", ">+"):
            block: List[str] = []
            idx += 1
            while idx < len(lines) and (not lines[idx].strip() or lines[idx][0].isspace()):
                block.append(lines[idx].strip())
                idx += 1
            data[key] = " ".join(x for x in block if x).strip()
            continue
        if (val.startswith('"') and val.endswith('"')) or (val.startswith("'") and val.endswith("'")):
            val = val[1:-1]
        data[key] = val
        idx += 1
    return data


def parse_skill_markdown(markdown: str, fallback_name: str = "") -> Dict[str, Any]:
    """Extract `{name, description, manual_only, body, frontmatter}` from a SKILL.md document."""
    text = (markdown or "").lstrip("\ufeff")
    frontmatter: Dict[str, Any] = {}
    body = text
    m = _FRONTMATTER_RE.match(text)
    if m:
        raw_fm = m.group(1)
        body = text[m.end():]
        try:
            loaded = yaml.safe_load(raw_fm)
            if isinstance(loaded, dict):
                frontmatter = loaded
            else:
                frontmatter = _fallback_frontmatter_dict(raw_fm)
        except yaml.YAMLError:
            frontmatter = _fallback_frontmatter_dict(raw_fm)

    raw_name = frontmatter.get("name")
    declared_name = str(raw_name).strip() if isinstance(raw_name, (str, int, float)) and str(raw_name).strip() else ""
    raw_desc = frontmatter.get("description")
    declared_desc = " ".join(str(raw_desc).split()) if isinstance(raw_desc, (str, int, float)) and str(raw_desc).strip() else ""

    disable_inv = frontmatter.get("disable-model-invocation")
    if disable_inv is None:
        disable_inv = frontmatter.get("disable_model_invocation")
    manual_only = (
        disable_inv is True
        or (isinstance(disable_inv, str) and disable_inv.strip().lower() == "true")
    )

    heading = ""
    paragraph_lines: List[str] = []
    paragraph_done = bool(declared_desc)
    in_fence = False
    fence_marker = ""

    if not declared_name or not declared_desc:
        for line in body.splitlines():
            stripped = line.strip()
            if stripped.startswith(("```", "~~~")):
                marker = stripped[:3]
                if not in_fence:
                    in_fence, fence_marker = True, marker
                elif marker == fence_marker:
                    in_fence, fence_marker = False, ""
                if paragraph_lines:
                    paragraph_done = True
                continue
            if in_fence:
                continue
            if not declared_name and not heading and stripped.startswith("#"):
                hm = _HEADING_RE.match(stripped)
                if hm:
                    heading = hm.group(1).strip()
            if not paragraph_done:
                if not stripped or stripped.startswith("#"):
                    if paragraph_lines:
                        paragraph_done = True
                else:
                    paragraph_lines.append(stripped)
                    if sum(len(x) for x in paragraph_lines) > 240:
                        paragraph_done = True
            if (declared_name or heading) and paragraph_done:
                break

    name = declared_name or heading or fallback_name
    description = declared_desc or " ".join(paragraph_lines).strip()
    return {
        "name": name,
        "description": description,
        "manual_only": manual_only,
        "body": body,
        "frontmatter": frontmatter,
    }


def render_skill_markdown(
    *,
    name: str,
    description: str = "",
    body: str = "",
    content: Optional[str] = None,
    manual_only: bool = False,
) -> str:
    """Build or normalize a SKILL.md string ensuring valid frontmatter name and description."""
    if content is not None:
        parsed = parse_skill_markdown(content, fallback_name=name)
        if _FRONTMATTER_RE.match(content.lstrip("\ufeff")):
            # Preserve user-authored frontmatter & body verbatim if it already carries frontmatter;
            # inject name/description only if frontmatter lacked `name`.
            if parsed["frontmatter"].get("name"):
                return content if content.endswith("\n") else content + "\n"
        body = parsed["body"] if _FRONTMATTER_RE.match(content.lstrip("\ufeff")) else content
        description = description or parsed["description"]
        manual_only = manual_only or parsed["manual_only"]

    fm: Dict[str, Any] = {"name": name}
    if description:
        fm["description"] = description
    if manual_only:
        fm["disable-model-invocation"] = True
    fm_yaml = yaml.safe_dump(fm, sort_keys=False, allow_unicode=True, width=1000).strip()
    clean_body = (body or "").lstrip("\r\n")
    if clean_body and not clean_body.endswith("\n"):
        clean_body += "\n"
    return f"---\n{fm_yaml}\n---\n\n{clean_body}" if clean_body else f"---\n{fm_yaml}\n---\n"


def _atomic_write_bytes(path: Path, payload: bytes, mode: int = 0o644) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(payload)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def build_skill_roots(
    *,
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
    extra_roots: Sequence[Union[str, Path]] = (),
) -> List[SkillRootSpec]:
    """Ordered list of Orch-managed and read-only native harness skill roots (`Project > Global > Native`)."""
    home = Path(home_dir).expanduser().resolve() if home_dir else Path.home().resolve()
    ws = Path(workspace).expanduser().resolve() if workspace else None
    roots: List[SkillRootSpec] = []

    # 1. Orch-managed libraries: Project > Global (strictly editable by Orch)
    if ws is not None:
        roots.append(
            SkillRootSpec(
                source_tag=SOURCE_ORCH_PROJECT,
                source_label="Orch (Project)",
                scope=SCOPE_PROJECT,
                harness="orch",
                path=ws / ".orch" / "skills",
                editable=True,
                precedence=10,
            )
        )
    roots.append(
        SkillRootSpec(
            source_tag=SOURCE_ORCH_GLOBAL,
            source_label="Orch (Global)",
            scope=SCOPE_GLOBAL,
            harness="orch",
            path=home / ".orch" / "skills",
            editable=True,
            precedence=20,
        )
    )

    # 2. Read-only project-level native harness roots
    if ws is not None:
        project_native = (
            ("agents_project", "Agents (Project)", "shared", ws / ".agents" / "skills", 30),
            ("claude_project", "Claude (Project)", "claude", ws / ".claude" / "skills", 31),
            ("codex_project", "Codex (Project)", "codex", ws / ".codex" / "skills", 32),
            ("agy_project", "AGY (Project)", "agy", ws / ".gemini" / "skills", 33),
            ("opencode_project", "OpenCode (Project)", "opencode", ws / ".opencode" / "skills", 34),
            ("qwen_project", "Qwen (Project)", "qwen", ws / ".qwen" / "skills", 35),
            ("qoder_project", "Qoder (Project)", "qoder", ws / ".qoder" / "skills", 36),
        )
        for tag, label, harness, path, prec in project_native:
            roots.append(
                SkillRootSpec(
                    source_tag=tag,
                    source_label=label,
                    scope="native_project",
                    harness=harness,
                    path=path,
                    editable=False,
                    precedence=prec,
                )
            )

    # 3. Read-only user-home native harness roots
    xdg_cfg = Path(os.environ.get("XDG_CONFIG_HOME") or (home / ".config")).expanduser()
    xdg_data = Path(os.environ.get("XDG_DATA_HOME") or (home / ".local" / "share")).expanduser()
    # When a custom home_dir is supplied (e.g. in isolated tests), keep XDG paths under that home_dir.
    if home_dir is not None:
        xdg_cfg = home / ".config"
        xdg_data = home / ".local" / "share"

    home_native = (
        ("agents", "Agents", "shared", home / ".agents" / "skills", 50),
        ("claude", "Claude", "claude", home / ".claude" / "skills", 51),
        ("codex", "Codex", "codex", home / ".codex" / "skills", 52),
        ("agy", "AGY", "agy", home / ".gemini" / "skills", 53),
        ("agy_cli", "AGY", "agy", home / ".gemini" / "antigravity-cli" / "skills", 54),
        ("opencode", "OpenCode", "opencode", xdg_cfg / "opencode" / "skills", 55),
        ("opencode_data", "OpenCode", "opencode", xdg_data / "opencode" / "skills", 56),
        ("qwen", "Qwen", "qwen", home / ".qwen" / "skills", 57),
        ("qoder", "Qoder", "qoder", home / ".qoder" / "skills", 58),
        ("agy_builtin", "AGY (Built-in)", "agy", home / ".gemini" / "antigravity-cli" / "builtin" / "skills", 70),
    )
    for tag, label, harness, path, prec in home_native:
        roots.append(
            SkillRootSpec(
                source_tag=tag,
                source_label=label,
                scope="native_builtin" if tag.endswith("_builtin") else "native_home",
                harness=harness,
                path=path,
                editable=False,
                precedence=prec,
            )
        )

    # 4. Optional read-only extra roots (e.g. settings.yaml `skill_roots`)
    for idx, raw_extra in enumerate(extra_roots or ()):
        if not raw_extra:
            continue
        ep = Path(raw_extra).expanduser().resolve()
        roots.append(
            SkillRootSpec(
                source_tag=f"custom_{idx + 1}" if len(extra_roots) > 1 else "custom",
                source_label=f"Custom ({ep.name})",
                scope="custom",
                harness="shared",
                path=ep,
                editable=False,
                precedence=80 + idx,
            )
        )

    return roots


def _iter_skill_files_in_root(root_path: Path) -> List[Tuple[str, Path, Path]]:
    """Return `(slug, skill_dir, skill_md)` for direct `<root>/<slug>/SKILL.md` directories."""
    if not root_path.exists() or not root_path.is_dir():
        return []
    found: List[Tuple[str, Path, Path]] = []
    try:
        entries = sorted(os.scandir(root_path), key=lambda e: e.name.lower())
    except OSError:
        return []
    for entry in entries:
        if entry.name.startswith("."):
            continue
        entry_path = root_path / entry.name
        try:
            if not entry_path.is_dir():
                continue
        except OSError:
            continue
        md_path = entry_path / SKILL_FILENAME
        try:
            if md_path.is_file():
                found.append((entry.name, entry_path, md_path))
        except OSError:
            continue
    return found


class _DiscoveryCache:
    def __init__(self) -> None:
        self._entries: Dict[Tuple[Any, ...], Tuple[Tuple[Any, ...], List[SkillEntry]]] = {}

    def invalidate(self) -> None:
        self._entries.clear()

    def get(self, key: Tuple[Any, ...], signature: Tuple[Any, ...]) -> Optional[List[SkillEntry]]:
        cached = self._entries.get(key)
        if cached is not None and cached[0] == signature:
            return list(cached[1])
        return None

    def put(self, key: Tuple[Any, ...], signature: Tuple[Any, ...], items: List[SkillEntry]) -> None:
        if len(self._entries) >= 32:
            self._entries.pop(next(iter(self._entries)))
        self._entries[key] = (signature, list(items))


_CACHE = _DiscoveryCache()


def _roots_signature(roots: Sequence[SkillRootSpec]) -> Tuple[Any, ...]:
    sig: List[Any] = []
    for r in roots:
        try:
            st = r.path.stat()
            child_mtimes: List[Tuple[str, int]] = []
            for slug, _, md in _iter_skill_files_in_root(r.path):
                try:
                    mst = md.stat()
                    child_mtimes.append((slug, mst.st_mtime_ns))
                except OSError:
                    continue
            sig.append((str(r.path), st.st_mtime_ns, tuple(child_mtimes)))
        except OSError:
            sig.append((str(r.path), None))
    return tuple(sig)


def discover_skills(
    *,
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
    extra_roots: Sequence[Union[str, Path]] = (),
    deduplicate_canonical: bool = False,
    effective_only: bool = False,
    refresh: bool = False,
) -> List[SkillEntry]:
    """Discover Orch-managed (Project + Global) and read-only native harness skills.

    - Every root keeps its distinct `source_tag` and `source_label`.
    - `editable` is True ONLY for `orch_project` and `orch_global` entries whose directory lives
      inside the respective `.orch/skills` library.
    - When `deduplicate_canonical=True`, symlinked native copies pointing to the exact same
      canonical `SKILL.md` merge while retaining `native_harnesses` and `co_source_tags` (Orch
      managed scopes are never merged into native entries so Project/Global management stays distinct).
    - `shadowed=True` marks entries overridden by a higher-precedence skill with the same `name`
      (e.g. Global or Native shadowed by `Project > Global`). When `effective_only=True`, only the
      winning highest-precedence entry per skill name is returned.
    """
    roots = build_skill_roots(workspace=workspace, home_dir=home_dir, extra_roots=extra_roots)
    cache_key = (
        str(Path(workspace).expanduser().resolve()) if workspace else "",
        str(Path(home_dir).expanduser().resolve()) if home_dir else str(Path.home().resolve()),
        tuple(str(Path(x).expanduser().resolve()) for x in (extra_roots or ())),
    )
    if refresh:
        _CACHE.invalidate()
    sig = _roots_signature(roots)
    raw_items = None if refresh else _CACHE.get(cache_key, sig)

    if raw_items is None:
        collected: List[SkillEntry] = []
        canonical_harnesses: Dict[str, List[str]] = {}
        canonical_tags: Dict[str, List[str]] = {}

        staged: List[Tuple[SkillRootSpec, str, Path, Path, str, float, Dict[str, Any]]] = []
        for spec in roots:
            for slug, skill_dir, md_path in _iter_skill_files_in_root(spec.path):
                try:
                    content = md_path.read_text(encoding="utf-8", errors="replace")
                    st = md_path.stat()
                    canonical = str(md_path.resolve())
                except OSError:
                    continue
                meta = parse_skill_markdown(content, fallback_name=slug)
                if spec.harness in HARNESS_IDS:
                    hs = canonical_harnesses.setdefault(canonical, [])
                    if spec.harness not in hs:
                        hs.append(spec.harness)
                elif spec.harness == "shared":
                    hs = canonical_harnesses.setdefault(canonical, [])
                    for h in ("codex", "agy", "opencode", "qwen", "qoder"):
                        if h not in hs:
                            hs.append(h)
                ts = canonical_tags.setdefault(canonical, [])
                if spec.source_tag not in ts:
                    ts.append(spec.source_tag)
                staged.append((spec, slug, skill_dir, md_path, canonical, float(st.st_mtime), meta))

        for spec, slug, skill_dir, md_path, canonical, mtime, meta in staged:
            is_editable = bool(spec.editable and spec.source_tag in MANAGED_SOURCE_TAGS)
            entry = SkillEntry(
                id=f"{spec.source_tag}:{slug}",
                name=meta["name"] or slug,
                slug=slug,
                description=meta["description"],
                path=str(skill_dir),
                skill_file=str(md_path),
                canonical_file=canonical,
                scope=normalize_skill_scope(spec.scope, spec.source_tag),
                source_tag=spec.source_tag,
                source_label=spec.source_label,
                harness=spec.harness,
                native_harnesses=tuple(canonical_harnesses.get(canonical, ())),
                co_source_tags=tuple(canonical_tags.get(canonical, (spec.source_tag,))),
                editable=is_editable,
                manual_only=bool(meta["manual_only"]),
                updated_at=mtime,
                shadowed=False,
                precedence=spec.precedence,
            )
            collected.append(entry)

        _CACHE.put(cache_key, sig, collected)
        raw_items = collected

    items = list(raw_items)
    if deduplicate_canonical:
        deduped: List[SkillEntry] = []
        seen_native_canonical: Set[str] = set()
        for item in items:
            if item.source_tag in MANAGED_SOURCE_TAGS:
                deduped.append(item)
                continue
            if item.canonical_file in seen_native_canonical:
                continue
            seen_native_canonical.add(item.canonical_file)
            deduped.append(item)
        items = deduped

    # Compute Project > Global > Native name shadowing in strict precedence order.
    items.sort(key=lambda e: (e.precedence, e.name.lower(), e.slug.lower()))
    seen_names: Set[str] = set()
    marked: List[SkillEntry] = []
    for item in items:
        key = item.name.strip().lower()
        is_shadowed = key in seen_names
        if not is_shadowed:
            seen_names.add(key)
        marked.append(replace(item, shadowed=is_shadowed))

    if effective_only:
        return [e for e in marked if not e.shadowed]
    return marked


# --------------------------------------------------------------------------- Orch-managed CRUD


def _resolve_managed_skill_dir(
    name: str,
    scope: str,
    *,
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
) -> Tuple[str, Path, Path]:
    slug = validate_skill_name(name)
    norm_scope, root = _managed_root(scope, workspace=workspace, home_dir=home_dir)
    # Reject symlinked `.orch/skills` root escaping its expected parent if root already exists as symlink to native root
    skill_dir = root / slug
    if not _is_strictly_inside(skill_dir, root):
        raise SkillPermissionError(f"Skill path {skill_dir} escapes managed root {root}.")
    return norm_scope, root, skill_dir


def _assert_not_native_or_outside(
    target: Union[str, Path],
    *,
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
) -> Tuple[str, Path]:
    """Verify an explicit filesystem path belongs strictly to Orch's Project or Global skill library."""
    p = Path(target).expanduser()
    # Check lexical parent without following leaf symlink first so symlink unlinking inside `.orch/skills` is permitted
    parent_resolved = p.parent.resolve()
    candidate = parent_resolved / p.name
    if candidate.name == SKILL_FILENAME:
        skill_dir = parent_resolved
    else:
        skill_dir = candidate
    for scope, root in _managed_roots_resolved(workspace=workspace, home_dir=home_dir).items():
        if _is_strictly_inside(skill_dir, root):
            return scope, skill_dir
    raise SkillPermissionError(
        f"Refusing to modify or delete {str(target)!r}: path is outside Orch's Project and Global skill libraries."
    )


def _sanitize_skill_slug(raw: str) -> str:
    """Convert an arbitrary skill title or filename stem into a valid skill slug."""
    cleaned = (raw or "").strip()
    if not cleaned:
        raise SkillValidationError("Could not derive a valid skill name.")
    if SKILL_NAME_RE.fullmatch(cleaned) and ".." not in cleaned:
        return cleaned
    slug = _SKILL_SLUG_SANITIZE_RE.sub("-", cleaned)
    slug = re.sub(r"-{2,}", "-", slug)
    slug = re.sub(r"\.{2,}", ".", slug)
    slug = slug.strip(".-_")
    while slug and not slug[0].isalnum():
        slug = slug[1:]
    slug = slug[:128].rstrip(".-_")
    return validate_skill_name(slug)


def read_markdown_skill_source(
    source_path: Union[str, Path],
    *,
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
) -> Dict[str, Any]:
    """Safely validate and read a Markdown skill source file (workspace-relative, ~, or absolute).

    Guards against missing files, directories, FIFOs/pipes/sockets, non-Markdown extensions,
    files > 1 MiB, binary NUL bytes, and invalid UTF-8 with `SkillValidationError`.
    """
    raw = str(source_path or "").strip()
    if not raw or "\x00" in raw:
        raise SkillValidationError("source_path must be a non-empty file path.")

    if raw == "~" or raw.startswith(("~/", "~\\")):
        base_home = Path(home_dir).expanduser().resolve() if home_dir else Path.home().resolve()
        rest = raw[2:] if len(raw) >= 2 else ""
        cand = base_home / rest if rest else base_home
    elif Path(raw).is_absolute():
        cand = Path(raw)
    else:
        if not workspace:
            raise SkillValidationError("Workspace is required to resolve relative skill paths.")
        cand = Path(workspace).expanduser().resolve() / raw

    try:
        resolved = cand.resolve()
    except OSError as exc:
        raise SkillValidationError(f"Invalid skill path {raw!r}: {exc}") from exc

    try:
        st = os.stat(resolved)
    except FileNotFoundError as exc:
        raise SkillValidationError(f"Markdown skill file not found: {raw!r}") from exc
    except OSError as exc:
        raise SkillValidationError(f"Cannot access skill file {raw!r}: {exc}") from exc

    if stat.S_ISDIR(st.st_mode):
        raise SkillValidationError(f"Expected a Markdown file, got directory: {raw!r}")
    if not stat.S_ISREG(st.st_mode):
        raise SkillValidationError(f"Refusing non-regular file (FIFO/pipe/socket): {raw!r}")

    if resolved.suffix.lower() not in (".md", ".markdown"):
        raise SkillValidationError(
            f"Skill source file must have a .md or .markdown extension, got {resolved.name!r}."
        )
    if st.st_size > MAX_SKILL_SOURCE_BYTES:
        raise SkillValidationError(
            f"Markdown skill file exceeds 1 MiB limit ({st.st_size} bytes)."
        )

    try:
        with open(resolved, "rb") as f:
            raw_bytes = f.read(MAX_SKILL_SOURCE_BYTES + 1)
    except OSError as exc:
        raise SkillValidationError(f"Cannot read skill file {raw!r}: {exc}") from exc

    if len(raw_bytes) > MAX_SKILL_SOURCE_BYTES:
        raise SkillValidationError(
            f"Markdown skill file exceeds 1 MiB limit ({len(raw_bytes)} bytes)."
        )
    if b"\x00" in raw_bytes:
        raise SkillValidationError("Binary/NUL bytes are not allowed in Markdown skill files.")

    try:
        raw_text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise SkillValidationError(f"Markdown skill file must be valid UTF-8 text: {exc}") from exc

    parsed = parse_skill_markdown(raw_text, fallback_name="")
    fm = parsed.get("frontmatter") if isinstance(parsed.get("frontmatter"), Mapping) else {}
    fm_name = str(fm.get("name") or "").strip() if isinstance(fm.get("name"), (str, int, float)) else ""
    fm_desc = (
        " ".join(str(fm.get("description") or "").split())
        if isinstance(fm.get("description"), (str, int, float))
        else ""
    )
    stem = resolved.stem
    fallback_stem = resolved.parent.name if stem.upper() == "SKILL" else stem
    derived_name = _sanitize_skill_slug(fm_name or fallback_stem)
    derived_desc = fm_desc or parsed.get("description") or ""
    return {
        "name": derived_name,
        "description": derived_desc,
        "content": raw_text,
        "resolved_path": str(resolved),
        "frontmatter_name": fm_name,
        "frontmatter_description": fm_desc,
    }


def _parse_skill_zip(zip_bytes: bytes, *, filename: str = "") -> Dict[str, Any]:
    """Validate and extract a skill archive in memory without touching disk.

    Supports:
    - Standard skill folder zip (`my-skill/SKILL.md`, `my-skill/scripts/...`, `my-skill/references/...`)
    - Flat zip (`SKILL.md` at archive root + companion files)
    - Single nested wrapper dir (e.g. `repo-main/my-skill/SKILL.md`)
    - Single top-level `.md` / `.markdown` file when no `SKILL.md` exists
    """
    if not isinstance(zip_bytes, (bytes, bytearray)) or len(zip_bytes) == 0:
        raise SkillValidationError("Uploaded zip file is empty.")
    if len(zip_bytes) > MAX_SKILL_ZIP_BYTES:
        raise SkillValidationError(
            f"Uploaded zip exceeds {MAX_SKILL_ZIP_BYTES // (1024 * 1024)} MiB limit ({len(zip_bytes)} bytes)."
        )
    try:
        zf = zipfile.ZipFile(io.BytesIO(zip_bytes))
    except zipfile.BadZipFile as exc:
        raise SkillValidationError(f"Invalid zip archive: {exc}") from exc

    entries: List[Tuple[Tuple[str, ...], bytes]] = []
    total_bytes = 0
    with zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            raw_name = info.filename.replace("\\", "/")
            if not raw_name or "\x00" in raw_name or raw_name.startswith("/") or re.match(r"^[A-Za-z]:", raw_name):
                raise SkillValidationError(f"Unsafe path in zip archive: {info.filename!r}")
            parts = tuple(p for p in raw_name.split("/") if p != "")
            if not parts or any(p in (".", "..") for p in parts):
                raise SkillValidationError(f"Path traversal is not allowed in zip archive: {info.filename!r}")
            if any(p in ("__MACOSX", ".git", ".DS_Store", "Thumbs.db") for p in parts):
                continue
            mode = (info.external_attr >> 16) & 0o170000
            if mode == 0o120000:
                raise SkillValidationError(f"Symlinks are not allowed in skill zip archives: {info.filename!r}")
            if len(entries) >= MAX_SKILL_ZIP_FILES:
                raise SkillValidationError(f"Zip archive contains too many files (max {MAX_SKILL_ZIP_FILES}).")
            remaining = MAX_SKILL_ZIP_UNCOMPRESSED_BYTES - total_bytes
            with zf.open(info, "r") as fh:
                data = fh.read(remaining + 1)
            if len(data) > remaining:
                raise SkillValidationError(
                    f"Extracted zip content exceeds {MAX_SKILL_ZIP_UNCOMPRESSED_BYTES // (1024 * 1024)} MiB limit."
                )
            total_bytes += len(data)
            entries.append((parts, data))

    if not entries:
        raise SkillValidationError("Zip archive contains no readable files.")

    # Locate SKILL.md (case-insensitive) at the shallowest depth.
    skill_md_candidates = [(parts, data) for parts, data in entries if parts[-1].upper() == "SKILL.MD"]
    promoted_md_stem = ""
    if skill_md_candidates:
        min_depth = min(len(parts) for parts, _ in skill_md_candidates)
        shallowest = [(parts, data) for parts, data in skill_md_candidates if len(parts) == min_depth]
        if len(shallowest) > 1:
            names = ", ".join("/".join(p) for p, _ in shallowest[:4])
            raise SkillValidationError(
                f"Zip archive contains multiple SKILL.md files ({names}); upload one skill per zip."
            )
        skill_md_parts, skill_md_bytes = shallowest[0]
        root_prefix = skill_md_parts[:-1]
    else:
        # Strip a single common top-level wrapper folder if present.
        first_segs = {parts[0] for parts, _ in entries}
        if len(first_segs) == 1 and all(len(parts) >= 2 for parts, _ in entries):
            root_prefix = (next(iter(first_segs)),)
        else:
            root_prefix = ()
        root_mds = [
            (parts, data)
            for parts, data in entries
            if parts[: len(root_prefix)] == root_prefix
            and len(parts) == len(root_prefix) + 1
            and parts[-1].lower().endswith((".md", ".markdown"))
        ]
        if len(root_mds) != 1:
            raise SkillValidationError(
                "Zip archive must contain a SKILL.md file (or a single top-level .md file)."
            )
        skill_md_parts, skill_md_bytes = root_mds[0]
        promoted_md_stem = Path(skill_md_parts[-1]).stem

    if len(skill_md_bytes) > MAX_SKILL_SOURCE_BYTES:
        raise SkillValidationError(
            f"SKILL.md inside zip exceeds 1 MiB limit ({len(skill_md_bytes)} bytes)."
        )
    if b"\x00" in skill_md_bytes:
        raise SkillValidationError("Binary/NUL bytes are not allowed in SKILL.md.")
    try:
        raw_text = skill_md_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise SkillValidationError(f"SKILL.md inside zip must be valid UTF-8 text: {exc}") from exc

    extra_files: Dict[str, bytes] = {}
    rel_file_list: List[str] = [SKILL_FILENAME]
    for parts, data in entries:
        if parts == skill_md_parts:
            continue
        if root_prefix and parts[: len(root_prefix)] != root_prefix:
            continue
        rel_parts = parts[len(root_prefix):]
        if not rel_parts:
            continue
        rel_str = "/".join(rel_parts)
        _validate_relative_asset_path(rel_str)
        if rel_str.upper() == "SKILL.MD":
            continue
        extra_files[rel_str] = data
        rel_file_list.append(rel_str)

    rel_file_list = [SKILL_FILENAME] + sorted(f for f in rel_file_list if f != SKILL_FILENAME)
    parsed = parse_skill_markdown(raw_text, fallback_name="")
    fm = parsed.get("frontmatter") if isinstance(parsed.get("frontmatter"), Mapping) else {}
    fm_name = str(fm.get("name") or "").strip() if isinstance(fm.get("name"), (str, int, float)) else ""
    fm_desc = (
        " ".join(str(fm.get("description") or "").split())
        if isinstance(fm.get("description"), (str, int, float))
        else ""
    )
    zip_stem = Path(filename).stem if filename else ""
    folder_stem = root_prefix[-1] if root_prefix else ""
    derived_name = _sanitize_skill_slug(fm_name or folder_stem or promoted_md_stem or zip_stem or "custom-skill")
    derived_desc = fm_desc or parsed.get("description") or ""
    return {
        "name": derived_name,
        "description": derived_desc,
        "content": raw_text,
        "frontmatter_name": fm_name,
        "frontmatter_description": fm_desc,
        "files": rel_file_list,
        "file_count": len(rel_file_list),
        "total_bytes": sum(len(v) for v in extra_files.values()) + len(skill_md_bytes),
        "extra_files": extra_files,
    }


def preview_zip_skill_source(zip_bytes: bytes, *, filename: str = "") -> Dict[str, Any]:
    """Validate and summarize an uploaded skill `.zip` archive for UI preview."""
    parsed = _parse_skill_zip(zip_bytes, filename=filename)
    return {
        "name": parsed["name"],
        "description": parsed["description"],
        "content": parsed["content"],
        "files": parsed["files"],
        "file_count": parsed["file_count"],
        "total_bytes": parsed["total_bytes"],
        "filename": filename or "",
    }


def save_managed_skill_from_zip(
    zip_bytes: bytes,
    *,
    scope: str = SCOPE_PROJECT,
    name: str = "",
    description: str = "",
    content: Optional[str] = None,
    filename: str = "",
    overwrite: bool = True,
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
) -> SkillEntry:
    """Install an Orch-managed skill (SKILL.md + companion files) from an uploaded `.zip` archive."""
    parsed_zip = _parse_skill_zip(zip_bytes, filename=filename)
    explicit_name = (name or "").strip()
    explicit_desc = (description or "").strip()
    eff_content = content if (isinstance(content, str) and content.strip()) else parsed_zip["content"]
    extra_files = parsed_zip["extra_files"]

    parsed_md = parse_skill_markdown(eff_content, fallback_name="")
    fm = parsed_md.get("frontmatter") if isinstance(parsed_md.get("frontmatter"), Mapping) else {}
    fm_name = str(fm.get("name") or "").strip() if isinstance(fm.get("name"), (str, int, float)) else ""
    fm_desc = (
        " ".join(str(fm.get("description") or "").split())
        if isinstance(fm.get("description"), (str, int, float))
        else ""
    )
    final_name = explicit_name or (_sanitize_skill_slug(fm_name) if fm_name else parsed_zip["name"])
    final_desc = explicit_desc or fm_desc or parsed_zip.get("frontmatter_description") or ""
    has_frontmatter = bool(_FRONTMATTER_RE.match(eff_content.lstrip("\ufeff")))
    if not has_frontmatter:
        return create_skill(
            final_name,
            scope=scope,
            description=final_desc,
            body=eff_content,
            content=None,
            extra_files=extra_files,
            overwrite=bool(overwrite),
            workspace=workspace,
            home_dir=home_dir,
        )
    if (explicit_name and explicit_name != fm_name) or (explicit_desc and explicit_desc != fm_desc):
        return create_skill(
            final_name,
            scope=scope,
            description=final_desc,
            body=parsed_md["body"],
            content=None,
            manual_only=bool(parsed_md.get("manual_only")),
            extra_files=extra_files,
            overwrite=bool(overwrite),
            workspace=workspace,
            home_dir=home_dir,
        )
    return create_skill(
        final_name,
        scope=scope,
        description=final_desc,
        body="",
        content=eff_content,
        extra_files=extra_files,
        overwrite=bool(overwrite),
        workspace=workspace,
        home_dir=home_dir,
    )


def save_managed_skill(
    *,
    scope: str = SCOPE_PROJECT,
    name: str = "",
    description: str = "",
    content: Optional[str] = None,
    body: Optional[str] = None,
    source_path: Optional[Union[str, Path]] = None,
    overwrite: bool = True,
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
) -> SkillEntry:
    """Create or overwrite an Orch-managed skill from inline content or a Markdown file path."""
    explicit_name = (name or "").strip()
    explicit_desc = (description or "").strip()
    eff_content = content
    eff_body = body or ""
    derived_name = ""
    derived_desc = ""

    if source_path is not None and str(source_path).strip():
        preview = read_markdown_skill_source(source_path, workspace=workspace, home_dir=home_dir)
        if not (isinstance(eff_content, str) and eff_content.strip()):
            eff_content = preview["content"]
        derived_name = preview["name"]
        derived_desc = preview.get("frontmatter_description") or ""

    if isinstance(eff_content, str):
        parsed = parse_skill_markdown(eff_content, fallback_name="")
        fm = parsed.get("frontmatter") if isinstance(parsed.get("frontmatter"), Mapping) else {}
        fm_name = str(fm.get("name") or "").strip() if isinstance(fm.get("name"), (str, int, float)) else ""
        fm_desc = (
            " ".join(str(fm.get("description") or "").split())
            if isinstance(fm.get("description"), (str, int, float))
            else ""
        )
        final_name = explicit_name or (
            _sanitize_skill_slug(fm_name) if fm_name else derived_name
        )
        final_desc = explicit_desc or fm_desc or derived_desc
        has_frontmatter = bool(_FRONTMATTER_RE.match(eff_content.lstrip("\ufeff")))
        if not has_frontmatter:
            return create_skill(
                final_name,
                scope=scope,
                description=final_desc,
                body=eff_content,
                content=None,
                overwrite=bool(overwrite),
                workspace=workspace,
                home_dir=home_dir,
            )
        # If frontmatter exists and caller explicitly overrode name or description, re-render frontmatter cleanly
        if (explicit_name and explicit_name != fm_name) or (explicit_desc and explicit_desc != fm_desc):
            return create_skill(
                final_name,
                scope=scope,
                description=final_desc,
                body=parsed["body"],
                content=None,
                manual_only=bool(parsed.get("manual_only")),
                overwrite=bool(overwrite),
                workspace=workspace,
                home_dir=home_dir,
            )
        return create_skill(
            final_name,
            scope=scope,
            description=final_desc,
            body=eff_body,
            content=eff_content,
            overwrite=bool(overwrite),
            workspace=workspace,
            home_dir=home_dir,
        )

    final_name = explicit_name or derived_name
    final_desc = explicit_desc or derived_desc
    return create_skill(
        final_name,
        scope=scope,
        description=final_desc,
        body=eff_body,
        content=None,
        overwrite=bool(overwrite),
        workspace=workspace,
        home_dir=home_dir,
    )


def create_skill(
    name: str,
    *,
    scope: str = SCOPE_GLOBAL,
    description: str = "",
    body: str = "",
    content: Optional[str] = None,
    manual_only: bool = False,
    extra_files: Optional[Mapping[str, Union[str, bytes]]] = None,
    overwrite: bool = False,
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
) -> SkillEntry:
    """Create a new Orch-managed skill in `global` (`~/.orch/skills`) or `project` (`<workspace>/.orch/skills`)."""
    norm_scope, root, skill_dir = _resolve_managed_skill_dir(
        name, scope, workspace=workspace, home_dir=home_dir
    )
    slug = skill_dir.name
    root.mkdir(parents=True, exist_ok=True)
    root_real = root.resolve()

    if skill_dir.exists() or skill_dir.is_symlink():
        if not overwrite:
            raise SkillConflictError(
                f"Orch {norm_scope} skill {slug!r} already exists at {skill_dir}."
            )
        if skill_dir.is_symlink():
            raise SkillPermissionError(
                f"Refusing to overwrite symlinked skill entry {skill_dir}; delete the link first."
            )
        if not _is_strictly_inside(skill_dir.resolve(), root_real):
            raise SkillPermissionError(
                f"Skill directory {skill_dir} resolves outside managed root {root_real}."
            )

    rendered = render_skill_markdown(
        name=slug if content is None else (parse_skill_markdown(content, fallback_name=slug)["name"] or slug),
        description=description,
        body=body,
        content=content,
        manual_only=manual_only,
    )

    validated_assets: List[Tuple[Path, bytes]] = []
    for rel_str, payload in (extra_files or {}).items():
        rel_p = _validate_relative_asset_path(rel_str)
        if rel_p == Path(SKILL_FILENAME):
            raise SkillValidationError("Pass SKILL.md via content/body rather than extra_files.")
        raw_bytes = payload.encode("utf-8") if isinstance(payload, str) else bytes(payload)
        validated_assets.append((rel_p, raw_bytes))

    skill_dir.mkdir(parents=True, exist_ok=True)
    if not _is_strictly_inside(skill_dir.resolve(), root_real):
        raise SkillPermissionError(
            f"Skill directory {skill_dir} resolves outside managed root {root_real}."
        )

    md_path = skill_dir / SKILL_FILENAME
    if md_path.is_symlink():
        raise SkillPermissionError(f"Refusing to write through symlink {md_path}.")
    _atomic_write_bytes(md_path, rendered.encode("utf-8"))

    for rel_p, raw_bytes in validated_assets:
        dest = skill_dir / rel_p
        dest.parent.mkdir(parents=True, exist_ok=True)
        if dest.is_symlink() or not _is_strictly_inside(dest.parent.resolve() / dest.name, root_real):
            raise SkillPermissionError(f"Refusing to write asset outside managed root: {dest}")
        _atomic_write_bytes(dest, raw_bytes)

    _CACHE.invalidate()
    return get_managed_skill(slug, scope=norm_scope, workspace=workspace, home_dir=home_dir)


def install_skill(
    source_path: Union[str, Path],
    *,
    scope: str = SCOPE_GLOBAL,
    name: Optional[str] = None,
    overwrite: bool = False,
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
) -> SkillEntry:
    """Install a skill directory or SKILL.md file into Orch's Global or Project library."""
    src = Path(source_path).expanduser().resolve()
    if not src.exists():
        raise SkillNotFoundError(f"Skill source {str(source_path)!r} does not exist.")

    if src.is_file():
        if src.name != SKILL_FILENAME and src.suffix.lower() != ".md":
            raise SkillValidationError(f"Expected a SKILL.md file or skill directory, got {src.name!r}.")
        content = src.read_text(encoding="utf-8")
        inferred = name or parse_skill_markdown(content, fallback_name=src.parent.name)["name"] or src.stem
        slug = validate_skill_name(inferred)
        return create_skill(
            slug,
            scope=scope,
            content=content,
            overwrite=overwrite,
            workspace=workspace,
            home_dir=home_dir,
        )

    src_md = src / SKILL_FILENAME
    if not src_md.is_file():
        raise SkillValidationError(f"Source skill directory {src} does not contain {SKILL_FILENAME}.")
    content = src_md.read_text(encoding="utf-8")
    slug = validate_skill_name(name or src.name)
    norm_scope, root, dest_dir = _resolve_managed_skill_dir(
        slug, scope, workspace=workspace, home_dir=home_dir
    )
    root.mkdir(parents=True, exist_ok=True)
    root_real = root.resolve()

    if dest_dir.exists() or dest_dir.is_symlink():
        if not overwrite:
            raise SkillConflictError(f"Orch {norm_scope} skill {slug!r} already exists at {dest_dir}.")
        delete_skill(slug, scope=norm_scope, workspace=workspace, home_dir=home_dir)

    if src == dest_dir.resolve():
        raise SkillValidationError("Source and destination skill directories are identical.")

    tmp_dir = Path(tempfile.mkdtemp(dir=str(root_real), prefix=f".install-{slug}-"))
    try:
        for dirpath, dirnames, filenames in os.walk(src, followlinks=False):
            rel_dir = Path(dirpath).relative_to(src)
            dirnames[:] = [d for d in dirnames if not d.startswith(".git")]
            target_sub = tmp_dir / rel_dir if rel_dir != Path(".") else tmp_dir
            target_sub.mkdir(parents=True, exist_ok=True)
            for fname in filenames:
                src_file = Path(dirpath) / fname
                if src_file.is_symlink():
                    # Materialize in-tree regular files safely; reject symlinks escaping source directory
                    resolved_target = src_file.resolve()
                    if not (resolved_target == src or _is_strictly_inside(resolved_target, src)) or not resolved_target.is_file():
                        continue
                    data = resolved_target.read_bytes()
                elif src_file.is_file():
                    data = src_file.read_bytes()
                else:
                    continue
                _atomic_write_bytes(target_sub / fname, data)
        os.replace(tmp_dir, dest_dir)
    except BaseException:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise

    _CACHE.invalidate()
    return get_managed_skill(slug, scope=norm_scope, workspace=workspace, home_dir=home_dir)


def get_managed_skill(
    name: str,
    *,
    scope: Optional[str] = None,
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
) -> SkillEntry:
    """Fetch metadata for an Orch-managed skill (`Project > Global` when scope is omitted)."""
    slug = validate_skill_name(name)
    scopes = [_validate_managed_scope(scope)] if scope else (
        [SCOPE_PROJECT, SCOPE_GLOBAL] if workspace else [SCOPE_GLOBAL]
    )
    discovered = discover_skills(workspace=workspace, home_dir=home_dir)
    for sc in scopes:
        tag = SOURCE_ORCH_PROJECT if sc == SCOPE_PROJECT else SOURCE_ORCH_GLOBAL
        for entry in discovered:
            if entry.source_tag == tag and (entry.slug == slug or entry.name == slug):
                return entry
    raise SkillNotFoundError(f"Orch-managed skill {name!r} not found in {', '.join(scopes)}.")


def read_skill(
    name_or_id: str,
    *,
    scope: Optional[str] = None,
    source_tag: Optional[str] = None,
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
    extra_roots: Sequence[Union[str, Path]] = (),
) -> Tuple[SkillEntry, str]:
    """Read `(SkillEntry, markdown_content)` for any discovered skill (`Project > Global > Native`)."""
    raw = (name_or_id or "").strip()
    if not raw:
        raise SkillValidationError("Skill identifier must not be empty.")
    if ":" in raw and not scope and not source_tag:
        prefix, _, rest = raw.partition(":")
        p_low = prefix.strip().lower()
        if p_low in ("project", "global"):
            scope, raw = p_low, rest.strip()
        else:
            source_tag, raw = p_low, rest.strip()

    wanted_tag = source_tag.strip().lower() if source_tag else ""
    if scope:
        norm_sc = _validate_managed_scope(scope)
        wanted_tag = SOURCE_ORCH_PROJECT if norm_sc == SCOPE_PROJECT else SOURCE_ORCH_GLOBAL

    entries = discover_skills(workspace=workspace, home_dir=home_dir, extra_roots=extra_roots)
    for entry in entries:
        if wanted_tag and entry.source_tag != wanted_tag:
            continue
        if entry.slug == raw or entry.name == raw or entry.id == name_or_id or entry.name.lower() == raw.lower() or entry.slug.lower() == raw.lower():
            try:
                text = Path(entry.skill_file).read_text(encoding="utf-8")
            except OSError as exc:
                raise SkillNotFoundError(f"Skill file {entry.skill_file} is unreadable: {exc}") from exc
            return entry, text
    raise SkillNotFoundError(f"Skill {name_or_id!r} was not found.")


def update_skill(
    name_or_id: str,
    *,
    scope: Optional[str] = None,
    source_tag: Optional[str] = None,
    path: Optional[Union[str, Path]] = None,
    description: Optional[str] = None,
    body: Optional[str] = None,
    content: Optional[str] = None,
    manual_only: Optional[bool] = None,
    extra_files: Optional[Mapping[str, Optional[Union[str, bytes]]]] = None,
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
) -> SkillEntry:
    """Update an existing Orch-managed skill; strictly rejects edits to native harness skills."""
    if source_tag and source_tag.strip().lower() not in MANAGED_SOURCE_TAGS:
        raise SkillPermissionError(
            f"Cannot edit skill from source {source_tag!r}: native harness skills are read-only."
        )
    raw = (name_or_id or "").strip()
    if ":" in raw and not scope and not source_tag:
        prefix, _, rest = raw.partition(":")
        p_low = prefix.strip().lower()
        if p_low in ("project", "orch_project"):
            scope, raw = SCOPE_PROJECT, rest.strip()
        elif p_low in ("global", "orch_global"):
            scope, raw = SCOPE_GLOBAL, rest.strip()
        else:
            raise SkillPermissionError(
                f"Cannot edit skill {name_or_id!r}: source {prefix!r} is owned by its harness."
            )

    if path is not None:
        inferred_scope, skill_dir = _assert_not_native_or_outside(
            path, workspace=workspace, home_dir=home_dir
        )
        scope = scope or inferred_scope
        raw = raw or skill_dir.name

    if not scope:
        # Check whether the skill exists in Orch Project or Global; if it exists ONLY in native roots, raise PermissionError!
        all_entries = discover_skills(workspace=workspace, home_dir=home_dir)
        managed_match = next(
            (
                e for e in all_entries
                if e.source_tag in MANAGED_SOURCE_TAGS and (e.slug == raw or e.name == raw)
            ),
            None,
        )
        if managed_match is None:
            native_match = next(
                (e for e in all_entries if e.slug == raw or e.name == raw),
                None,
            )
            if native_match is not None:
                raise SkillPermissionError(
                    f"Cannot edit {raw!r} ({native_match.source_label}): Orch edits are restricted to Global and Project Orch libraries."
                )
            raise SkillNotFoundError(f"Orch-managed skill {raw!r} does not exist.")
        scope = SCOPE_PROJECT if managed_match.source_tag == SOURCE_ORCH_PROJECT else SCOPE_GLOBAL
        raw = managed_match.slug

    norm_scope, root, skill_dir = _resolve_managed_skill_dir(
        raw, scope, workspace=workspace, home_dir=home_dir
    )
    if not skill_dir.exists() and not skill_dir.is_symlink():
        # Check if `raw` matched frontmatter `name` rather than directory `slug`
        existing_entry = get_managed_skill(raw, scope=norm_scope, workspace=workspace, home_dir=home_dir)
        _, root, skill_dir = _resolve_managed_skill_dir(
            existing_entry.slug, norm_scope, workspace=workspace, home_dir=home_dir
        )

    if skill_dir.is_symlink():
        raise SkillPermissionError(
            f"Refusing to edit symlinked skill directory {skill_dir}; replace it with a managed folder first."
        )
    root_real = root.resolve()
    if not _is_strictly_inside(skill_dir.resolve(), root_real):
        raise SkillPermissionError(
            f"Skill directory {skill_dir} resolves outside managed root {root_real}."
        )

    md_path = skill_dir / SKILL_FILENAME
    if not md_path.is_file() or md_path.is_symlink():
        raise SkillNotFoundError(f"Managed {SKILL_FILENAME} not found at {md_path}.")

    current_md = md_path.read_text(encoding="utf-8")
    current_meta = parse_skill_markdown(current_md, fallback_name=skill_dir.name)

    if content is not None:
        new_md = render_skill_markdown(
            name=parse_skill_markdown(content, fallback_name=current_meta["name"])["name"] or skill_dir.name,
            content=content,
        )
    else:
        new_md = render_skill_markdown(
            name=current_meta["name"] or skill_dir.name,
            description=current_meta["description"] if description is None else description,
            body=current_meta["body"] if body is None else body,
            manual_only=bool(current_meta["manual_only"]) if manual_only is None else bool(manual_only),
        )

    _atomic_write_bytes(md_path, new_md.encode("utf-8"))

    for rel_str, payload in (extra_files or {}).items():
        rel_p = _validate_relative_asset_path(rel_str)
        if rel_p == Path(SKILL_FILENAME):
            continue
        dest = skill_dir / rel_p
        if payload is None:
            if dest.is_symlink() or dest.is_file():
                dest.unlink()
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        if dest.is_symlink() or not _is_strictly_inside(dest.parent.resolve() / dest.name, root_real):
            raise SkillPermissionError(f"Refusing to write asset outside managed root: {dest}")
        raw_bytes = payload.encode("utf-8") if isinstance(payload, str) else bytes(payload)
        _atomic_write_bytes(dest, raw_bytes)

    _CACHE.invalidate()
    return get_managed_skill(skill_dir.name, scope=norm_scope, workspace=workspace, home_dir=home_dir)


def delete_skill(
    name_or_id: str = "",
    *,
    scope: Optional[str] = None,
    source_tag: Optional[str] = None,
    path: Optional[Union[str, Path]] = None,
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
) -> Dict[str, Any]:
    """Delete an Orch-managed skill; strictly refuses deleting native harness skills or external symlink targets."""
    if source_tag and source_tag.strip().lower() not in MANAGED_SOURCE_TAGS:
        raise SkillPermissionError(
            f"Cannot delete skill from source {source_tag!r}: native harness skills are read-only."
        )
    raw = (name_or_id or "").strip()
    if ":" in raw and not scope and not source_tag:
        prefix, _, rest = raw.partition(":")
        p_low = prefix.strip().lower()
        if p_low in ("project", "orch_project"):
            scope, raw = SCOPE_PROJECT, rest.strip()
        elif p_low in ("global", "orch_global"):
            scope, raw = SCOPE_GLOBAL, rest.strip()
        else:
            raise SkillPermissionError(
                f"Cannot delete skill {name_or_id!r}: source {prefix!r} is owned by its harness."
            )

    if path is not None:
        inferred_scope, skill_dir = _assert_not_native_or_outside(
            path, workspace=workspace, home_dir=home_dir
        )
        scope = scope or inferred_scope
        raw = raw or skill_dir.name

    if not raw:
        raise SkillValidationError("Skill name is required for deletion.")

    if not scope:
        all_entries = discover_skills(workspace=workspace, home_dir=home_dir)
        managed_match = next(
            (
                e for e in all_entries
                if e.source_tag in MANAGED_SOURCE_TAGS and (e.slug == raw or e.name == raw)
            ),
            None,
        )
        if managed_match is None:
            native_match = next(
                (e for e in all_entries if e.slug == raw or e.name == raw),
                None,
            )
            if native_match is not None:
                raise SkillPermissionError(
                    f"Cannot delete {raw!r} ({native_match.source_label}): Orch deletions are restricted to Global and Project Orch libraries."
                )
            raise SkillNotFoundError(f"Orch-managed skill {raw!r} does not exist.")
        scope = SCOPE_PROJECT if managed_match.source_tag == SOURCE_ORCH_PROJECT else SCOPE_GLOBAL
        raw = managed_match.slug

    norm_scope, root, skill_dir = _resolve_managed_skill_dir(
        raw, scope, workspace=workspace, home_dir=home_dir
    )
    if not os.path.lexists(skill_dir):
        existing_entry = get_managed_skill(raw, scope=norm_scope, workspace=workspace, home_dir=home_dir)
        _, root, skill_dir = _resolve_managed_skill_dir(
            existing_entry.slug, norm_scope, workspace=workspace, home_dir=home_dir
        )

    if not os.path.lexists(skill_dir):
        raise SkillNotFoundError(f"Orch {norm_scope} skill {raw!r} does not exist.")

    # Never traverse a symlink during deletion: unlink only the symlink inside `.orch/skills`.
    if os.path.islink(skill_dir):
        os.unlink(skill_dir)
    else:
        root_real = root.resolve()
        resolved_dir = skill_dir.resolve()
        if not _is_strictly_inside(resolved_dir, root_real):
            raise SkillPermissionError(
                f"Refusing to delete {skill_dir}: resolved path {resolved_dir} escapes {root_real}."
            )
        shutil.rmtree(resolved_dir)

    _CACHE.invalidate()
    return {"deleted": True, "name": skill_dir.name, "scope": norm_scope, "path": str(skill_dir)}


# --------------------------------------------------------------------------- Manager catalog formatter


def _compact_description(desc: str, max_len: int = DESCRIPTION_SUMMARY_MAX_CHARS) -> str:
    clean = " ".join((desc or "").split())
    if len(clean) <= max_len:
        return clean
    clipped = clean[: max_len - 1].rsplit(" ", 1)[0]
    return (clipped or clean[: max_len - 1]).rstrip(".,;:") + "…"


def format_manager_skill_catalog(
    skills: Optional[Sequence[SkillEntry]] = None,
    *,
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
    extra_roots: Sequence[Union[str, Path]] = (),
    max_chars: int = CATALOG_MAX_CHARS,
) -> str:
    """Format the compact Manager system-prompt skill catalog (`OQ-5`).

    Includes each effective skill's `name`, `source_label`, concise `description`, and `SKILL.md`
    path (`Project > Global > Native` precedence), plus explicit `OQ-5` dispatch policy.
    """
    if skills is None:
        effective = discover_skills(
            workspace=workspace,
            home_dir=home_dir,
            extra_roots=extra_roots,
            deduplicate_canonical=True,
            effective_only=True,
        )
    else:
        # Apply Project > Global > Native precedence across caller-supplied entries.
        ordered = sorted(skills, key=lambda e: (e.precedence, e.name.lower(), e.slug.lower()))
        seen: Set[str] = set()
        effective = []
        for entry in ordered:
            key = entry.name.strip().lower()
            if key in seen:
                continue
            seen.add(key)
            effective.append(entry)

    if not effective:
        return ""

    header_lines = [
        "## Available Skills",
        "Prefer using or assigning skills only when I request them or have configured them as defaults. "
        "Leave `skills` unset for ordinary work; listing a skill here does not imply a request to use it. "
        "Read a skill's `SKILL.md` file when its full instructions are needed.",
    ]
    text_lines = list(header_lines)
    used = sum(len(line) + 1 for line in text_lines)

    auto_skills = [s for s in effective if not s.manual_only]
    manual_skills = [s for s in effective if s.manual_only]
    ordered_all = auto_skills + manual_skills

    for idx, entry in enumerate(ordered_all):
        remaining_count = len(ordered_all) - idx
        reserve = len(f"- ... ({remaining_count} more skills available; not listed)") + 2
        if entry.manual_only:
            line = f"- {entry.name} [{entry.source_label}, manual-only] -> {entry.skill_file}"
        elif entry.description:
            desc = _compact_description(entry.description)
            line = f"- {entry.name} [{entry.source_label}]: {desc} -> {entry.skill_file}"
        else:
            line = f"- {entry.name} [{entry.source_label}] -> {entry.skill_file}"

        if used + len(line) + 1 + (reserve if remaining_count > 1 else 0) > max_chars:
            overflow = f"- ... ({remaining_count} more skills available; not listed)"
            if used + len(overflow) + 1 <= max_chars:
                text_lines.append(overflow)
            break
        text_lines.append(line)
        used += len(line) + 1

    return "\n".join(text_lines)


# --------------------------------------------------------------------------- Cross-harness resolver


def _is_readable_file(path_str: str) -> bool:
    if not path_str:
        return False
    try:
        p = Path(path_str).expanduser()
        return p.is_file() and os.access(p, os.R_OK)
    except OSError:
        return False


def _candidate_rank_for_harness(entry: SkillEntry, target_harness: str) -> Tuple[int, int, str]:
    """Rank same-name candidates: `Orch (Project)` > `Orch (Global)` > target native > shared > other native."""
    if entry.source_tag == SOURCE_ORCH_PROJECT:
        tier = 0
    elif entry.source_tag == SOURCE_ORCH_GLOBAL:
        tier = 1
    elif target_harness and (entry.harness == target_harness or target_harness in entry.native_harnesses):
        tier = 2 if entry.scope in (SCOPE_PROJECT, "native_project") else 3
    elif entry.harness == "shared":
        tier = 4 if entry.scope in (SCOPE_PROJECT, "native_project") else 5
    else:
        tier = 6
    return (tier, entry.precedence, entry.skill_file)


def _resolution_mode(entry: SkillEntry, target_harness: str, pinned_other_harness: bool = False) -> str:
    if entry.source_tag == SOURCE_ORCH_PROJECT:
        return SOURCE_ORCH_PROJECT
    if entry.source_tag == SOURCE_ORCH_GLOBAL:
        return SOURCE_ORCH_GLOBAL
    if target_harness and (entry.harness == target_harness or target_harness in entry.native_harnesses):
        return "native_equivalent" if pinned_other_harness else "native"
    return "cross_harness_file"


def resolve_skill(
    ref: Union[str, Mapping[str, Any], SkillEntry],
    *,
    target_harness: str = "",
    discovered: Optional[Sequence[SkillEntry]] = None,
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
    extra_roots: Sequence[Union[str, Path]] = (),
) -> ResolvedSkill:
    """Resolve one skill reference for `target_harness` (`Project > Global > Native`, `SC-8`)."""
    norm_harness = normalize_harness(target_harness)
    catalog = list(discovered) if discovered is not None else discover_skills(
        workspace=workspace, home_dir=home_dir, extra_roots=extra_roots
    )

    req_label = ""
    req_name = ""
    req_tag = ""
    req_path = ""

    if isinstance(ref, SkillEntry):
        req_label = ref.id
        req_name = ref.name
        req_tag = ref.source_tag
        req_path = ref.skill_file
    elif isinstance(ref, Mapping):
        req_name = str(ref.get("name") or ref.get("slug") or "").strip()
        req_tag = str(ref.get("source_tag") or ref.get("scope") or "").strip().lower()
        raw_p = str(ref.get("skill_file") or ref.get("path") or "").strip()
        if raw_p:
            p = Path(raw_p).expanduser()
            req_path = str(p / SKILL_FILENAME if p.is_dir() else p)
        req_label = str(ref.get("id") or req_name or raw_p).strip()
    else:
        raw = str(ref or "").strip()
        req_label = raw
        if raw and ("/" in raw or raw.endswith(".md")):
            p = Path(raw).expanduser()
            req_path = str(p / SKILL_FILENAME if p.is_dir() else p)
            req_name = p.parent.name if p.name == SKILL_FILENAME else p.stem
        elif ":" in raw:
            prefix, _, rest = raw.partition(":")
            p_low = prefix.strip().lower()
            req_tag = {
                "project": SOURCE_ORCH_PROJECT,
                "global": SOURCE_ORCH_GLOBAL,
            }.get(p_low, p_low)
            req_name = rest.strip()
        else:
            req_name = raw

    if not req_name and not req_path:
        return ResolvedSkill(
            requested=req_label,
            resolved=False,
            target_harness=norm_harness,
            mode="unresolved",
            error="Empty skill reference.",
        )

    if req_tag in ("project", SCOPE_PROJECT):
        req_tag = SOURCE_ORCH_PROJECT
    elif req_tag in ("global", SCOPE_GLOBAL):
        req_tag = SOURCE_ORCH_GLOBAL

    # 1. Explicit source tag requested (e.g. `project:foo`, `global:foo`, or a previously selected native skill)
    if req_tag:
        tag_matches = [
            e for e in catalog
            if e.source_tag == req_tag
            and (e.slug.lower() == req_name.lower() or e.name.lower() == req_name.lower())
        ]
        if req_tag in MANAGED_SOURCE_TAGS:
            if tag_matches and _is_readable_file(tag_matches[0].skill_file):
                chosen = tag_matches[0]
                return ResolvedSkill(
                    requested=req_label,
                    resolved=True,
                    name=chosen.name,
                    slug=chosen.slug,
                    description=chosen.description,
                    skill_file=chosen.skill_file,
                    directory=chosen.path,
                    source_tag=chosen.source_tag,
                    source_label=chosen.source_label,
                    scope=chosen.scope,
                    target_harness=norm_harness,
                    mode=chosen.source_tag,
                )
            return ResolvedSkill(
                requested=req_label,
                resolved=False,
                name=req_name,
                target_harness=norm_harness,
                mode="unresolved",
                error=f"Skill {req_name!r} was not found in {req_tag}.",
            )

        # Native source tag carried across a harness switch (`SC-8`):
        # Prefer destination harness's native equivalent if one exists (unless an Orch Project/Global override
        # was not bypassed—note explicit native tag checks native equivalent first, then readable SKILL.md!).
        if norm_harness:
            equiv = [
                e for e in catalog
                if (e.harness == norm_harness or norm_harness in e.native_harnesses)
                and (e.name.lower() == req_name.lower() or e.slug.lower() == req_name.lower())
                and _is_readable_file(e.skill_file)
            ]
            if equiv:
                equiv.sort(key=lambda e: _candidate_rank_for_harness(e, norm_harness))
                chosen = equiv[0]
                pinned_other = chosen.source_tag != req_tag
                return ResolvedSkill(
                    requested=req_label,
                    resolved=True,
                    name=chosen.name,
                    slug=chosen.slug,
                    description=chosen.description,
                    skill_file=chosen.skill_file,
                    directory=chosen.path,
                    source_tag=chosen.source_tag,
                    source_label=chosen.source_label,
                    scope=chosen.scope,
                    target_harness=norm_harness,
                    mode=_resolution_mode(chosen, norm_harness, pinned_other_harness=pinned_other),
                )
        if tag_matches and _is_readable_file(tag_matches[0].skill_file):
            chosen = tag_matches[0]
            return ResolvedSkill(
                requested=req_label,
                resolved=True,
                name=chosen.name,
                slug=chosen.slug,
                description=chosen.description,
                skill_file=chosen.skill_file,
                directory=chosen.path,
                source_tag=chosen.source_tag,
                source_label=chosen.source_label,
                scope=chosen.scope,
                target_harness=norm_harness,
                mode=_resolution_mode(chosen, norm_harness),
            )

    # 2. Bare skill name resolution (`Project > Global > target native > shared > cross-harness readable SKILL.md`)
    if req_name:
        candidates = [
            e for e in catalog
            if (e.name.lower() == req_name.lower() or e.slug.lower() == req_name.lower())
            and _is_readable_file(e.skill_file)
        ]
        if candidates:
            candidates.sort(key=lambda e: _candidate_rank_for_harness(e, norm_harness))
            chosen = candidates[0]
            return ResolvedSkill(
                requested=req_label,
                resolved=True,
                name=chosen.name,
                slug=chosen.slug,
                description=chosen.description,
                skill_file=chosen.skill_file,
                directory=chosen.path,
                source_tag=chosen.source_tag,
                source_label=chosen.source_label,
                scope=chosen.scope,
                target_harness=norm_harness,
                mode=_resolution_mode(chosen, norm_harness),
            )

    # 3. Direct readable SKILL.md path fallback
    if req_path and _is_readable_file(req_path):
        md_p = Path(req_path).expanduser().resolve()
        by_file = next((e for e in catalog if Path(e.skill_file).resolve() == md_p), None)
        if by_file is not None:
            return ResolvedSkill(
                requested=req_label,
                resolved=True,
                name=by_file.name,
                slug=by_file.slug,
                description=by_file.description,
                skill_file=by_file.skill_file,
                directory=by_file.path,
                source_tag=by_file.source_tag,
                source_label=by_file.source_label,
                scope=by_file.scope,
                target_harness=norm_harness,
                mode=_resolution_mode(by_file, norm_harness),
            )
        meta = parse_skill_markdown(md_p.read_text(encoding="utf-8", errors="replace"), fallback_name=md_p.parent.name)
        return ResolvedSkill(
            requested=req_label,
            resolved=True,
            name=meta["name"] or md_p.parent.name,
            slug=md_p.parent.name,
            description=meta["description"],
            skill_file=str(md_p),
            directory=str(md_p.parent),
            source_tag="custom",
            source_label="Custom Path",
            scope="custom",
            target_harness=norm_harness,
            mode="cross_harness_file",
        )

    available_names = sorted({e.name for e in catalog})
    hint = f" Available skills: {', '.join(available_names[:15])}." if available_names else " No skills are currently installed."
    return ResolvedSkill(
        requested=req_label,
        resolved=False,
        name=req_name,
        skill_file=req_path,
        target_harness=norm_harness,
        mode="unresolved",
        error=f"Skill {req_label!r} could not be resolved to a readable {SKILL_FILENAME}.{hint}",
    )


def resolve_skills_for_harness(
    refs: Sequence[Union[str, Mapping[str, Any], SkillEntry]],
    *,
    target_harness: str = "",
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
    extra_roots: Sequence[Union[str, Path]] = (),
) -> List[ResolvedSkill]:
    """Resolve an ordered list of skill references for `target_harness`, deduplicating resolved files."""
    if not refs:
        return []
    catalog = discover_skills(workspace=workspace, home_dir=home_dir, extra_roots=extra_roots)
    results: List[ResolvedSkill] = []
    seen_files: Set[str] = set()
    for ref in refs:
        res = resolve_skill(
            ref,
            target_harness=target_harness,
            discovered=catalog,
            workspace=workspace,
            home_dir=home_dir,
            extra_roots=extra_roots,
        )
        if res.resolved:
            canon = str(Path(res.skill_file).resolve())
            if canon in seen_files:
                continue
            seen_files.add(canon)
        results.append(res)
    return results


def validate_skill_refs(
    refs: Sequence[Union[str, Mapping[str, Any], SkillEntry]],
    *,
    target_harness: str = "",
    workspace: Optional[Union[str, Path]] = None,
    home_dir: Optional[Union[str, Path]] = None,
    extra_roots: Sequence[Union[str, Path]] = (),
) -> Tuple[List[ResolvedSkill], List[str]]:
    """Validate skill references before `send_message` dispatch (`OQ-5`), returning `(resolved, errors)`."""
    resolved = resolve_skills_for_harness(
        refs,
        target_harness=target_harness,
        workspace=workspace,
        home_dir=home_dir,
        extra_roots=extra_roots,
    )
    errors = [r.error for r in resolved if not r.resolved]
    return [r for r in resolved if r.resolved], errors


def format_active_skills_prompt(resolved_skills: Sequence[ResolvedSkill]) -> str:
    """Format active per-agent skills for system-prompt injection at next activation (`OQ-12 SC-8`)."""
    active = [s for s in resolved_skills if s.resolved and s.skill_file]
    if not active:
        return ""
    lines = [
        "## Active Skills",
        "The following skills are active for your work. Read and follow each skill's `SKILL.md` instructions:",
    ]
    for s in active:
        desc = f" — {_compact_description(s.description, 160)}" if s.description else ""
        lines.append(f"- {s.name}: {s.skill_file}{desc}")
    return "\n".join(lines)


def format_message_skills_reminder(resolved_skills: Sequence[ResolvedSkill]) -> str:
    """Format per-message attached skills for turn reminder delivery (`D3`, `OQ-5`)."""
    active = [s for s in resolved_skills if s.resolved and s.skill_file]
    if not active:
        return ""
    lines = [
        f'Use skill "{s.name}" for this request: read and follow {s.skill_file} before proceeding.'
        for s in active
    ]
    return "\n".join(lines)


class SkillLibrary:
    """Stateful convenience facade binding `workspace`, `home_dir`, and `extra_roots`."""

    def __init__(
        self,
        workspace: Optional[Union[str, Path]] = None,
        *,
        home_dir: Optional[Union[str, Path]] = None,
        extra_roots: Sequence[Union[str, Path]] = (),
    ) -> None:
        self.workspace = Path(workspace).expanduser().resolve() if workspace else None
        self.home_dir = Path(home_dir).expanduser().resolve() if home_dir else Path.home().resolve()
        self.extra_roots = tuple(Path(x).expanduser().resolve() for x in (extra_roots or ()))

    def discover(
        self,
        *,
        deduplicate_canonical: bool = False,
        effective_only: bool = False,
        refresh: bool = False,
    ) -> List[SkillEntry]:
        return discover_skills(
            workspace=self.workspace,
            home_dir=self.home_dir,
            extra_roots=self.extra_roots,
            deduplicate_canonical=deduplicate_canonical,
            effective_only=effective_only,
            refresh=refresh,
        )

    def create(self, name: str, *, scope: str = SCOPE_GLOBAL, **kwargs: Any) -> SkillEntry:
        return create_skill(
            name,
            scope=scope,
            workspace=self.workspace,
            home_dir=self.home_dir,
            **kwargs,
        )

    def install(self, source_path: Union[str, Path], *, scope: str = SCOPE_GLOBAL, **kwargs: Any) -> SkillEntry:
        return install_skill(
            source_path,
            scope=scope,
            workspace=self.workspace,
            home_dir=self.home_dir,
            **kwargs,
        )

    def read(self, name_or_id: str, **kwargs: Any) -> Tuple[SkillEntry, str]:
        return read_skill(
            name_or_id,
            workspace=self.workspace,
            home_dir=self.home_dir,
            extra_roots=self.extra_roots,
            **kwargs,
        )

    def update(self, name_or_id: str, **kwargs: Any) -> SkillEntry:
        return update_skill(
            name_or_id,
            workspace=self.workspace,
            home_dir=self.home_dir,
            **kwargs,
        )

    def delete(self, name_or_id: str = "", **kwargs: Any) -> Dict[str, Any]:
        return delete_skill(
            name_or_id,
            workspace=self.workspace,
            home_dir=self.home_dir,
            **kwargs,
        )

    def manager_catalog(self, *, max_chars: int = CATALOG_MAX_CHARS) -> str:
        return format_manager_skill_catalog(
            workspace=self.workspace,
            home_dir=self.home_dir,
            extra_roots=self.extra_roots,
            max_chars=max_chars,
        )

    def resolve_for_harness(
        self,
        refs: Sequence[Union[str, Mapping[str, Any], SkillEntry]],
        *,
        target_harness: str = "",
    ) -> List[ResolvedSkill]:
        return resolve_skills_for_harness(
            refs,
            target_harness=target_harness,
            workspace=self.workspace,
            home_dir=self.home_dir,
            extra_roots=self.extra_roots,
        )
