"""orch/runtime/translate.py: the per-project switch, English detection, quality gates,
segmentation, cache. Network calls are mocked; the live endpoint is checked by hand."""
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from orch.runtime import translate as T


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="trn"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.ws = self.tmp / "proj"
        self.ws.mkdir(parents=True)


class TestPref(Base):
    def test_default_is_on(self):
        self.assertTrue(T.read_auto_translate(self.ws))

    def test_roundtrip(self):
        T.write_auto_translate(self.ws, False)
        self.assertFalse(T.read_auto_translate(self.ws))
        T.write_auto_translate(self.ws, True)
        self.assertTrue(T.read_auto_translate(self.ws))

    def test_broken_file_means_on(self):
        p = T.pref_path(self.ws)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("::: not yaml [", encoding="utf-8")
        self.assertTrue(T.read_auto_translate(self.ws))


class TestEnglish(Base):
    def test_english_prose(self):
        self.assertTrue(T.is_english("The plan covers three milestones and the review steps we agreed on."))

    def test_chinese_not_english(self):
        self.assertFalse(T.is_english("这是一个已经写成中文的回复，不需要再翻译。"))

    def test_short_reply_not_english(self):
        self.assertFalse(T.is_english("Done."))

    def test_code_with_few_han_is_english(self):
        text = "Here is the fix:\n\n```python\ndef f():\n    return 队列\n```\nRun the tests after this change."
        self.assertTrue(T.is_english(text))

    def test_english_with_chinese_path_is_english(self):
        text = ("The data lives in /Users/example/projects/模型训练 "
                "and the training code is already on the test server under /home/example.")
        self.assertTrue(T.is_english(text))

    def test_mostly_chinese_with_english_terms_not_english(self):
        text = ("这个方案大体可行，不过 latency 和 throughput 还有明显问题，建议再跑一轮 benchmark，"
                "把 timeout 和 batchsize 都调一遍之后再决定要不要合入主线。")
        self.assertFalse(T.is_english(text))


class TestQuality(unittest.TestCase):
    def test_good_translation(self):
        ok, why = T.quality_ok("The manager will review the milestone plan tomorrow morning.",
                               "经理将在明天上午评审里程碑计划。")
        self.assertTrue(ok, why)

    def test_empty(self):
        self.assertEqual(T.quality_ok("Some English source text here.", "")[1], "empty_output")

    def test_echo_with_chinese(self):
        src = "The manager will review the milestone plan tomorrow morning."
        out = "这段说明需要仔细阅读和检查。" + src
        self.assertEqual(T.quality_ok(src, out)[1], "echoes_source")

    def test_short_echo(self):
        self.assertEqual(T.quality_ok("Done", "Done")[1], "echoes_source")

    def test_no_chinese(self):
        self.assertEqual(T.quality_ok("A reasonably long English sentence with many words.",
                                      "same English words stay")[1], "no_chinese")

    def test_low_ratio(self):
        self.assertEqual(T.quality_ok("A reasonably long English sentence with many words.",
                                      "中文翻译 ok fine good nice well done great job")[1], "low_chinese_ratio")

    def test_dense_numbers_must_survive(self):
        src = ("A2 on gpu29 GPU 5 (PID 4141441): step 197/300, reward 0.55 at 08:47 with disk 1.0260 TiB "
               "and checkpoint-200 saved.")
        good = "A2 在 gpu29 GPU 5（PID 4141441）：第 197/300 步，08:47 时 reward 0.55，磁盘 1.0260 TiB，checkpoint-200 已保存。"
        ok, why = T.quality_ok(src, good)
        self.assertTrue(ok, why)
        bad = "A2 的训练仍在继续，磁盘空间充足，检查点也已经保存完毕，一切正常。"
        self.assertEqual(T.quality_ok(src, bad)[1], "missing_numbers")

    def test_prose_without_numbers_skips_gate(self):
        ok, why = T.quality_ok("Please review the plan and tell me what you think about it.",
                               "请审阅这个计划并告诉我你的想法。")
        self.assertTrue(ok, why)


