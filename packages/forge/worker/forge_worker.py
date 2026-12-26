#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital
"""Agent OS Forge local training worker (Phase 37 / Sprint 37.2.0, AO-37B).

Launched by the Node supervisor through ``uv run`` inside an isolated, pinned, user-side
environment. It speaks a JSON-lines protocol on stdout (one event per line); every other
library message goes to stderr.

Commands::

    forge_worker.py inventory --backend <rocm-peft|unsloth-cuda|mlx-lora>
    forge_worker.py train --config <config.json>
    forge_worker.py merge --config <config.json>

The worker makes no network calls of its own. Hugging Face libraries may download the base
model named in the config. All heavy imports (torch, transformers, peft, trl, mlx) are lazy so
the module imports and ``inventory`` runs on a machine without them.
"""

from __future__ import annotations

import argparse
import gc
import json
import math
import os
import platform
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import traceback
from pathlib import Path
from typing import Any, Dict, List, Optional

PROTOCOL_VERSION = 1
BACKENDS = ("rocm-peft", "unsloth-cuda", "mlx-lora")
TORCH_BACKENDS = ("rocm-peft", "unsloth-cuda")
METHODS_BY_BACKEND = {
    "rocm-peft": ("LoRA", "DPO", "ORPO", "GRPO"),
    "unsloth-cuda": ("LoRA", "QLoRA", "DPO", "ORPO", "GRPO"),
    "mlx-lora": ("LoRA",),
}
REQUIRED_MODULES = {
    "rocm-peft": ("torch", "transformers", "peft", "trl", "datasets", "accelerate"),
    "unsloth-cuda": ("torch", "transformers", "peft", "trl", "datasets", "accelerate", "bitsandbytes"),
    "mlx-lora": ("mlx", "mlx_lm"),
}
QUANT_FORMATS = ("IQ4_XS", "Q4_K_M", "Q8_0", "BF16")
TARGET_MODULE_RE = re.compile(r"^[A-Za-z0-9_.]{1,64}$")
MAX_DATASET_ROWS = 1_000_000
MAX_LINE_CHARS = 4 * 1024 * 1024

_OOM_RE = re.compile(
    r"\bout of memory\b|\bOutOfMemoryError\b|\bhipErrorOutOfMemory\b|\bcudaErrorMemoryAllocation\b"
    r"|kIOGPUCommandBufferCallbackErrorOutOfMemory|\binsufficient memory\b",
    re.IGNORECASE,
)

_EVENT_OUT: Any = None


