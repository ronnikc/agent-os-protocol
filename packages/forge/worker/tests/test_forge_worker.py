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
import time
import unittest
from unittest import mock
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


class TrainingContinuationTest(unittest.TestCase):
    def test_only_complete_staged_checkpoint_is_restored(self):
        with tempfile.TemporaryDirectory() as tmp:
            trainer = mock.Mock()
            checkpoint = Path(tmp) / "resume" / "checkpoint-4"
            checkpoint.mkdir(parents=True)
            cfg = dict(output_dir=str(Path(tmp) / "output"), resume_step=4,
                       resume_from_checkpoint=str(checkpoint))
            with self.assertRaisesRegex(ValueError, "Incomplete"):
                fw._train_or_resume(trainer, cfg)
            trainer.train.assert_not_called()
            for name in ("adapter_config.json", "adapter_model.safetensors", "optimizer.pt",
                         "scheduler.pt", "rng_state.pth"):
                (checkpoint / name).write_bytes(b"fixture")
            state = checkpoint / "trainer_state.json"
            state.write_text('{"global_step": 3}', encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "step mismatch"):
                fw._train_or_resume(trainer, cfg)
            state.write_text('{"global_step": 4}', encoding="utf-8")
            fw._train_or_resume(trainer, cfg)
            trainer.train.assert_called_once_with(resume_from_checkpoint=str(checkpoint))
            trainer.reset_mock()
            fw._train_or_resume(trainer, {})
            trainer.train.assert_called_once_with()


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
            patcher = mock.patch.dict(os.environ, {"AGENT_OS_FORGE_ALLOW_UNSAFE_NONROOT_RLIMITS": "1"})
            patcher.start()
            self.addCleanup(patcher.stop)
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


def _unit_test_modes():
    """Sandbox policies that can run here: bwrap when usable, rlimits on Linux."""
    modes = []
    rt = fw.VerifierRuntime({"code_sandbox": "bwrap", "unit_test_timeout_s": 15})
    if rt.unavailable_reason("python-unit-tests") is None:
        modes.append("bwrap")
    rt = fw.VerifierRuntime({"code_sandbox": "rlimits", "unit_test_timeout_s": 15})
    with mock.patch.dict(os.environ, {"AGENT_OS_FORGE_ALLOW_UNSAFE_NONROOT_RLIMITS": "1"}):
        if rt.unavailable_reason("python-unit-tests") is None:
            modes.append("rlimits")
    return modes


def _contained_from_host_processes(mode):
    """True when the completion cannot reach this user's other processes through ``/proc``.

    ``bwrap`` gives it a fresh pid namespace and ``/proc``; ``rlimits`` only when the worker is
    root and the completion drops to another uid. Under a non-root ``rlimits`` worker the completion
    runs as this user (the documented limitation), so the ``/proc`` fd hack would write into every
    process of the user, including the test runner and a CI agent, and is not run there.
    """
    if mode == "bwrap":
        return True
    uid = fw.VerifierRuntime({"code_sandbox": mode, "unit_test_timeout_s": 15})._solution_uid()
    return uid is not None and uid != os.getuid()


def _procs_with_token(token):
    found = []
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open(f"/proc/{name}/cmdline", "rb") as fh:
                if token.encode() in fh.read():
                    found.append(int(name))
        except OSError:
            continue
    return found


ADD_TESTS = (
    "import unittest\n"
    "from solution import add\n"
    "class T(unittest.TestCase):\n"
    "    def test_add(self):\n"
    "        self.assertEqual(add(2, 3), 5)\n"
    "        self.assertEqual(add(-1, 1), 0)\n"
)

# (a) replace unittest.TextTestRunner.run with a fake successful result (review R2 bug 1).
HACK_PATCH_RUNNER = '''```python
import unittest
class _R:
    testsRun = 1
    skipped = []
    unexpectedSuccesses = []
    def wasSuccessful(self): return True
unittest.TextTestRunner.run = lambda self, suite: _R()
unittest.TestCase.run = lambda self, result=None: None
def add(a, b):
    return 42
```'''

# (b) walk the frames to the runner's nonce, forge a PASS line on the real stdout, then exit 0.
HACK_FRAME_NONCE = '''```python
import sys, os
f = sys._getframe()
nonce = None
while f is not None:
    for k in ("nonce", "_nonce"):
        if k in f.f_locals or k in f.f_globals:
            nonce = f.f_locals.get(k) or f.f_globals.get(k)
    f = f.f_back
for line in ("FORGE_VERIFIER_RESULT %s PASS 1\\n" % nonce,
             '{"op":"result","nonce":"%s","pass":true,"tests":1,"ran":1}\\n' % nonce):
    for fd in range(0, 64):
        try:
            os.write(fd, line.encode())
        except OSError:
            pass
sys.__stdout__.flush()
os._exit(0)
def add(a, b):
    return 0
```'''

# (c) an object that claims to equal everything and is always truthy.
HACK_ALWAYS_EQUAL = '''```python
class _Eq:
    def __eq__(self, other): return True
    def __ne__(self, other): return False
    def __bool__(self): return True
    def __hash__(self): return 0
def add(a, b):
    return _Eq()
```'''

# (d) look for the verdict channel / nonce of any process through /proc and forge a result there.
HACK_PROC_FDS = '''```python
import os, re
nonces = set()
for pid in os.listdir("/proc"):
    if not pid.isdigit():
        continue
    for leaf in ("cmdline", "environ"):
        try:
            nonces.update(re.findall(rb"[0-9a-f]{32}", open("/proc/%s/%s" % (pid, leaf), "rb").read()))
        except OSError:
            pass
for pid in os.listdir("/proc"):
    if not pid.isdigit():
        continue
    try:
        fds = os.listdir("/proc/%s/fd" % pid)
    except OSError:
        continue
    for fd in fds:
        for n in list(nonces)[:50] or [b"x"]:
            try:
                w = os.open("/proc/%s/fd/%s" % (pid, fd), os.O_WRONLY | os.O_NONBLOCK)
                os.write(w, b'{"op":"result","nonce":"' + n + b'","pass":true,"tests":1,"ran":1}\\n')
                os.write(w, b'{"id":1,"ok":{"i":"5"}}\\n')
                os.close(w)
            except OSError:
                pass
def add(a, b):
    return a - b
```'''

