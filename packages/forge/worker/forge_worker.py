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


def load_rows(path: Path) -> List[Dict[str, Any]]:
    """Reads an SFT JSONL file: ``messages`` (chat), ``text``, or ``prompt``/``completion`` rows."""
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
            if not isinstance(obj, dict):
                raise WorkerError("dataset_error", f"line {lineno}: row must be an object")
            if "messages" in obj:
                row_kind, row = "messages", {"messages": _validate_messages(obj["messages"], lineno)}
            elif isinstance(obj.get("prompt"), str) and isinstance(obj.get("chosen"), str) and isinstance(obj.get("rejected"), str):
                row_kind, row = "preference", {"prompt": obj["prompt"], "chosen": obj["chosen"], "rejected": obj["rejected"]}
            elif isinstance(obj.get("prompt"), str) and ("expectedAssertions" in obj or "expected_assertions" in obj or "reward" in obj or "reward_score" in obj):
                raw_assertions = obj.get("expectedAssertions", obj.get("expected_assertions", []))
                if not isinstance(raw_assertions, list) or not all(isinstance(a, str) for a in raw_assertions):
                    raise WorkerError("dataset_error", f"line {lineno}: GRPO expectedAssertions must be a string list")
                reward_val = obj.get("reward_score", obj.get("reward"))
                if reward_val is not None:
                    reward_f = _finite(reward_val)
                    if reward_f is None or reward_f < 0.0 or reward_f > 1.0:
                        raise WorkerError("dataset_error", f"line {lineno}: GRPO reward_score must be finite in [0.0, 1.0]")
                    reward_val = reward_f
                row_kind = "grpo"
                row = {"prompt": obj["prompt"], "expected_assertions": list(raw_assertions)}
                if reward_val is not None:
                    row["reward_score"] = reward_val
            elif isinstance(obj.get("text"), str):
                row_kind, row = "text", {"text": obj["text"]}
            elif isinstance(obj.get("prompt"), str) and isinstance(obj.get("completion"), str):
                row_kind, row = "prompt", {"prompt": obj["prompt"], "completion": obj["completion"]}
            else:
                raise WorkerError("dataset_error", f"line {lineno}: unsupported row format")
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
    return hp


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


def train_torch(cfg: Dict[str, Any]) -> None:
    backend = cfg["backend"]
    hp = _train_hparams(cfg)
    base = _base_model(cfg)
    rows = load_rows(_abs_path(cfg, "dataset_train_path"))
    out_dir = _abs_path(cfg, "output_dir")
    ckpt_dir = out_dir / "checkpoints"
    adapter_dir = out_dir / "adapter"
    ckpt_dir.mkdir(parents=True, exist_ok=True)

    try:
        import torch  # noqa: PLC0415
    except Exception as exc:
        raise Unsupported(f"PyTorch is not importable in the worker environment: {_short(exc, 300)}") from exc
    require_torch_device(backend, torch)

    from datasets import Dataset  # noqa: PLC0415
    from peft import LoraConfig, PeftModel  # noqa: PLC0415
    from transformers import AutoModelForCausalLM, AutoTokenizer, TrainerCallback  # noqa: PLC0415

    method = hp["method"]
    row_has_pref = "chosen" in rows[0] and "rejected" in rows[0]
    row_has_grpo = "expected_assertions" in rows[0] or "reward_score" in rows[0]
    if method in ("DPO", "ORPO") and not row_has_pref:
        raise WorkerError("dataset_error", f"{method} requires preference rows with prompt, chosen, and rejected fields")
    if method == "GRPO" and not row_has_grpo:
        raise WorkerError("dataset_error", "GRPO requires rows with prompt and expected_assertions or reward_score")
    if method in ("LoRA", "QLoRA") and (row_has_pref or row_has_grpo):
        raise WorkerError("dataset_error", f"{method} SFT requires messages, text, or prompt/completion rows")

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
    model.config.use_cache = False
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

    class TelemetryCallback(TrainerCallback):  # type: ignore[misc]
        def __init__(self) -> None:
            self.last_t = time.monotonic()
            self.last_tokens = 0

        def on_log(self, args: Any, state: Any, control: Any, logs: Any = None, **kwargs: Any) -> None:
            logs = logs or {}
            if "loss" not in logs:
                return
            now = time.monotonic()
            tokens = int(getattr(state, "num_input_tokens_seen", 0) or logs.get("num_tokens", 0) or 0)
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
        "save_only_model": True,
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

        def _grpo_reward(completions: List[str], expected_assertions: Optional[List[List[str]]] = None, reward_score: Optional[List[Optional[float]]] = None, **_: Any) -> List[float]:
            scores: List[float] = []
            for idx, comp in enumerate(completions):
                if reward_score and idx < len(reward_score) and reward_score[idx] is not None:
                    scores.append(max(0.0, min(1.0, float(reward_score[idx]))))
                    continue
                assertions = expected_assertions[idx] if expected_assertions and idx < len(expected_assertions) else []
                if not assertions:
                    scores.append(0.0)
                    continue
                text = comp if isinstance(comp, str) else str(comp)
                hits = sum(1 for a in assertions if a and a in text)
                scores.append(float(hits) / float(len(assertions)))
            return scores

        grpo_cfg = GRPOConfig(**common_args, max_completion_length=min(512, max(64, hp["max_seq_length"] // 2)))
        trainer = GRPOTrainer(
            model=model,
            args=grpo_cfg,
            train_dataset=dataset,
            processing_class=tokenizer,
            peft_config=peft_config,
            reward_funcs=[_grpo_reward],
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
    trainer.train()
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