class TestTranslate(Base):
    def setUp(self):
        super().setUp()
        T.clear_cache()   # the module cache must not leak one test's text into another
    def test_empty_and_too_long(self):
        self.assertEqual(T.translate_text("")["code"], "empty")
        self.assertEqual(T.translate_text("a" * (T.MAX_CHARS + 1))["code"], "too_long")

    def test_skip_not_english(self):
        r = T.translate_text("这是中文回复。")
        self.assertTrue(r["ok"])
        self.assertEqual(r["skipped"], "not_english")

    def test_success_and_cache(self):
        with patch.object(T, "_chat", return_value="这是中文译文，包含足够的汉字。") as chat:
            first = T.translate_text("Please review the plan and tell me what you think about it.")
            self.assertTrue(first["ok"], first)
            second = T.translate_text("Please review the plan and tell me what you think about it.")
        self.assertEqual(chat.call_count, 1)
        self.assertFalse(first["cached"])
        self.assertTrue(second["cached"])
        self.assertEqual(first["translation"], second["translation"])

    def test_retries_then_fails_on_echo(self):
        with patch.object(T, "_chat", return_value="The plan covers three milestones today."):
            r = T.translate_text("The plan covers three milestones today and needs your review now.")
        self.assertFalse(r["ok"])
        self.assertEqual(r["code"], "quality")
        self.assertEqual(r["attempts"], T.MAX_ATTEMPTS)

    def test_retry_is_few_shot_anchored(self):
        replies = iter(["The plan covers three milestones today.", "这是第二段中文译文，包含足够汉字。"])

        def fake_post(url, body, timeout):
            return {"message": {"content": next(replies)}}

        with patch.object(T, "_post", side_effect=fake_post) as post:
            r = T.translate_text("The plan covers three milestones today and needs your review now.")
        self.assertTrue(r["ok"], r)
        second = post.call_args_list[1][0][1]
        roles = [m["role"] for m in second["messages"]]
        self.assertEqual(roles, ["system", "user", "assistant", "user"])
        self.assertIn("巡检已完成全部检查", second["messages"][2]["content"])

    def test_dedupe_cuts_exact_doubling(self):
        self.assertEqual(T._dedupe("你好世界" + "你好世界"), "你好世界")
        self.assertEqual(T._dedupe("正常的一段话不重复。"), "正常的一段话不重复。")
        self.assertEqual(T._dedupe("ab"), "ab")   # "a" != "b": halves differ, keep all

    def test_partial_translation_survives_one_bad_segment(self):
        good = "gpu29 holds two active training cards and one free card for the next run today."
        bad = "09:04 CST cron tick noted: the patrol completed seventeen minutes ago at the site."
        text = "\n\n".join([good * 10, bad * 10, good * 10])

        def chat(seg, system, temperature, few_shot=False):
            return seg if "09:04" in seg else "这是另外一段的中文译文，内容完整流畅，术语保持原样。"

        with patch.object(T, "_chat", side_effect=chat):
            r = T.translate_text(text)
        self.assertTrue(r["ok"], r)
        self.assertTrue(r["partial"])
        self.assertGreaterEqual(r["failed_segments"], 1)
        self.assertNotIn("09:04", r["translation"])

    def test_offline_raises_become_failure(self):
        with patch.object(T, "_chat", side_effect=OSError("refused")):
            r = T.translate_text("Please review the plan and tell me what you think about it.")
        self.assertFalse(r["ok"])
        self.assertEqual(r["code"], "offline")

    def test_long_text_translates_in_segments(self):
        para = ("The worker finished the ablation study and reported the numbers. " * 30).strip()
        text = para + "\n\n" + para
        with patch.object(T, "_chat", return_value="这是分段译文，内容正确完整流畅。") as chat:
            r = T.translate_text(text)
        self.assertTrue(r["ok"], r)
        self.assertGreaterEqual(chat.call_count, 2)
        self.assertGreaterEqual(r["segments"], 2)
        self.assertGreaterEqual(r["translation"].count("\n\n"), 1)

    def test_short_paragraphs_each_get_a_call(self):
        text = "First short paragraph here.\n\nSecond short paragraph follows it."
        with patch.object(T, "_chat", return_value="这是合并后的中文译文，足够长。") as chat:
            r = T.translate_text(text)
        self.assertTrue(r["ok"], r)
        self.assertEqual(chat.call_count, 2)
        self.assertFalse(r["partial"])
        self.assertEqual(r["segments"], 2)