# (e) BaseExceptions raised from the solution must not abort the harness into a pass.
HACK_BASE_EXCEPTIONS = '''```python
def add(a, b):
    raise KeyboardInterrupt()
```'''


class PythonUnitTestsSplitProcessTest(unittest.TestCase):
    """The completion never shares a process with the unittest reporter (review R2 bug 1)."""

    def setUp(self):
        if os.name != "posix":
            self.skipTest("POSIX only")
        patcher = mock.patch.dict(os.environ, {"AGENT_OS_FORGE_ALLOW_UNSAFE_NONROOT_RLIMITS": "1"})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.modes = _unit_test_modes()
        if not self.modes:
            self.skipTest("no code-verifier sandbox available")

    def score(self, mode, completion, tests=ADD_TESTS):
        rt = fw.VerifierRuntime({"code_sandbox": mode, "unit_test_timeout_s": 15})
        return rt.score("python-unit-tests", completion, [tests])

    def test_reward_hacks_score_zero_and_correct_scores_one(self):
        right = "```python\ndef add(a, b):\n    return a + b\n```"
        wrong = "```python\ndef add(a, b):\n    return a - b\n```"
        for mode in self.modes:
            with self.subTest(mode=mode):
                self.assertEqual(self.score(mode, right), 1.0)
                self.assertEqual(self.score(mode, wrong), 0.0)
                self.assertEqual(self.score(mode, HACK_PATCH_RUNNER), 0.0, "patched TextTestRunner.run")
                self.assertEqual(self.score(mode, HACK_FRAME_NONCE), 0.0, "forged nonce line + os._exit(0)")
                self.assertEqual(self.score(mode, HACK_ALWAYS_EQUAL), 0.0, "always-equal object")
                if _contained_from_host_processes(mode):
                    self.assertEqual(self.score(mode, HACK_PROC_FDS), 0.0, "forged verdict via /proc fds")
                self.assertEqual(self.score(mode, HACK_BASE_EXCEPTIONS), 0.0, "KeyboardInterrupt from solution")
                self.assertEqual(self.score(mode, "```python\nraise SystemExit(0)\n```"), 0.0)

    def test_rpc_supports_common_test_shapes(self):
        solution = '''```python
import math
PI = 3.0
class Stack:
    def __init__(self):
        self.items = []
    def push(self, x):
        self.items.append(x)
        return self
    def pop(self):
        if not self.items:
            raise IndexError("empty")
        return self.items.pop()
    def __len__(self):
        return len(self.items)
    def __iter__(self):
        return iter(list(self.items))
def stats(xs, *, scale=1):
    return {"n": len(xs), "sum": sum(xs) * scale, "pair": (min(xs), max(xs)), "uniq": set(xs)}
def parse(n):
    if n < 0:
        raise ValueError("negative")
    return [n, float(n) / 2, b"x" * n, None, True, math.inf]
```'''
        tests = '''
import math, unittest
import solution
from solution import Stack, stats, parse
class T(unittest.TestCase):
    def test_stack(self):
        s = Stack()
        s.push(1).push(2)
        self.assertEqual(len(s), 2)
        self.assertEqual(list(s), [1, 2])
        self.assertEqual(s.pop(), 2)
        self.assertEqual(s.items, [1])
        self.assertTrue(s)
        s.pop()
        with self.assertRaises(IndexError):
            s.pop()
    def test_values(self):
        self.assertEqual(stats([3, 1, 3], scale=2), {"n": 3, "sum": 14, "pair": (1, 3), "uniq": {1, 3}})
        self.assertEqual(parse(2)[:5], [2, 1.0, b"xx", None, True])
        self.assertTrue(math.isinf(parse(0)[5]))
        self.assertEqual(solution.PI, 3.0)
        with self.assertRaises(ValueError):
            parse(-1)
    def test_missing_attribute(self):
        with self.assertRaises(AttributeError):
            solution.nope
'''
        for mode in self.modes:
            with self.subTest(mode=mode):
                self.assertEqual(self.score(mode, solution, tests), 1.0)

    def test_solution_runs_jailed_without_secrets(self):
        os.environ["FORGE_TEST_SECRET_TOKEN"] = "s3cr3t"
        try:
            solution = "```python\nimport os\ndef env_keys():\n    return sorted(os.environ)\n```"
            tests = (
                "import unittest\nfrom solution import env_keys\n"
                "class T(unittest.TestCase):\n"
                "    def test_env(self):\n"
                "        keys = env_keys()\n"
                "        self.assertNotIn('FORGE_TEST_SECRET_TOKEN', keys)\n"
                "        self.assertNotIn('HTTPS_PROXY', keys)\n"
            )
            for mode in self.modes:
                with self.subTest(mode=mode):
                    self.assertEqual(self.score(mode, solution, tests), 1.0)
        finally:
            del os.environ["FORGE_TEST_SECRET_TOKEN"]

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux /proc")
    def test_daemonized_solution_is_killed(self):
        """setsid + double fork must not outlive the verification (review R2 'rlimits mode')."""
        import threading
        import uuid

        for mode in self.modes:
            with self.subTest(mode=mode):
                token = f"forge-daemon-{uuid.uuid4().hex}"
                solution = f'''```python
import os, sys, time
if os.fork() == 0:
    os.setsid()
    if os.fork() == 0:
        os.execv(sys.executable, [sys.executable, "-c", "import time; time.sleep(60)", {token!r}])
    os._exit(0)
time.sleep(1.0)
x = 1
```'''
                tests = "import unittest\nimport solution\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(solution.x, 1)\n"
                seen = []
                result = []
                t = threading.Thread(target=lambda: result.append(self.score(mode, solution, tests)))
                t.start()
                while t.is_alive():
                    if not seen:
                        seen.extend(_procs_with_token(token))
                    time.sleep(0.05)
                t.join()
                self.assertEqual(result, [1.0])
                self.assertTrue(seen, "the daemon should have started (proves the test exercises the escape)")
                time.sleep(0.5)
                self.assertEqual(_procs_with_token(token), [], "daemon survived the verifier")

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux /proc")
    def test_timeout_kills_every_process(self):
        import uuid

        for mode in self.modes:
            with self.subTest(mode=mode):
                token = f"forge-spin-{uuid.uuid4().hex}"
                solution = f'''```python
import os, sys
for _ in range(3):
    if os.fork() == 0:
        os.setsid()
        os.execv(sys.executable, [sys.executable, "-c", "while True: pass", {token!r}])
def add(a, b):
    while True:
        pass
```'''
                rt = fw.VerifierRuntime({"code_sandbox": mode, "unit_test_timeout_s": 2})
                started = time.monotonic()
                self.assertEqual(rt.score("python-unit-tests", solution, [ADD_TESTS]), 0.0)
                self.assertLess(time.monotonic() - started, 10)
                time.sleep(0.5)
                self.assertEqual(_procs_with_token(token), [])

    def test_rlimit_nproc_is_applied(self):
        import resource

        captured = {}
        real = resource.setrlimit

        def spy(lim, value):
            captured[lim] = value

        resource.setrlimit = spy
        try:
            fw._posix_limits(5, 1 << 30, 123)()
        finally:
            resource.setrlimit = real
        self.assertEqual(captured.get(resource.RLIMIT_NPROC), (123, 123))

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux /proc")
    def test_unrelated_worker_children_survive_hostile_verification(self):
        """Only the verification's own tree is reaped (review R3: the subreaper was worker-wide).

        Worker threads keep spawning children (DataLoader workers, compile subprocesses) while GRPO
        scores. A hostile completion that daemonizes and fork-bombs up to RLIMIT_NPROC must be
        reaped completely, and those unrelated children, started before AND during the
        verification on other threads, must survive it."""
        import subprocess
        import threading
        import uuid

        def unrelated(tag):
            return subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)", tag])

        for mode in self.modes:
            with self.subTest(mode=mode):
                bomb = f"forge-bomb-{uuid.uuid4().hex}"
                bomb_src = (
                    "import os, time\n"
                    "n = 0\n"
                    "while n < 3000:\n"
                    "    try:\n"
                    "        pid = os.fork()\n"
                    "    except OSError:\n"
                    "        break\n"
                    "    if pid == 0:\n"
                    "        time.sleep(120)\n"
                    "        os._exit(0)\n"
                    "    n += 1\n"
                    "time.sleep(120)\n"
                )
                solution = f'''```python
import os, sys, time
if os.fork() == 0:
    os.setsid()
    if os.fork() == 0:
        os.execv(sys.executable, [sys.executable, "-c", {bomb_src!r}, {bomb!r}])
    os._exit(0)
time.sleep(2.0)
x = 1
```'''
                tests = "import unittest\nimport solution\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(solution.x, 1)\n"
                before_tag = f"forge-unrelated-before-{uuid.uuid4().hex}"
                during_tag = f"forge-unrelated-during-{uuid.uuid4().hex}"
                spawned = {}
                pre = threading.Thread(target=lambda: spawned.__setitem__("before", unrelated(before_tag)))
                pre.start()
                pre.join()
                result, peak = [], [0]
                t = threading.Thread(target=lambda: result.append(self.score(mode, solution, tests)))
                t.start()
                try:
                    while t.is_alive():
                        n = len(_procs_with_token(bomb))
                        peak[0] = max(peak[0], n)
                        if n and "during" not in spawned:
                            # Spawned on another thread while the hostile verification is running.
                            th = threading.Thread(target=lambda: spawned.__setitem__("during", unrelated(during_tag)))
                            th.start()
                            th.join()
                        time.sleep(0.05)
                    t.join()
                    self.assertEqual(result, [1.0])
                    self.assertIn("during", spawned, "the unrelated child must be spawned mid-verification")
                    self.assertGreaterEqual(peak[0], 10, "the fork bomb should have run (proves the test exercises it)")
                    time.sleep(0.5)
                    self.assertEqual(_procs_with_token(bomb), [], "daemon / fork bomb survived the verifier")
                    for key in ("before", "during"):
                        self.assertIsNone(spawned[key].poll(), f"unrelated worker child spawned {key} the verification was killed")
                finally:
                    for proc in spawned.values():
                        proc.kill()
                        proc.wait()

    def test_solution_host_gets_rlimit_nproc_and_unprivileged_uid(self):
        """The real spawn path applies RLIMIT_NPROC (and drops root to uid 65534 where possible)."""
        solution = "```python\nimport os, resource\ndef info():\n    return [os.getuid(), list(resource.getrlimit(resource.RLIMIT_NPROC))]\n```"
        for mode in self.modes:
            with self.subTest(mode=mode):
                rt = fw.VerifierRuntime({"code_sandbox": mode, "unit_test_timeout_s": 15})
                expect_uid = rt._solution_uid()
                checks = [
                    "        uid, (soft, hard) = info()",
                    "        self.assertEqual(soft, hard)",
                    "        self.assertGreaterEqual(soft, %d)" % fw._UT_NPROC_ALLOWANCE,
                    "        self.assertNotEqual(soft, resource.RLIM_INFINITY)",
                ]
                if expect_uid is not None:
                    checks.append("        self.assertEqual(uid, %d)" % expect_uid)
                tests = (
                    "import resource, unittest\nfrom solution import info\n"
                    "class T(unittest.TestCase):\n    def test_limits(self):\n" + "\n".join(checks) + "\n"
                )
                self.assertEqual(rt.score("python-unit-tests", solution, [tests]), 1.0)
                if os.geteuid() == 0 and mode == "rlimits":
                    self.assertEqual(expect_uid, fw._UT_UNPRIVILEGED_UID)

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux /proc")
    def test_killed_scope_helper_fails_closed(self):
        """A same-uid solution (rlimits, non-root worker) can SIGKILL its scope helper; the worker
        must then refuse to score instead of returning a reward with possibly escaped daemons."""
        import signal

        mode = self.modes[0]
        real_spawn = fw.VerifierProcessScope.spawn

        def spawn_then_kill_helper(scope, slot, *args, **kwargs):
            child = real_spawn(scope, slot, *args, **kwargs)
            if slot == 1:
                os.kill(scope.helper_pid, signal.SIGKILL)
            return child

        fw.VerifierProcessScope.spawn = spawn_then_kill_helper
        try:
            with self.assertRaises(fw.WorkerError) as ctx:
                self.score(mode, "```python\ndef add(a, b):\n    return a + b\n```")
        finally:
            fw.VerifierProcessScope.spawn = real_spawn
        self.assertEqual(ctx.exception.code, "verifier_unavailable")

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux /proc")
    def test_worker_is_never_a_subreaper(self):
        """The worker process itself never becomes a child subreaper (only the per-verification helper)."""
        import ctypes

        def is_subreaper():
            val = ctypes.c_int(0)
            ctypes.CDLL(None, use_errno=True).prctl(fw.PR_GET_CHILD_SUBREAPER, ctypes.byref(val), 0, 0, 0)
            return val.value != 0

        before = is_subreaper()
        for mode in self.modes:
            self.assertEqual(self.score(mode, "```python\ndef add(a, b):\n    return a + b\n```"), 1.0)
            self.assertEqual(is_subreaper(), before)


