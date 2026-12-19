"""Exercise the real GEval metric with the HTTP boundary mocked out."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
import judge


CARD = dict(key="example", kind="Delivery", input="今天周五。", goal="说出星期", actual="周五。", rubric="判断星期。")
VERDICT = '{"score":9,"reason":"星期正确。"}'
USAGE = {"input_tokens": 1234, "input_tokens_details": {"cached_tokens": 1024},
         "output_tokens": 30, "output_tokens_details": {"reasoning_tokens": 5}}


def response(http_status=200, **body):
    return httpx.Response(http_status, json=body, request=httpx.Request("POST", "https://test.invalid"))


def completed():
    return response(status="completed", usage=USAGE, output=[
        {"type": "reasoning"}, {"type": "message", "content": [{"type": "output_text", "text": VERDICT}]}])


class JudgeTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        env = patch.dict(os.environ, EVAL_JUDGE_PROVIDER="openai", EVAL_JUDGE_MODEL="gpt-5.4", OPENAI_API_KEY="fake")
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop("LUCA_EVAL_BUDGET_PORT", None)
        http = patch.object(httpx.AsyncClient, "post")
        self.post = http.start()
        self.addCleanup(http.stop)

    async def test_openai_metric_and_accounting(self):
        self.post.return_value = completed()
        row = await judge.judge(CARD, "gpt-5.4")
        self.post.assert_awaited_once()
        args, kwargs = self.post.await_args
        self.assertEqual(args, ("https://api.openai.com/v1/responses",))
        self.assertEqual(kwargs["headers"]["Authorization"], "Bearer fake")
        payload = kwargs["json"]
        self.assertFalse(payload["store"])
        self.assertEqual(payload["reasoning"], {"effort": "none"})
        self.assertTrue(payload["text"]["format"]["strict"])
        self.assertNotIn("thinking", payload)
        self.assertIn(CARD["rubric"], payload["input"])
        self.assertEqual(row["provider"], "openai")
        self.assertEqual(row["score"], 0.9)
        self.assertEqual(row["usage"][0]["prompt_tokens"], 1234)
        self.assertEqual(row["usage"][0]["prompt_tokens_details"]["cached_tokens"], 1024)
        self.assertEqual(row["usage"][0]["completion_tokens"], 30)

    async def test_budget_port_only_routes_openai_to_loopback(self):
        self.post.return_value = completed()
        for port in ("1", "18234", "65535"):
            with patch.dict(os.environ, LUCA_EVAL_BUDGET_PORT=port):
                row = await judge.judge(CARD, "gpt-5.4")
            self.assertEqual(self.post.await_args.args, (f"http://127.0.0.1:{port}/v1/responses",))
            self.assertEqual(row["usage"][0]["prompt_tokens"], 1234)

    async def test_invalid_budget_port_never_falls_back_to_direct_requests(self):
        for port in ("", "0", "01", "-1", "65536", " 80", "80\n", "８０", "80/path", "80@host"):
            with patch.dict(os.environ, LUCA_EVAL_BUDGET_PORT=port), self.assertRaisesRegex(ValueError, "LUCA_EVAL_BUDGET_PORT"):
                await judge.judge(CARD, "gpt-5.4")
        self.post.assert_not_awaited()

    async def test_budget_rejection_is_not_retried(self):
        self.post.return_value = response(402, error={"message": "budget exhausted"})
        with patch.dict(os.environ, LUCA_EVAL_BUDGET_PORT="18234"), self.assertRaisesRegex(RuntimeError, "402"):
            await judge.judge(CARD, "gpt-5.4")
        self.post.assert_awaited_once()

    async def test_ark_keeps_chat_and_billable_usage(self):
        usage = {"prompt_tokens": 300, "completion_tokens": 20}
        self.post.return_value = response(choices=[{"message": {"content": VERDICT}}], usage=usage)
        with patch.dict(os.environ, EVAL_JUDGE_PROVIDER="ark", ARK_BASE_URL="https://ark.invalid/", ARK_API_KEY="ark",
                        LUCA_EVAL_BUDGET_PORT="18234"):
            row = await judge.judge(CARD, "ark-model")
        args, kwargs = self.post.await_args
        self.assertEqual(args, ("https://ark.invalid/chat/completions",))
        self.assertEqual(kwargs["headers"]["Authorization"], "Bearer ark")
        self.assertEqual(kwargs["json"]["thinking"], {"type": "disabled"})
        self.assertEqual(row["score"], 0.9)
        self.assertEqual(row["usage"], [usage])

    async def test_incomplete_and_refused_outputs_cannot_pass(self):
        self.post.side_effect = [
            response(status="incomplete", usage=USAGE),
            response(status="completed", usage=USAGE, output=[{"type": "message", "content": [{"type": "refusal"}]}]),
        ]
        row = await judge.judge(CARD, "gpt-5.4")
        self.assertNotIn("score", row)
        self.assertEqual(len(row["usage"]), 2)

    async def test_permanent_errors_stop_before_billing_more_cards(self):
        self.post.return_value = response(401, error={"message": "private"})
        with self.assertRaisesRegex(RuntimeError, "401"):
            await judge.judge(CARD, "gpt-5.4")
        self.post.assert_awaited_once()

    async def test_resume_skips_completed_cards_and_rejects_provider_change(self):
        self.post.return_value = completed()
        with tempfile.TemporaryDirectory() as tmp:
            cards, log = Path(tmp, "cards"), Path(tmp, "log")
            cards.write_text(json.dumps([CARD]))
            with patch.object(sys, "argv", ["judge.py", str(cards), str(log)]):
                await judge.main()
                await judge.main()
                self.post.assert_awaited_once()
                with patch.dict(os.environ, EVAL_JUDGE_PROVIDER="ark"), self.assertRaisesRegex(ValueError, "mix judges"):
                    await judge.main()


if __name__ == "__main__":
    unittest.main()
