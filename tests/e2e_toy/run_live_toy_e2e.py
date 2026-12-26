#!/usr/bin/env python3
"""One-command real-model live Toy Project E2E runner (port 8768 + /proxy/8768/).

Usage:
  # Pass-1 pre-merge dry-run:
  PYTHONPATH=/root/nas_work/orch-v2 python3 tests/e2e_toy/run_live_toy_e2e.py

  # Pass-1 strict Round-2 gate:
  PYTHONPATH=/root/nas_work/orch-v2 python3 tests/e2e_toy/run_live_toy_e2e.py --strict-round2

  # Pass-2 discovery audit mode (runs ALL Pass-1 + Pass-2 checks without aborting early):
  PYTHONPATH=/root/nas_work/orch-v2 python3 tests/e2e_toy/run_live_toy_e2e.py --audit-pass2

  # Pass-2 final release gate (fails if ANY Pass-1 or Pass-2 check fails):
  PYTHONPATH=/root/nas_work/orch-v2 python3 tests/e2e_toy/run_live_toy_e2e.py --strict-pass2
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
DEFAULT_PASS2_SCREENSHOTS_DIR = Path("/root/nas_work/docs/screenshots/v2-toy-pass2-audit")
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
    screenshots_dir: Optional[Path] = None,
    report_path: Optional[Path] = None,
    strict_round2: bool = False,
    audit_pass2: bool = False,
    strict_pass2: bool = False,
    turn_timeout_s: float = 120.0,
    skip_slow_real_turns: bool = False,
) -> Dict[str, Any]:
    pass2_enabled = bool(audit_pass2 or strict_pass2)
    effective_strict_round2 = bool(strict_round2 or audit_pass2 or strict_pass2)
    resolved_shots_dir = screenshots_dir or (
        DEFAULT_PASS2_SCREENSHOTS_DIR if pass2_enabled else DEFAULT_SCREENSHOTS_DIR
    )
    default_report_name = "pass2-audit-report.json" if pass2_enabled else "e2e-report.json"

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
            screenshots_dir=resolved_shots_dir,
            strict_round2=effective_strict_round2,
            pass2=pass2_enabled,
            audit_pass2=audit_pass2,
            strict_pass2=strict_pass2,
            failover_arm_path=srv.failover_arm_path,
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
    report["mode"] = (
        "strict_pass2"
        if strict_pass2
        else ("audit_pass2" if audit_pass2 else ("strict_round2" if strict_round2 else "pass1_dry_run"))
    )
    report["isolation"] = {
        "global_hub_projects_unchanged": global_hub_before == global_hub_after,
        "port_closed": port_8768_closed,
        "proxy_port_closed": proxy_port_closed,
    }
    report["isolation_ok"] = isolation_ok
    report["all_checks_passed"] = bool(report.get("ok")) and isolation_ok
    if not isolation_ok:
        report["ok"] = False

    dest = report_path or (resolved_shots_dir / default_report_name)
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
    parser.add_argument("--screenshots-dir", type=Path, default=None)
    parser.add_argument("--report", type=Path, default=None)
    parser.add_argument(
        "--strict-round2",
        action="store_true",
        help="Fail if any Round-2 Pass-1 check is not yet passing",
    )
    parser.add_argument(
        "--audit-pass2",
        action="store_true",
        help="Pass-2 discovery mode: run every Pass-1 + Pass-2 check without aborting early and record all failures + screenshots",
    )
    parser.add_argument(
        "--strict-pass2",
        action="store_true",
        help="Pass-2 release gate: run every Pass-1 + Pass-2 check and exit non-zero if any check fails",
    )
    parser.add_argument("--turn-timeout", type=float, default=120.0)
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
        audit_pass2=args.audit_pass2,
        strict_pass2=args.strict_pass2,
        turn_timeout_s=args.turn_timeout,
        skip_slow_real_turns=args.skip_slow_real_turns,
    )
    failed_checks = [
        {"area": c["area"], "name": c["name"], "detail": c.get("detail", "")[:240]}
        for c in (result.get("checks") or [])
        if c.get("status") == "fail"
    ]
    summary = {
        "mode": result.get("mode"),
        "ok": result.get("ok"),
        "all_checks_passed": result.get("all_checks_passed"),
        "isolation_ok": result.get("isolation_ok"),
        "duration_sec": result.get("duration_sec"),
        "counts": result.get("counts"),
        "failed_checks_count": len(failed_checks),
        "failed_checks": failed_checks,
        "isolation": result.get("isolation"),
        "report_path": result.get("report_path"),
        "screenshots_count": len(result.get("screenshots") or []),
    }
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    if args.audit_pass2 and not args.strict_pass2:
        # Discovery mode succeeds as long as teardown & isolation held; findings live in pass2-audit-report.json.
        return 0 if result.get("isolation_ok") else 1
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