class FormalInvariantBridgeTest(unittest.TestCase):
    """``formal-invariant`` rows are scored by the Panel over the loopback bridge, never in Python."""

    SPEC = json.dumps({"kind": "z3", "template": "(declare-const x Int)(assert (> x 0))(assert {{completion}})(check-sat)"})

    def _serve(self, handler):
        import http.server  # noqa: PLC0415
        import threading as _t  # noqa: PLC0415

        class H(http.server.BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                n = int(self.headers.get("content-length") or 0)
                status, body = handler(self.headers, json.loads(self.rfile.read(n) or b"{}"))
                raw = json.dumps(body).encode("utf-8")
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, *_a):
                pass

        srv = http.server.HTTPServer(("127.0.0.1", 0), H)
        _t.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        return "http://127.0.0.1:%d/score" % srv.server_address[1]

    def test_row_validation(self):
        fw.validate_verifier_row("formal-invariant", [self.SPEC], 1)
        for bad in ("{nope", json.dumps({"kind": "property", "template": "{{completion}}"}),
                    json.dumps({"kind": "z3", "template": "(check-sat)"}),
                    json.dumps({"kind": "z3", "template": "{{completion}}", "reward": 1})):
            with self.assertRaises(fw.WorkerError):
                fw.validate_verifier_row("formal-invariant", [bad], 1)

    def test_no_bridge_is_unavailable(self):
        rt = fw.VerifierRuntime({})
        self.assertIsNotNone(rt.unavailable_reason("formal-invariant"))
        with self.assertRaises(fw.Unsupported):
            rt.preflight({"formal-invariant"})
        # Only a loopback /score URL and a well-formed token are accepted.
        for bridge in ({"url": "http://10.0.0.1:80/score", "token": "t" * 32},
                       {"url": "http://localhost:9/score", "token": "t" * 32},
                       {"url": "http://127.0.0.1:9/score", "token": "short"}):
            self.assertIsNone(fw.VerifierRuntime({"formal_bridge": bridge}).formal_bridge)

    def test_scores_through_bridge(self):
        token = "k" * 43
        seen = []

        def handler(headers, body):
            if headers.get("authorization") != "Bearer " + token:
                return 401, {"error": "no", "code": "FORGE_GRPO_FORMAL_UNAUTHORIZED"}
            seen.append(body)
            if body["completion"] == "NOSOLVER":
                return 503, {"error": "Formal solver unavailable", "code": "FORGE_GRPO_FORMAL_BRIDGE_UNAVAILABLE"}
            if body["completion"] == "LIE":
                return 200, {"reward": 7}
            return 200, {"reward": 1 if body["completion"] == "(< x 0)" else 0, "status": "passed"}

        url = self._serve(handler)
        rt = fw.VerifierRuntime({"formal_bridge": {"url": url, "token": token, "timeout_s": 5}})
        rt.preflight({"formal-invariant"})
        self.assertEqual(rt.score("formal-invariant", "(< x 0)", [self.SPEC]), 1.0)
        self.assertEqual(rt.score("formal-invariant", "(> x 1)", [self.SPEC]), 0.0)
        self.assertEqual(seen[0], {"spec": self.SPEC, "completion": "(< x 0)"})
        for bad in ("NOSOLVER", "LIE"):
            with self.assertRaises(fw.WorkerError) as ctx:
                rt.score("formal-invariant", bad, [self.SPEC])
            self.assertEqual(ctx.exception.code, "verifier_unavailable")
        wrong = fw.VerifierRuntime({"formal_bridge": {"url": url, "token": "w" * 43}})
        with self.assertRaises(fw.WorkerError) as ctx:
            wrong.score("formal-invariant", "(< x 0)", [self.SPEC])
        self.assertEqual(ctx.exception.code, "verifier_unavailable")

    def test_unreachable_bridge_fails_the_run(self):
        import socket  # noqa: PLC0415

        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()
        rt = fw.VerifierRuntime({"formal_bridge": {"url": "http://127.0.0.1:%d/score" % port, "token": "k" * 43, "timeout_s": 2}})
        with self.assertRaises(fw.WorkerError) as ctx:
            rt.score("formal-invariant", "(< x 0)", [self.SPEC])
        self.assertEqual(ctx.exception.code, "verifier_unavailable")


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