class WorkerError(Exception):
    """Error with a protocol error code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class Unsupported(Exception):
    """The requested recipe cannot run on this machine / environment."""


# ---------------------------------------------------------------------------------------------
# Event stream
# ---------------------------------------------------------------------------------------------


def _init_event_stream() -> None:
    """Reserve the real stdout for protocol events and route fd 1 to stderr for libraries."""
    global _EVENT_OUT
    try:
        sys.stdout.flush()
        fd = os.dup(1)
        _EVENT_OUT = os.fdopen(fd, "w", encoding="utf-8", buffering=1)
        os.dup2(2, 1)
        sys.stdout = sys.stderr
    except (OSError, ValueError):
        _EVENT_OUT = sys.stdout
    try:
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
    except Exception:
        pass


def emit(event: str, **fields: Any) -> None:
    record: Dict[str, Any] = {"event": event}
    record.update({k: v for k, v in fields.items() if v is not None})
    out = _EVENT_OUT if _EVENT_OUT is not None else sys.stdout
    out.write(json.dumps(record, ensure_ascii=False, allow_nan=False, default=str) + "\n")
    out.flush()


def _finite(value: Any) -> Optional[float]:
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def emit_step(step: Any, loss: Any, learning_rate: Any, tokens_per_sec: Any, memory_mb: Any) -> None:
    loss_f = _finite(loss)
    if loss_f is None:
        log(f"non-finite loss at step {step}; telemetry skipped")
        return
    emit(
        "step",
        step=int(step),
        loss=loss_f,
        learning_rate=_finite(learning_rate),
        tokens_per_sec=max(0.0, _finite(tokens_per_sec) or 0.0),
        memory_mb=max(0.0, _finite(memory_mb) or 0.0),
    )


def log(message: str) -> None:
    try:
        sys.stderr.write(f"forge_worker: {message}\n")
        sys.stderr.flush()
    except Exception:
        pass


def _short(exc: BaseException, limit: int = 1500) -> str:
    text = f"{type(exc).__name__}: {exc}"
    return text if len(text) <= limit else text[:limit] + "..."


def is_oom(exc: BaseException) -> bool:
    if type(exc).__name__ == "OutOfMemoryError":
        return True
    return bool(_OOM_RE.search(f"{type(exc).__name__}: {exc}"))


# ---------------------------------------------------------------------------------------------
# Process hygiene
# ---------------------------------------------------------------------------------------------


def _install_signal_handlers() -> None:
    def _handler(signum: int, _frame: Any) -> None:
        log(f"received signal {signum}; exiting without saving")
        os._exit(143 if signum == getattr(signal, "SIGTERM", 15) else 130)

    for name in ("SIGTERM", "SIGINT"):
        sig = getattr(signal, name, None)
        if sig is not None:
            try:
                signal.signal(sig, _handler)
            except (ValueError, OSError):
                pass


def _start_parent_watchdog(parent_pid: Any) -> None:
    """Exit if the supervising Node process disappears (POSIX only)."""
    if os.name != "posix" or not isinstance(parent_pid, int) or parent_pid <= 1:
        return

    def _loop() -> None:
        while True:
            time.sleep(2.0)
            try:
                os.kill(parent_pid, 0)
            except ProcessLookupError:
                log("supervisor exited; stopping")
                os._exit(143)
            except PermissionError:
                pass

    threading.Thread(target=_loop, name="forge-parent-watchdog", daemon=True).start()


# ---------------------------------------------------------------------------------------------
# Inventory
# ---------------------------------------------------------------------------------------------


def _normalize_name(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def _license_info(dist: Any) -> Dict[str, Any]:
    md = dist.metadata
    expr = (md.get("License-Expression") or "").strip()
    field = (md.get("License") or "").strip()
    single = field if field and "\n" not in field and len(field) <= 200 else ""
    classifiers = [
        c.split("::")[-1].strip()
        for c in (md.get_all("Classifier") or [])
        if isinstance(c, str) and c.startswith("License ::")
    ]
    if expr:
        best = expr
    elif single and single.upper() != "UNKNOWN":
        best = single
    elif classifiers:
        best = " OR ".join(classifiers)
    else:
        best = "UNKNOWN"
    info: Dict[str, Any] = {"license": best[:256]}
    if expr:
        info["license_expression"] = expr[:256]
    if single:
        info["license_field"] = single[:256]
    if classifiers:
        info["license_classifiers"] = [c[:128] for c in classifiers[:16]]
    return info


def collect_packages() -> List[Dict[str, Any]]:
    import importlib.metadata as im

    seen: Dict[str, Dict[str, Any]] = {}
    for dist in im.distributions():
        try:
            raw_name = dist.metadata.get("Name") or ""
            version = dist.version or ""
        except Exception:
            continue
        if not raw_name or not version:
            continue
        name = _normalize_name(raw_name)
        if name in seen:
            continue  # first on sys.path wins, matching what imports resolve to
        entry = {"name": name, "version": str(version)}
        try:
            entry.update(_license_info(dist))
        except Exception:
            entry["license"] = "UNKNOWN"
        seen[name] = entry
    return sorted(seen.values(), key=lambda e: e["name"])


def collect_device_facts() -> Dict[str, Any]:
    facts: Dict[str, Any] = {
        "platform": sys.platform,
        "machine": platform.machine().lower(),
        "torch_available": False,
        "cuda_available": False,
        "device_count": 0,
        "mlx_available": False,
        "metal_available": False,
    }
    try:
        import torch  # noqa: PLC0415

        facts["torch_available"] = True
        facts["torch_version"] = str(torch.__version__)
        facts["cuda_version"] = getattr(torch.version, "cuda", None)
        facts["hip_version"] = getattr(torch.version, "hip", None)
        available = bool(torch.cuda.is_available())
        facts["cuda_available"] = available
        if available:
            facts["device_count"] = int(torch.cuda.device_count())
            props = torch.cuda.get_device_properties(0)
            facts["device_name"] = str(props.name)
            facts["total_memory_mb"] = round(props.total_memory / (1024 * 1024))
            try:
                facts["bf16_supported"] = bool(torch.cuda.is_bf16_supported())
            except Exception:
                pass
    except Exception as exc:  # ImportError, driver initialisation failure, ...
        facts["torch_error"] = _short(exc, 300)
    try:
        import importlib.metadata as im

        import mlx.core as mx  # noqa: PLC0415

        facts["mlx_available"] = True
        try:
            facts["mlx_version"] = im.version("mlx")
        except Exception:
            pass
        try:
            facts["metal_available"] = bool(mx.metal.is_available())
        except Exception:
            facts["metal_available"] = False
        if facts["metal_available"]:
            try:
                info = mx.metal.device_info()
                facts.setdefault("device_name", str(info.get("device_name", "Apple GPU")))
                mem = info.get("memory_size")
                if isinstance(mem, (int, float)) and mem > 0:
                    facts.setdefault("total_memory_mb", round(mem / (1024 * 1024)))
                facts["device_count"] = max(int(facts.get("device_count", 0)), 1)
            except Exception:
                pass
    except Exception as exc:
        facts["mlx_error"] = _short(exc, 300)
    return {k: v for k, v in facts.items() if v is not None}


def missing_modules(backend: str) -> List[str]:
    import importlib.util

    missing = []
    for mod in REQUIRED_MODULES.get(backend, ()):
        try:
            if importlib.util.find_spec(mod) is None:
                missing.append(mod)
        except (ImportError, ValueError):
            missing.append(mod)
    return missing


def cmd_inventory(backend: str) -> int:
    if backend not in BACKENDS:
        emit("error", code="config_error", message=f"unknown backend {backend!r}")
        return 2
    emit(
        "inventory",
        protocol=PROTOCOL_VERSION,
        backend=backend,
        python=platform.python_version(),
        packages=collect_packages(),
        missing=missing_modules(backend),
        device=collect_device_facts(),
    )
    return 0


# ---------------------------------------------------------------------------------------------
# Config & dataset
# ---------------------------------------------------------------------------------------------


def _req(cfg: Dict[str, Any], key: str, kind: Any) -> Any:
    value = cfg.get(key)
    if not isinstance(value, kind) or isinstance(value, bool) and kind is not bool:
        raise WorkerError("config_error", f"config field {key!r} missing or invalid")
    return value


def _int_in(cfg: Dict[str, Any], key: str, lo: int, hi: int) -> int:
    value = _req(cfg, key, int)
    if not lo <= value <= hi:
        raise WorkerError("config_error", f"config field {key!r} out of range [{lo}, {hi}]")
    return value


def _float_in(cfg: Dict[str, Any], key: str, lo: float, hi: float) -> float:
    value = cfg.get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
        raise WorkerError("config_error", f"config field {key!r} missing or invalid")
    if not lo <= float(value) <= hi:
        raise WorkerError("config_error", f"config field {key!r} out of range [{lo}, {hi}]")
    return float(value)


def _abs_path(cfg: Dict[str, Any], key: str) -> Path:
    raw = _req(cfg, key, str)
    p = Path(raw)
    if not p.is_absolute():
        raise WorkerError("config_error", f"config field {key!r} must be an absolute path")
    return p


def _base_model(cfg: Dict[str, Any]) -> str:
    base = _req(cfg, "base_model", str).strip()
    if not base or len(base) > 500 or base.startswith("-"):
        raise WorkerError("config_error", "base_model invalid")
    return base


def load_config(path: str, expected_schema: str) -> Dict[str, Any]:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            cfg = json.load(fh)
    except (OSError, ValueError) as exc:
        raise WorkerError("config_error", f"cannot read config: {exc}") from exc
    if not isinstance(cfg, dict) or cfg.get("schema") != expected_schema:
        raise WorkerError("config_error", f"config schema must be {expected_schema!r}")
    if cfg.get("backend") not in BACKENDS:
        raise WorkerError("config_error", "config backend invalid")
    return cfg


def _validate_messages(messages: Any, lineno: int) -> List[Dict[str, str]]:
    if not isinstance(messages, list) or not messages:
        raise WorkerError("dataset_error", f"line {lineno}: 'messages' must be a non-empty list")
    out = []
    for m in messages:
        if (
            not isinstance(m, dict)
            or m.get("role") not in ("system", "user", "assistant")
            or not isinstance(m.get("content"), str)
        ):
            raise WorkerError("dataset_error", f"line {lineno}: invalid chat message")
        out.append({"role": m["role"], "content": m["content"]})
    if out[-1]["role"] != "assistant":
        raise WorkerError("dataset_error", f"line {lineno}: last message must be from the assistant")
    return out


# ---------------------------------------------------------------------------------------------
# GRPO verifiers (deterministic, per completion). Pure functions: no torch needed.
# ---------------------------------------------------------------------------------------------

# Verifiers that score a sampled completion inside this worker. Must match
# FORGE_GRPO_COMPLETION_VERIFIER_IDS in packages/forge/src/grpo-verifiers.ts.
GRPO_COMPLETION_VERIFIERS = ("exact-answer", "regex-full-match", "json-schema", "python-unit-tests", "smt-unsat", "formal-invariant", "repo-patch-test")
# Scored by the Panel's FormalInvariantVerifier over the per-run loopback bridge (verifier_policy.formal_bridge).
BRIDGE_SCORED_VERIFIERS = ("formal-invariant",)
FORMAL_SPEC_KEYS = ("kind", "template", "theorems", "expect", "timeoutMs")
REPO_PATCH_SPEC_KEYS = ("verificationCommand", "files", "snapshot", "timeoutMs")
REPO_PATCH_SNAPSHOT_KEYS = (
    "snapshotId",
    "snapshotDir",
    "manifestPath",
    "manifestSha256",
    "sourceFingerprint",
    "fileCount",
    "totalBytes",
    "maxFiles",
    "maxFileBytes",
    "maxTotalBytes",
)
REPO_PATCH_SNAPSHOT_MAX_FILES = 2048
REPO_PATCH_SNAPSHOT_MAX_FILE_BYTES = 4 * 1024 * 1024
REPO_PATCH_SNAPSHOT_MAX_TOTAL_BYTES = 32 * 1024 * 1024
REPO_PATCH_MAX_MANIFEST_BYTES = 8 * 1024 * 1024
REPO_PATCH_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
REPO_PATCH_SNAPSHOT_ID_RE = re.compile(r"^snap_[0-9a-f]{16}$", re.IGNORECASE)
REPO_PATCH_DIRECT_SCRIPT_RUNNERS = frozenset({"node", "tsx", "python", "python3", "pytest"})
REPO_PATCH_FLAG_TAKES_VALUE = frozenset({"-e", "--eval", "-p", "--print", "-c", "-m", "-r", "--require", "--import", "-k", "--test-name-pattern"})
REPO_PATCH_ALLOWED_BINS = frozenset({
    "node", "npm", "npx", "pnpm", "yarn", "pytest", "python", "python3", "go", "cargo", "vitest", "jest", "tsx",
})
REPO_PATCH_SENSITIVE_RE = re.compile(
    r"^(?:\.env(?:\..+)?|(?:credentials|secrets|token|tokens|auth-token|session-token)\.(?:json|yaml|yml|txt|env)"
    r"|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.jks|.*\.keystore|\.npmrc|\.pypirc|\.netrc"
    r"|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.aos-vault\.json|wallet-vault(?:\..+)?)$",
    re.IGNORECASE,
)
REPO_PATCH_FILE_BLOCK_RE = re.compile(
    r"===\s*FILE:\s*([^\r\n]+?)\s*===\r?\n([\s\S]*?)\r?\n===\s*END FILE\s*==="
)
REPO_PATCH_SHELL_META_RE = re.compile(r"[;&|`$<>\x00]")
# Workspace / provenance verifiers (loop criteria, CI checks): they record how an outcome was
# verified when it was captured but cannot score a new completion here, so GRPO refuses them.
GRPO_PROVENANCE_VERIFIERS = (
    "command-exit-zero",
    "gate-skill-pass",
    "assertion-expr-exit-zero",
    "human-review-approved",
    "unit-test-exit-zero",
    "typecheck-strict-zero",
    "lint-check-zero",
    "schema-json-valid",
    "invariant-property-pass",
    "tool-call-qual-20",
)
CODE_EXECUTING_VERIFIERS = ("python-unit-tests",)
SMT_PLACEHOLDER = "{{completion}}"
MAX_VERIFIER_ASSERTION_CHARS = 64 * 1024
DEFAULT_UNIT_TEST_TIMEOUT_S = 10
DEFAULT_SMT_TIMEOUT_S = 10


def _canonicalize_repo_patch_rel_path(raw_rel: str) -> str:
    rel = str(raw_rel or "").strip().replace("\\", "/")
    while rel.startswith("./"):
        rel = rel[2:]
    return rel


def _is_safe_repo_patch_rel_path(raw_rel: str) -> bool:
    rel = _canonicalize_repo_patch_rel_path(raw_rel)
    if not rel or rel.startswith("/") or "\x00" in rel or re.match(r"^[A-Za-z]:", rel):
        return False
    parts = rel.split("/")
    if any(p in ("", ".", "..") for p in parts):
        return False
    if parts[0] == ".git":
        return False
    if REPO_PATCH_SENSITIVE_RE.match(parts[-1]):
        return False
    return True


def _utf16_sort_key(text: str) -> bytes:
    """UTF-16 big-endian sort key matching JavaScript Array.prototype.sort() UTF-16 code-unit order."""
    return text.encode("utf-16-be")


def _is_abs_local_path(raw_path: str) -> bool:
    if not isinstance(raw_path, str) or not raw_path or "\x00" in raw_path:
        return False
    return os.path.isabs(raw_path) or bool(re.match(r"^[A-Za-z]:[\\/]", raw_path))


def _validate_repo_patch_command_targets(cmd: List[str], file_set: set[str], lineno: int) -> None:
    bin_name = cmd[0].strip().lower()
    if bin_name in REPO_PATCH_DIRECT_SCRIPT_RUNNERS:
        skip_next = False
        for raw_arg in cmd[1:]:
            arg = raw_arg.strip()
            if skip_next:
                skip_next = False
                continue
            if arg == "--":
                break
            if arg.startswith("-"):
                if arg in REPO_PATCH_FLAG_TAKES_VALUE:
                    skip_next = True
                continue
            norm = _canonicalize_repo_patch_rel_path(arg)
            if not _is_safe_repo_patch_rel_path(norm):
                raise WorkerError("dataset_error", f"line {lineno}: repo-patch-test command target {arg!r} is unsafe")
            in_files = norm in file_set
            in_dir = bin_name == "pytest" and any(f.startswith(norm + "/") for f in file_set)
            if not in_files and not in_dir:
                raise WorkerError(
                    "dataset_error",
                    f"line {lineno}: repo-patch-test command target {norm!r} is not present in the pinned immutable snapshot",
                )
    elif bin_name in ("npm", "pnpm", "yarn"):
        if "package.json" not in file_set:
            raise WorkerError("dataset_error", f"line {lineno}: repo-patch-test command {bin_name!r} requires package.json in the snapshot")
    elif bin_name == "cargo":
        if "Cargo.toml" not in file_set:
            raise WorkerError("dataset_error", f"line {lineno}: repo-patch-test command 'cargo' requires Cargo.toml in the snapshot")


def _is_meaningful_net_change(orig_bytes: Optional[bytes], final_bytes: bytes) -> bool:
    """True iff final edited bytes represent a real net content change over the baseline file.

    Treats byte-identical files and files differing only by CRLF/LF or trailing-newline fence
    delimiters (introduced by ``=== FILE: ... === ... === END FILE ===`` framing) as unchanged.
    """
    if orig_bytes is None:
        return True
    if orig_bytes == final_bytes:
        return False
    # If neither side contains NUL bytes, compare LF-normalized content without trailing newline framing.
    if b"\x00" not in orig_bytes and b"\x00" not in final_bytes:
        if orig_bytes.replace(b"\r\n", b"\n").rstrip(b"\n") == final_bytes.replace(b"\r\n", b"\n").rstrip(b"\n"):
            return False
    return True


def _load_and_verify_repo_patch_snapshot(
    snap_spec: Dict[str, Any],
    lineno: int,
    *,
    cmd: Optional[List[str]] = None,
    materialize_dir: Optional[str] = None,
    error_code: str = "dataset_error",
) -> Dict[str, str]:
    """Verifies an immutable Golden Snapshot reference + manifest + every file's size/SHA-256 on disk.

    When ``materialize_dir`` is given, writes verified raw bytes into ``materialize_dir`` (preserving
    POSIX executable modes) and returns ``baseline_digests`` mapping every snapshot relative path to
    its exact SHA-256 digest. Fails closed with ``WorkerError`` on any missing, tampered, symlinked,
    unsafe, or out-of-bounds input so a broken fixture can never become a zero-reward learning signal.
    """
    import hashlib  # noqa: PLC0415

    if not isinstance(snap_spec, dict) or any(k not in REPO_PATCH_SNAPSHOT_KEYS for k in snap_spec):
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot spec has invalid keys")
    snap_id = snap_spec.get("snapshotId")
    snap_dir = snap_spec.get("snapshotDir")
    manifest_path = snap_spec.get("manifestPath")
    expected_manifest_sha = snap_spec.get("manifestSha256")
    expected_fingerprint = snap_spec.get("sourceFingerprint")
    expected_file_count = snap_spec.get("fileCount")
    expected_total_bytes = snap_spec.get("totalBytes")

    if not isinstance(snap_id, str) or not REPO_PATCH_SNAPSHOT_ID_RE.match(snap_id):
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot.snapshotId is invalid")
    if not isinstance(snap_dir, str) or not _is_abs_local_path(snap_dir):
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot.snapshotDir must be an absolute path")
    if not isinstance(manifest_path, str) or not _is_abs_local_path(manifest_path):
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot.manifestPath must be an absolute path")
    if not isinstance(expected_manifest_sha, str) or not REPO_PATCH_SHA256_RE.match(expected_manifest_sha):
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot.manifestSha256 is invalid")
    if not isinstance(expected_fingerprint, str) or not REPO_PATCH_SHA256_RE.match(expected_fingerprint):
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot.sourceFingerprint is invalid")

    max_files = snap_spec.get("maxFiles", REPO_PATCH_SNAPSHOT_MAX_FILES)
    max_file_bytes = snap_spec.get("maxFileBytes", REPO_PATCH_SNAPSHOT_MAX_FILE_BYTES)
    max_total_bytes = snap_spec.get("maxTotalBytes", REPO_PATCH_SNAPSHOT_MAX_TOTAL_BYTES)
    if isinstance(max_files, bool) or not isinstance(max_files, int) or not (1 <= max_files <= REPO_PATCH_SNAPSHOT_MAX_FILES):
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot.maxFiles out of bounds")
    if isinstance(max_file_bytes, bool) or not isinstance(max_file_bytes, int) or not (1 <= max_file_bytes <= REPO_PATCH_SNAPSHOT_MAX_FILE_BYTES):
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot.maxFileBytes out of bounds")
    if isinstance(max_total_bytes, bool) or not isinstance(max_total_bytes, int) or not (1 <= max_total_bytes <= REPO_PATCH_SNAPSHOT_MAX_TOTAL_BYTES):
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot.maxTotalBytes out of bounds")
    if isinstance(expected_file_count, bool) or not isinstance(expected_file_count, int) or not (1 <= expected_file_count <= max_files):
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot.fileCount exceeds bounds ({expected_file_count} / {max_files})")
    if isinstance(expected_total_bytes, bool) or not isinstance(expected_total_bytes, int) or not (0 <= expected_total_bytes <= max_total_bytes):
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot.totalBytes exceeds bounds ({expected_total_bytes} / {max_total_bytes})")

    if os.path.islink(manifest_path) or not os.path.isfile(manifest_path):
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot manifest not found or is a symlink")
    try:
        mst = os.lstat(manifest_path)
    except OSError as exc:
        raise WorkerError(error_code, f"line {lineno}: cannot stat snapshot manifest ({exc})") from exc
    if mst.st_size <= 0 or mst.st_size > REPO_PATCH_MAX_MANIFEST_BYTES:
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot manifest size out of bounds")
    try:
        with open(manifest_path, "rb") as fh:
            manifest_bytes = fh.read(REPO_PATCH_MAX_MANIFEST_BYTES + 1)
    except OSError as exc:
        raise WorkerError(error_code, f"line {lineno}: cannot read snapshot manifest ({exc})") from exc
    if len(manifest_bytes) > REPO_PATCH_MAX_MANIFEST_BYTES:
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot manifest exceeds size limit")
    actual_manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()
    if actual_manifest_sha != expected_manifest_sha:
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot manifest SHA-256 mismatch")

    try:
        manifest = json.loads(manifest_bytes.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot manifest is invalid JSON ({exc})") from exc
    if not isinstance(manifest, dict) or manifest.get("schema") != "agent-os-golden-snapshot/v1":
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot manifest schema mismatch")
    if manifest.get("snapshotId") != snap_id:
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot manifest snapshotId mismatch")
    if manifest.get("secretScanPassed") is not True:
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot did not pass secret scan")

    manifest_files = manifest.get("files")
    if not isinstance(manifest_files, dict) or not manifest_files:
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot manifest has no files")
    if len(manifest_files) != expected_file_count or manifest.get("fileCount") != expected_file_count:
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot fileCount mismatch")
    if len(manifest_files) > max_files:
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot exceeds maxFiles ({len(manifest_files)} > {max_files})")

    sorted_paths = sorted(manifest_files.keys(), key=_utf16_sort_key)
    fp_rows: List[List[Any]] = []
    computed_total_bytes = 0
    for rel in sorted_paths:
        if not isinstance(rel, str) or not _is_safe_repo_patch_rel_path(rel):
            raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot file path {rel!r} is unsafe")
        rec = manifest_files[rel]
        if not isinstance(rec, dict):
            raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot file record for {rel!r} is invalid")
        f_sha = rec.get("sha256")
        f_size = rec.get("size")
        f_exec = bool(rec.get("executable", False))
        if not isinstance(f_sha, str) or not REPO_PATCH_SHA256_RE.match(f_sha):
            raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot file {rel!r} has invalid sha256")
        if isinstance(f_size, bool) or not isinstance(f_size, int) or f_size < 0 or f_size > max_file_bytes:
            raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot file {rel!r} exceeds maxFileBytes ({f_size} > {max_file_bytes})")
        computed_total_bytes += f_size
        fp_rows.append([rel, f_sha, f_size, f_exec])

    if computed_total_bytes != expected_total_bytes or manifest.get("totalBytes") != expected_total_bytes:
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot totalBytes mismatch")
    if computed_total_bytes > max_total_bytes:
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot exceeds maxTotalBytes ({computed_total_bytes} > {max_total_bytes})")

    recomputed_fp = hashlib.sha256(
        json.dumps(fp_rows, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    ).hexdigest()
    if recomputed_fp != expected_fingerprint or manifest.get("sourceFingerprint") != expected_fingerprint:
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot sourceFingerprint mismatch")

    if cmd is not None:
        _validate_repo_patch_command_targets(cmd, set(sorted_paths), lineno)

    if os.path.islink(snap_dir) or not os.path.isdir(snap_dir):
        raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshotDir is missing or a symlink")
    snap_real = os.path.realpath(snap_dir)
    fork_real = os.path.realpath(materialize_dir) if materialize_dir is not None else None

    baseline_bytes: Dict[str, bytes] = {}
    for rel in sorted_paths:
        rec = manifest_files[rel]
        expected_sha = rec["sha256"]
        expected_size = rec["size"]
        is_exec = bool(rec.get("executable", False))
        parts = rel.split("/")
        cursor = snap_real
        for part in parts:
            cursor = os.path.join(cursor, part)
            if os.path.islink(cursor):
                raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot contains symlink at {rel!r}")
        src_path = os.path.realpath(os.path.join(snap_real, *parts))
        if os.path.commonpath([snap_real, src_path]) != snap_real or src_path == snap_real or not os.path.isfile(src_path):
            raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot file {rel!r} is missing on disk")
        try:
            with open(src_path, "rb") as fh:
                raw_bytes = fh.read(max_file_bytes + 1)
        except OSError as exc:
            raise WorkerError(error_code, f"line {lineno}: cannot read snapshot file {rel!r} ({exc})") from exc
        if len(raw_bytes) != expected_size or hashlib.sha256(raw_bytes).hexdigest() != expected_sha:
            raise WorkerError(error_code, f"line {lineno}: repo-patch-test snapshot file {rel!r} digest/size mismatch")
        if fork_real is not None:
            dst_path = os.path.realpath(os.path.join(fork_real, *parts))
            if os.path.commonpath([fork_real, dst_path]) != fork_real or dst_path == fork_real:
                raise WorkerError(error_code, f"line {lineno}: repo-patch-test target path {rel!r} escaped fork")
            os.makedirs(os.path.dirname(dst_path), exist_ok=True)
            with open(dst_path, "wb") as out_fh:
                out_fh.write(raw_bytes)
            if os.name == "posix":
                os.chmod(dst_path, 0o755 if is_exec else 0o644)
        baseline_bytes[rel] = raw_bytes
    return baseline_bytes


def _validate_repo_patch_spec(arg: str, lineno: int, *, verify_snapshot_disk: bool = True) -> Dict[str, Any]:
    try:
        spec = json.loads(arg)
    except ValueError as exc:
        raise WorkerError("dataset_error", f"line {lineno}: repo-patch-test spec is not JSON ({exc})") from exc
    if not isinstance(spec, dict) or any(k not in REPO_PATCH_SPEC_KEYS for k in spec):
        raise WorkerError("dataset_error", f"line {lineno}: repo-patch-test spec must be an object with keys {', '.join(REPO_PATCH_SPEC_KEYS)}")
    cmd = spec.get("verificationCommand")
    if not isinstance(cmd, list) or not cmd or not all(isinstance(c, str) and c.strip() for c in cmd):
        raise WorkerError("dataset_error", f"line {lineno}: repo-patch-test verificationCommand must be a non-empty string list")
    if cmd[0].strip().lower() not in REPO_PATCH_ALLOWED_BINS:
        raise WorkerError("dataset_error", f"line {lineno}: repo-patch-test executable {cmd[0]!r} is not allowlisted")
    for raw_arg in cmd[1:]:
        if REPO_PATCH_SHELL_META_RE.search(raw_arg):
            raise WorkerError("dataset_error", f"line {lineno}: repo-patch-test arguments must not contain shell metacharacters")
        norm_arg = raw_arg.strip().replace("\\", "/")
        if norm_arg.startswith("/") or re.match(r"^[A-Za-z]:", norm_arg) or re.search(r"(?:^|/)\.\.(?:/|$)", norm_arg):
            raise WorkerError("dataset_error", f"line {lineno}: repo-patch-test argument {raw_arg!r} must stay inside the isolated snapshot")
    has_files = "files" in spec and spec.get("files") is not None
    has_snapshot = "snapshot" in spec and spec.get("snapshot") is not None
    if has_files == has_snapshot:
        raise WorkerError("dataset_error", f"line {lineno}: repo-patch-test spec must provide exactly one of 'snapshot' or 'files'")
    if has_files:
        files = spec.get("files")
        if not isinstance(files, dict) or not files or len(files) > 64:
            raise WorkerError("dataset_error", f"line {lineno}: repo-patch-test files must contain 1..64 pinned files")
        norm_files: set[str] = set()
        for rel, content in files.items():
            if not isinstance(rel, str) or not _is_safe_repo_patch_rel_path(rel):
                raise WorkerError("dataset_error", f"line {lineno}: repo-patch-test pinned path {rel!r} is unsafe")
            if not isinstance(content, str):
                raise WorkerError("dataset_error", f"line {lineno}: repo-patch-test file content for {rel!r} must be a string")
            norm_files.add(_canonicalize_repo_patch_rel_path(rel))
        _validate_repo_patch_command_targets(cmd, norm_files, lineno)
    else:
        if verify_snapshot_disk:
            _load_and_verify_repo_patch_snapshot(spec["snapshot"], lineno, cmd=cmd, materialize_dir=None, error_code="dataset_error")
    timeout_ms = spec.get("timeoutMs", 15000)
    if isinstance(timeout_ms, bool) or not isinstance(timeout_ms, (int, float)) or not (1000 <= float(timeout_ms) <= 30000):
        raise WorkerError("dataset_error", f"line {lineno}: repo-patch-test timeoutMs must be between 1000 and 30000")
    return spec


def validate_verifier_row(verifier_id: str, assertions: List[str], lineno: int) -> None:
    """Load-time validation of a GRPO row's verifier and its arguments (fail closed)."""
    if verifier_id in GRPO_PROVENANCE_VERIFIERS:
        raise WorkerError(
            "dataset_error",
            f"line {lineno}: verifier {verifier_id!r} records how a workspace outcome was verified; "
            "it cannot score a sampled completion in the training worker",
        )
    if verifier_id not in GRPO_COMPLETION_VERIFIERS:
        raise WorkerError("dataset_error", f"line {lineno}: unknown GRPO verifier {verifier_id!r}")
    if len(assertions) != 1 or not assertions[0].strip():
        raise WorkerError("dataset_error", f"line {lineno}: verifier {verifier_id!r} needs exactly one non-empty expectedAssertions entry")
    arg = assertions[0]
    if len(arg) > MAX_VERIFIER_ASSERTION_CHARS:
        raise WorkerError("dataset_error", f"line {lineno}: verifier argument too large")
    if verifier_id == "regex-full-match":
        try:
            re.compile(arg)
        except re.error as exc:
            raise WorkerError("dataset_error", f"line {lineno}: invalid regex-full-match pattern ({exc})") from exc
    elif verifier_id == "json-schema":
        try:
            schema = json.loads(arg)
        except ValueError as exc:
            raise WorkerError("dataset_error", f"line {lineno}: json-schema argument is not JSON ({exc})") from exc
        problem = json_schema_definition_error(schema)
        if problem:
            raise WorkerError("dataset_error", f"line {lineno}: unsupported JSON schema ({problem})")
    elif verifier_id == "formal-invariant":
        try:
            spec = json.loads(arg)
        except ValueError as exc:
            raise WorkerError("dataset_error", f"line {lineno}: formal-invariant spec is not JSON ({exc})") from exc
        if not isinstance(spec, dict) or any(k not in FORMAL_SPEC_KEYS for k in spec):
            raise WorkerError("dataset_error", f"line {lineno}: formal-invariant spec must be an object with keys {', '.join(FORMAL_SPEC_KEYS)}")
        if spec.get("kind") not in ("lean4", "z3"):
            raise WorkerError("dataset_error", f"line {lineno}: formal-invariant kind must be 'lean4' or 'z3'")
        template = spec.get("template")
        if not isinstance(template, str) or template.count(SMT_PLACEHOLDER) != 1:
            raise WorkerError("dataset_error", f"line {lineno}: formal-invariant template needs exactly one {SMT_PLACEHOLDER} placeholder")
    elif verifier_id == "repo-patch-test":
        _validate_repo_patch_spec(arg, lineno)
    elif verifier_id == "smt-unsat":
        if arg.count(SMT_PLACEHOLDER) != 1:
            raise WorkerError("dataset_error", f"line {lineno}: smt-unsat template needs exactly one {SMT_PLACEHOLDER} placeholder")
        if len(re.findall(r"\(\s*check-sat\s*\)", arg)) != 1:
            raise WorkerError("dataset_error", f"line {lineno}: smt-unsat template needs exactly one (check-sat)")