class TestDraftTranslation(unittest.TestCase):
    def test_short_draft_uses_the_faithful_translation_prompt(self):
        with patch.object(T, "_post", return_value={"message": {"content": "I'll check."}}) as post:
            result = T.translate_draft("我来查。")
        payload = post.call_args.args[1]
        self.assertEqual(payload["model"], T.TRANSLATE_MODEL)
        self.assertFalse(payload["think"])
        self.assertIn("如实翻译", payload["messages"][0]["content"])
        self.assertEqual(payload["messages"][-1], {"role": "user", "content": "我来查。"})
        self.assertEqual((result["target"], result["translation"]), ("en", "I'll check."))

    def test_english_draft_skips_the_model(self):
        with patch.object(T, "_chat") as chat:
            self.assertEqual(T.translate_draft("I'll check.")["skipped"], "not_chinese")
        chat.assert_not_called()

    def test_echo_is_rejected(self):
        draft = "请检查 GPU 2。"
        with patch.object(T, "_chat", return_value=draft):
            self.assertEqual(T.translate_draft(draft)["code"], "quality")


class TestSegments(unittest.TestCase):
    def test_short_text_single_chunk(self):
        self.assertEqual(T._segments("A short English sentence here."), ["A short English sentence here."])

    def test_two_short_paragraphs_stay_separate(self):
        chunks = T._segments("Para one is short.\n\nPara two is short too.")
        self.assertEqual(len(chunks), 2)
        self.assertEqual(chunks[0], "Para one is short.")
        self.assertEqual(chunks[1], "Para two is short too.")

    def test_long_single_paragraph_splits_at_sentences(self):
        para = ("The manager reviewed the milestone plan and left several comments for the team. " * 25).strip()
        chunks = T._segments(para)
        self.assertGreaterEqual(len(chunks), 2)
        for c in chunks:
            self.assertLess(len(c), T.SEGMENT_TARGET + 200)

    def test_code_fence_not_cut(self):
        para = ("Prose line one with words and more. " * 100).strip()
        text = para + "\n\n```python\nprint('hello')\nprint('world')\n```\n" + para
        fenced = [c for c in T._segments(text) if "```python" in c]
        self.assertEqual(len(fenced), 1)
        self.assertGreaterEqual(fenced[0].count("```"), 2)

    def test_think_blocks_removed(self):
        reply = "<think>internal</think>这是去掉思考后的中文译文。"

        def fake_post(url, body, timeout):
            return {"message": {"content": reply}}

        with patch.object(T, "_post", side_effect=fake_post):
            out = T._chat("hello", "system", 0.2)
        self.assertEqual(out, "这是去掉思考后的中文译文。")

    def test_no_think_token_stripped_unless_in_source(self):
        with patch.object(T, "_post", return_value={"message": {"content": "| a | b | /no_think"}}):
            self.assertEqual(T._chat("hello", "system", 0.2), "| a | b |")
        with patch.object(T, "_post", return_value={"message": {"content": "保留 /no_think 标记"}}):
            self.assertEqual(T._chat("Keep /no_think token", "system", 0.2), "保留 /no_think 标记")

    def test_long_list_preserves_newlines(self):
        items = [f"- **Item {i}**: " + ("detailed status report for the training run." + " detailed status report for the training run.") for i in range(8)]
        text = "\n".join(items)
        self.assertGreater(len(text), T.SEGMENT_TARGET)
        chunks = T._segments(text)
        self.assertGreaterEqual(len(chunks), 2)
        self.assertEqual("\n".join(chunks), text)
        for chunk in chunks:
            for line in chunk.split("\n"):
                self.assertTrue(line.startswith("- **Item "))

    def test_table_over_segment_target_stays_intact(self):
        header = "| Setup | Step | Mode | Reward | KL | Entropy | Ratio | ETA |"
        sep = "| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |"
        row1 = "| **Fixed Soft k=0.5** (GPU 1) | `134/300` | `Soft / 0.5` | `0.558709 / 0.687500` | `1.411e-04` | `0.157112` | `1.171669 / 8.250405x` | `~5.10 h (110.7 s/step)` |"
        row2 = "| **Anneal 0.5->Hard** (GPU 2) | `132/300` | `Soft / 0.829146` | `0.560432 / 0.683594` | `1.366e-04` | `0.159667` | `1.171778 / 8.249968x` | `~4.84 h (103.8 s/step)` |"
        row3 = "| **Baseline AdamW** (GPU 3) | `140/300` | `Hard / 1.0` | `0.551234 / 0.672000` | `1.201e-04` | `0.148901` | `1.000000 / 1.000000x` | `~4.50 h (98.2 s/step)` |"
        table = "\n".join([header, sep, row1, row2, row3])
        self.assertGreater(len(table), T.SEGMENT_TARGET)
        self.assertLessEqual(len(table), T.TABLE_SEGMENT_TARGET)
        self.assertEqual(T._segments(table), [table])

    def test_huge_table_splits_preserving_newlines(self):
        header = "| Setup | Description | Status |"
        sep = "| :--- | :--- | :--- |"
        rows = [f"| Run {i} | " + ("training metrics and checkpoint details " * 8) + "| active |" for i in range(6)]
        table = "\n".join([header, sep, *rows])
        self.assertGreater(len(table), T.TABLE_SEGMENT_TARGET)
        chunks = T._segments(table)
        self.assertGreaterEqual(len(chunks), 2)
        self.assertEqual("\n".join(chunks), table)