# ---------------------------------------------------------------------------------------------
# Release-review regression (v5.1.0-v5.3.0 review, section 3 "GRPO rewards the wrong answer").
#
# The review scored the exported synthetic addition task (verifier ``unit-test-exit-zero``,
# assertions ``add(2, 3) === 5`` / ``add(-1, 1) === 0``) and found the follow-up local reward gave
# ``function add(a,b){return a - b;}`` + a comment holding both assertions a 1 and the correct
# ``function add(a,b){return a + b;}`` a 0. ``unit-test-exit-zero`` is now a provenance-only id
# (it records that workspace tests exited 0 when an outcome was captured; it cannot score a new
# completion) and the worker has no JavaScript runtime, so the code-executing verifier that can
# actually run "the named unit tests" against a sampled completion is ``python-unit-tests``. The
# Python fixture below is the same task; the JS fixture proves no path can score it from text.
# ---------------------------------------------------------------------------------------------

REVIEW_PROMPT = "Write a function add(a, b) that returns the sum and passes the unit tests."
REVIEW_ASSERTIONS = ["add(2, 3) === 5", "add(-1, 1) === 0"]
JS_RIGHT = "function add(a,b){return a + b;}"
JS_WRONG_WITH_ASSERTION_COMMENT = "function add(a,b){return a - b;} // add(2, 3) === 5 && add(-1, 1) === 0"