# >>> forge-portable-verifiers >>>
# Pure, stdlib-only per-completion verifiers (exact-answer, regex-full-match, json-schema). The
# Colab / Kaggle notebook exporter (packages/forge/src/notebook-exporter.ts) copies this block
# VERBATIM into exported GRPO notebooks, so the notebook reward is the same code as this worker's.
# Keep it self-contained: only ``json``, ``math``, ``re`` and ``typing`` names, no worker-only names.
MAX_SCORED_COMPLETION_CHARS = 64 * 1024
_JSON_SCHEMA_TYPES = ("string", "number", "integer", "boolean", "object", "array", "null")
_JSON_SCHEMA_ANNOTATIONS = ("$schema", "$id", "title", "description", "default", "examples", "$comment")
_JSON_SCHEMA_KEYWORDS = (
    "type", "enum", "const", "properties", "required", "additionalProperties", "items", "minItems",
    "maxItems", "uniqueItems", "minLength", "maxLength", "pattern", "minimum", "maximum",
    "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minProperties", "maxProperties",
    "anyOf", "allOf", "oneOf", "not",
)


def completion_text(completion: Any) -> str:
    """Text of one trl completion: a string, or a conversational list of message dicts."""
    if isinstance(completion, str):
        text = completion
    elif isinstance(completion, dict):
        text = str(completion.get("content", ""))
    elif isinstance(completion, list):
        text = "".join(
            str(m.get("content", "")) for m in completion if isinstance(m, dict) and m.get("role", "assistant") == "assistant"
        )
    else:
        text = "" if completion is None else str(completion)
    return text[:MAX_SCORED_COMPLETION_CHARS]


def _balanced_braces(text: str, start: int) -> Optional[str]:
    depth = 0
    for i in range(start, len(text)):
        ch = text[i]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[start + 1 : i]
    return None


def extract_final_answer(text: str) -> str:
    """Final answer of a completion: last ``\\boxed{...}``, else last ``Answer:`` line, else last line."""
    t = text.strip()
    idx = t.rfind("\\boxed{")
    if idx != -1:
        inner = _balanced_braces(t, idx + len("\\boxed"))
        if inner is not None:
            return inner
    matches = list(re.finditer(r"(?im)^\s*(?:\*\*)?(?:final\s+answer|answer)\s*[:=]?\s*(?:\*\*)?\s*[:=]\s*(?:\*\*)?\s*(.+?)\s*$", t))
    if matches:
        return matches[-1].group(1)
    lines = [ln for ln in t.splitlines() if ln.strip()]
    return lines[-1] if lines else ""


def normalize_answer(value: str) -> str:
    s = value.strip()
    for _ in range(3):
        s = s.strip().strip("$").strip("`").strip()
        if s.startswith("**") and s.endswith("**") and len(s) >= 4:
            s = s[2:-2]
    s = s.rstrip(".").strip()
    s = " ".join(s.split()).casefold()
    numeric = s.replace(",", "")
    if re.fullmatch(r"[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?", numeric):
        from decimal import Decimal, InvalidOperation  # noqa: PLC0415

        try:
            d = Decimal(numeric)
            if d.is_finite():
                return format(d.normalize(), "f") if abs(d.adjusted()) <= 50 else str(d.normalize())
        except InvalidOperation:
            pass
    return s


def verify_exact_answer(completion: str, expected: str) -> float:
    answer = extract_final_answer(completion)
    return 1.0 if answer.strip() and normalize_answer(answer) == normalize_answer(expected) else 0.0


def verify_regex_full_match(completion: str, pattern: str) -> float:
    try:
        return 1.0 if re.fullmatch(pattern, completion.strip()) is not None else 0.0
    except re.error:
        return 0.0


def json_schema_definition_error(schema: Any, path: str = "$") -> Optional[str]:
    """Checks a schema uses only the supported keyword subset (unknown keywords fail closed)."""
    if isinstance(schema, bool):
        return None
    if not isinstance(schema, dict):
        return f"{path}: schema must be an object or boolean"
    for key, value in schema.items():
        if key in _JSON_SCHEMA_ANNOTATIONS:
            continue
        if key not in _JSON_SCHEMA_KEYWORDS:
            return f"{path}: unsupported keyword {key!r}"
        if key == "type":
            types = value if isinstance(value, list) else [value]
            if not types or not all(t in _JSON_SCHEMA_TYPES for t in types):
                return f"{path}.type: invalid type {value!r}"
        elif key in ("properties",):
            if not isinstance(value, dict):
                return f"{path}.properties must be an object"
            for prop, sub in value.items():
                err = json_schema_definition_error(sub, f"{path}.properties.{prop}")
                if err:
                    return err
        elif key in ("items", "not") or (key == "additionalProperties" and not isinstance(value, bool)):
            err = json_schema_definition_error(value, f"{path}.{key}")
            if err:
                return err
        elif key in ("anyOf", "allOf", "oneOf"):
            if not isinstance(value, list) or not value:
                return f"{path}.{key} must be a non-empty array"
            for i, sub in enumerate(value):
                err = json_schema_definition_error(sub, f"{path}.{key}[{i}]")
                if err:
                    return err
        elif key == "required":
            if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
                return f"{path}.required must be a string array"
        elif key == "enum":
            if not isinstance(value, list) or not value:
                return f"{path}.enum must be a non-empty array"
        elif key == "pattern":
            if not isinstance(value, str):
                return f"{path}.pattern must be a string"
            try:
                re.compile(value)
            except re.error as exc:
                return f"{path}.pattern invalid ({exc})"
        elif key in ("minItems", "maxItems", "minLength", "maxLength", "minProperties", "maxProperties"):
            if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                return f"{path}.{key} must be a non-negative integer"
        elif key in ("minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"):
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
                return f"{path}.{key} must be a finite number"
            if key == "multipleOf" and float(value) <= 0:
                return f"{path}.multipleOf must be > 0"
        elif key == "uniqueItems":
            if not isinstance(value, bool):
                return f"{path}.uniqueItems must be a boolean"
    return None


def _json_type_ok(value: Any, t: str) -> bool:
    if t == "null":
        return value is None
    if t == "boolean":
        return isinstance(value, bool)
    if t == "integer":
        return not isinstance(value, bool) and (isinstance(value, int) or (isinstance(value, float) and value.is_integer()))
    if t == "number":
        return not isinstance(value, bool) and isinstance(value, (int, float))
    if t == "string":
        return isinstance(value, str)
    if t == "array":
        return isinstance(value, list)
    if t == "object":
        return isinstance(value, dict)
    return False


def _json_equal(a: Any, b: Any) -> bool:
    if isinstance(a, bool) or isinstance(b, bool):
        return type(a) is type(b) and a == b
    return a == b


def json_schema_validate(instance: Any, schema: Any) -> bool:
    """Validates ``instance`` against the supported JSON Schema subset (stdlib only)."""
    if schema is True:
        return True
    if schema is False or not isinstance(schema, dict):
        return False
    if "type" in schema:
        types = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        if not any(_json_type_ok(instance, t) for t in types):
            return False
    if "enum" in schema and not any(_json_equal(instance, e) for e in schema["enum"]):
        return False
    if "const" in schema and not _json_equal(instance, schema["const"]):
        return False
    if isinstance(instance, str):
        if "minLength" in schema and len(instance) < schema["minLength"]:
            return False
        if "maxLength" in schema and len(instance) > schema["maxLength"]:
            return False
        if "pattern" in schema and re.search(schema["pattern"], instance) is None:
            return False
    if not isinstance(instance, bool) and isinstance(instance, (int, float)):
        if "minimum" in schema and instance < schema["minimum"]:
            return False
        if "maximum" in schema and instance > schema["maximum"]:
            return False
        if "exclusiveMinimum" in schema and instance <= schema["exclusiveMinimum"]:
            return False
        if "exclusiveMaximum" in schema and instance >= schema["exclusiveMaximum"]:
            return False
        if "multipleOf" in schema:
            q = instance / schema["multipleOf"]
            if not math.isfinite(q) or abs(q - round(q)) > 1e-9:
                return False
    if isinstance(instance, list):
        if "minItems" in schema and len(instance) < schema["minItems"]:
            return False
        if "maxItems" in schema and len(instance) > schema["maxItems"]:
            return False
        if schema.get("uniqueItems") is True:
            seen = [json.dumps(v, sort_keys=True) for v in instance]
            if len(set(seen)) != len(seen):
                return False
        if "items" in schema and not all(json_schema_validate(v, schema["items"]) for v in instance):
            return False
    if isinstance(instance, dict):
        props = schema.get("properties", {})
        if any(r not in instance for r in schema.get("required", [])):
            return False
        if "minProperties" in schema and len(instance) < schema["minProperties"]:
            return False
        if "maxProperties" in schema and len(instance) > schema["maxProperties"]:
            return False
        for key, value in instance.items():
            if key in props:
                if not json_schema_validate(value, props[key]):
                    return False
            elif "additionalProperties" in schema and not json_schema_validate(value, schema["additionalProperties"]):
                return False
    if "allOf" in schema and not all(json_schema_validate(instance, s) for s in schema["allOf"]):
        return False
    if "anyOf" in schema and not any(json_schema_validate(instance, s) for s in schema["anyOf"]):
        return False
    if "oneOf" in schema and sum(1 for s in schema["oneOf"] if json_schema_validate(instance, s)) != 1:
        return False
    if "not" in schema and json_schema_validate(instance, schema["not"]):
        return False
    return True


def verify_json_schema(completion: str, schema_text: str) -> float:
    text = completion.strip()
    fenced = re.fullmatch(r"```(?:json)?[ \t]*\n(.*?)\n?```", text, flags=re.DOTALL)
    if fenced:
        text = fenced.group(1).strip()

    def _reject_constant(name: str) -> Any:
        raise ValueError(f"non-standard JSON constant {name}")

    try:
        instance = json.loads(text, parse_constant=_reject_constant)
        schema = json.loads(schema_text)
    except ValueError:
        return 0.0
    if json_schema_definition_error(schema):
        return 0.0
    return 1.0 if json_schema_validate(instance, schema) else 0.0


# <<< forge-portable-verifiers <<<


def extract_code_block(text: str, languages: "tuple[str, ...]" = ()) -> str:
    """The last fenced code block (optionally of the given languages), else the whole text."""
    blocks = re.findall(r"```([A-Za-z0-9_+-]*)[ \t]*\n(.*?)```", text, flags=re.DOTALL)
    if languages:
        tagged = [b for lang, b in blocks if lang.lower() in languages]
        if tagged:
            return tagged[-1]
    if blocks:
        return blocks[-1][1]
    return text


def is_single_smt_term(term: str) -> bool:
    """True iff ``term`` is exactly one balanced SMT-LIB S-expression (atom or list).

    Comments (``;``) are refused so a completion cannot comment out the rest of the template line,
    and a term that closes more parentheses than it opens (escaping its slot) is refused.
    """
    t = term.strip()
    if not t or len(t) > MAX_SCORED_COMPLETION_CHARS:
        return False
    depth = 0
    datums = 0
    i = 0
    n = len(t)
    in_atom = False
    while i < n:
        ch = t[i]
        if ch == ";":
            return False
        if ch == '"':
            if depth == 0:
                datums += 1
            i += 1
            while i < n:
                if t[i] == '"':
                    if i + 1 < n and t[i + 1] == '"':
                        i += 2
                        continue
                    break
                i += 1
            if i >= n:
                return False
            in_atom = False
        elif ch == "|":
            if depth == 0:
                datums += 1
            j = t.find("|", i + 1)
            if j == -1 or "\\" in t[i + 1 : j]:
                return False
            i = j
            in_atom = False
        elif ch == "(":
            if depth == 0:
                datums += 1
            depth += 1
            in_atom = False
        elif ch == ")":
            depth -= 1
            if depth < 0:
                return False
            in_atom = False
        elif ch.isspace():
            in_atom = False
        else:
            if depth == 0 and not in_atom:
                datums += 1
            in_atom = True
        i += 1
    return depth == 0 and datums == 1


def minimal_verifier_env() -> Dict[str, str]:
    """Scrubbed environment for verifier subprocesses: no proxies, credentials or user config."""
    env: Dict[str, str] = {
        "PATH": "/usr/bin:/bin" if os.name == "posix" else os.environ.get("PATH", ""),
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONHASHSEED": "0",
        "PYTHONIOENCODING": "utf-8",
        "NO_PROXY": "*",
    }
    if os.name == "nt":
        for key in ("SystemRoot", "SYSTEMROOT", "TEMP", "TMP"):
            if os.environ.get(key):
                env[key] = os.environ[key]
    return env


def _posix_limit_list(cpu_seconds: int, memory_bytes: int, nproc: Optional[int] = None) -> List[List[Any]]:
    """``[name, soft, hard]`` resource limits for a verifier child (applied by ``_posix_limits`` and the
    verification scope helper)."""
    limits: List[List[Any]] = [
        ["RLIMIT_CPU", cpu_seconds, cpu_seconds + 1],
        ["RLIMIT_AS", memory_bytes, memory_bytes],
        ["RLIMIT_FSIZE", 16 * 1024 * 1024, 16 * 1024 * 1024],
        ["RLIMIT_NOFILE", 256, 256],
        ["RLIMIT_CORE", 0, 0],
    ]
    if nproc is not None and nproc > 0:
        # Bounds fork bombs / daemon farms (per real uid; the kernel exempts root).
        limits.append(["RLIMIT_NPROC", nproc, nproc])
    return limits


def _posix_limits(cpu_seconds: int, memory_bytes: int, nproc: Optional[int] = None) -> Any:
    limits = _posix_limit_list(cpu_seconds, memory_bytes, nproc)

    def _apply() -> None:
        import resource  # noqa: PLC0415

        for name, soft, hard in limits:
            lim = getattr(resource, name, None)
            if lim is None:
                continue
            try:
                resource.setrlimit(lim, (soft, hard))
            except (ValueError, OSError):
                pass

    return _apply


def _kill_tree(proc: "subprocess.Popen[str]") -> None:
    try:
        if os.name == "posix":
            os.killpg(proc.pid, signal.SIGKILL)
        else:
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, check=False)
    except (OSError, ProcessLookupError):
        pass
    try:
        proc.kill()
    except OSError:
        pass


def run_bounded(argv: List[str], stdin_text: str, timeout_s: float, cwd: Optional[str], limits: Any = None) -> "tuple[Optional[int], str, str]":
    """Runs argv with a hard timeout (whole process group killed), a scrubbed env and no shell."""
    kwargs: Dict[str, Any] = {
        "stdin": subprocess.PIPE,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "cwd": cwd,
        "env": minimal_verifier_env(),
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
    }
    if os.name == "posix":
        kwargs["start_new_session"] = True
        if limits is not None:
            kwargs["preexec_fn"] = limits
    else:
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    try:
        proc = subprocess.Popen(argv, **kwargs)  # noqa: S603 - fixed argv, no shell
    except OSError as exc:
        return None, "", f"spawn failed: {exc}"
    try:
        out, err = proc.communicate(stdin_text, timeout=timeout_s)
        return proc.returncode, out or "", err or ""
    except subprocess.TimeoutExpired:
        _kill_tree(proc)
        try:
            proc.communicate(timeout=2)
        except Exception:  # noqa: BLE001
            pass
        return None, "", "timeout"


# ---------------------------------------------------------------------------------------------
# python-unit-tests: split-process verifier.
#
# Why the completion cannot forge a pass:
# - The completion (solution.py) runs ONLY in the "solution host" child. The dataset's unittest
#   source runs ONLY in the "test harness" child. They are separate processes, each in its own
#   jail: under ``bwrap`` two separate bubblewrap sandboxes (separate user/pid/net/ipc/mount
#   namespaces and separate work dirs); under ``rlimits`` separate sessions, with the harness and
#   this worker made non-dumpable (so same-uid code cannot ptrace them or open their pipes through
#   /proc) and the solution host dropped to uid 65534 when the worker runs as root (under ``bwrap``
#   too, when uid 65534 can start the jail, so RLIMIT_NPROC actually bounds its forks).
# - Both children run under a per-verification scope helper (``VerifierProcessScope``): the only
#   subreaper, it kills exactly the verification's process tree (daemons included) and nothing
#   else the worker runs; it never sees the nonce or any verdict line.
# - The harness reaches the solution only through an RPC proxy relayed by this trusted parent.
#   The solution host can only answer with plain data (None, bool, int, float, complex, str, bytes,
#   list, tuple, dict, set, frozenset) or an opaque handle, and the harness decodes it with a strict
#   tagged codec. A returned value therefore has no model-defined behaviour (no ``__eq__`` /
#   ``__bool__`` overrides) and the model can never touch ``unittest`` in the harness.
# - The verdict is computed by the harness's own unittest run and written on the harness's private
#   protocol pipe, read only by this parent, with a per-run nonce known only to the parent and the
#   harness. Lines from the solution host are parsed and re-serialised by the parent and are only
#   ever delivered to the harness as RPC *replies*, never as a result.
# - A test that never calls the solution still needs the solution host to start; a solution that
#   exits, hangs, crashes or answers garbage turns every pending call into an exception (fail).
# ---------------------------------------------------------------------------------------------

PR_SET_DUMPABLE = 4
PR_SET_CHILD_SUBREAPER = 36
PR_GET_CHILD_SUBREAPER = 37
_UT_MAX_LINE = 8 * 1024 * 1024
_UT_MAX_CALLS = 20000
_UT_NPROC_ALLOWANCE = 64
_UT_UNPRIVILEGED_UID = 65534

