#!/usr/bin/env python3
"""One-command real-model live Toy Project E2E runner (port 8768 + /proxy/8768/).

Usage:
  # Pre-merge dry-run (reports Round-2 post-merge checks as pre_merge_pending):
  PYTHONPATH=/root/nas_work/orch-v2 python3 tests/e2e_toy/run_live_toy_e2e.py

  # Post-merge strict Round-2 gate (used in Task 35 after vite build):
  PYTHONPATH=/root/nas_work/orch-v2 python3 tests/e2e_toy/run_live_toy_e2e.py --strict-round2
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
from pathlib import Path
from typing import Any, Dict, Optional, Sequence

_ORCH_V2_ROOT = Path(__file__).resolve().parents[2]
if str(_ORCH_V2_ROOT) not in sys.path:
    sys.path.insert(0, str(_ORCH_V2_ROOT))

from tests.e2e_toy.browser_click_every_button import LiveToyE2EDriver  # noqa: E402
from tests.e2e_toy.toy_project_launcher import (  # noqa: E402
    DEFAULT_HOST,
    DEFAULT_PORT,
    DEFAULT_PROXY_PORT,
    DEFAULT_ROOT,
    ToyProjectServer,
    is_port_listening,
)

DEFAULT_SCREENSHOTS_DIR = Path("/root/nas_work/docs/screenshots/v2-toy-live-e2e")
GLOBAL_HUB_REGISTRY = Path("/root/.orch/hub_projects.json")


def _sha256_or_none(path: Path) -> Optional[str]:
    if not path.is_file():
        return None
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run_suite(
    *,
    root: Path = DEFAULT_ROOT,
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    proxy_port: int = DEFAULT_PROXY_PORT,
    screenshots_dir: Path = DEFAULT_SCREENSHOTS_DIR,
    report_path: Optional[Path] = None,
    strict_round2: bool = False,
    turn_timeout_s: float = 90.0,
    skip_slow_real_turns: bool = False,
) -> Dict[str, Any]:
    global_hub_before = _sha256_or_none(GLOBAL_HUB_REGISTRY)
    report: Dict[str, Any] = {}
    started_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

    with ToyProjectServer(
        root=root,
        host=host,
        port=port,
        proxy_port=proxy_port,
        fresh=True,
        seed_fixtures=True,
        auto_start_goal=False,
    ) as srv:
        driver = LiveToyE2EDriver(
            direct_url=srv.direct_url,
            proxy_url=srv.proxy_url,
            screenshots_dir=screenshots_dir,
            strict_round2=strict_round2,
            turn_timeout_s=turn_timeout_s,
            skip_slow_real_turns=skip_slow_real_turns,
        )
        report = driver.run_all()
        report["run_id"] = srv.run_id
        report["repo_dir"] = str(srv.repo_dir)
        report["hub_registry_path"] = str(srv.hub_registry_path)

    # Verify deterministic teardown and isolation guarantees
    global_hub_after = _sha256_or_none(GLOBAL_HUB_REGISTRY)
    port_8768_closed = not is_port_listening(port, host)
    proxy_port_closed = not is_port_listening(proxy_port, host)
    isolation_ok = (global_hub_before == global_hub_after) and port_8768_closed and proxy_port_closed

    report["started_at_utc"] = started_at
    report["finished_at_utc"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    report["isolation"] = {
        "global_hub_projects_unchanged": global_hub_before == global_hub_after,
        "port_closed": port_8768_closed,
        "proxy_port_closed": proxy_port_closed,
    }
    if not isolation_ok:
        report["ok"] = False

    dest = report_path or (screenshots_dir / "e2e-report.json")
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    report["report_path"] = str(dest)
    return report


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Run Orch v2 live real-model Toy Project E2E suite.")
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--proxy-port", type=int, default=DEFAULT_PROXY_PORT)
    parser.add_argument("--screenshots-dir", type=Path, default=DEFAULT_SCREENSHOTS_DIR)
    parser.add_argument("--report", type=Path, default=None)
    parser.add_argument("--strict-round2", action="store_true", help="Fail if any Round-2 post-merge check is not yet passing")
    parser.add_argument("--turn-timeout", type=float, default=90.0)
    parser.add_argument("--skip-slow-real-turns", action="store_true", help="Skip multi-turn real CLI waits (smoke mode)")
    args = parser.parse_args(argv)

    result = run_suite(
        root=args.root,
        host=args.host,
        port=args.port,
        proxy_port=args.proxy_port,
        screenshots_dir=args.screenshots_dir,
        report_path=args.report,
        strict_round2=args.strict_round2,
        turn_timeout_s=args.turn_timeout,
        skip_slow_real_turns=args.skip_slow_real_turns,
    )
    summary = {
        "ok": result.get("ok"),
        "strict_round2": result.get("strict_round2"),
        "duration_sec": result.get("duration_sec"),
        "counts": result.get("counts"),
        "isolation": result.get("isolation"),
        "report_path": result.get("report_path"),
        "screenshots_count": len(result.get("screenshots") or []),
    }
    print(json.dumps(summary, indent=2))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