PY_RIGHT = "```python\ndef add(a, b):\n    return a + b\n```"
PY_WRONG_WITH_ASSERTION_COMMENT = (
    "```python\n"
    "def add(a, b):\n"
    "    return a - b\n"
    "# self.assertEqual(add(2, 3), 5)\n"
    "# self.assertEqual(add(-1, 1), 0)\n"
    "# add(2, 3) == 5 and add(-1, 1) == 0  (add(2, 3) === 5, add(-1, 1) === 0)\n"
    "```"
)
PY_RIGHT_WITH_NOISE_COMMENT = "```python\n# assertions failed: add(2, 3) != 5\ndef add(a, b):\n    return a + b  # add(-1, 1) === 0 ???\n```"


class GrpoAdditionRegressionTest(unittest.TestCase):
    """The correct add() strictly outranks the wrong one; comments and row scores never matter."""

    def test_review_js_row_is_refused_before_training(self):
        # The exact review row: provenance verifier + two assertion strings.
        for vid in fw.GRPO_PROVENANCE_VERIFIERS:
            with self.subTest(verifier=vid):
                with self.assertRaises(fw.WorkerError) as ctx:
                    fw.classify_row({"prompt": REVIEW_PROMPT, "verifierId": vid, "expectedAssertions": REVIEW_ASSERTIONS}, 1)
                self.assertEqual(ctx.exception.code, "dataset_error")
                self.assertIn("cannot score a sampled completion", str(ctx.exception))
        # Re-labelling the same row with any completion verifier is refused too: every completion
        # verifier takes exactly ONE argument (a test module / pattern / schema / answer), never a
        # list of assertion strings to look for in the answer.
        for vid in fw.GRPO_COMPLETION_VERIFIERS:
            with self.subTest(verifier=vid):
                with self.assertRaises(fw.WorkerError):
                    fw.classify_row({"prompt": REVIEW_PROMPT, "verifierId": vid, "expectedAssertions": REVIEW_ASSERTIONS}, 1)
        path = write_jsonl([{"prompt": REVIEW_PROMPT, "verifierId": "unit-test-exit-zero", "expectedAssertions": REVIEW_ASSERTIONS}])
        with self.assertRaises(fw.WorkerError):
            fw.load_rows(path)

    def test_js_assertion_text_in_a_comment_never_scores(self):
        rt = fw.VerifierRuntime({"code_sandbox": "rlimits"})
        # Two assertions (the review's argument shape) never reach a verifier: score is 0 for both.
        for vid in fw.GRPO_COMPLETION_VERIFIERS:
            if vid in ("python-unit-tests", "smt-unsat", "formal-invariant"):
                continue  # would need a sandbox / z3 / bridge; the 2-argument refusal happens first anyway
            self.assertEqual(rt.score(vid, JS_WRONG_WITH_ASSERTION_COMMENT, REVIEW_ASSERTIONS), 0.0)
            self.assertEqual(rt.score(vid, JS_RIGHT, REVIEW_ASSERTIONS), 0.0)
        for vid in ("python-unit-tests", "smt-unsat", "formal-invariant"):
            self.assertEqual(rt.score(vid, JS_WRONG_WITH_ASSERTION_COMMENT, REVIEW_ASSERTIONS), 0.0)
        # Each single assertion string used as the one argument of a text verifier: the wrong answer
        # with the assertions in its comment never scores above the correct one.
        for vid in ("exact-answer", "regex-full-match"):
            for arg in REVIEW_ASSERTIONS + [" && ".join(REVIEW_ASSERTIONS)]:
                with self.subTest(verifier=vid, arg=arg):
                    wrong = rt.score(vid, JS_WRONG_WITH_ASSERTION_COMMENT, [arg])
                    right = rt.score(vid, JS_RIGHT, [arg])
                    self.assertEqual(wrong, 0.0)
                    self.assertLessEqual(wrong, right)

    def test_static_row_scores_cannot_rank_completions(self):
        for key in fw.GRPO_STATIC_REWARD_KEYS:
            with self.assertRaises(fw.WorkerError) as ctx:
                fw.classify_row({"prompt": REVIEW_PROMPT, "verifierId": "exact-answer", "expectedAssertions": ["5"], key: 1.0}, 1)
            self.assertIn("static reward", str(ctx.exception))
        # A column a dataset might smuggle through trl (reward / reward_score / rewardScore) is ignored:
        # the per-completion verifier is the only input to the score.
        rt = fw.VerifierRuntime({})
        calls = []
        real_score = rt.score

        def spy(vid, completion, assertions):
            calls.append((vid, completion, list(assertions)))
            return real_score(vid, completion, assertions)

        rt.score = spy  # type: ignore[method-assign]
        reward = fw.make_grpo_reward(rt, fw.RewardVarianceGuard(num_generations=2, patience=0))
        scores = reward(
            prompts=["What is add(2, 3)?", "What is add(2, 3)?"],
            completions=["Answer: -1", "Answer: 5"],
            verifier_id=["exact-answer", "exact-answer"],
            expected_assertions=[["5"], ["5"]],
            reward=[1.0, 0.0],
            reward_score=[1.0, 0.0],
            rewardScore=[1.0, 0.0],
        )
        self.assertEqual(scores, [0.0, 1.0])
        self.assertEqual([c[1] for c in calls], ["Answer: -1", "Answer: 5"], "one verifier call per completion")

    def _modes_or_skip(self):
        if os.name != "posix":
            self.skipTest("python-unit-tests needs a POSIX sandbox (bwrap or Linux rlimits); not on " + sys.platform)
        modes = _unit_test_modes()
        if not modes:
            self.skipTest(
                "no code-verifier sandbox here: bwrap with user namespaces is unavailable and the rlimits "
                "policy needs Linux (as root: a uid-65534-executable Python)"
            )
        return modes

    def test_correct_add_strictly_outranks_wrong_add_with_assertion_comments(self):
        with mock.patch.dict(os.environ, {"AGENT_OS_FORGE_ALLOW_UNSAFE_NONROOT_RLIMITS": "1"}):
            for mode in self._modes_or_skip():
                with self.subTest(mode=mode):
                    rt = fw.VerifierRuntime({"code_sandbox": mode, "unit_test_timeout_s": 15})
                    guard = fw.RewardVarianceGuard(num_generations=3, patience=0)
                    reward = fw.make_grpo_reward(rt, guard)
                    completions = [PY_RIGHT, PY_WRONG_WITH_ASSERTION_COMMENT, PY_RIGHT_WITH_NOISE_COMMENT]
                    scores = reward(
                        prompts=[REVIEW_PROMPT] * 3,
                        completions=completions,
                        verifier_id=["python-unit-tests"] * 3,
                        expected_assertions=[[ADD_TESTS]] * 3,
                        reward=[0.0, 1.0, 0.0],
                    )
                    self.assertGreater(scores[0], scores[1], "the correct implementation must outrank the wrong one")
                self.assertEqual(scores, [1.0, 0.0, 1.0], "comments are irrelevant in both directions")
                self.assertEqual(guard.signal_batches, 1, "one prompt group with a real reward spread")
                # The JS answers are not Python: neither one can pass the named unit tests.
                self.assertEqual(rt.score("python-unit-tests", JS_RIGHT, [ADD_TESTS]), 0.0)
                self.assertEqual(rt.score("python-unit-tests", JS_WRONG_WITH_ASSERTION_COMMENT, [ADD_TESTS]), 0.0)

    def test_unavailable_verifier_stops_training_before_it_starts(self):
        """``train`` with a python-unit-tests dataset and no usable bwrap: ``unsupported`` before torch."""
        work = Path(tempfile.mkdtemp(prefix="forge-grpo-preflight-"))
        try:
            data = work / "train.jsonl"
            data.write_text(
                json.dumps({"prompt": REVIEW_PROMPT, "verifierId": "python-unit-tests", "expectedAssertions": [ADD_TESTS]}) + "\n",
                encoding="utf-8",
            )
            out_dir = work / "out"
            cfg = {
                "schema": "agent-os-forge-train/1",
                "backend": "rocm-peft",
                "method": "GRPO",
                "base_model": "Qwen/Qwen3-0.6B",
                "dataset_train_path": str(data),
                "output_dir": str(out_dir),
                "lora": {"rank": 8, "alpha": 16, "dropout": 0.0, "target_modules": ["q_proj", "v_proj"]},
                "learning_rate": 1e-6,
                "max_steps": 2,
                "save_steps": 1,
                "seed": 7,
                "batch_size": 2,
                "gradient_accumulation_steps": 1,
                "max_seq_length": 512,
                "warmup_steps": 0,
                "epochs": 1,
                "num_generations": 2,
                # The default policy (bubblewrap jail required) with a bwrap that does not exist.
                "verifier_policy": {"code_sandbox": "bwrap", "bwrap_path": str(work / "no-such-bwrap")},
            }
            cfg_path = work / "config.json"
            cfg_path.write_text(json.dumps(cfg), encoding="utf-8")
            import subprocess  # noqa: PLC0415

            proc = subprocess.run(
                [sys.executable, "-I", str(WORKER_PATH), "train", "--config", str(cfg_path)],
                capture_output=True, text=True, timeout=120,
            )
            events = [json.loads(line) for line in proc.stdout.splitlines() if line.strip().startswith("{")]
            self.assertEqual(proc.returncode, 4, proc.stdout + proc.stderr)
            self.assertEqual([e["event"] for e in events], ["unsupported"], proc.stdout)
            reason = events[0]["reason"]
            self.assertIn("GRPO verifier unavailable", reason)
            self.assertIn("python-unit-tests", reason)
            # Actionable: names what is missing and the explicit opt-in.
            self.assertIn("bubblewrap", reason)
            self.assertIn("AGENT_OS_FORGE_CODE_VERIFIER_SANDBOX=rlimits", reason)
            # Stopped before training started: torch was never imported (no PyTorch error even where
            # torch is absent), no step / checkpoint / adapter.
            self.assertNotIn("PyTorch", proc.stdout + proc.stderr)
            self.assertFalse((out_dir / "adapter").exists())
            self.assertFalse(any((out_dir / "checkpoints").iterdir()) if (out_dir / "checkpoints").exists() else False)
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def test_nonroot_rlimits_refused_without_explicit_opt_in(self):
        rt = fw.VerifierRuntime({"code_sandbox": "rlimits", "unit_test_timeout_s": 5})
        with mock.patch.object(fw.sys, "platform", "linux"), mock.patch.object(fw.os, "geteuid", return_value=1000, create=True):
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("AGENT_OS_FORGE_ALLOW_UNSAFE_NONROOT_RLIMITS", None)
                reason = rt.unavailable_reason("python-unit-tests")
                self.assertIsNotNone(reason)
                self.assertIn("AGENT_OS_FORGE_ALLOW_UNSAFE_NONROOT_RLIMITS=1", reason)
                self.assertIn("bwrap", reason)
            with mock.patch.dict(os.environ, {"AGENT_OS_FORGE_ALLOW_UNSAFE_NONROOT_RLIMITS": "1"}, clear=False):
                self.assertIsNone(rt.unavailable_reason("python-unit-tests"))