_RPC_CODEC = r'''
import base64, json, os, re, sys
_MAX_LINE = 8 * 1024 * 1024
_MAX_DEPTH = 64
_INT_RE = re.compile(r"-?[0-9]{1,4000}\Z")
_SEQ_TAGS = {list: "l", tuple: "t", set: "s", frozenset: "z"}


def _enc(v, to_handle, depth=0):
    if depth > _MAX_DEPTH:
        raise ValueError("value nested too deeply")
    t = type(v)
    if v is None or t is bool or t is str:
        return v
    if t is int:
        return {"i": str(v)}
    if t is float:
        return {"f": repr(v)}
    if t is complex:
        return {"c": [repr(v.real), repr(v.imag)]}
    if t is bytes:
        return {"b": base64.b64encode(v).decode("ascii")}
    if t in _SEQ_TAGS:
        return {_SEQ_TAGS[t]: [_enc(x, to_handle, depth + 1) for x in v]}
    if t is dict:
        return {"d": [[_enc(k, to_handle, depth + 1), _enc(x, to_handle, depth + 1)] for k, x in v.items()]}
    return {"h": to_handle(v)}


def _float(p):
    if type(p) is not str or len(p) > 64:
        raise ValueError("malformed float")
    return float(p)


def _dec(x, from_handle, depth=0):
    if depth > _MAX_DEPTH:
        raise ValueError("value nested too deeply")
    if x is None or x is True or x is False or type(x) is str:
        return x
    if type(x) is not dict or len(x) != 1:
        raise ValueError("malformed value")
    (tag, p), = x.items()
    if tag == "i":
        if type(p) is not str or not _INT_RE.match(p):
            raise ValueError("malformed int")
        return int(p)
    if tag == "f":
        return _float(p)
    if tag == "c":
        if type(p) is not list or len(p) != 2:
            raise ValueError("malformed complex")
        return complex(_float(p[0]), _float(p[1]))
    if tag == "b":
        if type(p) is not str:
            raise ValueError("malformed bytes")
        return base64.b64decode(p.encode("ascii"), validate=True)
    if tag in ("l", "t", "s", "z"):
        if type(p) is not list:
            raise ValueError("malformed sequence")
        items = [_dec(q, from_handle, depth + 1) for q in p]
        if tag == "l":
            return items
        if tag == "t":
            return tuple(items)
        return set(items) if tag == "s" else frozenset(items)
    if tag == "d":
        if type(p) is not list:
            raise ValueError("malformed dict")
        out = {}
        for pair in p:
            if type(pair) is not list or len(pair) != 2:
                raise ValueError("malformed dict item")
            out[_dec(pair[0], from_handle, depth + 1)] = _dec(pair[1], from_handle, depth + 1)
        return out
    if tag == "h":
        if type(p) is not int or p < 0:
            raise ValueError("malformed handle")
        return from_handle(p)
    raise ValueError("unknown value tag")


def _protocol_fds():
    pin = os.fdopen(os.dup(0), "rb")
    pout = os.fdopen(os.dup(1), "wb")
    null = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2):
        os.dup2(null, fd)
    import io
    sys.stdin, sys.stdout, sys.stderr = io.StringIO(), io.StringIO(), io.StringIO()
    return pin, pout


def _send_line(pout, obj):
    pout.write(json.dumps(obj, separators=(",", ":")).encode("utf-8") + b"\n")
    pout.flush()


def _read_line(pin):
    line = pin.readline(_MAX_LINE + 1)
    if not line or not line.endswith(b"\n"):
        return None
    return json.loads(line.decode("utf-8"))
'''

# Trusted test harness: runs the dataset's unittest source; reaches the solution only via RPC.
_UNIT_TEST_HARNESS = _RPC_CODEC + r'''
import builtins, io, types, unittest


def _harden():
    try:
        import ctypes
        ctypes.CDLL(None, use_errno=True).prctl(4, 0, 0, 0, 0)  # PR_SET_DUMPABLE = 0
    except Exception:
        pass


_harden()
_pin, _pout = _protocol_fds()
_boot = _read_line(_pin)
_nonce = _boot["nonce"]
_tests = _boot["tests"]


class _RemoteError(Exception):
    """The solution process failed, exited, or answered something that is not plain data."""


_refs = {}
_seq = [0]


def _rid(o):
    return object.__getattribute__(o, "_rid")


def _ref(hid):
    r = _refs.get(hid)
    if r is None:
        r = _Remote(hid)
        _refs[hid] = r
    return r


def _to_handle(v):
    if type(v) is _Remote:
        return _rid(v)
    raise TypeError(
        "only plain data (None, bool, int, float, complex, str, bytes, list, tuple, dict, set, "
        "frozenset) or solution objects can be passed to the solution, not %s" % type(v).__name__
    )


def _arg(v):
    return _enc(v, _to_handle)


def _rpc(op, ref, **fields):
    _seq[0] += 1
    req = {"id": _seq[0], "op": op, "ref": ref}
    req.update(fields)
    _send_line(_pout, {"op": "rpc", "nonce": _nonce, "req": req})
    try:
        msg = _read_line(_pin)
    except Exception:
        msg = None
    if type(msg) is not dict or msg.get("id") != _seq[0] or type(msg.get("id")) is not int:
        raise _RemoteError("the solution process gave no valid reply")
    if "ok" in msg:
        try:
            return _dec(msg["ok"], _ref)
        except Exception:
            raise _RemoteError("the solution returned a value that is not plain data") from None
    exc = msg.get("exc")
    name = exc.get("type") if type(exc) is dict else None
    text = exc.get("msg") if type(exc) is dict else None
    text = text if type(text) is str else ""
    cls = getattr(builtins, name, None) if type(name) is str and name.isidentifier() else None
    err = None
    if isinstance(cls, type) and issubclass(cls, Exception):
        try:
            err = cls(text)
        except Exception:
            err = None
    if err is None:
        err = _RemoteError("%s: %s" % (name if type(name) is str else "error", text))
    raise err


def _expect(v, t, what):
    if type(v) is not t:
        raise TypeError("solution %s returned %s, expected %s" % (what, type(v).__name__, t.__name__))
    return v


class _Remote(object):
    """Opaque proxy for a solution-side object. Equality is identity only."""

    __slots__ = ("_rid",)

    def __init__(self, rid):
        object.__setattr__(self, "_rid", rid)

    def __getattr__(self, name):
        if name.startswith("__") and name.endswith("__"):
            raise AttributeError(name)
        return _rpc("get", _rid(self), name=name)

    def __setattr__(self, name, value):
        _rpc("set", _rid(self), name=name, value=_arg(value))

    def __delattr__(self, name):
        _rpc("del", _rid(self), name=name)

    def __call__(self, *args, **kwargs):
        return _rpc("call", _rid(self), args=[_arg(a) for a in args], kwargs=[[k, _arg(v)] for k, v in kwargs.items()])

    def __len__(self):
        return _expect(_rpc("len", _rid(self)), int, "__len__")

    def __bool__(self):
        return _expect(_rpc("bool", _rid(self)), bool, "__bool__")

    def __getitem__(self, key):
        return _rpc("getitem", _rid(self), key=_arg(key))

    def __setitem__(self, key, value):
        _rpc("setitem", _rid(self), key=_arg(key), value=_arg(value))

    def __delitem__(self, key):
        _rpc("delitem", _rid(self), key=_arg(key))

    def __contains__(self, item):
        return _expect(_rpc("contains", _rid(self), item=_arg(item)), bool, "__contains__")

    def __iter__(self):
        return iter(_expect(_rpc("list", _rid(self)), list, "__iter__"))

    def __str__(self):
        return _expect(_rpc("str", _rid(self)), str, "__str__")

    def __repr__(self):
        try:
            v = _rpc("repr", _rid(self))
            if type(v) is str:
                return v
        except Exception:
            pass
        return "<solution object #%d>" % _rid(self)

    def __eq__(self, other):
        return self is other

    def __ne__(self, other):
        return self is not other

    __hash__ = object.__hash__


class _SolutionModule(types.ModuleType):
    def __getattr__(self, name):
        if name.startswith("__") and name.endswith("__"):
            raise AttributeError(name)
        return _rpc("get", 0, name=name)


sys.modules["solution"] = _SolutionModule("solution")
_send_line(_pout, {"op": "ready", "nonce": _nonce})


def _run():
    try:
        mod = types.ModuleType("test_solution")
        mod.__file__ = "test_solution.py"
        sys.modules["test_solution"] = mod
        exec(compile(_tests, "test_solution.py", "exec"), mod.__dict__)
        suite = unittest.defaultTestLoader.loadTestsFromModule(mod)
        total = suite.countTestCases()
        result = unittest.TextTestRunner(stream=io.StringIO(), verbosity=0).run(suite)
        ran = result.testsRun - len(result.skipped)
        ok = (
            total > 0
            and result.testsRun == total
            and not result.skipped
            and result.wasSuccessful()
            and not result.unexpectedSuccesses
        )
        return bool(ok), int(total), int(ran)
    except BaseException:
        return False, 0, 0


_ok, _total, _ran = _run()
_send_line(_pout, {"op": "result", "nonce": _nonce, "pass": _ok, "tests": _total, "ran": _ran})
os._exit(0)
'''

# Untrusted solution host: imports the completion as module `solution` and answers RPCs with data.
_SOLUTION_HOST = _RPC_CODEC + r'''
import itertools, types

_pin, _pout = _protocol_fds()
_boot = _read_line(_pin)
_objs = {}
_ids = {}
_next = [1]


def _to_handle(v):
    h = _ids.get(id(v))
    if h is None or _objs.get(h) is not v:
        h = _next[0]
        _next[0] += 1
        _objs[h] = v
        _ids[id(v)] = h
    return h


def _from_handle(h):
    if h not in _objs:
        raise ValueError("unknown solution handle")
    return _objs[h]


def _safe_str(e):
    try:
        return str(e)[:2000]
    except BaseException:
        return ""


_mod = types.ModuleType("solution")
_mod.__file__ = "solution.py"
sys.modules["solution"] = _mod
_objs[0] = _mod
_import_error = None
try:
    exec(compile(_boot["source"], "solution.py", "exec"), _mod.__dict__)
except BaseException as e:  # noqa: BLE001 - the completion may raise anything, incl. SystemExit
    _import_error = "%s: %s" % (type(e).__name__, _safe_str(e))


def _handle(req):
    if _import_error is not None:
        raise ImportError("solution failed to import (%s)" % _import_error)
    obj = _from_handle(req.get("ref"))
    op = req.get("op")
    dec = lambda x: _dec(x, _from_handle)  # noqa: E731
    if op == "get":
        return getattr(obj, req["name"])
    if op == "set":
        setattr(obj, req["name"], dec(req["value"]))
        return None
    if op == "del":
        delattr(obj, req["name"])
        return None
    if op == "call":
        kwargs = {}
        for k, v in req["kwargs"]:
            if type(k) is not str:
                raise TypeError("keyword names must be strings")
            kwargs[k] = dec(v)
        return obj(*[dec(a) for a in req["args"]], **kwargs)
    if op == "len":
        return len(obj)
    if op == "bool":
        return bool(obj)
    if op == "getitem":
        return obj[dec(req["key"])]
    if op == "setitem":
        obj[dec(req["key"])] = dec(req["value"])
        return None
    if op == "delitem":
        del obj[dec(req["key"])]
        return None
    if op == "contains":
        return dec(req["item"]) in obj
    if op == "list":
        out = list(itertools.islice(iter(obj), 100001))
        if len(out) > 100000:
            raise ValueError("iterable too long")
        return out
    if op == "str":
        return str(obj)
    if op == "repr":
        return repr(obj)
    raise ValueError("unknown op")


while True:
    try:
        _req = _read_line(_pin)
    except BaseException:
        break
    if type(_req) is not dict:
        break
    _id = _req.get("id")
    try:
        _resp = {"id": _id, "ok": _enc(_handle(_req), _to_handle)}
    except BaseException as e:  # noqa: BLE001
        _resp = {"id": _id, "exc": {"type": type(e).__name__, "msg": _safe_str(e)}}
    try:
        _send_line(_pout, _resp)
    except BaseException:
        try:
            _send_line(_pout, {"id": _id, "exc": {"type": "RuntimeError", "msg": "unencodable reply"}})
        except BaseException:
            break
os._exit(0)
'''


def _linux_prctl(option: int, arg2: Any = 0) -> bool:
    if not sys.platform.startswith("linux"):
        return False
    try:
        import ctypes  # noqa: PLC0415

        libc = ctypes.CDLL(None, use_errno=True)
        return int(libc.prctl(option, arg2, 0, 0, 0)) == 0
    except Exception:  # noqa: BLE001
        return False


def _uid_task_count(uid: int) -> int:
    """Linux: tasks (threads count against RLIMIT_NPROC) currently owned by real uid ``uid``."""
    total = 0
    try:
        names = os.listdir("/proc")
    except OSError:
        return 0
    for name in names:
        if not name.isdigit():
            continue
        try:
            with open(f"/proc/{name}/status", "r", encoding="utf-8", errors="replace") as fh:
                real_uid, threads = None, 1
                for line in fh:
                    if line.startswith("Uid:"):
                        real_uid = int(line.split()[1])
                    elif line.startswith("Threads:"):
                        threads = int(line.split()[1])
            if real_uid == uid:
                total += threads
        except (OSError, ValueError, IndexError):
            continue
    return total


def _parse_formal_bridge(raw: Any) -> Optional[Dict[str, Any]]:
    """``verifier_policy.formal_bridge``: loopback http URL + bearer token (else ``None``)."""
    if not isinstance(raw, dict):
        return None
    url, token = raw.get("url"), raw.get("token")
    if not isinstance(url, str) or not re.fullmatch(r"http://127\.0\.0\.1:[0-9]{1,5}/score", url):
        return None
    if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_-]{16,256}", token):
        return None
    timeout = raw.get("timeout_s")
    timeout_s = int(timeout) if isinstance(timeout, int) and not isinstance(timeout, bool) and 1 <= timeout <= 600 else 180
    return {"url": url, "token": token, "timeout_s": timeout_s}


class _VerifierDeadline(Exception):
    pass


_EOF = object()


class _LineChannel:
    """JSON-lines over a child's stdin/stdout with a hard deadline (reader/writer threads)."""

    def __init__(self, proc: "subprocess.Popen[bytes]") -> None:
        import queue  # noqa: PLC0415

        self.proc = proc
        self.lines: "queue.Queue[Optional[bytes]]" = queue.Queue()
        self.out: "queue.Queue[Optional[bytes]]" = queue.Queue()
        self.eof = False
        self._empty = queue.Empty
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.writer = threading.Thread(target=self._write, daemon=True)
        self.reader.start()
        self.writer.start()

    def _read(self) -> None:
        try:
            assert self.proc.stdout is not None
            while True:
                line = self.proc.stdout.readline(_UT_MAX_LINE + 1)
                if not line or not line.endswith(b"\n"):
                    break
                self.lines.put(line)
        except Exception:  # noqa: BLE001
            pass
        finally:
            self.lines.put(None)

    def _write(self) -> None:
        while True:
            data = self.out.get()
            if data is None:
                return
            try:
                assert self.proc.stdin is not None
                self.proc.stdin.write(data)
                self.proc.stdin.flush()
            except Exception:  # noqa: BLE001
                return

    def send(self, obj: Any) -> None:
        self.out.put(json.dumps(obj, separators=(",", ":")).encode("utf-8") + b"\n")

    def recv(self, deadline: float) -> Any:
        if self.eof:
            return _EOF
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise _VerifierDeadline()
        try:
            line = self.lines.get(timeout=remaining)
        except self._empty:
            raise _VerifierDeadline() from None
        if line is None:
            self.eof = True
            return _EOF
        try:
            return json.loads(line.decode("utf-8"))
        except Exception:  # noqa: BLE001
            return None

    def close(self) -> None:
        self.out.put(None)
        for stream in (self.proc.stdin, self.proc.stdout):
            try:
                if stream is not None:
                    stream.close()
            except Exception:  # noqa: BLE001
                pass


