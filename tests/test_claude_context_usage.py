"""Regression tests for ClaudeAdapter context usage estimation on multi-turn results."""
from __future__ import annotations

from orch.runtime.adapters.claude import ClaudeAdapter


class _Clock:
    def now(self) -> float:
        return 1000.0


def test_result_usage_normalized_by_num_turns_when_assistant_usage_is_zero() -> None:
    ad = ClaudeAdapter(_Clock())
    ad._open = True
    ad._model = "ccs-claude-glm--glm-5.3-flash"
    # GLM proxy emits zero usage on streaming assistant chunks.
    ad._assistant({
        "type": "assistant",
        "message": {
            "model": "glm-5.3-flash",
            "usage": {"input_tokens": 0, "output_tokens": 0},
            "content": [{"type": "text", "text": "done"}],
        },
    })
    assert ad._last_msg_tokens == 0

    pct = ad._extract_context_usage_pct({
        "num_turns": 12,
        "usage": {
            "input_tokens": 9788,
            "cache_creation_input_tokens": 0,
            "cache_read_input_tokens": 1462592,
            "output_tokens": 5217,
        },
        "modelUsage": {
            "ccs-claude-glm--glm-5.3-flash": {"contextWindow": 1_000_000},
        },
    })
    assert ad.context_window == 1_000_000
    assert ad.context_tokens_used == 123133
    assert pct == 12.31


def test_output_only_assistant_chunk_does_not_mask_result_fallback() -> None:
    ad = ClaudeAdapter(_Clock())
    ad._open = True
    ad._assistant({
        "type": "assistant",
        "message": {
            "model": "glm-5.4",
            "usage": {"input_tokens": 0, "output_tokens": 42},
            "content": [{"type": "text", "text": "partial"}],
        },
    })
    assert ad._last_msg_tokens == 0

    pct = ad._extract_context_usage_pct({
        "num_turns": 19,
        "usage": {
            "input_tokens": 77171,
            "cache_read_input_tokens": 5828480,
            "output_tokens": 51880,
        },
        "modelUsage": {"ccs-claude-glm--glm-5.4": {"contextWindow": 1_000_000}},
    })
    assert ad.context_tokens_used == 313554
    assert pct == 31.36


def test_per_message_assistant_usage_takes_precedence_over_cumulative_result() -> None:
    ad = ClaudeAdapter(_Clock())
    ad._open = True
    ad._assistant({
        "type": "assistant",
        "message": {
            "model": "claude-sonnet-5-5",
            "usage": {
                "input_tokens": 1200,
                "cache_read_input_tokens": 150000,
                "cache_creation_input_tokens": 800,
                "output_tokens": 500,
            },
            "content": [{"type": "text", "text": "ok"}],
        },
    })
    assert ad._last_msg_tokens == 152500

    pct = ad._extract_context_usage_pct({
        "num_turns": 10,
        "usage": {
            "input_tokens": 10000,
            "cache_read_input_tokens": 1500000,
            "output_tokens": 5000,
        },
        "modelUsage": {"claude-sonnet-5-5": {"contextWindow": 200_000}},
    })
    assert ad.context_tokens_used == 152500
    assert pct == 76.25


def test_single_turn_result_usage_not_divided() -> None:
    ad = ClaudeAdapter(_Clock())
    pct = ad._extract_context_usage_pct({
        "num_turns": 1,
        "usage": {"input_tokens": 40000, "cache_read_input_tokens": 10000, "output_tokens": 2000},
        "modelUsage": {"model-x": {"contextWindow": 200_000}},
    })
    assert ad.context_tokens_used == 52000
    assert pct == 26.0