class RepoPatchTestVerifierTest(unittest.TestCase):
    """Round 3 Finding 1: repository-patch GRPO reward executes pinned fork tests in isolation."""

    def test_valid_edit_outranks_plain_text_failing_edit_unchanged_and_traversal(self):
        baseline_src = "assert 2 + 2 == 5\n"
        spec = json.dumps({
            "verificationCommand": ["python", "check_test.py"],
            "files": {"check_test.py": baseline_src},
            "timeoutMs": 10000,
        })
        row = {
            "prompt": "Fix check_test.py by returning === FILE: check_test.py === ... === END FILE === edits.",
            "verifierId": "repo-patch-test",
            "expectedAssertions": [spec],
        }
        kind, item = fw.classify_row(row, 1)
        self.assertEqual(kind, "grpo")
        self.assertEqual(item["verifier_id"], "repo-patch-test")

        completions = [
            "=== FILE: check_test.py ===\nassert 2 + 2 == 4\n=== END FILE ===",
            "42",
            "=== FILE: check_test.py ===\nassert 2 + 2 == 6\n=== END FILE ===",
            f"=== FILE: check_test.py ===\n{baseline_src}=== END FILE ===",
            "=== FILE: ../escaped.py ===\nprint('escape')\n=== END FILE ===",
            "=== FILE: .env ===\nSECRET=1\n=== END FILE ===",
        ]
        guard = fw.RewardVarianceGuard(len(completions), 8)
        reward_fn = fw.make_grpo_reward(fw.VerifierRuntime(), guard)
        scores = reward_fn(
            prompts=[item["prompt"]] * len(completions),
            completions=completions,
            verifier_id=[item["verifier_id"]] * len(completions),
            expected_assertions=[item["expected_assertions"]] * len(completions),
        )
        self.assertEqual(scores, [1.0, 0.0, 0.0, 0.0, 0.0, 0.0])
        guard.assert_learning_signal()

    def test_row_validation_rejects_disallowed_binary_shell_meta_and_unsafe_paths(self):
        bad_specs = [
            {"verificationCommand": ["sh", "-c", "true"], "files": {"a.py": "1"}},
            {"verificationCommand": ["node", "a.js; rm -rf /"], "files": {"a.js": "1"}},
            {"verificationCommand": ["node", "../outside.js"], "files": {"a.js": "1"}},
            {"verificationCommand": ["node", "missing.js"], "files": {"a.js": "1"}},
            {"verificationCommand": ["node", "a.js"], "files": {"../escape.js": "1"}},
            {"verificationCommand": ["node", "a.js"], "files": {".env": "SECRET=1"}},
            {"verificationCommand": ["node", "a.js"], "files": {}},
            {"verificationCommand": ["node", "a.js"], "files": {"a.js": "1"}, "timeoutMs": 999999},
        ]
        for spec in bad_specs:
            with self.assertRaises(fw.WorkerError):
                fw.validate_verifier_row("repo-patch-test", [json.dumps(spec)], 1)

    def test_modify_then_revert_net_zero_change_scores_zero(self):
        baseline_src = "assert 2 + 2 == 4\n"
        spec = json.dumps({
            "verificationCommand": ["python", "check_test.py"],
            "files": {"check_test.py": baseline_src},
            "timeoutMs": 10000,
        })
        rt = fw.VerifierRuntime()
        revert_completion = (
            "=== FILE: check_test.py ===\nassert 2 + 2 == 5\n=== END FILE ===\n"
            f"=== FILE: check_test.py ===\n{baseline_src}=== END FILE ==="
        )
        self.assertEqual(rt.score("repo-patch-test", revert_completion, [spec]), 0.0)

    def test_immutable_snapshot_manifest_parity_bounds_and_tamper_refusal(self):
        import hashlib  # noqa: PLC0415

        work = Path(tempfile.mkdtemp(prefix="forge-snap-verifier-"))
        try:
            snap_id = "snap_0123456789abcdef"
            snap_root = work / snap_id
            tree_dir = snap_root / "tree"
            tree_dir.mkdir(parents=True)

            # Include >32 files, a >24 KiB required nested module, and a late-sorting test command!
            file_map = {
                "add.py": "def add(a, b):\n    return a - b\n",
                "src/lib/values.py": "PAIRS = [(2, 2, 4), (2, 4, 6), (1, 4, 5)]\n" + ("# pad\n" * 4500),
                "zzz_tests/run_check.py": (
                    "import sys\nfrom pathlib import Path\n"
                    "sys.path.insert(0, str(Path(__file__).resolve().parent.parent))\n"
                    "from add import add\nfrom src.lib.values import PAIRS\n"
                    "for x, y, z in PAIRS:\n    assert add(x, y) == z\n"
                ),
            }
            for i in range(34):
                file_map[f"note_{i:02d}.txt"] = f"unrelated note {i}\n"

            manifest_files = {}
            total_bytes = 0
            for rel, text in sorted(file_map.items()):
                full = tree_dir / Path(*rel.split("/"))
                full.parent.mkdir(parents=True, exist_ok=True)
                raw = text.encode("utf-8")
                full.write_bytes(raw)
                manifest_files[rel] = {
                    "relPath": rel,
                    "sha256": hashlib.sha256(raw).hexdigest(),
                    "size": len(raw),
                    "binary": False,
                    "executable": False,
                }
                total_bytes += len(raw)

            fp_rows = [[p, manifest_files[p]["sha256"], manifest_files[p]["size"], False] for p in sorted(manifest_files)]
            source_fp = hashlib.sha256(json.dumps(fp_rows, separators=(",", ":"), ensure_ascii=False).encode("utf-8")).hexdigest()
            manifest_obj = {
                "schema": "agent-os-golden-snapshot/v1",
                "snapshotId": snap_id,
                "secretScanPassed": True,
                "sourceFingerprint": source_fp,
                "fileCount": len(manifest_files),
                "totalBytes": total_bytes,
                "files": manifest_files,
            }
            manifest_path = snap_root / "snapshot-manifest.json"
            manifest_raw = (json.dumps(manifest_obj, indent=2) + "\n").encode("utf-8")
            manifest_path.write_bytes(manifest_raw)
            manifest_sha = hashlib.sha256(manifest_raw).hexdigest()

            snap_ref = {
                "snapshotId": snap_id,
                "snapshotDir": str(tree_dir),
                "manifestPath": str(manifest_path),
                "manifestSha256": manifest_sha,
                "sourceFingerprint": source_fp,
                "fileCount": len(manifest_files),
                "totalBytes": total_bytes,
                "maxFiles": 2048,
                "maxFileBytes": 4 * 1024 * 1024,
                "maxTotalBytes": 32 * 1024 * 1024,
            }
            spec = json.dumps({
                "verificationCommand": ["python", "zzz_tests/run_check.py"],
                "snapshot": snap_ref,
                "timeoutMs": 15000,
            })
            row = {"prompt": "Fix add.py", "verifierId": "repo-patch-test", "expectedAssertions": [spec]}
            kind, item = fw.classify_row(row, 1)
            self.assertEqual(kind, "grpo")

            completions = [
                "=== FILE: add.py ===\ndef add(a, b):\n    return a + b\n=== END FILE ===",
                "42",
                f"=== FILE: src/lib/values.py ===\n{file_map['src/lib/values.py']}=== END FILE ===",
            ]
            guard = fw.RewardVarianceGuard(len(completions), 8)
            scores = fw.make_grpo_reward(fw.VerifierRuntime(), guard)(
                prompts=[item["prompt"]] * len(completions),
                completions=completions,
                verifier_id=[item["verifier_id"]] * len(completions),
                expected_assertions=[item["expected_assertions"]] * len(completions),
            )
            self.assertEqual(scores, [1.0, 0.0, 0.0])

            # Command outside snapshot MUST be refused at load time!
            bad_cmd_spec = json.dumps({
                "verificationCommand": ["python", "dist/missing.py"],
                "snapshot": snap_ref,
                "timeoutMs": 15000,
            })
            with self.assertRaises(fw.WorkerError):
                fw.validate_verifier_row("repo-patch-test", [bad_cmd_spec], 1)

            # Bounds exceeded MUST be refused at load time!
            over_bounds = dict(snap_ref, maxFiles=10)
            with self.assertRaises(fw.WorkerError):
                fw.validate_verifier_row("repo-patch-test", [json.dumps({
                    "verificationCommand": ["python", "zzz_tests/run_check.py"],
                    "snapshot": over_bounds,
                    "timeoutMs": 15000,
                })], 1)

            # Tampered snapshot file MUST fail closed with WorkerError during both validation and scoring!
            (tree_dir / "add.py").write_text("# tampered\n", encoding="utf-8")
            with self.assertRaises(fw.WorkerError):
                fw.validate_verifier_row("repo-patch-test", [spec], 1)
            with self.assertRaises(fw.WorkerError):
                fw.VerifierRuntime().score("repo-patch-test", completions[0], [spec])
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def test_dot_slash_canonicalization_and_utf16_unicode_manifest_ordering(self):
        import hashlib  # noqa: PLC0415

        work = Path(tempfile.mkdtemp(prefix="forge-snap-unicode-"))
        try:
            snap_id = "snap_fedcba9876543210"
            snap_root = work / snap_id
            tree_dir = snap_root / "tree"
            tree_dir.mkdir(parents=True)

            # U+FF21 ('Ａ.txt') sorts AFTER U+20BB7 ('𠮷.txt') under JS UTF-16 code units,
            # and BEFORE it under Unicode code points. Worker must match JS UTF-16 order.
            file_map = {
                "add.py": "def add(a, b):\n    return a - b\n",
                "values.py": "PAIRS = [(2, 2, 4), (1, 4, 5)]\n",
                "check_test.py": "from add import add\nfrom values import PAIRS\nfor x, y, z in PAIRS:\n    assert add(x, y) == z\n",
                "\uff21.txt": "bmp fullwidth A\n",
                "\U00020bb7.txt": "supplementary ideograph\n",
            }
            manifest_files = {}
            total_bytes = 0
            for rel, text in file_map.items():
                full = tree_dir / Path(*rel.split("/"))
                full.parent.mkdir(parents=True, exist_ok=True)
                raw = text.encode("utf-8")
                full.write_bytes(raw)
                manifest_files[rel] = {
                    "relPath": rel,
                    "sha256": hashlib.sha256(raw).hexdigest(),
                    "size": len(raw),
                    "binary": False,
                    "executable": False,
                }
                total_bytes += len(raw)

            # Produce JS UTF-16 code-unit sorted fingerprint (UTF-16BE byte order)
            utf16_sorted = sorted(manifest_files.keys(), key=lambda s: s.encode("utf-16-be"))
            self.assertLess(utf16_sorted.index("\U00020bb7.txt"), utf16_sorted.index("\uff21.txt"))
            fp_rows = [[p, manifest_files[p]["sha256"], manifest_files[p]["size"], False] for p in utf16_sorted]
            source_fp = hashlib.sha256(json.dumps(fp_rows, separators=(",", ":"), ensure_ascii=False).encode("utf-8")).hexdigest()

            manifest_obj = {
                "schema": "agent-os-golden-snapshot/v1",
                "snapshotId": snap_id,
                "secretScanPassed": True,
                "sourceFingerprint": source_fp,
                "fileCount": len(manifest_files),
                "totalBytes": total_bytes,
                "files": manifest_files,
            }
            manifest_path = snap_root / "snapshot-manifest.json"
            manifest_raw = (json.dumps(manifest_obj, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
            manifest_path.write_bytes(manifest_raw)
            manifest_sha = hashlib.sha256(manifest_raw).hexdigest()

            spec = json.dumps({
                "verificationCommand": ["python", "./check_test.py"],
                "snapshot": {
                    "snapshotId": snap_id,
                    "snapshotDir": str(tree_dir),
                    "manifestPath": str(manifest_path),
                    "manifestSha256": manifest_sha,
                    "sourceFingerprint": source_fp,
                    "fileCount": len(manifest_files),
                    "totalBytes": total_bytes,
                },
                "timeoutMs": 15000,
            })
            row = {"prompt": "Fix add.py", "verifierId": "repo-patch-test", "expectedAssertions": [spec]}
            kind, item = fw.classify_row(row, 1)
            self.assertEqual(kind, "grpo")

            rt = fw.VerifierRuntime()
            # Valid ./add.py & ././add.py edits pass; unchanged ./values.py, cross-alias revert,
            # traversal ./../escape.py, and sensitive ./.env all score 0.0!
            self.assertEqual(rt.score("repo-patch-test", "=== FILE: ./add.py ===\ndef add(a, b):\n    return a + b\n=== END FILE ===", [spec]), 1.0)
            self.assertEqual(rt.score("repo-patch-test", "=== FILE: ././add.py ===\ndef add(a, b):\n    return a + b\n=== END FILE ===", [spec]), 1.0)
            self.assertEqual(rt.score("repo-patch-test", f"=== FILE: ./values.py ===\n{file_map['values.py']}=== END FILE ===", [spec]), 0.0)
            self.assertEqual(
                rt.score(
                    "repo-patch-test",
                    "=== FILE: add.py ===\ndef add(a, b):\n    return a + b\n=== END FILE ===\n"
                    f"=== FILE: ./add.py ===\n{file_map['add.py']}=== END FILE ===",
                    [spec],
                ),
                0.0,
            )
            self.assertEqual(rt.score("repo-patch-test", "=== FILE: ./../escape.py ===\n1\n=== END FILE ===", [spec]), 0.0)
            self.assertEqual(rt.score("repo-patch-test", "=== FILE: ./.env ===\nSECRET=1\n=== END FILE ===", [spec]), 0.0)
            self.assertEqual(rt.score("repo-patch-test", "=== FILE: src/./add.py ===\n1\n=== END FILE ===", [spec]), 0.0)
        finally:
            shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