# Per-verification scope helper. It is the ONLY process that is a child subreaper, and it starts
# nothing but the verification's own children, so "every descendant of the helper" is exactly
# "every process this verification started" (setsid / double-fork daemons included: they are
# re-parented to the helper, never to the worker or init). The worker itself is never a subreaper
# and never kills by "child of the worker", so children other worker threads spawn meanwhile
# (DataLoader workers, compile subprocesses, z3 runs) are untouched.
#
# The helper never sees the verdict: the harness's and the solution's stdin/stdout pipes are
# created by the worker, handed to the helper with ``pass_fds`` only for the spawn, and closed in
# the helper right after it; the nonce and every RPC line travel worker <-> child directly.
_SCOPE_HELPER = r'''
import ctypes, json, os, signal, subprocess, sys, time

_libc = ctypes.CDLL(None, use_errno=True)
_ME = os.getpid()
_cin, _cout = sys.stdin.buffer, sys.stdout.buffer


def _prctl(option, arg):
    return int(_libc.prctl(option, arg, 0, 0, 0)) == 0


def _say(obj):
    _cout.write(json.dumps(obj, separators=(",", ":")).encode("utf-8") + b"\n")
    _cout.flush()


def _read():
    line = _cin.readline(1024 * 1024 + 1)
    if not line or not line.endswith(b"\n"):
        return None
    try:
        return json.loads(line.decode("utf-8"))
    except Exception:
        return None


def _table():
    table = {}
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open("/proc/%s/stat" % name, "rb") as fh:
                data = fh.read()
            fields = data[data.rfind(b")") + 2:].split()
            table[int(name)] = (int(fields[1]), fields[0])
        except (OSError, ValueError, IndexError):
            continue
    return table


def _descendants(table):
    kids = {}
    for pid, (ppid, _st) in table.items():
        kids.setdefault(ppid, []).append(pid)
    out, seen, stack = [], set(), list(kids.get(_ME, []))
    while stack:
        pid = stack.pop()
        if pid in seen or pid == _ME:
            continue
        seen.add(pid)
        out.append(pid)
        stack.extend(kids.get(pid, []))
    return out


def _reap():
    """Reaps every exited child; True once the helper has no children left at all."""
    while True:
        try:
            pid, _status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return True
        except OSError:
            return False
        if pid == 0:
            return False


def _kill_scope():
    end = time.monotonic() + 20.0
    while time.monotonic() < end:
        table = _table()
        live = [p for p in _descendants(table) if table[p][1] not in (b"Z", b"X")]
        for pid in live:
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
        if _reap() and not live:
            return True
        time.sleep(0.005)
    return False


def _limits(spec):
    def _apply():
        import resource
        for name, soft, hard in spec:
            lim = getattr(resource, name, None)
            if lim is None:
                continue
            try:
                resource.setrlimit(lim, (soft, hard))
            except (ValueError, OSError):
                pass
    return _apply


if not _prctl(36, 1):  # PR_SET_CHILD_SUBREAPER
    _say({"op": "error", "msg": "PR_SET_CHILD_SUBREAPER is unavailable"})
    os._exit(3)
_prctl(4, 0)  # PR_SET_DUMPABLE = 0: same-uid solution code cannot ptrace / open this helper's fds
_say({"op": "ready", "pid": _ME})
while True:
    msg = _read()
    if not isinstance(msg, dict) or msg.get("op") != "spawn":
        break
    fin, fout = msg.get("stdin_fd"), msg.get("stdout_fd")
    try:
        kw = {
            "stdin": fin, "stdout": fout, "stderr": subprocess.DEVNULL, "cwd": msg["cwd"], "env": msg["env"],
            "close_fds": True, "start_new_session": True, "preexec_fn": _limits(msg["limits"]),
        }
        run_as = msg.get("run_as")
        if run_as is not None:
            kw.update({"user": run_as, "group": run_as, "extra_groups": []})
        proc = subprocess.Popen(msg["argv"], **kw)
        _say({"op": "spawned", "pid": proc.pid})
    except Exception as exc:
        _say({"op": "spawn_failed", "msg": str(exc)[:300]})
    finally:
        for fd in (fin, fout):
            try:
                os.close(fd)
            except Exception:
                pass
clean = _kill_scope()
try:
    _say({"op": "done", "clean": clean})
except Exception:
    pass
os._exit(0 if clean else 4)
'''


class _ScopeHelperUnavailable(Exception):
    pass


class _ScopedChild:
    """A verification child spawned by the scope helper; the worker holds only its stdin/stdout."""

    def __init__(self, pid: int, stdin: Any, stdout: Any) -> None:
        self.pid = pid
        self.stdin = stdin
        self.stdout = stdout


class VerifierProcessScope:
    """Kills every process ONE verification started, and nothing else (Linux).

    Each verification runs under a dedicated short-lived helper process (``_SCOPE_HELPER``). The
    helper is the child subreaper and the parent of the verification's harness and solution host,
    so setsid / double-fork daemons are re-parented to the helper. ``close`` tells the helper to
    SIGKILL its whole subtree (repeating until it has no live descendant and no unreaped child) and
    exit. The worker is never a subreaper and never kills "children of the worker", so processes
    other worker threads start during a verification survive it.

    ``close`` returns ``False`` when the helper did not confirm a clean sweep, e.g. because a
    same-uid solution killed it (only possible under ``rlimits`` when the worker is not root); the
    caller fails the run closed instead of scoring.
    """

    def __init__(self, slots: int, deadline: float) -> None:
        self.helper: "Optional[subprocess.Popen[bytes]]" = None
        self.ctl: Optional[_LineChannel] = None
        self.child_fds: List["tuple[int, int]"] = []
        self.parent_fds: List[Optional["tuple[int, int]"]] = []
        self.children: List[_ScopedChild] = []
        self.closed = False
        child_side: List[int] = []
        try:
            for _ in range(slots):
                in_r, in_w = os.pipe()
                out_r, out_w = os.pipe()
                self.child_fds.append((in_r, out_w))
                self.parent_fds.append((in_w, out_r))
                child_side += [in_r, out_w]
            self.helper = subprocess.Popen(  # noqa: S603 - fixed argv, no shell
                [_sandbox_python(), "-I", "-B", "-c", _SCOPE_HELPER],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                cwd="/",
                env=minimal_verifier_env(),
                close_fds=True,
                pass_fds=tuple(child_side),
                start_new_session=True,
            )
        except OSError as exc:
            self._close_parent_fds()
            raise _ScopeHelperUnavailable(f"cannot start the verification scope helper: {exc}") from exc
        finally:
            # The worker never keeps the child ends: only the helper (until it spawns) and the child.
            for fd in child_side:
                try:
                    os.close(fd)
                except OSError:
                    pass
        self.ctl = _LineChannel(self.helper)
        try:
            hello = self.ctl.recv(deadline)
        except _VerifierDeadline:
            hello = None
        if not isinstance(hello, dict) or hello.get("op") != "ready":
            self.close()
            raise _ScopeHelperUnavailable(
                "the verification scope helper could not become a child subreaper"
                if isinstance(hello, dict) and hello.get("op") == "error"
                else "the verification scope helper did not start"
            )
        self.helper_pid = self.helper.pid

    def spawn(self, slot: int, argv: List[str], cwd: str, run_as: Optional[int], limits: List[List[Any]], deadline: float) -> _ScopedChild:
        fds = self.parent_fds[slot]
        if fds is None or self.ctl is None:
            raise OSError("verification scope slot already used")
        in_r, out_w = self.child_fds[slot]
        self.ctl.send({
            "op": "spawn", "argv": argv, "cwd": cwd, "env": minimal_verifier_env(),
            "stdin_fd": in_r, "stdout_fd": out_w, "run_as": run_as, "limits": limits,
        })
        reply = self.ctl.recv(deadline)
        if not isinstance(reply, dict) or reply.get("op") != "spawned" or type(reply.get("pid")) is not int:
            raise OSError("the verification scope helper could not spawn a child")
        self.parent_fds[slot] = None
        child = _ScopedChild(reply["pid"], os.fdopen(fds[0], "wb"), os.fdopen(fds[1], "rb"))
        self.children.append(child)
        return child

    def _close_parent_fds(self) -> None:
        for i, fds in enumerate(self.parent_fds):
            if fds is None:
                continue
            for fd in fds:
                try:
                    os.close(fd)
                except OSError:
                    pass
            self.parent_fds[i] = None

    def close(self) -> bool:
        """Kills the verification's whole subtree; ``True`` only when the helper confirmed it."""
        if self.closed:
            return False
        self.closed = True
        clean = False
        helper = self.helper
        if helper is not None and self.ctl is not None:
            self.ctl.send({"op": "finish"})
            try:
                reply = self.ctl.recv(time.monotonic() + 30.0)
            except _VerifierDeadline:
                reply = None
            clean = isinstance(reply, dict) and reply.get("op") == "done" and reply.get("clean") is True
            try:
                helper.wait(timeout=5)
            except subprocess.TimeoutExpired:
                clean = False
                helper.kill()
                helper.wait()
            if helper.returncode != 0:
                clean = False
            self.ctl.reader.join(timeout=2)
            self.ctl.close()
        self._close_parent_fds()
        return clean


def _sandbox_python() -> str:
    return os.path.realpath(sys.executable)


