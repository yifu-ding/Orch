"""Antigravity PreToolUse hook that hard-blocks Manager from scheduling cron jobs or timers on itself."""
import json
import sys


def main() -> None:
    try:
        sys.stdin.read()
    except Exception:
        pass
    print(
        json.dumps(
            {
                "decision": "deny",
                "reason": (
                    "Managers cannot schedule recurring cron jobs or timers on themselves "
                    "(they block incoming messages and cannot be canceled via Cancel Job). "
                    "Delegate periodic checks or long-running tasks to a worker, or rely on Monitor/Fixer."
                ),
            }
        )
    )


if __name__ == "__main__":
    main()