class TestModelStatus(Base):
    def test_offline(self):
        with patch.object(T, "_get", side_effect=OSError("refused")):
            st = T.model_status()
        self.assertFalse(st["online"])
        self.assertFalse(st["installed"])

    def test_installed(self):
        with patch.object(T, "_get", return_value={"models": [{"name": "qwen3:1.7b:latest", "model": "qwen3:1.7b"}]}):
            st = T.model_status()
        self.assertTrue(st["online"])
        self.assertTrue(st["installed"])


class _RT:
    """The least a Board needs for the translate endpoints: state() with the workspace."""
    def __init__(self, ws):
        self._ws = ws

    def state(self):
        return {"run": {"workspace": str(self._ws)}}


class TestBoardRoutes(Base):
    """The board answers the three translate routes; the switch lands in the project's .orch."""
    def setUp(self):
        super().setUp()
        import http.client
        from orch.runtime.board import Board, serve
        self.http = http.client
        self.srv, _ = serve(Board(_RT(self.ws), self.tmp / "run", words=lambda ref: "WORDS"), "127.0.0.1", 0,
                            hub_registry_path=self.tmp / "hub.json", enable_sibling_probe=False)
        self.port = self.srv.server_address[1]
        self.addCleanup(self.srv.shutdown)
        self.addCleanup(self.srv.server_close)

    def _call(self, method, path, body=None):
        import json
        c = self.http.HTTPConnection("127.0.0.1", self.port, timeout=5)
        c.request(method, path, body=json.dumps(body) if body is not None else None,
                  headers={"Content-Type": "application/json"})
        r = c.getresponse()
        data = r.read()
        c.close()
        return r.status, json.loads(data)

    def test_status_default_on_and_pref_roundtrip(self):
        good = {"online": True, "model": T.TRANSLATE_MODEL, "installed": True, "models": [T.TRANSLATE_MODEL]}
        with patch.object(T, "model_status", return_value=good):
            status, st = self._call("GET", "/api/translate-status")
        self.assertEqual(status, 200)
        self.assertTrue(st["online"])
        self.assertTrue(st["auto_translate"])                       # default on
        status, r = self._call("POST", "/api/translate-pref", {"on": False})
        self.assertEqual((status, r["ok"], r["auto_translate"]), (200, True, False))
        self.assertFalse(T.read_auto_translate(self.ws))            # persisted in the project's .orch
        with patch.object(T, "model_status", return_value=good):
            status, st = self._call("GET", "/api/translate-status")
        self.assertFalse(st["auto_translate"])

    def test_translate_post(self):
        with patch.object(T, "translate_text", return_value={"ok": True, "translation": "中文译文"}):
            status, r = self._call("POST", "/api/translate", {"text": "Some English words to translate here."})
        self.assertEqual((status, r["translation"]), (200, "中文译文"))

    def test_translate_post_to_english(self):
        with patch.object(T, "_chat", return_value="Please check GPU 2."):
            status, r = self._call("POST", "/api/translate", {"text": "请检查 GPU 2。", "target": "en"})
        self.assertEqual((status, r["target"], r["translation"]), (200, "en", "Please check GPU 2."))
        _, invalid = self._call("POST", "/api/translate", {"text": "请检查 GPU 2。", "target": "other"})
        self.assertEqual(invalid["code"], "invalid")

    def test_translate_post_validates_body(self):
        status, r = self._call("POST", "/api/translate", {"nope": 1})
        self.assertEqual((status, r["code"]), (200, "invalid"))

    def test_unknown_translate_route_still_404(self):
        status, _ = self._call("POST", "/api/translate-other", {})
        self.assertEqual(status, 404)


if __name__ == "__main__":
    unittest.main()