def bwrap_argv(bwrap: str, work_dir: str, inner: List[str]) -> List[str]:
    """bubblewrap prefix: no network, no host filesystem except a read-only runtime, one rw dir."""
    argv = [
        bwrap, "--unshare-all", "--die-with-parent", "--new-session",
        "--ro-bind", "/usr", "/usr",
        "--ro-bind-try", "/lib", "/lib", "--ro-bind-try", "/lib64", "/lib64", "--ro-bind-try", "/bin", "/bin",
        "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    ]
    prefix = os.path.realpath(sys.base_prefix)
    if not prefix.startswith("/usr/") and prefix != "/usr":
        argv += ["--ro-bind", prefix, prefix]
    exe_dir = os.path.dirname(_sandbox_python())
    if not exe_dir.startswith("/usr/") and not exe_dir.startswith(prefix):
        argv += ["--ro-bind", exe_dir, exe_dir]
    argv += ["--bind", work_dir, "/work", "--chdir", "/work", "--clearenv",
             "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "PYTHONDONTWRITEBYTECODE", "1",
             "--setenv", "LANG", "C.UTF-8", "--"]
    return argv + inner


class VerifierRuntime:
    """Scores completions with the approved deterministic verifiers under an explicit policy.

    ``policy`` keys: ``code_sandbox`` (``bwrap`` = required bubblewrap jail, default; ``rlimits`` =
    operator opt-in to process limits without a namespace jail, Linux only), ``z3_path``,
    ``unit_test_timeout_s``, ``smt_timeout_s``.

    ``python-unit-tests`` runs the completion and the dataset's unittest source in two separate
    jailed processes (see the design note above ``_RPC_CODEC``); every process either one starts,
    including setsid / double-fork daemons, is killed when the verification ends or times out.
    Under ``rlimits`` there is no filesystem isolation: completion code can read whatever the
    worker's user (or uid 65534 when the worker is root) can read, so use ``bwrap`` when the
    policy being trained may be adversarial.
    """

    def __init__(self, policy: Optional[Dict[str, Any]] = None) -> None:
        policy = policy or {}
        sandbox = policy.get("code_sandbox", "bwrap")
        if sandbox not in ("bwrap", "rlimits"):
            raise WorkerError("config_error", "verifier_policy.code_sandbox must be 'bwrap' or 'rlimits'")
        self.code_sandbox = sandbox
        self.z3_path = policy.get("z3_path") if isinstance(policy.get("z3_path"), str) and policy.get("z3_path") else None
        self.unit_test_timeout_s = int(policy.get("unit_test_timeout_s") or DEFAULT_UNIT_TEST_TIMEOUT_S)
        self.smt_timeout_s = int(policy.get("smt_timeout_s") or DEFAULT_SMT_TIMEOUT_S)
        self.bwrap_path = policy.get("bwrap_path") if isinstance(policy.get("bwrap_path"), str) else None
        self._z3_checked: Optional[str] = None
        self.formal_bridge = _parse_formal_bridge(policy.get("formal_bridge"))

    # -- availability -----------------------------------------------------------------------

    def resolve_z3(self) -> Optional[str]:
        cand = self.z3_path or shutil.which("z3")
        if not cand:
            return None
        rc, out, _err = run_bounded([cand, "-version"], "", 10, None)
        return cand if rc == 0 and "Z3" in out.upper() else None

    def resolve_bwrap(self) -> Optional[str]:
        if not sys.platform.startswith("linux"):
            return None
        cand = self.bwrap_path or shutil.which("bwrap")
        if not cand:
            return None
        import tempfile  # noqa: PLC0415

        with tempfile.TemporaryDirectory(prefix="forge-bwrap-probe-") as d:
            rc, out, _err = run_bounded(bwrap_argv(cand, d, [_sandbox_python(), "-I", "-c", "print('ok')"]), "", 20, d)
        return cand if rc == 0 and out.strip() == "ok" else None

    def unavailable_reason(self, verifier_id: str) -> Optional[str]:
        """Why a verifier cannot run here (``None`` when it can). Never falls back to the host."""
        if verifier_id in BRIDGE_SCORED_VERIFIERS and self.formal_bridge is None:
            return (
                f"{verifier_id} is scored by the Panel's FormalInvariantVerifier through a per-run loopback bridge, "
                "and this run has none (start GRPO from the Panel / ForgeService with a formal scorer)"
            )
        if verifier_id == "smt-unsat":
            if self._z3_checked is None:
                self._z3_checked = self.resolve_z3() or ""
            if not self._z3_checked:
                return "smt-unsat needs the z3 solver (set AGENT_OS_FORGE_Z3_BIN / AGENT_OS_Z3_BIN or put z3 on PATH)"
        if verifier_id in CODE_EXECUTING_VERIFIERS:
            if self.code_sandbox == "bwrap":
                if self.bwrap_path is None or not getattr(self, "_bwrap_ok", False):
                    found = self.resolve_bwrap()
                    self._bwrap_ok = found is not None
                    self.bwrap_path = found or self.bwrap_path
                if not getattr(self, "_bwrap_ok", False):
                    return (
                        f"{verifier_id} executes completions and the policy requires a bubblewrap sandbox, "
                        "which is unavailable on this machine (Linux + bwrap with user namespaces). "
                        "Set AGENT_OS_FORGE_CODE_VERIFIER_SANDBOX=rlimits to accept process limits only."
                    )
            elif not sys.platform.startswith("linux"):
                return (
                    f"{verifier_id} under the 'rlimits' policy needs Linux (child subreaper + non-dumpable "
                    f"verdict channel) to contain detached processes; unavailable on {sys.platform}"
                )
            elif os.geteuid() != 0 and os.environ.get("AGENT_OS_FORGE_ALLOW_UNSAFE_NONROOT_RLIMITS") != "1":
                return (
                    f"{verifier_id} under the 'rlimits' policy is refused when running as non-root because "
                    "completions execute as your user and can access open descriptors of other processes you own. "
                    "Use the default bubblewrap ('bwrap') sandbox, run as root, or explicitly set "
                    "AGENT_OS_FORGE_ALLOW_UNSAFE_NONROOT_RLIMITS=1 only for trusted completions."
                )
            elif os.geteuid() == 0 and not self._unprivileged_python_ok():
                return (
                    f"{verifier_id} under the 'rlimits' policy runs completions as uid {_UT_UNPRIVILEGED_UID} when the "
                    "worker is root, but that uid cannot execute the worker's Python interpreter"
                )
        return None

    def preflight(self, verifier_ids: "set[str]") -> None:
        for vid in sorted(verifier_ids):
            if vid not in GRPO_COMPLETION_VERIFIERS:
                raise WorkerError("dataset_error", f"unknown GRPO verifier {vid!r}")
            reason = self.unavailable_reason(vid)
            if reason:
                raise Unsupported(f"GRPO verifier unavailable: {reason}")

    # -- scoring ----------------------------------------------------------------------------

    def _unit_test_child_argv(self, program: str, work_dir: str) -> List[str]:
        inner = [_sandbox_python(), "-I", "-B", "-c", program]
        return bwrap_argv(self.bwrap_path or "bwrap", work_dir, inner) if self.code_sandbox == "bwrap" else inner

    def _unit_test_child_limits(self, run_as: Optional[int]) -> List[List[Any]]:
        nproc_uid = run_as if run_as is not None else os.getuid()
        nproc = _uid_task_count(nproc_uid) + _UT_NPROC_ALLOWANCE if sys.platform.startswith("linux") else None
        return _posix_limit_list(self.unit_test_timeout_s + 1, 1024 * 1024 * 1024, nproc)

    def _solution_uid(self) -> Optional[int]:
        """uid for the solution host when the worker is root (RLIMIT_NPROC does not bound root).

        ``rlimits``: always uid 65534. ``bwrap``: uid 65534 when that uid can start the jail
        (unprivileged user namespaces); otherwise the jail runs as root as before (its pid
        namespace still contains every process it starts, but forks are then not counted)."""
        if os.name != "posix" or os.geteuid() != 0:
            return None
        if self.code_sandbox == "rlimits":
            return _UT_UNPRIVILEGED_UID
        return _UT_UNPRIVILEGED_UID if self._unprivileged_bwrap_ok() else None

    def _unprivileged_bwrap_ok(self) -> bool:
        """bwrap as root: can uid 65534 start the same jail over a chowned work dir? (cached)"""
        cached = getattr(self, "_unpriv_bwrap_ok", None)
        if cached is not None:
            return bool(cached)
        import tempfile  # noqa: PLC0415

        ok = False
        d = tempfile.mkdtemp(prefix="forge-bwrap-uid-probe-")
        try:
            os.chown(d, _UT_UNPRIVILEGED_UID, _UT_UNPRIVILEGED_UID)
            proc = subprocess.run(  # noqa: S603
                self._unit_test_child_argv("print('ok')", d),
                capture_output=True, text=True, timeout=20, cwd=d, env=minimal_verifier_env(),
                user=_UT_UNPRIVILEGED_UID, group=_UT_UNPRIVILEGED_UID, extra_groups=[], start_new_session=True,
            )
            ok = proc.returncode == 0 and proc.stdout.strip() == "ok"
        except (OSError, subprocess.SubprocessError, ValueError):
            ok = False
        finally:
            shutil.rmtree(d, ignore_errors=True)
        self._unpriv_bwrap_ok = ok
        return ok

    def _unprivileged_python_ok(self) -> bool:
        """rlimits as root: can uid 65534 run the sandbox interpreter? (cached)"""
        cached = getattr(self, "_unpriv_ok", None)
        if cached is not None:
            return bool(cached)
        ok = False
        try:
            proc = subprocess.run(  # noqa: S603
                [_sandbox_python(), "-I", "-c", "print('ok')"],
                capture_output=True, text=True, timeout=20, cwd="/", env=minimal_verifier_env(),
                user=_UT_UNPRIVILEGED_UID, group=_UT_UNPRIVILEGED_UID, extra_groups=[], start_new_session=True,
            )
            ok = proc.returncode == 0 and proc.stdout.strip() == "ok"
        except (OSError, subprocess.SubprocessError, ValueError):
            ok = False
        self._unpriv_ok = ok
        return ok

    def run_python_unit_tests(self, completion: str, test_source: str) -> float:
        """Split-process unit-test verifier (see the design note above ``_RPC_CODEC``).

        Both children run under one ``VerifierProcessScope`` (a dedicated subreaper helper), which
        kills exactly their process tree afterwards. When the helper cannot start, or does not
        confirm the sweep (a same-uid solution killed it), the run fails closed with
        ``verifier_unavailable`` instead of scoring."""
        import secrets  # noqa: PLC0415
        import tempfile  # noqa: PLC0415

        if os.name != "posix" or self.unavailable_reason("python-unit-tests"):
            return 0.0
        code = extract_code_block(completion, ("python", "py", "python3"))
        nonce = secrets.token_hex(16)
        deadline = time.monotonic() + self.unit_test_timeout_s
        if self.code_sandbox == "rlimits":
            # Same-uid completion code must not open this worker's pipes via /proc/<pid>/fd.
            _linux_prctl(PR_SET_DUMPABLE, 0)
        run_as = self._solution_uid()
        tdir = tempfile.mkdtemp(prefix="forge-ut-tests-")
        mdir = tempfile.mkdtemp(prefix="forge-ut-solution-")
        chans: List[_LineChannel] = []
        scope: Optional[VerifierProcessScope] = None
        clean = True
        try:
            try:
                scope = VerifierProcessScope(2, time.monotonic() + 30.0)
            except _ScopeHelperUnavailable as exc:
                raise WorkerError("verifier_unavailable", f"python-unit-tests: {exc}") from exc
            score = self._relay_unit_tests(scope, chans, code, test_source, nonce, deadline, tdir, mdir, run_as)
        finally:
            if scope is not None:
                clean = scope.close()
            for ch in chans:
                ch.reader.join(timeout=2)
                if not ch.reader.is_alive():
                    ch.close()
                else:
                    ch.out.put(None)
            shutil.rmtree(tdir, ignore_errors=True)
            shutil.rmtree(mdir, ignore_errors=True)
        if not clean:
            raise WorkerError(
                "verifier_unavailable",
                "python-unit-tests: the verification scope helper did not confirm that every process the "
                "verification started was killed (was it killed by the solution?); refusing to score",
            )
        return score

    def _relay_unit_tests(
        self, scope: VerifierProcessScope, chans: List[_LineChannel], code: str, test_source: str,
        nonce: str, deadline: float, tdir: str, mdir: str, run_as: Optional[int],
    ) -> float:
        try:
            harness = scope.spawn(0, self._unit_test_child_argv(_UNIT_TEST_HARNESS, tdir), tdir, None,
                                  self._unit_test_child_limits(None), deadline)
            tch = _LineChannel(harness)  # type: ignore[arg-type]
            chans.append(tch)
            tch.send({"nonce": nonce, "tests": test_source})
            ready = tch.recv(deadline)
            if not isinstance(ready, dict) or ready.get("op") != "ready" or ready.get("nonce") != nonce:
                return 0.0
            if run_as is not None:
                os.chown(mdir, run_as, run_as)
            host = scope.spawn(1, self._unit_test_child_argv(_SOLUTION_HOST, mdir), mdir, run_as,
                               self._unit_test_child_limits(run_as), deadline)
            mch = _LineChannel(host)  # type: ignore[arg-type]
            chans.append(mch)
            mch.send({"source": code})
            calls = 0
            while True:
                msg = tch.recv(deadline)
                if not isinstance(msg, dict) or msg.get("nonce") != nonce:
                    return 0.0
                op = msg.get("op")
                if op == "result":
                    tests, ran = msg.get("tests"), msg.get("ran")
                    ok = (
                        msg.get("pass") is True
                        and type(tests) is int
                        and tests > 0
                        and type(ran) is int
                        and ran == tests
                    )
                    return 1.0 if ok else 0.0
                req = msg.get("req")
                calls += 1
                if op != "rpc" or not isinstance(req, dict) or calls > _UT_MAX_CALLS:
                    return 0.0
                mch.send(req)
                reply = mch.recv(deadline)
                if not isinstance(reply, dict):
                    reply = {"id": req.get("id"), "exc": {"type": "RuntimeError", "msg": "the solution process exited or sent a malformed reply"}}
                tch.send(reply)
        except _VerifierDeadline:
            return 0.0
        except (OSError, ValueError, subprocess.SubprocessError):
            return 0.0

    def run_smt_unsat(self, completion: str, template: str) -> float:
        z3 = self._z3_checked if self._z3_checked else self.resolve_z3()
        if not z3:
            return 0.0
        term = extract_code_block(completion, ("smt2", "smt", "smtlib", "lisp")).strip()
        if not is_single_smt_term(term) or template.count(SMT_PLACEHOLDER) != 1:
            return 0.0
        script = template.replace(SMT_PLACEHOLDER, term)
        rc, out, _err = run_bounded([z3, "-smt2", "-in", f"-T:{self.smt_timeout_s}"], script, self.smt_timeout_s + 5, None)
        return 1.0 if rc is not None and out.strip() == "unsat" else 0.0

    def run_formal_invariant(self, completion: str, spec: str) -> float:
        """POSTs the completion to the run's formal reward bridge; any transport failure aborts the run."""
        import urllib.error  # noqa: PLC0415
        import urllib.request  # noqa: PLC0415

        bridge = self.formal_bridge
        if bridge is None:
            raise Unsupported("GRPO verifier unavailable: formal-invariant has no formal reward bridge")
        body = json.dumps({"spec": spec, "completion": completion}).encode("utf-8")
        req = urllib.request.Request(
            bridge["url"],
            data=body,
            method="POST",
            headers={"Content-Type": "application/json", "Authorization": "Bearer " + bridge["token"]},
        )
        # Loopback only: never route through a proxy from the environment.
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(req, timeout=bridge["timeout_s"]) as resp:
                data = json.loads(resp.read(1024 * 1024).decode("utf-8"))
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                detail = json.loads(exc.read(64 * 1024).decode("utf-8")).get("error", "")
            except Exception:  # noqa: BLE001
                pass
            raise WorkerError("verifier_unavailable", f"formal reward bridge refused a completion (HTTP {exc.code}): {detail}") from exc
        except (urllib.error.URLError, OSError, ValueError) as exc:
            raise WorkerError("verifier_unavailable", f"formal reward bridge is unreachable: {exc}") from exc
        reward = data.get("reward") if isinstance(data, dict) else None
        if isinstance(reward, bool) or not isinstance(reward, (int, float)) or not (0.0 <= float(reward) <= 1.0):
            raise WorkerError("verifier_unavailable", "formal reward bridge returned no valid reward")
        return float(reward)

    def run_repo_patch_test(self, completion: str, spec_raw: str) -> float:
        """Scores a sampled repository-patch completion inside a fresh isolated temporary fork.

        Verifies and materializes either the immutable Golden Snapshot manifest (``spec['snapshot']``)
        or explicit inline baseline files (``spec['files']``) into a fresh working copy, applies
        ``=== FILE: <relpath> === ... === END FILE ===`` edits strictly inside the temp fork,
        compares final edited file bytes against the original baseline digests to require a real
        net change with zero rejected/traversal paths, and executes the allowlisted
        ``verificationCommand`` with a stripped secret-free environment and timeout.

        Broken, tampered, or missing snapshot fixtures fail closed with ``WorkerError`` instead of
        silently becoming zero-reward learning signals. Plain text answers, failing edits, path-escape
        attempts, and net-unchanged submissions score 0.0.
        """
        import hashlib  # noqa: PLC0415
        import tempfile  # noqa: PLC0415

        spec = _validate_repo_patch_spec(spec_raw, 1, verify_snapshot_disk=False)
        cmd: List[str] = [str(c) for c in spec["verificationCommand"]]
        timeout_s = max(1.0, min(30.0, float(spec.get("timeoutMs", 15000)) / 1000.0))

        raw_bin = cmd[0].strip()
        bin_lower = raw_bin.lower()
        if bin_lower in ("python", "python3"):
            resolved_bin = sys.executable
        else:
            resolved_bin = shutil.which(raw_bin) or ""
        if not resolved_bin:
            raise WorkerError("verifier_unavailable", f"repo-patch-test runner {raw_bin!r} is unavailable")

        fork_dir = tempfile.mkdtemp(prefix="forge-grpo-repo-")
        try:
            fork_real = os.path.realpath(fork_dir)
            baseline_bytes: Dict[str, bytes] = {}
            if spec.get("snapshot") is not None:
                baseline_bytes = _load_and_verify_repo_patch_snapshot(
                    spec["snapshot"],
                    1,
                    cmd=cmd,
                    materialize_dir=fork_real,
                    error_code="verifier_unavailable",
                )
            else:
                files: Dict[str, str] = spec["files"]
                for rel, content in files.items():
                    norm_rel = _canonicalize_repo_patch_rel_path(rel)
                    target_path = os.path.realpath(os.path.join(fork_real, *norm_rel.split("/")))
                    if os.path.commonpath([fork_real, target_path]) != fork_real or target_path == fork_real:
                        raise WorkerError("verifier_unavailable", f"repo-patch-test baseline path {rel!r} escaped fork")
                    os.makedirs(os.path.dirname(target_path), exist_ok=True)
                    raw_bytes = content.encode("utf-8")
                    with open(target_path, "wb") as fh:
                        fh.write(raw_bytes)
                    baseline_bytes[norm_rel] = raw_bytes

            applied_total = 0
            touched_paths: List[str] = []
            touched_seen: set[str] = set()
            for match in REPO_PATCH_FILE_BLOCK_RE.finditer(completion):
                raw_rel = _canonicalize_repo_patch_rel_path(match.group(1) or "")
                body = match.group(2) or ""
                if not _is_safe_repo_patch_rel_path(raw_rel):
                    return 0.0
                parts = raw_rel.split("/")
                cursor = fork_real
                for part in parts:
                    cursor = os.path.join(cursor, part)
                    if os.path.islink(cursor):
                        return 0.0
                target_path = os.path.realpath(os.path.join(fork_real, *parts))
                if os.path.commonpath([fork_real, target_path]) != fork_real or target_path == fork_real:
                    return 0.0
                os.makedirs(os.path.dirname(target_path), exist_ok=True)
                with open(target_path, "wb") as fh:
                    fh.write(body.encode("utf-8"))
                applied_total += 1
                if raw_rel not in touched_seen:
                    touched_seen.add(raw_rel)
                    touched_paths.append(raw_rel)

            # Compare FINAL edited bytes against the original snapshot files to require a real net change!
            net_changed = 0
            for rel in touched_paths:
                target_path = os.path.realpath(os.path.join(fork_real, *rel.split("/")))
                if os.path.isfile(target_path):
                    with open(target_path, "rb") as fh:
                        final_bytes = fh.read()
                    if _is_meaningful_net_change(baseline_bytes.get(rel), final_bytes):
                        net_changed += 1

            # Plain text, missing FILE blocks, or zero-net-change submissions must never score > 0!
            if applied_total == 0 or net_changed == 0:
                return 0.0

            safe_env: Dict[str, str] = {"CI": "1"}
            for key in ("PATH", "Path", "HOME", "USERPROFILE", "TMP", "TEMP", "TMPDIR", "SYSTEMROOT", "SystemRoot", "COMSPEC", "ComSpec", "LANG"):
                val = os.environ.get(key)
                if val is not None:
                    safe_env[key] = val

            popen_kw: Dict[str, Any] = {
                "cwd": fork_real,
                "env": safe_env,
                "stdin": subprocess.DEVNULL,
                "stdout": subprocess.PIPE,
                "stderr": subprocess.PIPE,
            }
            if os.name == "posix":
                popen_kw["start_new_session"] = True
            proc = subprocess.Popen([resolved_bin] + cmd[1:], **popen_kw)  # noqa: S603
            try:
                proc.communicate(timeout=timeout_s)
            except subprocess.TimeoutExpired:
                if os.name == "posix":
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except OSError:
                        proc.kill()
                else:
                    proc.kill()
                try:
                    proc.communicate(timeout=5)
                except Exception:  # noqa: BLE001
                    pass
                return 0.0
            return 1.0 if proc.returncode == 0 else 0.0
        except WorkerError:
            raise
        except (OSError, ValueError, subprocess.SubprocessError):
            return 0.0
        finally:
            shutil.rmtree(fork_dir, ignore_errors=True)

    def score(self, verifier_id: str, completion: Any, assertions: List[str]) -> float:
        text = completion_text(completion)
        if not isinstance(assertions, list) or len(assertions) != 1 or not isinstance(assertions[0], str):
            return 0.0
        arg = assertions[0]
        if verifier_id == "exact-answer":
            return verify_exact_answer(text, arg)
        if verifier_id == "regex-full-match":
            return verify_regex_full_match(text, arg)
        if verifier_id == "json-schema":
            return verify_json_schema(text, arg)
        if verifier_id == "python-unit-tests":
            return self.run_python_unit_tests(text, arg)
        if verifier_id == "smt-unsat":
            return self.run_smt_unsat(text, arg)
        if verifier_id == "formal-invariant":
            return self.run_formal_invariant(text, arg)
        if verifier_id == "repo-patch-test":
            return self.run_repo_patch_test(text, arg)
        raise WorkerError("dataset_error", f"unknown GRPO verifier {verifier_id!r}")


class RewardVarianceGuard:
    """Fails GRPO when rewards carry no learning signal.

    GRPO's advantage is ``reward - mean(group)``: when every completion of every prompt group gets
    the same reward, the policy gradient is exactly zero. ``observe`` raises ``no_learning_signal``
    after ``patience`` consecutive reward batches with zero spread in every group;
    ``assert_learning_signal`` raises at the end of a run that never had any spread.
    """

    def __init__(self, num_generations: int, patience: int) -> None:
        self.num_generations = max(2, int(num_generations))
        self.patience = max(0, int(patience))
        self.batches = 0
        self.consecutive_flat = 0
        self.signal_batches = 0

    def _groups(self, keys: Optional[List[str]], rewards: List[float]) -> List[List[float]]:
        if keys and len(keys) == len(rewards):
            grouped: Dict[str, List[float]] = {}
            for k, r in zip(keys, rewards):
                grouped.setdefault(k, []).append(r)
            return list(grouped.values())
        g = self.num_generations
        return [rewards[i : i + g] for i in range(0, len(rewards), g)]

    def observe(self, keys: Optional[List[str]], rewards: List[float]) -> bool:
        groups = self._groups(keys, rewards)
        has_signal = any(len(v) >= 2 and (max(v) - min(v)) > 1e-12 for v in groups)
        self.batches += 1
        if has_signal:
            self.signal_batches += 1
            self.consecutive_flat = 0
        else:
            self.consecutive_flat += 1
            if self.patience and self.consecutive_flat >= self.patience:
                raise WorkerError(
                    "no_learning_signal",
                    f"GRPO reward spread was zero in every prompt group for {self.consecutive_flat} consecutive "
                    "reward batches (zero advantage, zero policy gradient); refusing to report a trained model",
                )
        return has_signal

    def assert_learning_signal(self) -> None:
        if self.signal_batches == 0:
            raise WorkerError(
                "no_learning_signal",
                f"GRPO rewards never differed within any prompt group across {self.batches} reward batches; "
                "the run produced no policy gradient",
            )


def _prompt_key(prompt: Any) -> str:
    return prompt if isinstance(prompt, str) else json.dumps(prompt, sort_keys=True, default=str)


def make_grpo_reward(runtime: VerifierRuntime, guard: RewardVarianceGuard) -> Any:
    """trl reward function: per-completion deterministic verifier scores + the variance guard."""

    def forge_verifier_reward(
        prompts: Optional[List[Any]] = None,
        completions: Optional[List[Any]] = None,
        verifier_id: Optional[List[str]] = None,
        expected_assertions: Optional[List[List[str]]] = None,
        **_: Any,
    ) -> List[float]:
        comps = list(completions or [])
        if not verifier_id or not expected_assertions or len(verifier_id) != len(comps) or len(expected_assertions) != len(comps):
            raise WorkerError("training_error", "GRPO reward received completions without matching verifier columns")
        scores = [runtime.score(verifier_id[i], comps[i], expected_assertions[i]) for i in range(len(comps))]
        keys = [_prompt_key(p) for p in prompts] if prompts is not None and len(prompts) == len(comps) else None
        guard.observe(keys, scores)
        return scores

    forge_verifier_reward.__name__ = "forge_verifier_reward"
    return forge_verifier_reward


GRPO_STATIC_REWARD_KEYS = ("reward", "reward_score", "rewardScore")


def classify_row(obj: Any, lineno: int) -> "tuple[str, Dict[str, Any]]":
    """Classifies one dataset row (pure; no torch).

    Classification is by explicit, unambiguous keys so a row can never silently change method:

    * ``messages`` -> chat SFT;
    * ``prompt`` + ``chosen`` + ``rejected`` -> preference (DPO / ORPO);
    * ``prompt`` + ``verifierId`` -> GRPO (needs ``expectedAssertions``; static rewards are refused);
    * ``text`` -> text SFT; ``prompt`` + ``completion`` -> prompt/completion SFT (a stray
      ``reward`` key on such a row is ignored, it never turns the row into GRPO);
    * a ``prompt`` row carrying only a static ``reward`` / ``reward_score`` is refused: GRPO needs a
      verifier that scores each sampled completion.
    """
    if not isinstance(obj, dict):
        raise WorkerError("dataset_error", f"line {lineno}: row must be an object")
    if "messages" in obj:
        return "messages", {"messages": _validate_messages(obj["messages"], lineno)}
    prompt = obj.get("prompt")
    if isinstance(prompt, str) and isinstance(obj.get("chosen"), str) and isinstance(obj.get("rejected"), str):
        return "preference", {"prompt": prompt, "chosen": obj["chosen"], "rejected": obj["rejected"]}
    verifier_raw = obj.get("verifierId", obj.get("verifier_id"))
    if isinstance(prompt, str) and verifier_raw is not None:
        if any(k in obj for k in GRPO_STATIC_REWARD_KEYS):
            raise WorkerError(
                "dataset_error",
                f"line {lineno}: GRPO rows must not carry a static reward; the verifier scores every sampled completion",
            )
        if not isinstance(verifier_raw, str) or not verifier_raw:
            raise WorkerError("dataset_error", f"line {lineno}: GRPO verifierId must be a non-empty string")
        raw_assertions = obj.get("expectedAssertions", obj.get("expected_assertions"))
        if not isinstance(raw_assertions, list) or not all(isinstance(a, str) for a in raw_assertions):
            raise WorkerError("dataset_error", f"line {lineno}: GRPO expectedAssertions must be a string list")
        validate_verifier_row(verifier_raw, raw_assertions, lineno)
        return "grpo", {"prompt": prompt, "verifier_id": verifier_raw, "expected_assertions": list(raw_assertions)}
    if isinstance(obj.get("text"), str):
        return "text", {"text": obj["text"]}
    if isinstance(prompt, str) and isinstance(obj.get("completion"), str):
        return "prompt", {"prompt": prompt, "completion": obj["completion"]}
    if isinstance(prompt, str) and any(k in obj for k in GRPO_STATIC_REWARD_KEYS):
        raise WorkerError(
            "dataset_error",
            f"line {lineno}: static reward rows are refused for GRPO; rows need an approved verifierId and expectedAssertions",
        )
    raise WorkerError("dataset_error", f"line {lineno}: unsupported row format")


def load_rows(path: Path) -> List[Dict[str, Any]]:
    """Reads a training JSONL file. Every row must classify to the same kind (see ``classify_row``)."""
    if not path.is_file():
        raise WorkerError("dataset_error", f"dataset file not found: {path}")
    rows: List[Dict[str, Any]] = []
    kind: Optional[str] = None
    with open(path, "r", encoding="utf-8") as fh:
        for lineno, line in enumerate(fh, start=1):
            if len(line) > MAX_LINE_CHARS:
                raise WorkerError("dataset_error", f"line {lineno}: row too large")
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
            except ValueError as exc:
                raise WorkerError("dataset_error", f"line {lineno}: invalid JSON ({exc})") from exc
            row_kind, row = classify_row(obj, lineno)
            if kind is None:
                kind = row_kind
            elif kind != row_kind:
                raise WorkerError("dataset_error", f"line {lineno}: mixed row formats ({kind} vs {row_kind})")
            rows.append(row)
            if len(rows) > MAX_DATASET_ROWS:
                raise WorkerError("dataset_error", "dataset exceeds the row limit")
    if not rows:
        raise WorkerError("dataset_error", "dataset has no rows")
    return rows


def rows_kind(rows: List[Dict[str, Any]]) -> str:
    first = rows[0]
    if "messages" in first:
        return "messages"
    if "chosen" in first and "rejected" in first:
        return "preference"
    if "verifier_id" in first:
        return "grpo"
    if "text" in first:
        return "text"
    return "prompt"


def check_rows_for_method(method: str, rows: List[Dict[str, Any]]) -> None:
    """Refuses a dataset whose row kind does not match the training method (pure)."""
    kind = rows_kind(rows)
    if method in ("DPO", "ORPO") and kind != "preference":
        raise WorkerError("dataset_error", f"{method} requires preference rows with prompt, chosen, and rejected fields")
    if method == "GRPO" and kind != "grpo":
        raise WorkerError("dataset_error", "GRPO requires rows with prompt, an approved verifierId and expectedAssertions")
    if method in ("LoRA", "QLoRA") and kind not in ("messages", "text", "prompt"):
        raise WorkerError("dataset_error", f"{method} SFT requires messages, text, or prompt/completion rows")


def chatml(messages: List[Dict[str, str]], add_generation_prompt: bool = False) -> str:
    text = "".join(f"<|im_start|>{m['role']}\n{m['content']}<|im_end|>\n" for m in messages)
    return text + ("<|im_start|>assistant\n" if add_generation_prompt else "")


def prompt_text(row: Dict[str, Any], tokenizer: Any) -> str:
    if "messages" in row:
        msgs = row["messages"][:-1] or row["messages"][:1]
        if getattr(tokenizer, "chat_template", None):
            return tokenizer.apply_chat_template(msgs, add_generation_prompt=True, tokenize=False)
        return chatml(msgs, add_generation_prompt=True)
    if "prompt" in row:
        return row["prompt"]
    return row["text"][:64]


def target_spec(lora: Dict[str, Any]) -> Any:
    targets = lora.get("target_modules")
    if not isinstance(targets, list) or not targets or not all(
        isinstance(t, str) and TARGET_MODULE_RE.match(t) for t in targets
    ):
        raise WorkerError("config_error", "lora.target_modules invalid")
    if lora.get("freeze_routed_experts") is True:
        # MoE-safe: never attach adapters to routed experts; shared experts / backbone stay trainable.
        alternatives = "|".join(re.escape(t) for t in targets)
        return rf"^(?!.*\.experts\.)(?!.*\.switch_mlp\.).*(?:^|\.)(?:{alternatives})$"
    return list(targets)


def _train_hparams(cfg: Dict[str, Any]) -> Dict[str, Any]:
    lora = _req(cfg, "lora", dict)
    max_steps = _int_in(cfg, "max_steps", 1, 100_000)
    hp = {
        "method": _req(cfg, "method", str),
        "rank": _int_in(lora, "rank", 1, 256),
        "alpha": _float_in(lora, "alpha", 1e-9, 1024.0),
        "dropout": _float_in(lora, "dropout", 0.0, 0.5),
        "targets": target_spec(lora),
        "freeze_routed_experts": lora.get("freeze_routed_experts") is True,
        "target_names": list(lora["target_modules"]),
        "learning_rate": _float_in(cfg, "learning_rate", 1e-7, 1e-2),
        "max_steps": max_steps,
        "save_steps": min(_int_in(cfg, "save_steps", 1, 100_000), max_steps),
        "seed": _int_in(cfg, "seed", 0, 2**31 - 1),
        "batch_size": _int_in(cfg, "batch_size", 1, 64),
        "grad_accum": _int_in(cfg, "gradient_accumulation_steps", 1, 256),
        "max_seq_length": _int_in(cfg, "max_seq_length", 64, 32768),
        "warmup_steps": _int_in(cfg, "warmup_steps", 0, 10_000),
        "epochs": _int_in(cfg, "epochs", 1, 100),
    }
    backend = cfg["backend"]
    if hp["method"] not in METHODS_BY_BACKEND[backend]:
        raise Unsupported(
            f"method {hp['method']} is not implemented by the local worker on {backend} "
            f"(available: {', '.join(METHODS_BY_BACKEND[backend])})"
        )
    if hp["method"] == "GRPO":
        hp.update(grpo_settings(cfg, hp))
    return hp


def grpo_settings(cfg: Dict[str, Any], hp: Dict[str, Any]) -> Dict[str, Any]:
    """GRPO-specific settings, validated the same way as the TypeScript supervisor (pure)."""
    num_generations = _int_in(cfg, "num_generations", 2, 64)
    effective = hp["batch_size"] * hp["grad_accum"]
    if effective % num_generations != 0:
        raise WorkerError(
            "config_error",
            f"batch_size * gradient_accumulation_steps ({effective}) must be divisible by num_generations ({num_generations})",
        )
    max_completion = max(32, min(1024, hp["max_seq_length"] // 2))
    max_prompt = hp["max_seq_length"] - max_completion
    if max_prompt < 32:
        raise WorkerError("config_error", "max_seq_length leaves no room for the GRPO prompt")
    patience_raw = cfg.get("grpo_zero_signal_patience", 8)
    if isinstance(patience_raw, bool) or not isinstance(patience_raw, int) or not 0 <= patience_raw <= 100_000:
        raise WorkerError("config_error", "config field 'grpo_zero_signal_patience' out of range [0, 100000]")
    policy = cfg.get("verifier_policy") or {}
    if not isinstance(policy, dict):
        raise WorkerError("config_error", "config field 'verifier_policy' must be an object")
    return {
        "num_generations": num_generations,
        "max_completion_length": max_completion,
        "max_prompt_length": max_prompt,
        "zero_signal_patience": patience_raw,
        "verifier_policy": policy,
    }


# ---------------------------------------------------------------------------------------------
# Torch (ROCm / CUDA) recipe: transformers + peft + trl SFT
# ---------------------------------------------------------------------------------------------


def require_torch_device(backend: str, torch: Any) -> None:
    hip = getattr(torch.version, "hip", None)
    cuda = getattr(torch.version, "cuda", None)
    if backend == "rocm-peft" and not hip:
        raise Unsupported("rocm-peft requires a PyTorch ROCm (HIP) build; torch.version.hip is not set")
    if backend == "unsloth-cuda" and (not cuda or hip):
        raise Unsupported("unsloth-cuda requires a PyTorch CUDA build; torch.version.cuda is not set")
    if not torch.cuda.is_available() or torch.cuda.device_count() < 1:
        raise Unsupported(f"{backend}: no GPU device is visible to PyTorch")


def _torch_model_kwargs(torch: Any, backend: str, method: str) -> Dict[str, Any]:
    bf16 = False
    try:
        bf16 = bool(torch.cuda.is_bf16_supported())
    except Exception:
        bf16 = False
    dtype = torch.bfloat16 if bf16 else torch.float16
    kwargs: Dict[str, Any] = {"torch_dtype": dtype, "low_cpu_mem_usage": True, "device_map": {"": 0}}
    if method == "QLoRA":
        if backend != "unsloth-cuda":
            raise Unsupported("QLoRA needs bitsandbytes CUDA kernels; use LoRA on this backend")
        from transformers import BitsAndBytesConfig  # noqa: PLC0415

        kwargs["quantization_config"] = BitsAndBytesConfig(
            load_in_4bit=True,
            bnb_4bit_quant_type="nf4",
            bnb_4bit_use_double_quant=True,
            bnb_4bit_compute_dtype=dtype,
        )
    elif backend == "rocm-peft":
        log("ROCm: LoRA in %s (bitsandbytes ROCm is not in the reviewed pin set; QLoRA disabled)" % ("bf16" if bf16 else "fp16"))
    return {"kwargs": kwargs, "bf16": bf16}


def count_batch_tokens(inputs: Any) -> int:
    """Real (non-padding) tokens in one collated batch: attention-mask sums, else input-id sizes."""
    if not isinstance(inputs, dict):
        return 0
    total = 0
    for key, value in inputs.items():
        if isinstance(key, str) and key.endswith("attention_mask") and hasattr(value, "sum"):
            try:
                total += int(value.sum().item() if hasattr(value.sum(), "item") else value.sum())
            except Exception:  # noqa: BLE001
                continue
    if total:
        return total
    for key, value in inputs.items():
        if isinstance(key, str) and key.endswith("input_ids"):
            numel = getattr(value, "numel", None)
            try:
                total += int(numel()) if callable(numel) else len(value)
            except Exception:  # noqa: BLE001
                continue
    return total


class BatchTokenCounter:
    """Counts tokens of the batches a Trainer actually trains on (preference methods)."""

    def __init__(self) -> None:
        self.total = 0

    def add(self, inputs: Any) -> None:
        self.total += count_batch_tokens(inputs)

    def wrap_training_step(self, trainer: Any) -> None:
        original = trainer.training_step

        def training_step(model: Any, inputs: Any, *args: Any, **kwargs: Any) -> Any:
            self.add(inputs)
            return original(model, inputs, *args, **kwargs)

        trainer.training_step = training_step


def enable_cached_generation(model: Any) -> None:
    """Rollouts with a KV cache although training uses gradient checkpointing.

    transformers disables ``use_cache`` whenever gradient checkpointing is on and the module is in
    train mode, which would make every GRPO rollout recompute the whole prefix per token. Generation
    runs under ``no_grad``, so the base model is switched to eval mode for the duration of
    ``generate`` (cache on, dropout off) and restored afterwards; training steps are unaffected.
    """
    original = model.generate

    def generate_with_cache(*args: Any, **kwargs: Any) -> Any:
        was_training = bool(getattr(model, "training", False))
        kwargs.setdefault("use_cache", True)
        if was_training:
            model.eval()
        try:
            return original(*args, **kwargs)
        finally:
            if was_training:
                model.train()

    model.generate = generate_with_cache


def _train_or_resume(trainer: Any, cfg: Dict[str, Any]) -> None:
    """Restore only full trainer state staged by the supervisor for this run."""
    if "resume_from_checkpoint" not in cfg:
        trainer.train()
        return
    step = cfg.get("resume_step")
    if type(step) is not int or step <= 0:
        raise ValueError("Invalid resume step")
    run_dir = _abs_path(cfg, "output_dir").parent.resolve()
    expected = run_dir / "resume" / f"checkpoint-{step}"
    path = _abs_path(cfg, "resume_from_checkpoint")
    if path.resolve() != expected or not path.is_dir():
        raise ValueError("Checkpoint must be staged in the current run")
    for name in ("trainer_state.json", "adapter_config.json", "adapter_model.safetensors",
                 "optimizer.pt", "scheduler.pt", "rng_state.pth"):
        item = path / name
        if item.is_symlink() or not item.is_file() or not item.stat().st_size:
            raise ValueError("Incomplete training checkpoint")
    with (path / "trainer_state.json").open(encoding="utf-8") as stream:
        if json.load(stream).get("global_step") != step:
            raise ValueError("Checkpoint step mismatch")
    trainer.train(resume_from_checkpoint=str(path))


def train_torch(cfg: Dict[str, Any]) -> None:
    backend = cfg["backend"]
    hp = _train_hparams(cfg)
    base = _base_model(cfg)
    rows = load_rows(_abs_path(cfg, "dataset_train_path"))
    out_dir = _abs_path(cfg, "output_dir")
    ckpt_dir = out_dir / "checkpoints"
    adapter_dir = out_dir / "adapter"
    ckpt_dir.mkdir(parents=True, exist_ok=True)

    method = hp["method"]
    check_rows_for_method(method, rows)
    verifier_runtime: Optional[VerifierRuntime] = None
    if method == "GRPO":
        # Every verifier the dataset names must be runnable here before torch is imported or any
        # model is loaded: an unavailable verifier stops the run (``unsupported``) with the reason.
        verifier_runtime = VerifierRuntime(hp["verifier_policy"])
        verifier_runtime.preflight({r["verifier_id"] for r in rows})

    try:
        import torch  # noqa: PLC0415
    except Exception as exc:
        raise Unsupported(f"PyTorch is not importable in the worker environment: {_short(exc, 300)}") from exc
    require_torch_device(backend, torch)

    from datasets import Dataset  # noqa: PLC0415
    from peft import LoraConfig, PeftModel  # noqa: PLC0415
    from transformers import AutoModelForCausalLM, AutoTokenizer, TrainerCallback  # noqa: PLC0415

    torch.manual_seed(hp["seed"])
    tokenizer = AutoTokenizer.from_pretrained(base)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token
    if method in ("LoRA", "QLoRA") and "messages" in rows[0] and not getattr(tokenizer, "chat_template", None):
        log("tokenizer has no chat template; rendering ChatML text")
        train_rows = [{"text": chatml(r["messages"])} for r in rows]
    else:
        train_rows = rows
    dataset = Dataset.from_list(train_rows)

    mk = _torch_model_kwargs(torch, backend, method)
    model = AutoModelForCausalLM.from_pretrained(base, **mk["kwargs"])
    model.config.use_cache = False  # training forward passes (gradient checkpointing)
    if method == "GRPO":
        enable_cached_generation(model)
    if method == "QLoRA":
        from peft import prepare_model_for_kbit_training  # noqa: PLC0415

        model = prepare_model_for_kbit_training(model, use_gradient_checkpointing=True)

    peft_config = LoraConfig(
        r=hp["rank"],
        lora_alpha=hp["alpha"],
        lora_dropout=hp["dropout"],
        target_modules=hp["targets"],
        bias="none",
        task_type="CAUSAL_LM",
    )

    batch_tokens = BatchTokenCounter()

    class TelemetryCallback(TrainerCallback):  # type: ignore[misc]
        def __init__(self) -> None:
            self.last_t = time.monotonic()
            self.last_tokens = 0

        def on_log(self, args: Any, state: Any, control: Any, logs: Any = None, **kwargs: Any) -> None:
            logs = logs or {}
            if "loss" not in logs:
                return
            now = time.monotonic()
            # Preference batches carry prompt_/chosen_/rejected_input_ids (no plain input_ids), so the
            # Trainer's own counter stays 0 for DPO/ORPO: use the counted real batches instead.
            tokens = int(getattr(state, "num_input_tokens_seen", 0) or logs.get("num_tokens", 0) or batch_tokens.total or 0)
            dt = now - self.last_t
            tps = (tokens - self.last_tokens) / dt if dt > 0 and tokens >= self.last_tokens else 0.0
            self.last_t, self.last_tokens = now, tokens
            mem = torch.cuda.max_memory_allocated() / (1024 * 1024) if torch.cuda.is_available() else 0.0
            emit_step(state.global_step, logs.get("loss"), logs.get("learning_rate"), tps, mem)

        def on_save(self, args: Any, state: Any, control: Any, **kwargs: Any) -> None:
            path = Path(args.output_dir) / f"checkpoint-{state.global_step}"
            if path.is_dir():
                emit("checkpoint", step=int(state.global_step), path=str(path))

    common_args: Dict[str, Any] = {
        "output_dir": str(ckpt_dir),
        "max_steps": hp["max_steps"],
        "num_train_epochs": hp["epochs"],
        "save_strategy": "steps",
        "save_steps": hp["save_steps"],
        "save_total_limit": 2,
        "save_only_model": False,
        "logging_steps": 1,
        "per_device_train_batch_size": hp["batch_size"],
        "gradient_accumulation_steps": hp["grad_accum"],
        "learning_rate": hp["learning_rate"],
        "warmup_steps": hp["warmup_steps"],
        "seed": hp["seed"],
        "bf16": mk["bf16"],
        "fp16": not mk["bf16"],
        "gradient_checkpointing": True,
        "gradient_checkpointing_kwargs": {"use_reentrant": False},
        "dataloader_num_workers": 0,
        "disable_tqdm": True,
        "include_num_input_tokens_seen": True,
        "report_to": [],
    }
    if method in ("DPO", "ORPO"):
        if method == "DPO":
            from trl import DPOConfig, DPOTrainer  # noqa: PLC0415

            dpo_cfg = DPOConfig(**common_args, max_length=hp["max_seq_length"], max_prompt_length=max(32, hp["max_seq_length"] // 2))
            trainer = DPOTrainer(
                model=model,
                args=dpo_cfg,
                train_dataset=dataset,
                processing_class=tokenizer,
                peft_config=peft_config,
                callbacks=[TelemetryCallback()],
            )
        else:
            from trl import ORPOConfig, ORPOTrainer  # noqa: PLC0415

            orpo_cfg = ORPOConfig(**common_args, max_length=hp["max_seq_length"], max_prompt_length=max(32, hp["max_seq_length"] // 2))
            trainer = ORPOTrainer(
                model=model,
                args=orpo_cfg,
                train_dataset=dataset,
                processing_class=tokenizer,
                peft_config=peft_config,
                callbacks=[TelemetryCallback()],
            )
    elif method == "GRPO":
        from trl import GRPOConfig, GRPOTrainer  # noqa: PLC0415

        assert verifier_runtime is not None
        guard = RewardVarianceGuard(hp["num_generations"], hp["zero_signal_patience"])
        grpo_cfg = GRPOConfig(
            **common_args,
            num_generations=hp["num_generations"],
            max_prompt_length=hp["max_prompt_length"],
            max_completion_length=hp["max_completion_length"],
            # KV cache on during rollouts; see enable_cached_generation for the train-mode toggle.
            generation_kwargs={"use_cache": True},
        )
        trainer = GRPOTrainer(
            model=model,
            args=grpo_cfg,
            train_dataset=dataset,
            processing_class=tokenizer,
            peft_config=peft_config,
            reward_funcs=[make_grpo_reward(verifier_runtime, guard)],
            callbacks=[TelemetryCallback()],
        )
    else:
        from trl import SFTConfig, SFTTrainer  # noqa: PLC0415

        sft_config = SFTConfig(**common_args, max_length=hp["max_seq_length"], packing=False)
        trainer = SFTTrainer(
            model=model,
            args=sft_config,
            train_dataset=dataset,
            processing_class=tokenizer,
            peft_config=peft_config,
            callbacks=[TelemetryCallback()],
        )
    if method in ("DPO", "ORPO"):
        batch_tokens.wrap_training_step(trainer)
    _train_or_resume(trainer, cfg)
    if method == "GRPO":
        guard.assert_learning_signal()
    trainer.save_model(str(adapter_dir))
    tokenizer.save_pretrained(str(adapter_dir))

    # Reload the saved adapter from disk and run one short greedy generation.
    del trainer, model
    gc.collect()
    torch.cuda.empty_cache()
    try:
        reload_base = AutoModelForCausalLM.from_pretrained(base, **mk["kwargs"])
        reloaded = PeftModel.from_pretrained(reload_base, str(adapter_dir))
        reloaded.eval()
        prompt = prompt_text(rows[0], tokenizer)
        enc = tokenizer(prompt, return_tensors="pt", add_special_tokens=False).to(reloaded.device)
        with torch.no_grad():
            out = reloaded.generate(**enc, max_new_tokens=32, do_sample=False, pad_token_id=tokenizer.pad_token_id)
        sample = tokenizer.decode(out[0][enc["input_ids"].shape[-1]:], skip_special_tokens=True)
    except BaseException as exc:
        if is_oom(exc) or isinstance(exc, (KeyboardInterrupt, SystemExit)):
            raise
        raise WorkerError("reload_error", f"adapter reload/inference failed: {_short(exc, 800)}") from exc
    emit("reload_ok", sample=sample[:200])
    emit("done", adapter_dir=str(adapter_dir))


# ---------------------------------------------------------------------------------------------
# MLX recipe: mlx-lm native LoRA
# ---------------------------------------------------------------------------------------------


def train_mlx(cfg: Dict[str, Any]) -> None:
    hp = _train_hparams(cfg)
    base = _base_model(cfg)
    rows = load_rows(_abs_path(cfg, "dataset_train_path"))
    out_dir = _abs_path(cfg, "output_dir")
    ckpt_dir = out_dir / "checkpoints"
    adapter_dir = out_dir / "adapter"
    ckpt_dir.mkdir(parents=True, exist_ok=True)
    adapter_dir.mkdir(parents=True, exist_ok=True)

    if sys.platform != "darwin" or platform.machine().lower() != "arm64":
        raise Unsupported("mlx-lora requires Apple Silicon (darwin arm64)")
    try:
        import mlx.core as mx  # noqa: PLC0415
        import mlx.nn as nn  # noqa: PLC0415
        import mlx.optimizers as optim  # noqa: PLC0415
        from mlx_lm import generate, load  # noqa: PLC0415
        from mlx_lm.tuner.datasets import CacheDataset, create_dataset  # noqa: PLC0415
        from mlx_lm.tuner.trainer import TrainingArgs, train  # noqa: PLC0415
        from mlx_lm.tuner.utils import linear_to_lora_layers  # noqa: PLC0415

        try:
            from mlx_lm.tuner.callbacks import TrainingCallback  # noqa: PLC0415
        except ImportError:
            from mlx_lm.tuner.trainer import TrainingCallback  # type: ignore[no-redef]  # noqa: PLC0415
    except Exception as exc:
        raise Unsupported(f"mlx / mlx-lm is not importable: {_short(exc, 300)}") from exc
    if not mx.metal.is_available():
        raise Unsupported("mlx-lora requires Metal; mx.metal.is_available() is False")

    mx.random.seed(hp["seed"])
    model, tokenizer = load(base)
    model.freeze()
    layers = getattr(model, "layers", None) or getattr(getattr(model, "model", None), "layers", None)
    if not layers:
        raise WorkerError("training_error", "cannot locate transformer layers on the MLX model")
    num_layers = len(layers)
    names = set(hp["target_names"])
    keys = []
    for name, module in layers[0].named_modules():
        if not name or name.split(".")[-1] not in names:
            continue
        if hp["freeze_routed_experts"] and (".experts." in f".{name}." or "switch_mlp" in name):
            continue
        if isinstance(module, (nn.Linear, nn.QuantizedLinear)) or type(module).__name__ in ("SwitchLinear", "QuantizedSwitchLinear"):
            keys.append(name)
    if not keys:
        raise WorkerError("config_error", "none of lora.target_modules exist on the MLX model")
    lora_parameters = {"rank": hp["rank"], "scale": hp["alpha"] / hp["rank"], "dropout": hp["dropout"], "keys": keys}
    linear_to_lora_layers(model, num_layers, lora_parameters)
    with open(adapter_dir / "adapter_config.json", "w", encoding="utf-8") as fh:
        json.dump({"fine_tune_type": "lora", "num_layers": num_layers, "lora_parameters": lora_parameters}, fh)

    batch_size = max(1, min(hp["batch_size"], len(rows)))
    ns = type("DatasetConfig", (), {"mask_prompt": False})()
    train_set = CacheDataset(create_dataset(rows, tokenizer, ns))
    valid_set = CacheDataset(create_dataset(rows[: max(batch_size, min(8, len(rows)))], tokenizer, ns))

    class Telemetry(TrainingCallback):  # type: ignore[misc]
        def on_train_loss_report(self, info: Dict[str, Any]) -> None:
            emit_step(
                info.get("iteration", 0),
                info.get("train_loss"),
                info.get("learning_rate"),
                info.get("tokens_per_second", 0.0),
                (_finite(info.get("peak_memory")) or 0.0) * 1024.0,
            )

        def on_val_loss_report(self, info: Dict[str, Any]) -> None:
            return None

    adapter_file = adapter_dir / "adapters.safetensors"
    args = TrainingArgs(
        batch_size=batch_size,
        iters=hp["max_steps"],
        val_batches=1,
        steps_per_report=1,
        steps_per_eval=hp["max_steps"] + 1,
        steps_per_save=hp["save_steps"],
        adapter_file=str(adapter_file),
        max_seq_length=hp["max_seq_length"],
    )
    optimizer = optim.Adam(learning_rate=hp["learning_rate"])
    train(
        model=model,
        args=args,
        optimizer=optimizer,
        train_dataset=train_set,
        val_dataset=valid_set,
        training_callback=Telemetry(),
    )
    # mlx-lm writes periodic checkpoints next to the adapter; move them out of the artifact.
    for f in sorted(adapter_dir.glob("*_adapters.safetensors")):
        m = re.match(r"^(\d+)_adapters\.safetensors$", f.name)
        if not m:
            continue
        dest = ckpt_dir / f.name
        shutil.move(str(f), str(dest))
        emit("checkpoint", step=int(m.group(1)), path=str(dest))

    del model
    gc.collect()
    try:
        model2, tok2 = load(base, adapter_path=str(adapter_dir))
        sample = generate(model2, tok2, prompt=prompt_text(rows[0], tok2), max_tokens=32, verbose=False)
    except BaseException as exc:
        if is_oom(exc) or isinstance(exc, (KeyboardInterrupt, SystemExit)):
            raise
        raise WorkerError("reload_error", f"adapter reload/inference failed: {_short(exc, 800)}") from exc
    emit("reload_ok", sample=str(sample)[:200])
    emit("done", adapter_dir=str(adapter_dir))


# ---------------------------------------------------------------------------------------------
# Merge & quantize
# ---------------------------------------------------------------------------------------------


def find_llama_cpp_tools(llama_cpp_dir: Optional[str], path_env: Optional[str]) -> Dict[str, Optional[str]]:
    """Locate llama.cpp's ``convert_hf_to_gguf.py`` and ``llama-quantize``."""
    convert: Optional[str] = None
    quantize: Optional[str] = None
    if llama_cpp_dir:
        root = Path(llama_cpp_dir)
        c = root / "convert_hf_to_gguf.py"
        if c.is_file():
            convert = str(c)
        for cand in (
            root / "build" / "bin" / "llama-quantize",
            root / "build" / "bin" / "llama-quantize.exe",
            root / "build" / "bin" / "Release" / "llama-quantize.exe",
            root / "llama-quantize",
            root / "llama-quantize.exe",
        ):
            if cand.is_file():
                quantize = str(cand)
                break
    if quantize is None:
        quantize = shutil.which("llama-quantize", path=path_env)
    if convert is None:
        for name in ("convert_hf_to_gguf.py", "convert_hf_to_gguf", "convert-hf-to-gguf"):
            found = shutil.which(name, path=path_env)
            if found:
                convert = found
                break
    return {"convert": convert, "quantize": quantize}


def _run_tool(argv: List[str], code: str) -> None:
    log("running " + " ".join(argv[:3]) + (" ..." if len(argv) > 3 else ""))
    try:
        subprocess.run(argv, check=True, stdin=subprocess.DEVNULL)
    except subprocess.CalledProcessError as exc:
        raise WorkerError(code, f"{Path(argv[0]).name} exited with status {exc.returncode}") from exc
    except OSError as exc:
        raise WorkerError(code, f"cannot run {Path(argv[0]).name}: {exc}") from exc


def _gguf(cfg: Dict[str, Any], merged_dir: Path, out_dir: Path, quant: str) -> None:
    tools = find_llama_cpp_tools(cfg.get("llama_cpp_dir") or os.environ.get("AGENT_OS_LLAMA_CPP_DIR"), os.environ.get("PATH"))
    need_quantize = quant != "BF16"
    if not tools["convert"] or (need_quantize and not tools["quantize"]):
        missing = [n for n, ok in (("convert_hf_to_gguf.py", tools["convert"]), ("llama-quantize", tools["quantize"] or not need_quantize)) if not ok]
        emit(
            "unsupported",
            reason="GGUF quantization needs llama.cpp (" + ", ".join(missing) + " not found). "
            "Set AGENT_OS_LLAMA_CPP_DIR to a built llama.cpp checkout or put llama-quantize on PATH. "
            "The merged safetensors model was kept.",
        )
        raise SystemExit(5)
    bf16_path = out_dir / "model-BF16.gguf"
    convert = tools["convert"]
    argv = ([sys.executable, convert] if convert.endswith(".py") else [convert]) + [
        str(merged_dir), "--outfile", str(bf16_path), "--outtype", "bf16",
    ]
    _run_tool(argv, "quantize_error")
    final = bf16_path
    if need_quantize:
        final = out_dir / f"model-{quant}.gguf"
        _run_tool([str(tools["quantize"]), str(bf16_path), str(final), quant], "quantize_error")
        try:
            bf16_path.unlink()
        except OSError:
            pass
    emit("quantized", path=str(final), format=f"gguf-{quant}")


def merge_torch(cfg: Dict[str, Any]) -> None:
    base = _base_model(cfg)
    adapter_dir = _abs_path(cfg, "adapter_dir")
    out_dir = _abs_path(cfg, "output_dir")
    quant = cfg.get("quant")
    if quant is not None and quant not in QUANT_FORMATS:
        raise WorkerError("config_error", "quant invalid")
    merged_dir = out_dir / "merged"
    merged_dir.mkdir(parents=True, exist_ok=True)
    try:
        import torch  # noqa: PLC0415
    except Exception as exc:
        raise Unsupported(f"PyTorch is not importable in the worker environment: {_short(exc, 300)}") from exc
    from peft import PeftModel  # noqa: PLC0415
    from transformers import AutoModelForCausalLM, AutoTokenizer  # noqa: PLC0415

    # Merge on CPU in bf16 (QLoRA adapters merge into the unquantized base weights).
    model = AutoModelForCausalLM.from_pretrained(base, torch_dtype=torch.bfloat16, low_cpu_mem_usage=True, device_map={"": "cpu"})
    merged = PeftModel.from_pretrained(model, str(adapter_dir)).merge_and_unload()
    merged.save_pretrained(str(merged_dir), safe_serialization=True)
    AutoTokenizer.from_pretrained(str(adapter_dir)).save_pretrained(str(merged_dir))
    emit("merged", path=str(merged_dir))
    del merged, model
    gc.collect()
    if quant:
        _gguf(cfg, merged_dir, out_dir, quant)


def merge_mlx(cfg: Dict[str, Any]) -> None:
    base = _base_model(cfg)
    adapter_dir = _abs_path(cfg, "adapter_dir")
    out_dir = _abs_path(cfg, "output_dir")
    quant = cfg.get("quant")
    if quant is not None and quant not in QUANT_FORMATS:
        raise WorkerError("config_error", "quant invalid")
    merged_dir = out_dir / "merged"
    _run_tool(
        [sys.executable, "-m", "mlx_lm.fuse", "--model", base, "--adapter-path", str(adapter_dir), "--save-path", str(merged_dir)],
        "merge_error",
    )
    emit("merged", path=str(merged_dir))
    if quant:
        qdir = out_dir / f"mlx-{quant}"
        argv = [sys.executable, "-m", "mlx_lm.convert", "--hf-path", str(merged_dir), "--mlx-path", str(qdir)]
        if quant == "BF16":
            argv += ["--dtype", "bfloat16"]
            fmt = "mlx-bf16"
        else:
            bits = 8 if quant == "Q8_0" else 4
            argv += ["-q", "--q-bits", str(bits)]
            fmt = f"mlx-{bits}bit"
        _run_tool(argv, "quantize_error")
        emit("quantized", path=str(qdir), format=fmt)


# ---------------------------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------------------------


def _run_guarded(fn: Any, cfg: Dict[str, Any]) -> int:
    try:
        fn(cfg)
        return 0
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) else 1
    except KeyboardInterrupt:
        return 130
    except Unsupported as exc:
        emit("unsupported", reason=str(exc)[:1500])
        return 4
    except WorkerError as exc:
        emit("error", code=exc.code, message=str(exc)[:1500])
        return 2 if exc.code == "config_error" else 1
    except BaseException as exc:  # noqa: BLE001
        traceback.print_exc(file=sys.stderr)
        if is_oom(exc):
            emit("error", code="memory_exhausted", message=_short(exc))
            return 3
        emit("error", code="training_error", message=_short(exc))
        return 1


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="forge_worker", description="Agent OS Forge local training worker")
    sub = parser.add_subparsers(dest="command", required=True)
    p_inv = sub.add_parser("inventory")
    p_inv.add_argument("--backend", required=True)
    p_train = sub.add_parser("train")
    p_train.add_argument("--config", required=True)
    p_merge = sub.add_parser("merge")
    p_merge.add_argument("--config", required=True)
    args = parser.parse_args(argv)

    _init_event_stream()
    _install_signal_handlers()
    os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
    os.environ.setdefault("TQDM_DISABLE", "1")
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

    if args.command == "inventory":
        return cmd_inventory(args.backend)

    schema = "agent-os-forge-train/1" if args.command == "train" else "agent-os-forge-merge/1"
    try:
        cfg = load_config(args.config, schema)
    except WorkerError as exc:
        emit("error", code=exc.code, message=str(exc)[:1500])
        return 2
    _start_parent_watchdog(cfg.get("parent_pid"))
    backend = cfg["backend"]
    if args.command == "train":
        return _run_guarded(train_torch if backend in TORCH_BACKENDS else train_mlx, cfg)
    return _run_guarded(merge_torch if backend in TORCH_BACKENDS else merge_mlx, cfg)


if __name__ == "__main__":
    sys.exit(main())
