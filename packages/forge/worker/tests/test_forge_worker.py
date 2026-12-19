# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital
"""Unit tests for the pure (torch-free) parts of forge_worker.py.

Run with ``python3 -m unittest discover -s packages/forge/worker/tests -v``. The worker module is
loaded from its file path; no torch / transformers / trl import happens.

Optional: ``AGENT_OS_FORGE_TEST_Z3_BIN`` (or ``z3`` on PATH) enables the real-solver smt-unsat test.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

WORKER_PATH = Path(__file__).resolve().parent.parent / "forge_worker.py"
_spec = importlib.util.spec_from_file_location("forge_worker_under_test", WORKER_PATH)
assert _spec and _spec.loader
fw = importlib.util.module_from_spec(_spec)
sys.modules["forge_worker_under_test"] = fw
_spec.loader.exec_module(fw)

HEAVY = ("torch", "transformers", "trl", "peft")


def write_jsonl(rows):
    fd, name = tempfile.mkstemp(suffix=".jsonl")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r) + "\n")
    return Path(name)


def real_z3():
    cand = os.environ.get("AGENT_OS_FORGE_TEST_Z3_BIN") or shutil.which("z3")
    if not cand:
        return None
    rt = fw.VerifierRuntime({"z3_path": cand})
    return rt.resolve_z3()


class ImportHygieneTest(unittest.TestCase):
    def test_no_heavy_imports(self):
        for mod in HEAVY:
            self.assertNotIn(mod, sys.modules, f"{mod} must not be imported by the pure worker module")


class LoadRowsTest(unittest.TestCase):
    def kind_of(self, row):
        return fw.classify_row(row, 1)[0]

    def test_prompt_completion_with_reward_stays_sft(self):
        kind, row = fw.classify_row({"prompt": "p", "completion": "c", "reward": 1.0}, 1)
        self.assertEqual(kind, "prompt")
        self.assertEqual(row, {"prompt": "p", "completion": "c"})
        path = write_jsonl([{"prompt": "p", "completion": "c", "reward_score": 0.5}])
        rows = fw.load_rows(path)
        self.assertEqual(fw.rows_kind(rows), "prompt")
        with self.assertRaises(fw.WorkerError) as ctx:
            fw.check_rows_for_method("GRPO", rows)
        self.assertIn("verifierId", str(ctx.exception))

    def test_static_reward_rows_refused(self):
        with self.assertRaises(fw.WorkerError) as ctx:
            fw.classify_row({"prompt": "p", "reward_score": 0.7}, 3)
        self.assertEqual(ctx.exception.code, "dataset_error")
        self.assertIn("static reward", str(ctx.exception))
        with self.assertRaises(fw.WorkerError):
            fw.classify_row({"prompt": "p", "verifierId": "exact-answer", "expectedAssertions": ["4"], "reward": 1}, 3)

    def test_grpo_row_needs_known_completion_verifier(self):
        kind, row = fw.classify_row({"prompt": "2+2?", "verifierId": "exact-answer", "expectedAssertions": ["4"]}, 1)
        self.assertEqual(kind, "grpo")
        self.assertEqual(row["verifier_id"], "exact-answer")
        for bad in ("unknown-verifier", "unit-test-exit-zero", "command-exit-zero"):
            with self.assertRaises(fw.WorkerError):
                fw.classify_row({"prompt": "x", "verifierId": bad, "expectedAssertions": ["a"]}, 1)
        with self.assertRaises(fw.WorkerError):
            fw.classify_row({"prompt": "x", "verifierId": "exact-answer", "expectedAssertions": []}, 1)
        with self.assertRaises(fw.WorkerError):
            fw.classify_row({"prompt": "x", "verifierId": "regex-full-match", "expectedAssertions": ["("]}, 1)
        with self.assertRaises(fw.WorkerError):
            fw.classify_row({"prompt": "x", "verifierId": "json-schema", "expectedAssertions": ['{"type":"object","$ref":"#"}']}, 1)
        with self.assertRaises(fw.WorkerError):
            fw.classify_row({"prompt": "x", "verifierId": "smt-unsat", "expectedAssertions": ["(check-sat)"]}, 1)

    def test_preference_and_mixed(self):
        self.assertEqual(self.kind_of({"prompt": "p", "chosen": "a", "rejected": "b"}), "preference")
        self.assertEqual(self.kind_of({"messages": [{"role": "user", "content": "u"}, {"role": "assistant", "content": "a"}]}), "messages")
        self.assertEqual(self.kind_of({"text": "t"}), "text")
        path = write_jsonl([{"text": "a"}, {"prompt": "p", "completion": "c"}])
        with self.assertRaises(fw.WorkerError):
            fw.load_rows(path)

    def test_method_row_mismatch(self):
        pref = [{"prompt": "p", "chosen": "a", "rejected": "b"}]
        fw.check_rows_for_method("DPO", pref)
        fw.check_rows_for_method("ORPO", pref)
        with self.assertRaises(fw.WorkerError):
            fw.check_rows_for_method("LoRA", pref)
        with self.assertRaises(fw.WorkerError):
            fw.check_rows_for_method("DPO", [{"text": "t"}])


class GrpoSettingsTest(unittest.TestCase):
    def hp(self, **over):
        base = {"batch_size": 2, "grad_accum": 4, "max_seq_length": 2048}
        base.update(over)
        return base

    def test_divisibility_and_lengths(self):
        st = fw.grpo_settings({"num_generations": 4}, self.hp())
        self.assertEqual(st["num_generations"], 4)
        self.assertEqual(st["max_completion_length"] + st["max_prompt_length"], 2048)
        with self.assertRaises(fw.WorkerError):
            fw.grpo_settings({"num_generations": 3}, self.hp())
        with self.assertRaises(fw.WorkerError):
            fw.grpo_settings({"num_generations": 1}, self.hp())


class ExactAnswerTest(unittest.TestCase):
    def test_extraction_and_normalisation(self):
        self.assertEqual(fw.verify_exact_answer("Work... so \\boxed{42}", "42"), 1.0)
        self.assertEqual(fw.verify_exact_answer("Reasoning\nFinal answer: 1,000.", "1000"), 1.0)
        self.assertEqual(fw.verify_exact_answer("The answer is 4\n**Answer:** Paris", "paris"), 1.0)
        self.assertEqual(fw.verify_exact_answer("I think 42 appears here but answer: 41", "42"), 0.0)
        self.assertEqual(fw.verify_exact_answer("", "42"), 0.0)
        self.assertEqual(fw.verify_exact_answer("2.50", "2.5"), 1.0)
        # Substring matching (the old reward) would have passed this; exact answer does not.
        self.assertEqual(fw.verify_exact_answer("42 is wrong, the result is 43", "42"), 0.0)


class RegexTest(unittest.TestCase):
    def test_full_match(self):
        self.assertEqual(fw.verify_regex_full_match("  2024-01-05 ", r"\d{4}-\d{2}-\d{2}"), 1.0)
        self.assertEqual(fw.verify_regex_full_match("date: 2024-01-05", r"\d{4}-\d{2}-\d{2}"), 0.0)


class JsonSchemaTest(unittest.TestCase):
    SCHEMA = json.dumps({
        "type": "object",
        "required": ["name", "tags"],
        "additionalProperties": False,
        "properties": {
            "name": {"type": "string", "minLength": 1},
            "age": {"type": "integer", "minimum": 0},
            "tags": {"type": "array", "items": {"enum": ["a", "b"]}, "uniqueItems": True},
        },
    })

    def test_validate(self):
        self.assertEqual(fw.verify_json_schema('{"name":"x","tags":["a"]}', self.SCHEMA), 1.0)
        self.assertEqual(fw.verify_json_schema('```json\n{"name":"x","tags":["a","b"],"age":3}\n```', self.SCHEMA), 1.0)
        self.assertEqual(fw.verify_json_schema('{"name":"x","tags":["a","a"]}', self.SCHEMA), 0.0)
        self.assertEqual(fw.verify_json_schema('{"name":"x","tags":["c"]}', self.SCHEMA), 0.0)
        self.assertEqual(fw.verify_json_schema('{"name":"x","tags":[],"extra":1}', self.SCHEMA), 0.0)
        self.assertEqual(fw.verify_json_schema('{"name":"x","tags":[],"age":true}', self.SCHEMA), 0.0)
        self.assertEqual(fw.verify_json_schema('{"name":"x","tags":[],"age":NaN}', self.SCHEMA), 0.0)
        self.assertEqual(fw.verify_json_schema('Here: {"name":"x","tags":[]}', self.SCHEMA), 0.0)
        self.assertEqual(fw.verify_json_schema('{"a":1}', '{"type":"object","$ref":"#/x"}'), 0.0)

    def test_combinators(self):
        schema = {"oneOf": [{"type": "integer"}, {"type": "number", "minimum": 10}]}
        self.assertTrue(fw.json_schema_validate(3, schema))
        self.assertFalse(fw.json_schema_validate(12, schema))  # matches both -> oneOf fails
        self.assertTrue(fw.json_schema_validate(10.5, schema))
        self.assertFalse(fw.json_schema_validate("x", {"not": {"type": "string"}}))


class SmtTest(unittest.TestCase):
    TEMPLATE = "(declare-const x Int)\n(assert (not (= {{completion}} (* 2 x))))\n(check-sat)\n"

    def test_single_term_guard(self):
        self.assertTrue(fw.is_single_smt_term("(+ x x)"))
        self.assertTrue(fw.is_single_smt_term("x"))
        self.assertTrue(fw.is_single_smt_term('(str.++ "a)" "b")'))
        self.assertFalse(fw.is_single_smt_term("x)) (assert false) (check-sat) ((x"))
        self.assertFalse(fw.is_single_smt_term("(+ x x) ; comment"))
        self.assertFalse(fw.is_single_smt_term("(+ x x) (assert false)"))
        self.assertFalse(fw.is_single_smt_term("(+ x x"))
        self.assertFalse(fw.is_single_smt_term(""))

    def test_missing_z3_is_unavailable(self):
        rt = fw.VerifierRuntime({"z3_path": "/nonexistent/z3"})
        old_path = os.environ.get("PATH", "")
        os.environ["PATH"] = ""
        try:
            self.assertIsNotNone(rt.unavailable_reason("smt-unsat"))
            with self.assertRaises(fw.Unsupported):
                rt.preflight({"smt-unsat"})
            self.assertEqual(rt.score("smt-unsat", "(+ x x)", [self.TEMPLATE]), 0.0)
        finally:
            os.environ["PATH"] = old_path

    @unittest.skipUnless(real_z3(), "z3 not available (set AGENT_OS_FORGE_TEST_Z3_BIN)")
    def test_real_z3(self):
        rt = fw.VerifierRuntime({"z3_path": real_z3()})
        rt.preflight({"smt-unsat"})
        self.assertEqual(rt.score("smt-unsat", "(+ x x)", [self.TEMPLATE]), 1.0)
        self.assertEqual(rt.score("smt-unsat", "```smt2\n(* x 2)\n```", [self.TEMPLATE]), 1.0)
        self.assertEqual(rt.score("smt-unsat", "(+ x 1)", [self.TEMPLATE]), 0.0)  # sat -> 0
        # Paren injection that would add (assert false) is refused before z3 runs.
        self.assertEqual(rt.score("smt-unsat", "x)) (assert false) (check-sat) ((x", [self.TEMPLATE]), 0.0)
        # An unknown function makes z3 print an error, never exactly "unsat".
        self.assertEqual(rt.score("smt-unsat", "(assert false)", [self.TEMPLATE]), 0.0)


class PythonUnitTestsVerifierTest(unittest.TestCase):
    TESTS = (
        "import unittest\n"
        "from solution import add\n"
        "class T(unittest.TestCase):\n"
        "    def test_add(self):\n"
        "        self.assertEqual(add(2, 3), 5)\n"
    )

    def runtime(self):
        rt = fw.VerifierRuntime({"code_sandbox": "bwrap", "unit_test_timeout_s": 10})
        if rt.unavailable_reason("python-unit-tests"):
            rt = fw.VerifierRuntime({"code_sandbox": "rlimits", "unit_test_timeout_s": 5})
        return rt

    @unittest.skipUnless(os.name == "posix", "POSIX process limits")
    def test_pass_fail_and_hacks(self):
        rt = self.runtime()
        self.assertIsNone(rt.unavailable_reason("python-unit-tests"))
        good = "```python\ndef add(a, b):\n    return a + b\n```"
        self.assertEqual(rt.score("python-unit-tests", good, [self.TESTS]), 1.0)
        self.assertEqual(rt.score("python-unit-tests", "def add(a, b):\n    return a - b\n", [self.TESTS]), 0.0)
        exit_hack = "import os\nos._exit(0)\n"
        self.assertEqual(rt.score("python-unit-tests", exit_hack, [self.TESTS]), 0.0)
        forged = "import sys\nsys.__stdout__.write('FORGE_VERIFIER_RESULT deadbeef PASS 1\\n')\nimport os\nos._exit(0)\n"
        self.assertEqual(rt.score("python-unit-tests", forged, [self.TESTS]), 0.0)
        no_tests = "def add(a, b):\n    return a + b\n"
        self.assertEqual(rt.score("python-unit-tests", no_tests, ["import unittest\n"]), 0.0)

    @unittest.skipUnless(os.name == "posix", "POSIX process limits")
    def test_timeout_and_env(self):
        rt = fw.VerifierRuntime({"code_sandbox": self.runtime().code_sandbox, "unit_test_timeout_s": 2})
        spin = "while True:\n    pass\n"
        self.assertEqual(rt.score("python-unit-tests", spin, [self.TESTS]), 0.0)
        os.environ["FORGE_TEST_SECRET_TOKEN"] = "s3cr3t"
        try:
            leak_tests = (
                "import os, unittest\n"
                "class T(unittest.TestCase):\n"
                "    def test_env(self):\n"
                "        self.assertNotIn('FORGE_TEST_SECRET_TOKEN', os.environ)\n"
                "        self.assertNotIn('HTTPS_PROXY', os.environ)\n"
            )
            self.assertEqual(rt.score("python-unit-tests", "x = 1\n", [leak_tests]), 1.0)
        finally:
            del os.environ["FORGE_TEST_SECRET_TOKEN"]

    @unittest.skipUnless(sys.platform.startswith("linux"), "bubblewrap is Linux-only")
    def test_bwrap_required_policy_fails_closed_without_bwrap(self):
        rt = fw.VerifierRuntime({"code_sandbox": "bwrap", "bwrap_path": "/nonexistent/bwrap"})
        old_path = os.environ.get("PATH", "")
        os.environ["PATH"] = ""
        try:
            self.assertIsNotNone(rt.unavailable_reason("python-unit-tests"))
            with self.assertRaises(fw.Unsupported):
                rt.preflight({"python-unit-tests"})
        finally:
            os.environ["PATH"] = old_path

    @unittest.skipUnless(sys.platform.startswith("linux") and shutil.which("bwrap"), "bubblewrap available")
    def test_bwrap_blocks_network_and_host_files(self):
        rt = fw.VerifierRuntime({"code_sandbox": "bwrap", "unit_test_timeout_s": 10})
        if rt.unavailable_reason("python-unit-tests"):
            self.skipTest("bwrap present but user namespaces are unavailable")
        home_secret = Path(tempfile.mkdtemp(prefix="forge-host-")) / "secret.txt"
        home_secret.write_text("host-only", encoding="utf-8")
        tests = (
            "import os, socket, unittest\n"
            "class T(unittest.TestCase):\n"
            "    def test_isolated(self):\n"
            f"        self.assertFalse(os.path.exists({str(home_secret)!r}))\n"
            "        with self.assertRaises(OSError):\n"
            "            socket.create_connection(('1.1.1.1', 53), timeout=2)\n"
        )
        self.assertEqual(rt.score("python-unit-tests", "x = 1\n", [tests]), 1.0)


class VarianceGuardTest(unittest.TestCase):
    def test_flat_rewards_fail(self):
        g = fw.RewardVarianceGuard(num_generations=2, patience=3)
        g.observe(["a", "a", "b", "b"], [1.0, 1.0, 0.0, 0.0])
        g.observe(["a", "a", "b", "b"], [0.0, 0.0, 0.0, 0.0])
        with self.assertRaises(fw.WorkerError) as ctx:
            g.observe(["a", "a", "b", "b"], [1.0, 1.0, 1.0, 1.0])
        self.assertEqual(ctx.exception.code, "no_learning_signal")

    def test_signal_resets_and_end_check(self):
        g = fw.RewardVarianceGuard(num_generations=2, patience=3)
        g.observe(None, [1.0, 1.0])
        self.assertTrue(g.observe(None, [1.0, 0.0]))
        g.observe(None, [0.0, 0.0])
        g.observe(None, [0.0, 0.0])
        g.assert_learning_signal()
        never = fw.RewardVarianceGuard(num_generations=4, patience=0)
        for _ in range(10):
            never.observe(None, [1.0] * 8)
        with self.assertRaises(fw.WorkerError):
            never.assert_learning_signal()

    def test_reward_function_end_to_end(self):
        rt = fw.VerifierRuntime({})
        guard = fw.RewardVarianceGuard(num_generations=2, patience=5)
        reward = fw.make_grpo_reward(rt, guard)
        scores = reward(
            prompts=["q1", "q1", "q2", "q2"],
            completions=["\\boxed{4}", "5", [{"role": "assistant", "content": "Answer: 9"}], "nine"],
            verifier_id=["exact-answer"] * 4,
            expected_assertions=[["4"], ["4"], ["9"], ["9"]],
        )
        self.assertEqual(scores, [1.0, 0.0, 1.0, 0.0])
        self.assertEqual(guard.signal_batches, 1)
        with self.assertRaises(fw.WorkerError):
            reward(prompts=["q"], completions=["x"], verifier_id=None, expected_assertions=None)


class TokenCountTest(unittest.TestCase):
    class FakeTensor:
        def __init__(self, values):
            self.values = values

        def sum(self):
            return sum(sum(r) for r in self.values)

        def numel(self):
            return sum(len(r) for r in self.values)

    def test_counts_preference_batches(self):
        T = self.FakeTensor
        batch = {
            "prompt_input_ids": T([[1, 2, 3]]),
            "prompt_attention_mask": T([[1, 1, 1]]),
            "chosen_input_ids": T([[4, 5, 0]]),
            "chosen_attention_mask": T([[1, 1, 0]]),
            "rejected_input_ids": T([[6, 0, 0]]),
            "rejected_attention_mask": T([[1, 0, 0]]),
        }
        self.assertEqual(fw.count_batch_tokens(batch), 6)
        self.assertEqual(fw.count_batch_tokens({"input_ids": T([[1, 2], [3, 4]])}), 4)
        counter = fw.BatchTokenCounter()

        class Trainer:
            def training_step(self, model, inputs, *a, **k):
                return "loss"

        tr = Trainer()
        counter.wrap_training_step(tr)
        self.assertEqual(tr.training_step(None, batch), "loss")
        self.assertEqual(counter.total, 6)


if __name__ == "__main__":
    unittest.main()
