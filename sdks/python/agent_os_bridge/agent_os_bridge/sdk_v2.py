# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""Unified SDK v2 Handoff & Delivery-Result Contract (`agent-os/sdk-v2-handoff-result/v1`).

Matches TypeScript, Go, and Rust identically across:
- `spec/conformance/sdk-v2-handoff-result-v1.json` (10 cross-provider handoff vectors)
- `spec/conformance/delivery-record-v1.json` (10 offline 4-verdict delivery vectors)
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Mapping, Sequence

from .delivery_record import verify_delivery_record_cross_org

SDK_V2_HANDOFF_RESULT_SCHEMA = "agent-os/sdk-v2-handoff-result/v1"
_HEX64_RE = re.compile(r"^[0-9a-fA-F]{64}$")


@dataclass
class SdkV2HandoffDecision:
    allowed: bool
    code: str
    negotiated_resume_mode: str
    reason: str


def negotiate_sdk_v2_resume_mode(req: Mapping[str, Any]) -> str:
    prior_sid = str(req.get("priorSessionId") or "").strip()
    src = str(req.get("sourceRuntimeId") or "").strip()
    dst = str(req.get("targetRuntimeId") or "").strip()
    if prior_sid and src and dst and src == dst and bool(req.get("targetSupportsNativeResume")):
        return "native_resume"
    if bool(req.get("targetSupportsContextRebuild")) and bool(req.get("hasStructuredContextSummary")):
        return "rebuilt_context"
    return "fresh_start"


def evaluate_sdk_v2_handoff(req: Mapping[str, Any]) -> SdkV2HandoffDecision:
    flags = ("projectLocalOnly", "targetIsLocalOnly", "targetSupportsNativeResume", "targetSupportsContextRebuild",
             "hasStructuredContextSummary", "nativeVendorContinuityClaimed", "confirmed", "billingModeChanged", "billingChangeApproved")
    texts = ("sourceRuntimeId", "targetRuntimeId", "previewDigest", "confirmedPreviewDigest")
    if (not isinstance(req, Mapping) or any(type(req.get(key)) is not bool for key in flags)
            or any(not isinstance(req.get(key), str) for key in texts)
            or not isinstance(req.get("priorSessionId", ""), str)
            or not isinstance(req.get("inheritedAuthorityKeys"), list)
            or not isinstance(req.get("unconfirmedExternalActions"), list)):
        return SdkV2HandoffDecision(False, "INVALID_HANDOFF_REQUEST", "fresh_start", "Malformed handoff fields.")
    mode = negotiate_sdk_v2_resume_mode(req)
    src = str(req.get("sourceRuntimeId") or "").strip()
    dst = str(req.get("targetRuntimeId") or "").strip()

    if not src or not dst:
        return SdkV2HandoffDecision(False, "INVALID_HANDOFF_REQUEST", mode, "sourceRuntimeId and targetRuntimeId are required.")
    if bool(req.get("projectLocalOnly")) and not bool(req.get("targetIsLocalOnly")):
        return SdkV2HandoffDecision(
            False,
            "LOCAL_ONLY_CLOUD_EXPORT_BLOCKED",
            mode,
            f'local_only Project refuses cloud handoff to non-local runtime "{dst}".',
        )
    inherited = req.get("inheritedAuthorityKeys")
    if isinstance(inherited, Sequence) and not isinstance(inherited, (str, bytes)) and len(inherited) > 0:
        return SdkV2HandoffDecision(
            False,
            "AMBIENT_AUTHORITY_INHERITANCE_BLOCKED",
            mode,
            f"Handoff cannot inherit ambient authority keys: {', '.join(str(x) for x in inherited)}.",
        )
    unconfirmed = req.get("unconfirmedExternalActions")
    if isinstance(unconfirmed, Sequence) and not isinstance(unconfirmed, (str, bytes)) and len(unconfirmed) > 0:
        return SdkV2HandoffDecision(
            False,
            "RECONCILIATION_REQUIRED_BEFORE_HANDOFF",
            mode,
            f"Unconfirmed external action(s) must be reconciled before handoff: {', '.join(str(x) for x in unconfirmed)}.",
        )
    if bool(req.get("nativeVendorContinuityClaimed")) and mode != "native_resume":
        return SdkV2HandoffDecision(
            False,
            "FALSE_NATIVE_CONTINUITY_CLAIM",
            mode,
            f'Cannot claim native vendor session continuity when negotiated mode is "{mode}".',
        )
    preview_digest = str(req.get("previewDigest") or "").strip()
    if not bool(req.get("confirmed")) or not _HEX64_RE.match(preview_digest):
        return SdkV2HandoffDecision(
            False,
            "HANDOFF_APPROVAL_REQUIRED",
            mode,
            "Explicit human confirmation and a valid 64-hex previewDigest are required before handoff.",
        )
    confirmed_digest = str(req.get("confirmedPreviewDigest") or "").strip()
    if confirmed_digest.lower() != preview_digest.lower():
        return SdkV2HandoffDecision(
            False,
            "HANDOFF_PREVIEW_DRIFT",
            mode,
            "confirmedPreviewDigest does not match current handoff previewDigest.",
        )
    if bool(req.get("billingModeChanged")) and not bool(req.get("billingChangeApproved")):
        return SdkV2HandoffDecision(
            False,
            "BILLING_SWITCH_APPROVAL_REQUIRED",
            mode,
            "Switching billing mode during handoff requires explicit billingChangeApproved=true.",
        )
    return SdkV2HandoffDecision(
        True,
        "HANDOFF_ALLOWED",
        mode,
        f'Handoff from "{src}" to "{dst}" authorized under mode "{mode}".',
    )


def evaluate_sdk_v2_delivery_result(
    envelope: Any,
    *,
    trusted_public_keys: Sequence[str],
    now: str | float | int | None = None,
    max_check_age_seconds: int | float = 86_400,
    reproduced_artifact_sha256: str | None = None,
    reproduced_check_digests: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    return verify_delivery_record_cross_org(
        envelope,
        trusted_public_keys=trusted_public_keys,
        now=now,
        max_check_age_seconds=max_check_age_seconds,
        reproduced_artifact_sha256=reproduced_artifact_sha256,
        reproduced_check_digests=reproduced_check_digests,
    )
