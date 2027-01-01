// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridge

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	SdkV2HandoffResultSchema               = "agent-os/sdk-v2-handoff-result/v1"
	DeliveryRecordSchemaVersion            = "1.0"
	DeliveryRecordV11SchemaVersion         = "1.1"
	DeliveryRecordDomainPrefix             = "agent-os-delivery-record-v1:"
	DeliveryRecordV11DomainPrefix          = "agent-os-delivery-record-v1.1:"
	DeliveryRecordEnvelopeSchema           = "agent-os/delivery-record-envelope/v1"
	DeliveryRecordV11EnvelopeSchema        = "agent-os/delivery-record-envelope/v1.1"
	DeliveryRecordEnvelopeDomainPrefix     = "agent-os-delivery-record-envelope-v1:"
	DeliveryRecordV11EnvelopeDomainPrefix  = "agent-os-delivery-record-envelope-v1.1:"
	DeliveryRedactionManifestV1Schema      = "agent-os/delivery-redaction-manifest/v1"
	DeliveryRedactionManifestV11Schema     = "agent-os/delivery-redaction-manifest/v1.1"
	DeliveryVoteV11DomainPrefix            = "agent-os-delivery-vote-v1.1:"
	DeliveryDefaultMaxCheckAgeSeconds      = 86400
	DeliveryClockSkewSeconds               = 300
	DeliveryV11MaxEnvelopeBytes            = 1048576
	DeliveryV11MaxNestingDepth             = 32
)

var (
	sdkV2Hex64Re   = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
	sdkV2Hex128Re  = regexp.MustCompile(`^[0-9a-fA-F]{128}$`)
	deliveryKeyRe  = regexp.MustCompile(`(?i)(api[_-]?key|secret|password|passwd|private[_-]?key|access[_-]?token|refresh[_-]?token|bearer|vault|credential|signing[_-]?key|authorization|mnemonic|wallet[_-]?seed)`)
	deliveryValRes = []*regexp.Regexp{
		regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`),
		regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{16,}\b`),
		regexp.MustCompile(`\bsk-ant-[A-Za-z0-9_-]{16,}\b`),
		regexp.MustCompile(`\bgh[pousr]_[A-Za-z0-9]{20,}\b`),
		regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`),
		regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{20,}\b`),
		regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b`),
	}
	ed25519SpkiHeader = []byte{0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00}
)

// SdkV2HandoffRequest defines the cross-language unified worker handoff contract.
type SdkV2HandoffRequest struct {
	ProjectLocalOnly              bool     `json:"projectLocalOnly"`
	SourceRuntimeID               string   `json:"sourceRuntimeId"`
	TargetRuntimeID               string   `json:"targetRuntimeId"`
	TargetIsLocalOnly             bool     `json:"targetIsLocalOnly"`
	TargetSupportsNativeResume    bool     `json:"targetSupportsNativeResume"`
	TargetSupportsContextRebuild  bool     `json:"targetSupportsContextRebuild"`
	HasStructuredContextSummary   bool     `json:"hasStructuredContextSummary"`
	PriorSessionID                string   `json:"priorSessionId,omitempty"`
	NativeVendorContinuityClaimed bool     `json:"nativeVendorContinuityClaimed"`
	InheritedAuthorityKeys        []string `json:"inheritedAuthorityKeys"`
	UnconfirmedExternalActions    []string `json:"unconfirmedExternalActions"`
	PreviewDigest                 string   `json:"previewDigest"`
	ConfirmedPreviewDigest        string   `json:"confirmedPreviewDigest"`
	Confirmed                     bool     `json:"confirmed"`
	BillingModeChanged            bool     `json:"billingModeChanged"`
	BillingChangeApproved         bool     `json:"billingChangeApproved"`
}

// SdkV2HandoffDecision is the deterministic result of evaluating SdkV2HandoffRequest.
type SdkV2HandoffDecision struct {
	Allowed              bool   `json:"allowed"`
	Code                 string `json:"code"`
	NegotiatedResumeMode string `json:"negotiatedResumeMode"`
	Reason               string `json:"reason"`
}

// NegotiateSdkV2ResumeMode resolves the honest session resume mode across runtimes.
func NegotiateSdkV2ResumeMode(req SdkV2HandoffRequest) string {
	prior := strings.TrimSpace(req.PriorSessionID)
	src := strings.TrimSpace(req.SourceRuntimeID)
	dst := strings.TrimSpace(req.TargetRuntimeID)
	if prior != "" && src != "" && dst != "" && src == dst && req.TargetSupportsNativeResume {
		return "native_resume"
	}
	if req.TargetSupportsContextRebuild && req.HasStructuredContextSummary {
		return "rebuilt_context"
	}
	return "fresh_start"
}

// EvaluateSdkV2Handoff evaluates the canonical cross-language handoff contract.
func EvaluateSdkV2Handoff(req SdkV2HandoffRequest) SdkV2HandoffDecision {
	mode := NegotiateSdkV2ResumeMode(req)
	src := strings.TrimSpace(req.SourceRuntimeID)
	dst := strings.TrimSpace(req.TargetRuntimeID)
	if src == "" || dst == "" {
		return SdkV2HandoffDecision{Allowed: false, Code: "INVALID_HANDOFF_REQUEST", NegotiatedResumeMode: mode, Reason: "sourceRuntimeId and targetRuntimeId are required."}
	}
	if req.ProjectLocalOnly && !req.TargetIsLocalOnly {
		return SdkV2HandoffDecision{Allowed: false, Code: "LOCAL_ONLY_CLOUD_EXPORT_BLOCKED", NegotiatedResumeMode: mode, Reason: "local_only Project refuses cloud handoff."}
	}
	if len(req.InheritedAuthorityKeys) > 0 {
		return SdkV2HandoffDecision{Allowed: false, Code: "AMBIENT_AUTHORITY_INHERITANCE_BLOCKED", NegotiatedResumeMode: mode, Reason: "Handoff cannot inherit ambient authority keys."}
	}
	if len(req.UnconfirmedExternalActions) > 0 {
		return SdkV2HandoffDecision{Allowed: false, Code: "RECONCILIATION_REQUIRED_BEFORE_HANDOFF", NegotiatedResumeMode: mode, Reason: "Unconfirmed external actions must be reconciled first."}
	}
	if req.NativeVendorContinuityClaimed && mode != "native_resume" {
		return SdkV2HandoffDecision{Allowed: false, Code: "FALSE_NATIVE_CONTINUITY_CLAIM", NegotiatedResumeMode: mode, Reason: "Cannot claim native vendor continuity across mismatched runtimes."}
	}
	preview := strings.TrimSpace(req.PreviewDigest)
	if !req.Confirmed || !sdkV2Hex64Re.MatchString(preview) {
		return SdkV2HandoffDecision{Allowed: false, Code: "HANDOFF_APPROVAL_REQUIRED", NegotiatedResumeMode: mode, Reason: "Explicit confirmation and valid 64-hex previewDigest are required."}
	}
	if !strings.EqualFold(strings.TrimSpace(req.ConfirmedPreviewDigest), preview) {
		return SdkV2HandoffDecision{Allowed: false, Code: "HANDOFF_PREVIEW_DRIFT", NegotiatedResumeMode: mode, Reason: "confirmedPreviewDigest does not match current previewDigest."}
	}
	if req.BillingModeChanged && !req.BillingChangeApproved {
		return SdkV2HandoffDecision{Allowed: false, Code: "BILLING_SWITCH_APPROVAL_REQUIRED", NegotiatedResumeMode: mode, Reason: "Switching billing mode requires explicit billingChangeApproved=true."}
	}
	return SdkV2HandoffDecision{Allowed: true, Code: "HANDOFF_ALLOWED", NegotiatedResumeMode: mode, Reason: "Handoff authorized."}
}

// DeliveryFourVerdicts separates integrity, coverage, freshness, and reproduction.
type DeliveryFourVerdicts struct {
	Integrity    string `json:"integrity"`
	Coverage     string `json:"coverage"`
	Freshness    string `json:"freshness"`
	Reproduction string `json:"reproduction"`
}

// CrossOrgDeliveryVerifyOptions configures offline Delivery Record v1.0 verification.
type CrossOrgDeliveryVerifyOptions struct {
	TrustedPublicKeys        []string
	Now                      time.Time
	MaxCheckAgeSeconds       float64
	ReproducedArtifactSha256 string
}

// CrossOrgDeliveryVerificationResult reports the 4 separate verdicts and diagnostic codes.
type CrossOrgDeliveryVerificationResult struct {
	OverallAcceptable  bool                 `json:"overall_acceptable"`
	Verdicts           DeliveryFourVerdicts `json:"verdicts"`
	ReasonCodes        []string             `json:"reason_codes"`
	Errors             []string             `json:"errors"`
	RequiresLiveLookup []string             `json:"requires_live_lookup"`
	TrustedSignerID    string               `json:"trusted_signer_id,omitempty"`
	ExecutedBundled    bool                 `json:"executed_bundled_code"`
	MadeNetworkCalls   bool                 `json:"made_network_calls"`
}

func normalizeEd25519PubKeyHexGo(rawKey string) string {
	trimmed := strings.TrimSpace(rawKey)
	if trimmed == "" {
		return ""
	}
	if strings.Contains(trimmed, "BEGIN PUBLIC KEY") {
		pub, err := parseEd25519SpkiPem(trimmed)
		if err != nil || len(pub) != ed25519.PublicKeySize {
			return ""
		}
		return strings.ToLower(hex.EncodeToString(pub))
	}
	hexCand := strings.TrimPrefix(strings.TrimPrefix(trimmed, "0x"), "0X")
	if sdkV2Hex64Re.MatchString(hexCand) {
		return strings.ToLower(hexCand)
	}
	normB64 := strings.ReplaceAll(strings.ReplaceAll(trimmed, "-", "+"), "_", "/")
	if rem := len(normB64) % 4; rem != 0 {
		normB64 += strings.Repeat("=", 4-rem)
	}
	buf, err := base64.StdEncoding.DecodeString(normB64)
	if err != nil {
		return ""
	}
	if len(buf) == 32 {
		return strings.ToLower(hex.EncodeToString(buf))
	}
	if len(buf) == 44 && string(buf[:12]) == string(ed25519SpkiHeader) {
		return strings.ToLower(hex.EncodeToString(buf[12:]))
	}
	return ""
}

func detectDeliverySecretsGo(v any, findings *[]string) {
	switch val := v.(type) {
	case string:
		for _, re := range deliveryValRes {
			if re.MatchString(val) {
				*findings = append(*findings, "DELIVERY_SECRET_LEAK_DETECTED")
				return
			}
		}
	case []any:
		for _, item := range val {
			detectDeliverySecretsGo(item, findings)
		}
	case map[string]any:
		for k, item := range val {
			if deliveryKeyRe.MatchString(k) {
				*findings = append(*findings, "DELIVERY_SECRET_LEAK_DETECTED")
				continue
			}
			detectDeliverySecretsGo(item, findings)
		}
	}
}

func appendUniqueString(list *[]string, val string) {
	for _, existing := range *list {
		if existing == val {
			return
		}
	}
	*list = append(*list, val)
}

func isAuthoritativeCheckGo(provenance string) bool {
	return provenance == "aos_verified" || provenance == "ci_observed" || provenance == "independent_reproduction"
}

var (
	v11ExtNamesGo      = map[string]bool{"actor_migrations": true, "swarm_protocol_consensus": true, "local_compositor_provenance": true}
	v11ProtocolKindsGo = map[string]bool{"hierarchical": true, "peer_to_peer": true, "adversarial_debate": true, "self_organizing": true}
	v11OutcomesGo      = map[string]bool{"decided": true, "tie": true, "no_quorum": true, "timeout": true, "dissent": true}
	v11EngineFamsGo    = map[string]bool{"ollama": true, "lmstudio": true, "llamacpp": true, "vllm": true, "sglang": true, "mlx": true, "unsloth": true}
	v11AllowedKeysGo   = map[string]map[string]bool{
		"envelope":           {"envelope_schema": true, "record": true, "redaction_manifest": true, "reproduction_spec": true, "signer": true, "envelope_digest": true, "signature": true},
		"signer":             {"scheme": true, "id": true, "public_key": true},
		"redaction_manifest": {"redaction_schema": true, "source_record_sha256": true, "recipient_scope": true, "exported_by": true, "exported_at": true, "omissions": true},
		"omission":           {"field_path": true, "omitted_sha256": true, "reason": true, "is_required_evidence": true},
		"reproduction_spec":  {"input_digest": true, "artifact_digests": true, "reproducible_checks": true, "instructions": true},
		"record":             {"schema_version": true, "delivery_record_id": true, "created_at": true, "agreement": true, "actors": true, "changes": true, "checks": true, "cost_breakdown": true, "open_items": true, "linked_audit_bundle_sha256": true, "linked_attestation_digest": true, "record_sha256": true, "actor_migrations": true, "swarm_protocol_consensus": true, "local_compositor_provenance": true},
		"agreement":          {"project_id": true, "task_id": true, "operation_id": true, "assignment_revision": true, "input_digest": true, "acceptance_checks": true, "allowed_scope": true, "owner_id": true, "budget_ceiling_usd": true, "expires_at": true, "required_v1_1_extensions": true},
		"actors":             {"attempt_id": true, "worker": true, "reviewer": true, "execution_location": true, "decision_receipt_digests": true},
		"actor_identity":     {"account_id": true, "agent_id": true, "model_id": true, "display_name": true, "runtime_profile": true},
		"changes":            {"base_sha": true, "pr_head_sha": true, "tested_tree_sha256": true, "reviewed_selection_digest": true, "selected_files": true, "pr_number": true, "pr_url": true, "pr_draft": true, "merged_sha": true},
		"check":              {"check_id": true, "name": true, "provenance": true, "runner_id": true, "attempt_id": true, "observed_at": true, "verdict": true, "evidence_digest": true},
		"cost_breakdown":     {"confirmed_usd": true, "reserved_usd": true, "estimated_usd": true, "unresolved_usd": true, "units": true},
		"cost_unit":          {"category": true, "amount_usd": true, "freshness": true, "unit_label": true},
		"open_item":          {"kind": true, "summary": true, "required_authority": true},
		"migration":          {"migration_id": true, "actor_id": true, "checkpoint_generation": true, "checkpoint_sha256": true, "prev_checkpoint_sha256": true, "base_revision": true, "source_worker_id": true, "target_worker_id": true, "file_manifest_sha256": true, "restored_manifest_sha256": true, "cleanup_canary_scan_result": true, "observed_at": true, "assertion_scope": true},
		"consensus":          {"protocol_kind": true, "round_id": true, "round_tuple_digest": true, "message_log_root_digest": true, "send_budget_used": true, "send_budget_cap": true, "quorum_required": true, "vote_count": true, "outcome": true, "winning_option": true, "judge_principal_id": true, "votes": true},
		"vote":               {"vote_id": true, "voter_principal_id": true, "option": true, "round_tuple_digest": true, "vote_digest": true, "voter_public_key_hex": true, "signature": true},
		"compositor":         {"gateway_mode": true, "local_only_enforced": true, "engines": true, "tiered_routing_used": true, "draft_attempts": true, "target_verifier_rollbacks": true, "first_verified_token_ms": true, "draft_generation_ms": true, "hardware_tuple": true},
		"compositor_engine":  {"engine_id": true, "family": true, "model_id": true, "verified_enrollment": true},
		"hardware_tuple":     {"host_os": true, "arch": true, "device_label": true, "unified_memory_counted_once": true, "no_universal_chip_claim": true, "gpu_vram_telemetry": true},
	}
)

func parseStrictUniqueJSONGo(raw []byte) (any, string, string) {
	if len(raw) > DeliveryV11MaxEnvelopeBytes {
		return nil, "DELIVERY_SIZE_LIMIT_EXCEEDED", "Envelope exceeds 1 MiB limit."
	}
	if !json.Valid(raw) {
		return nil, "DELIVERY_INVALID_ENVELOPE", "Delivery envelope must be valid JSON."
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var walk func(depth int) (any, string, string)
	walk = func(depth int) (any, string, string) {
		if depth > DeliveryV11MaxNestingDepth {
			return nil, "DELIVERY_SIZE_LIMIT_EXCEEDED", "JSON nesting depth exceeds 32."
		}
		tok, err := dec.Token()
		if err != nil {
			return nil, "DELIVERY_INVALID_ENVELOPE", "Malformed JSON token."
		}
		delim, isDelim := tok.(json.Delim)
		if !isDelim {
			return tok, "", ""
		}
		switch delim {
		case '{':
			if depth+1 > DeliveryV11MaxNestingDepth {
				return nil, "DELIVERY_SIZE_LIMIT_EXCEEDED", "JSON nesting depth exceeds 32."
			}
			obj := make(map[string]any)
			for dec.More() {
				ktok, err := dec.Token()
				if err != nil {
					return nil, "DELIVERY_INVALID_ENVELOPE", "Malformed object key."
				}
				k, ok := ktok.(string)
				if !ok {
					return nil, "DELIVERY_INVALID_ENVELOPE", "Object key must be string."
				}
				if _, dup := obj[k]; dup {
					return nil, "DELIVERY_DUPLICATE_KEY", "Duplicate JSON object key: " + k
				}
				val, code, msg := walk(depth + 1)
				if code != "" {
					return nil, code, msg
				}
				obj[k] = val
			}
			if _, err := dec.Token(); err != nil {
				return nil, "DELIVERY_INVALID_ENVELOPE", "Unterminated object."
			}
			return obj, "", ""
		case '[':
			if depth+1 > DeliveryV11MaxNestingDepth {
				return nil, "DELIVERY_SIZE_LIMIT_EXCEEDED", "JSON nesting depth exceeds 32."
			}
			arr := make([]any, 0)
			for dec.More() {
				val, code, msg := walk(depth + 1)
				if code != "" {
					return nil, code, msg
				}
				arr = append(arr, val)
			}
			if _, err := dec.Token(); err != nil {
				return nil, "DELIVERY_INVALID_ENVELOPE", "Unterminated array."
			}
			return arr, "", ""
		default:
			return nil, "DELIVERY_INVALID_ENVELOPE", "Unexpected delimiter."
		}
	}
	v, code, msg := walk(0)
	if code != "" {
		return nil, code, msg
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, "DELIVERY_INVALID_ENVELOPE", "Trailing JSON tokens."
	}
	return v, "", ""
}

func checkClosedKeysGo(obj map[string]any, kind string) string {
	allowed := v11AllowedKeysGo[kind]
	for k := range obj {
		if !allowed[k] {
			return "Unknown field " + k + " on " + kind
		}
	}
	return ""
}

func toNonNegIntGo(v any) (int64, bool) {
	switch n := v.(type) {
	case json.Number:
		s := n.String()
		if strings.ContainsAny(s, ".eE") {
			return 0, false
		}
		iv, err := strconv.ParseInt(s, 10, 64)
		if err != nil || iv < 0 {
			return 0, false
		}
		return iv, true
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) || n < 0 || math.Trunc(n) != n {
			return 0, false
		}
		return int64(n), true
	default:
		return 0, false
	}
}

func toNonNegFloatGo(v any) (float64, bool) {
	switch n := v.(type) {
	case json.Number:
		fv, err := n.Float64()
		if err != nil || math.IsNaN(fv) || math.IsInf(fv, 0) || fv < 0 {
			return 0, false
		}
		return fv, true
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) || n < 0 {
			return 0, false
		}
		return n, true
	default:
		return 0, false
	}
}

// VerifyDeliveryRecordCrossOrgJSON verifies a Delivery Record v1.0 or v1.1 envelope strictly offline.
func VerifyDeliveryRecordCrossOrgJSON(rawJSON []byte, opts CrossOrgDeliveryVerifyOptions) CrossOrgDeliveryVerificationResult {
	liveLookup := []string{"signer_revocation_status", "current_repository_permissions", "latest_ci_head_status"}
	reasons := make([]string, 0)
	errs := make([]string, 0)

	failInvalid := func(code, msg string) CrossOrgDeliveryVerificationResult {
		appendUniqueString(&reasons, code)
		errs = append(errs, msg)
		return CrossOrgDeliveryVerificationResult{
			OverallAcceptable:  false,
			Verdicts:           DeliveryFourVerdicts{Integrity: "invalid", Coverage: "invalid", Freshness: "stale", Reproduction: "not_reproducible"},
			ReasonCodes:        reasons,
			Errors:             errs,
			RequiresLiveLookup: liveLookup,
			ExecutedBundled:    false,
			MadeNetworkCalls:   false,
		}
	}

	parsedVal, parseCode, parseMsg := parseStrictUniqueJSONGo(rawJSON)
	if parseCode != "" {
		return failInvalid(parseCode, parseMsg)
	}
	doc, ok := parsedVal.(map[string]any)
	if !ok || doc == nil {
		return failInvalid("DELIVERY_INVALID_ENVELOPE", "Delivery envelope must be a valid JSON object.")
	}
	envSchema, _ := doc["envelope_schema"].(string)
	isV1 := envSchema == DeliveryRecordEnvelopeSchema
	isV11 := envSchema == DeliveryRecordV11EnvelopeSchema
	if !isV1 && !isV11 {
		if strings.HasPrefix(envSchema, "agent-os/delivery-record-envelope/") {
			return failInvalid("DELIVERY_UNSUPPORTED_VERSION", "Unsupported envelope_schema.")
		}
		return failInvalid("DELIVERY_INVALID_ENVELOPE", "Unsupported envelope_schema.")
	}
	record, ok := doc["record"].(map[string]any)
	if !ok {
		return failInvalid("DELIVERY_INVALID_ENVELOPE", "Missing record object.")
	}
	recVer, _ := record["schema_version"].(string)
	if (isV1 && recVer == DeliveryRecordV11SchemaVersion) || (isV11 && recVer == DeliveryRecordSchemaVersion) {
		return failInvalid("DELIVERY_SCHEMA_MISMATCH", "Mixed envelope_schema and record.schema_version.")
	}
	if isV11 && recVer != DeliveryRecordV11SchemaVersion {
		return failInvalid("DELIVERY_UNSUPPORTED_VERSION", "Unsupported record.schema_version for v1.1.")
	}
	if isV1 && recVer != DeliveryRecordSchemaVersion {
		if strings.TrimSpace(recVer) != "" {
			return failInvalid("DELIVERY_UNSUPPORTED_VERSION", "Unsupported record.schema_version.")
		}
		return failInvalid("DELIVERY_INVALID_ENVELOPE", "Unsupported record.schema_version.")
	}

	// Strict v1.1 unsigned-extension, closed-object, and numeric bounds checks
	if isV11 {
		for extKey := range v11ExtNamesGo {
			if _, present := doc[extKey]; present {
				return failInvalid("DELIVERY_UNSIGNED_EXTENSION", "Extension must live inside signed record.")
			}
		}
		if errMsg := checkClosedKeysGo(doc, "envelope"); errMsg != "" {
			return failInvalid("DELIVERY_UNKNOWN_FIELD", errMsg)
		}
		if errMsg := checkClosedKeysGo(record, "record"); errMsg != "" {
			return failInvalid("DELIVERY_UNKNOWN_FIELD", errMsg)
		}
		checkSub := func(raw any, kind string) string {
			if m, ok := raw.(map[string]any); ok {
				return checkClosedKeysGo(m, kind)
			}
			return ""
		}
		actorsMap, _ := record["actors"].(map[string]any)
		for _, pair := range []struct {
			v any
			k string
		}{
			{doc["signer"], "signer"},
			{doc["reproduction_spec"], "reproduction_spec"},
			{doc["redaction_manifest"], "redaction_manifest"},
			{record["agreement"], "agreement"},
			{record["actors"], "actors"},
			{actorsMap["worker"], "actor_identity"},
			{actorsMap["reviewer"], "actor_identity"},
			{record["changes"], "changes"},
			{record["cost_breakdown"], "cost_breakdown"},
		} {
			if errMsg := checkSub(pair.v, pair.k); errMsg != "" {
				return failInvalid("DELIVERY_UNKNOWN_FIELD", errMsg)
			}
		}
		if rm, ok := doc["redaction_manifest"].(map[string]any); ok {
			if oms, ok := rm["omissions"].([]any); ok {
				if len(oms) > 256 {
					return failInvalid("DELIVERY_BOUNDS_EXCEEDED", "omissions exceeds 256 entries.")
				}
				for _, om := range oms {
					if errMsg := checkSub(om, "omission"); errMsg != "" {
						return failInvalid("DELIVERY_UNKNOWN_FIELD", errMsg)
					}
				}
			}
		}
		if chks, ok := record["checks"].([]any); ok {
			if len(chks) > 256 {
				return failInvalid("DELIVERY_BOUNDS_EXCEEDED", "checks exceeds 256 entries.")
			}
			for _, c := range chks {
				if errMsg := checkSub(c, "check"); errMsg != "" {
					return failInvalid("DELIVERY_UNKNOWN_FIELD", errMsg)
				}
			}
		}
		if ois, ok := record["open_items"].([]any); ok {
			if len(ois) > 256 {
				return failInvalid("DELIVERY_BOUNDS_EXCEEDED", "open_items exceeds 256 entries.")
			}
			for _, oi := range ois {
				if errMsg := checkSub(oi, "open_item"); errMsg != "" {
					return failInvalid("DELIVERY_UNKNOWN_FIELD", errMsg)
				}
			}
		}
		if cb, ok := record["cost_breakdown"].(map[string]any); ok {
			if units, ok := cb["units"].([]any); ok {
				for _, u := range units {
					if errMsg := checkSub(u, "cost_unit"); errMsg != "" {
						return failInvalid("DELIVERY_UNKNOWN_FIELD", errMsg)
					}
				}
			}
		}
		agrM, _ := record["agreement"].(map[string]any)
		cbM, _ := record["cost_breakdown"].(map[string]any)
		rev, revOk := toNonNegIntGo(agrM["assignment_revision"])
		_, ceilOk := toNonNegFloatGo(agrM["budget_ceiling_usd"])
		_, c1 := toNonNegFloatGo(cbM["confirmed_usd"])
		_, c2 := toNonNegFloatGo(cbM["reserved_usd"])
		_, c3 := toNonNegFloatGo(cbM["estimated_usd"])
		_, c4 := toNonNegFloatGo(cbM["unresolved_usd"])
		if agrM == nil || cbM == nil || !revOk || rev < 1 || !ceilOk || !c1 || !c2 || !c3 || !c4 {
			return failInvalid("DELIVERY_BOUNDS_EXCEEDED", "Numeric bounds violated on agreement or cost_breakdown.")
		}
	}

	if manifest := doc["redaction_manifest"]; manifest != nil {
		m, _ := manifest.(map[string]any)
		rmSchema, _ := m["redaction_schema"].(string)
		if (isV1 && rmSchema == DeliveryRedactionManifestV11Schema) || (isV11 && rmSchema == DeliveryRedactionManifestV1Schema) {
			return failInvalid("DELIVERY_SCHEMA_MISMATCH", "Mixed redaction_schema.")
		}
		expectedRmSchema := DeliveryRedactionManifestV1Schema
		if isV11 {
			expectedRmSchema = DeliveryRedactionManifestV11Schema
		}
		if rmSchema != expectedRmSchema {
			if strings.HasPrefix(rmSchema, "agent-os/delivery-redaction-manifest/") {
				return failInvalid("DELIVERY_UNSUPPORTED_VERSION", "Unsupported redaction_schema.")
			}
			return failInvalid("DELIVERY_INVALID_ENVELOPE", "Invalid redaction manifest.")
		}
		get := func(obj map[string]any, key string) string {
			s, _ := obj[key].(string)
			return strings.TrimSpace(s)
		}
		items, _ := m["omissions"].([]any)
		valid := get(m, "recipient_scope") != "" && get(m, "exported_by") != "" && get(m, "exported_at") != "" &&
			sdkV2Hex64Re.MatchString(get(m, "source_record_sha256")) && len(items) > 0
		for _, item := range items {
			o, _ := item.(map[string]any)
			_, flag := o["is_required_evidence"].(bool)
			valid = valid && flag && get(o, "field_path") != "" && get(o, "reason") != "" &&
				sdkV2Hex64Re.MatchString(get(o, "omitted_sha256"))
		}
		if !valid {
			return failInvalid("DELIVERY_INVALID_ENVELOPE", "Invalid redaction manifest.")
		}
	}

	// 1. INTEGRITY
	integrity := "verified"
	trustedSignerID := ""

	var secretFindings []string
	detectDeliverySecretsGo(doc, &secretFindings)
	if len(secretFindings) > 0 {
		integrity = "invalid"
		appendUniqueString(&reasons, "DELIVERY_SECRET_LEAK_DETECTED")
		errs = append(errs, "Secret material detected in Delivery Record envelope.")
	}

	recBody := make(map[string]any, len(record))
	for k, v := range record {
		if k != "record_sha256" {
			recBody[k] = v
		}
	}
	canonRec, err := CanonicalJSON(recBody)
	if err != nil {
		return failInvalid("DELIVERY_INVALID_ENVELOPE", err.Error())
	}
	recDomainPrefix := DeliveryRecordDomainPrefix
	envDomainPrefix := DeliveryRecordEnvelopeDomainPrefix
	canonEnvSchema := DeliveryRecordEnvelopeSchema
	if isV11 {
		recDomainPrefix = DeliveryRecordV11DomainPrefix
		envDomainPrefix = DeliveryRecordV11EnvelopeDomainPrefix
		canonEnvSchema = DeliveryRecordV11EnvelopeSchema
	}
	recSum := sha256.Sum256([]byte(recDomainPrefix + canonRec))
	expectedRecSha := hex.EncodeToString(recSum[:])
	claimedRecSha, _ := record["record_sha256"].(string)
	if claimedRecSha != expectedRecSha {
		integrity = "tampered"
		appendUniqueString(&reasons, "DELIVERY_RECORD_TAMPERED")
		errs = append(errs, "record.record_sha256 mismatch.")
	}

	envBody := map[string]any{
		"envelope_schema":    canonEnvSchema,
		"record":             record,
		"redaction_manifest": doc["redaction_manifest"],
		"reproduction_spec":  doc["reproduction_spec"],
	}
	canonEnv, err := CanonicalJSON(envBody)
	if err != nil {
		return failInvalid("DELIVERY_INVALID_ENVELOPE", err.Error())
	}
	signingInput := envDomainPrefix + canonEnv
	envSum := sha256.Sum256([]byte(signingInput))
	expectedEnvDigest := hex.EncodeToString(envSum[:])
	claimedEnvDigest, _ := doc["envelope_digest"].(string)
	if claimedEnvDigest != expectedEnvDigest {
		integrity = "tampered"
		appendUniqueString(&reasons, "DELIVERY_RECORD_TAMPERED")
		errs = append(errs, "envelope_digest mismatch.")
	}

	signer, _ := doc["signer"].(map[string]any)
	sigStr, _ := doc["signature"].(string)
	scheme, _ := signer["scheme"].(string)
	pubStr, _ := signer["public_key"].(string)
	if signer == nil || scheme != "ed25519" || pubStr == "" || sigStr == "" {
		integrity = "invalid"
		appendUniqueString(&reasons, "DELIVERY_SIGNATURE_INVALID")
		errs = append(errs, "Missing signer metadata or signature.")
	} else {
		signerHex := normalizeEd25519PubKeyHexGo(pubStr)
		sigClean := strings.TrimSpace(sigStr)
		if signerHex == "" || !sdkV2Hex128Re.MatchString(sigClean) {
			integrity = "tampered"
			appendUniqueString(&reasons, "DELIVERY_SIGNATURE_INVALID")
			errs = append(errs, "Malformed Ed25519 key or signature.")
		} else {
			pubBytes, _ := hex.DecodeString(signerHex)
			sigBytes, _ := hex.DecodeString(sigClean)
			if !ed25519.Verify(ed25519.PublicKey(pubBytes), []byte(signingInput), sigBytes) {
				integrity = "tampered"
				appendUniqueString(&reasons, "DELIVERY_SIGNATURE_INVALID")
				errs = append(errs, "Ed25519 signature verification failed.")
			} else {
				pinned := make(map[string]bool, len(opts.TrustedPublicKeys))
				for _, tk := range opts.TrustedPublicKeys {
					if h := normalizeEd25519PubKeyHexGo(tk); h != "" {
						pinned[h] = true
					}
				}
				if !pinned[signerHex] {
					if integrity == "verified" {
						integrity = "untrusted"
					}
					appendUniqueString(&reasons, "DELIVERY_SIGNER_UNTRUSTED")
					errs = append(errs, "Signer public key is not pinned.")
				} else {
					if integrity == "verified" {
						trustedSignerID = signerHex
					}
				}
			}
		}
	}

	// 2. COVERAGE
	coverage := "complete"
	if actors, ok := record["actors"].(map[string]any); ok {
		w, _ := actors["worker"].(map[string]any)
		r, _ := actors["reviewer"].(map[string]any)
		if w != nil && r != nil {
			wa, _ := w["agent_id"].(string)
			ra, _ := r["agent_id"].(string)
			if wa != "" && wa == ra {
				coverage = "invalid"
				appendUniqueString(&reasons, "DELIVERY_SELF_REVIEW_FORBIDDEN")
				errs = append(errs, "Worker and reviewer must be distinct.")
			}
		}
	}

	changes, _ := record["changes"].(map[string]any)
	testedTree, _ := changes["tested_tree_sha256"].(string)
	reviewedSel, _ := changes["reviewed_selection_digest"].(string)
	if testedTree == "" || reviewedSel == "" || testedTree != reviewedSel {
		if coverage == "complete" {
			coverage = "invalid"
		}
		appendUniqueString(&reasons, "DELIVERY_SELECTION_DIGEST_MISMATCH")
		errs = append(errs, "reviewed_selection_digest mismatch.")
	}

	agreement, _ := record["agreement"].(map[string]any)
	requiredChecks := make([]string, 0)
	if rawReq, ok := agreement["acceptance_checks"].([]any); ok {
		for _, item := range rawReq {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				requiredChecks = append(requiredChecks, strings.TrimSpace(s))
			}
		}
	}

	reqSet := make(map[string]bool, len(requiredChecks))
	for _, rc := range requiredChecks {
		reqSet[rc] = true
	}

	requiredV11Exts := make(map[string]bool)
	if isV11 {
		if rawExts, hasExts := agreement["required_v1_1_extensions"]; hasExts {
			arr, ok := rawExts.([]any)
			if !ok {
				return failInvalid("DELIVERY_INVALID_ENVELOPE", "Invalid agreement.required_v1_1_extensions.")
			}
			for _, item := range arr {
				s, ok := item.(string)
				if !ok || !v11ExtNamesGo[s] || requiredV11Exts[s] {
					return failInvalid("DELIVERY_INVALID_ENVELOPE", "Invalid agreement.required_v1_1_extensions.")
				}
				requiredV11Exts[s] = true
			}
		}
	}

	actors, _ := record["actors"].(map[string]any)
	evidenceOK := len(reqSet) > 0 && len(reqSet) == len(requiredChecks)
	for _, role := range []string{"worker", "reviewer"} {
		actor, _ := actors[role].(map[string]any)
		id, _ := actor["agent_id"].(string)
		evidenceOK = evidenceOK && strings.TrimSpace(id) != ""
	}
	withheldRequired := 0
	omittedPaths := make(map[string]bool)
	if rm, ok := doc["redaction_manifest"].(map[string]any); ok {
		if rawOm, ok := rm["omissions"].([]any); ok {
			for _, item := range rawOm {
				om, ok := item.(map[string]any)
				if !ok {
					continue
				}
				isReq, _ := om["is_required_evidence"].(bool)
				fp, _ := om["field_path"].(string)
				omittedPaths[fp] = true
				if isReq || strings.HasPrefix(fp, "changes.tested_tree_sha256") || strings.HasPrefix(fp, "agreement.input_digest") {
					withheldRequired++
				} else if strings.HasPrefix(fp, "checks[") && strings.HasSuffix(fp, "]") {
					inner := fp[len("checks[") : len(fp)-1]
					if reqSet[inner] {
						withheldRequired++
					}
				} else if isV11 && requiredV11Exts[fp] {
					withheldRequired++
				}
			}
		}
	}
	if withheldRequired > 0 {
		if coverage == "complete" {
			coverage = "incomplete_omissions"
		}
		appendUniqueString(&reasons, "DELIVERY_EVIDENCE_WITHHELD")
		errs = append(errs, "Redacted export withheld required evidence.")
	}

	authPassing := make([]map[string]any, 0)
	workerOnlyCount := 0
	if rawChecks, ok := record["checks"].([]any); ok {
		for _, item := range rawChecks {
			chk, ok := item.(map[string]any)
			if !ok {
				continue
			}
			prov, _ := chk["provenance"].(string)
			verd, _ := chk["verdict"].(string)
			if isAuthoritativeCheckGo(prov) {
				if verd == "passed" {
					authPassing = append(authPassing, chk)
				}
			} else {
				workerOnlyCount++
			}
		}
	}

	missingReq := 0
	for _, rc := range requiredChecks {
		found := false
		for _, chk := range authPassing {
			cid, _ := chk["check_id"].(string)
			cname, _ := chk["name"].(string)
			if cid == rc || cname == rc {
				found = true
				break
			}
		}
		if !found {
			missingReq++
		}
	}

	if len(authPassing) == 0 {
		if coverage == "complete" {
			if withheldRequired > 0 {
				coverage = "incomplete_omissions"
			} else {
				coverage = "missing_required_checks"
			}
		}
		if workerOnlyCount > 0 {
			appendUniqueString(&reasons, "DELIVERY_WORKER_ONLY_CHECKS")
		} else {
			appendUniqueString(&reasons, "DELIVERY_MISSING_REQUIRED_CHECK")
		}
		errs = append(errs, "No passing authoritative checks present.")
	} else if missingReq > 0 {
		if coverage == "complete" {
			coverage = "missing_required_checks"
		}
		appendUniqueString(&reasons, "DELIVERY_MISSING_REQUIRED_CHECK")
		errs = append(errs, "Missing required authoritative check(s).")
	}

	// 3. FRESHNESS
	freshness := "fresh"
	nowTime := opts.Now
	if nowTime.IsZero() {
		nowTime = time.Now().UTC()
	}
	maxAge := opts.MaxCheckAgeSeconds
	if maxAge <= 0 {
		maxAge = DeliveryDefaultMaxCheckAgeSeconds
	}
	if expRaw, _ := agreement["expires_at"].(string); agreement["expires_at"] != nil {
		expT, err := time.Parse(time.RFC3339, strings.TrimSpace(expRaw))
		if err != nil || !expT.After(nowTime) {
			freshness = "stale"
			appendUniqueString(&reasons, "DELIVERY_EXPIRED")
			errs = append(errs, "Delivery agreement expired.")
		}
	}
	for _, chk := range authPassing {
		obsRaw, _ := chk["observed_at"].(string)
		obsT, err := time.Parse(time.RFC3339, strings.TrimSpace(obsRaw))
		if err != nil {
			freshness = "stale"
			appendUniqueString(&reasons, "DELIVERY_CHECK_STALE")
			errs = append(errs, "Invalid check observed_at.")
			continue
		}
		ageSec := nowTime.Sub(obsT).Seconds()
		if ageSec > maxAge || ageSec < -DeliveryClockSkewSeconds {
			freshness = "stale"
			appendUniqueString(&reasons, "DELIVERY_CHECK_STALE")
			errs = append(errs, "Check observation timestamp is stale or invalid.")
		}
	}
	if openItems, ok := record["open_items"].([]any); ok {
		for _, item := range openItems {
			oi, _ := item.(map[string]any)
			if kind, _ := oi["kind"].(string); kind == "stale_check" {
				freshness = "stale"
				appendUniqueString(&reasons, "DELIVERY_CHECK_STALE")
			}
		}
	}

	// 3b. v1.1 OPTIONAL EXTENSIONS VERIFICATION
	if isV11 {
		for reqExt := range requiredV11Exts {
			if _, exists := record[reqExt]; !exists && !omittedPaths[reqExt] {
				if coverage == "complete" {
					coverage = "missing_required_checks"
				}
				appendUniqueString(&reasons, "DELIVERY_REQUIRED_EXTENSION_MISSING")
			}
		}

		if rawMigs, hasMigs := record["actor_migrations"]; hasMigs {
			migs, ok := rawMigs.([]any)
			if !ok || len(migs) == 0 {
				coverage = "invalid"
				appendUniqueString(&reasons, "DELIVERY_MIGRATION_LINEAGE_INVALID")
			} else if len(migs) > 64 {
				return failInvalid("DELIVERY_BOUNDS_EXCEEDED", "actor_migrations exceeds 64 entries.")
			} else {
				type migPrev struct {
					gen int64
					sha string
				}
				lastByActor := make(map[string]migPrev)
				seenMigIDs := make(map[string]bool)
				for _, item := range migs {
					m, ok := item.(map[string]any)
					if !ok {
						coverage = "invalid"
						appendUniqueString(&reasons, "DELIVERY_MIGRATION_LINEAGE_INVALID")
						break
					}
					if errMsg := checkClosedKeysGo(m, "migration"); errMsg != "" {
						return failInvalid("DELIVERY_UNKNOWN_FIELD", errMsg)
					}
					migID, _ := m["migration_id"].(string)
					actorID, _ := m["actor_id"].(string)
					gen, genOk := toNonNegIntGo(m["checkpoint_generation"])
					ckpt, _ := m["checkpoint_sha256"].(string)
					baseRev, _ := m["base_revision"].(string)
					srcW, _ := m["source_worker_id"].(string)
					dstW, _ := m["target_worker_id"].(string)
					fSha, _ := m["file_manifest_sha256"].(string)
					rSha, _ := m["restored_manifest_sha256"].(string)
					scope, _ := m["assertion_scope"].(string)
					basicsOK := strings.TrimSpace(migID) != "" && !seenMigIDs[migID] &&
						strings.TrimSpace(actorID) != "" && genOk && gen >= 1 &&
						sdkV2Hex64Re.MatchString(ckpt) && strings.TrimSpace(baseRev) != "" &&
						strings.TrimSpace(srcW) != "" && strings.TrimSpace(dstW) != "" &&
						sdkV2Hex64Re.MatchString(fSha) && sdkV2Hex64Re.MatchString(rSha) &&
						strings.EqualFold(fSha, rSha) && scope == "producer_recorded_evidence"
					if !basicsOK {
						coverage = "invalid"
						appendUniqueString(&reasons, "DELIVERY_MIGRATION_LINEAGE_INVALID")
					} else {
						seenMigIDs[migID] = true
						prevVal := m["prev_checkpoint_sha256"]
						prevStr, prevIsStr := prevVal.(string)
						if prev, seen := lastByActor[actorID]; !seen {
							if gen == 1 {
								if prevVal != nil {
									coverage = "invalid"
									appendUniqueString(&reasons, "DELIVERY_MIGRATION_LINEAGE_INVALID")
								}
							} else if !prevIsStr || !sdkV2Hex64Re.MatchString(prevStr) {
								coverage = "invalid"
								appendUniqueString(&reasons, "DELIVERY_MIGRATION_LINEAGE_INVALID")
							}
						} else if gen <= prev.gen || !prevIsStr || !strings.EqualFold(prevStr, prev.sha) {
							coverage = "invalid"
							appendUniqueString(&reasons, "DELIVERY_MIGRATION_LINEAGE_INVALID")
						}
						lastByActor[actorID] = migPrev{gen: gen, sha: ckpt}
					}
					scanRes, _ := m["cleanup_canary_scan_result"].(string)
					if scanRes == "failed" || scanRes == "quarantined" {
						coverage = "invalid"
						appendUniqueString(&reasons, "DELIVERY_MIGRATION_CLEANUP_FAILED")
					} else if scanRes != "passed" {
						coverage = "invalid"
						appendUniqueString(&reasons, "DELIVERY_MIGRATION_LINEAGE_INVALID")
					}
					obsRaw, _ := m["observed_at"].(string)
					obsT, err := time.Parse(time.RFC3339, strings.TrimSpace(obsRaw))
					if err != nil || nowTime.Sub(obsT).Seconds() > maxAge || nowTime.Sub(obsT).Seconds() < -DeliveryClockSkewSeconds {
						freshness = "stale"
						appendUniqueString(&reasons, "DELIVERY_CHECK_STALE")
					}
				}
			}
		}

		if rawCon, hasCon := record["swarm_protocol_consensus"]; hasCon {
			con, ok := rawCon.(map[string]any)
			if !ok {
				coverage = "invalid"
				appendUniqueString(&reasons, "DELIVERY_CONSENSUS_VOTE_INVALID")
			} else {
				if errMsg := checkClosedKeysGo(con, "consensus"); errMsg != "" {
					return failInvalid("DELIVERY_UNKNOWN_FIELD", errMsg)
				}
				sbUsed, ok1 := toNonNegIntGo(con["send_budget_used"])
				sbCap, ok2 := toNonNegIntGo(con["send_budget_cap"])
				quorumReq, ok3 := toNonNegIntGo(con["quorum_required"])
				voteCnt, ok4 := toNonNegIntGo(con["vote_count"])
				if !ok1 || !ok2 || sbCap < 1 || sbUsed > sbCap || !ok3 || quorumReq < 1 || !ok4 {
					return failInvalid("DELIVERY_BOUNDS_EXCEEDED", "Consensus numeric bounds violated.")
				}
				pKind, _ := con["protocol_kind"].(string)
				outcome, _ := con["outcome"].(string)
				roundID, _ := con["round_id"].(string)
				rtDig, _ := con["round_tuple_digest"].(string)
				mlDig, _ := con["message_log_root_digest"].(string)
				winRaw := con["winning_option"]
				winStr, winIsStr := winRaw.(string)
				judgeRaw := con["judge_principal_id"]
				judgeStr, judgeIsStr := judgeRaw.(string)
				winOK := (outcome == "decided" && winIsStr && strings.TrimSpace(winStr) != "") || (outcome != "decided" && winRaw == nil)
				judgeOK := judgeRaw == nil || (judgeIsStr && strings.TrimSpace(judgeStr) != "")
				if !v11ProtocolKindsGo[pKind] || !v11OutcomesGo[outcome] || strings.TrimSpace(roundID) == "" ||
					!sdkV2Hex64Re.MatchString(rtDig) || !sdkV2Hex64Re.MatchString(mlDig) || !winOK || !judgeOK {
					coverage = "invalid"
					appendUniqueString(&reasons, "DELIVERY_CONSENSUS_VOTE_INVALID")
				} else if votes, ok := con["votes"].([]any); !ok {
					coverage = "invalid"
					appendUniqueString(&reasons, "DELIVERY_VOTE_SUMMARY_UNVERIFIABLE")
				} else if len(votes) > 128 {
					return failInvalid("DELIVERY_BOUNDS_EXCEEDED", "votes exceeds 128 entries.")
				} else {
					if int64(len(votes)) != voteCnt || (voteCnt > 0 && len(votes) == 0) {
						coverage = "invalid"
						appendUniqueString(&reasons, "DELIVERY_VOTE_SUMMARY_UNVERIFIABLE")
					}
					seenVids := make(map[string]bool)
					seenVoters := make(map[string]bool)
					seenVdigs := make(map[string]bool)
					validWinnerVotes := int64(0)
					for _, item := range votes {
						v, ok := item.(map[string]any)
						if !ok {
							coverage = "invalid"
							appendUniqueString(&reasons, "DELIVERY_CONSENSUS_VOTE_INVALID")
							continue
						}
						if errMsg := checkClosedKeysGo(v, "vote"); errMsg != "" {
							return failInvalid("DELIVERY_UNKNOWN_FIELD", errMsg)
						}
						vid, _ := v["vote_id"].(string)
						voter, _ := v["voter_principal_id"].(string)
						opt, _ := v["option"].(string)
						vrt, _ := v["round_tuple_digest"].(string)
						vdig, _ := v["vote_digest"].(string)
						vpub, _ := v["voter_public_key_hex"].(string)
						vsig, _ := v["signature"].(string)
						if strings.TrimSpace(vid) == "" || strings.TrimSpace(voter) == "" || strings.TrimSpace(opt) == "" ||
							!sdkV2Hex64Re.MatchString(vrt) || !sdkV2Hex64Re.MatchString(vdig) ||
							!sdkV2Hex64Re.MatchString(vpub) || !sdkV2Hex128Re.MatchString(vsig) {
							coverage = "invalid"
							appendUniqueString(&reasons, "DELIVERY_CONSENSUS_VOTE_INVALID")
							continue
						}
						lowDig := strings.ToLower(vdig)
						if seenVids[vid] || seenVoters[voter] || seenVdigs[lowDig] || !strings.EqualFold(vrt, rtDig) {
							coverage = "invalid"
							appendUniqueString(&reasons, "DELIVERY_CONSENSUS_VOTE_REPLAYED")
							continue
						}
						seenVids[vid] = true
						seenVoters[voter] = true
						seenVdigs[lowDig] = true
						if judgeRaw != nil && voter == judgeStr {
							coverage = "invalid"
							appendUniqueString(&reasons, "DELIVERY_CONSENSUS_VOTE_INVALID")
							continue
						}
						canonVote, _ := CanonicalJSON(map[string]any{
							"option":             opt,
							"round_tuple_digest": vrt,
							"vote_id":            vid,
							"voter_principal_id": voter,
						})
						vSigning := DeliveryVoteV11DomainPrefix + canonVote
						vSum := sha256.Sum256([]byte(vSigning))
						expVdig := hex.EncodeToString(vSum[:])
						vPubBytes, _ := hex.DecodeString(strings.ToLower(vpub))
						vSigBytes, _ := hex.DecodeString(strings.ToLower(vsig))
						if lowDig != expVdig || !ed25519.Verify(ed25519.PublicKey(vPubBytes), []byte(vSigning), vSigBytes) {
							coverage = "invalid"
							appendUniqueString(&reasons, "DELIVERY_CONSENSUS_VOTE_INVALID")
							continue
						}
						if outcome == "decided" && opt == winStr {
							validWinnerVotes++
						}
					}
					if outcome == "decided" && validWinnerVotes < quorumReq {
						coverage = "invalid"
						appendUniqueString(&reasons, "DELIVERY_VOTE_SUMMARY_UNVERIFIABLE")
					}
				}
			}
		}

		if rawComp, hasComp := record["local_compositor_provenance"]; hasComp {
			comp, ok := rawComp.(map[string]any)
			if !ok {
				coverage = "invalid"
				appendUniqueString(&reasons, "DELIVERY_COMPOSITOR_PROVENANCE_INVALID")
			} else {
				if errMsg := checkClosedKeysGo(comp, "compositor"); errMsg != "" {
					return failInvalid("DELIVERY_UNKNOWN_FIELD", errMsg)
				}
				dAtt, ok1 := toNonNegIntGo(comp["draft_attempts"])
				rb, ok2 := toNonNegIntGo(comp["target_verifier_rollbacks"])
				fvtOK := comp["first_verified_token_ms"] == nil
				if !fvtOK {
					_, fvtOK = toNonNegFloatGo(comp["first_verified_token_ms"])
				}
				dgmOK := comp["draft_generation_ms"] == nil
				if !dgmOK {
					_, dgmOK = toNonNegFloatGo(comp["draft_generation_ms"])
				}
				if !ok1 || !ok2 || rb > dAtt || !fvtOK || !dgmOK {
					return failInvalid("DELIVERY_BOUNDS_EXCEEDED", "Local compositor numeric bounds violated.")
				}
				engines, _ := comp["engines"].([]any)
				if len(engines) > 32 {
					return failInvalid("DELIVERY_BOUNDS_EXCEEDED", "engines exceeds 32 entries.")
				}
				hw, hwIsMap := comp["hardware_tuple"].(map[string]any)
				if hwIsMap {
					if errMsg := checkClosedKeysGo(hw, "hardware_tuple"); errMsg != "" {
						return failInvalid("DELIVERY_UNKNOWN_FIELD", errMsg)
					}
				}
				enginesOK := len(engines) > 0
				for _, item := range engines {
					eng, ok := item.(map[string]any)
					if !ok {
						enginesOK = false
						break
					}
					if errMsg := checkClosedKeysGo(eng, "compositor_engine"); errMsg != "" {
						return failInvalid("DELIVERY_UNKNOWN_FIELD", errMsg)
					}
					eid, _ := eng["engine_id"].(string)
					mid, _ := eng["model_id"].(string)
					fam, _ := eng["family"].(string)
					enr, enrBool := eng["verified_enrollment"].(bool)
					if strings.TrimSpace(eid) == "" || strings.TrimSpace(mid) == "" || !v11EngineFamsGo[fam] || !enrBool || !enr {
						enginesOK = false
						break
					}
				}
				hwOK := false
				if hwIsMap {
					hos, _ := hw["host_os"].(string)
					arch, _ := hw["arch"].(string)
					dev, _ := hw["device_label"].(string)
					um, umB := hw["unified_memory_counted_once"].(bool)
					nc, ncB := hw["no_universal_chip_claim"].(bool)
					vt, _ := hw["gpu_vram_telemetry"].(string)
					hwOK = strings.TrimSpace(hos) != "" && strings.TrimSpace(arch) != "" && strings.TrimSpace(dev) != "" &&
						umB && um && ncB && nc && (vt == "measured" || vt == "unavailable")
				}
				gm, _ := comp["gateway_mode"].(string)
				_, loB := comp["local_only_enforced"].(bool)
				_, trB := comp["tiered_routing_used"].(bool)
				if (gm != "loopback_only" && gm != "lan_authenticated") || !loB || !trB || !enginesOK || !hwOK {
					coverage = "invalid"
					appendUniqueString(&reasons, "DELIVERY_COMPOSITOR_PROVENANCE_INVALID")
				}
			}
		}
	}

	// 4. REPRODUCTION
	reproduction := "not_reproducible"
	inputDigest, _ := agreement["input_digest"].(string)
	spec, _ := doc["reproduction_spec"].(map[string]any)
	artifacts, _ := spec["artifact_digests"].(map[string]any)
	instructions, _ := spec["instructions"].(string)
	listed, hasList := spec["reproducible_checks"].([]any)
	ids := make(map[string]bool)
	for _, raw := range listed {
		id, _ := raw.(string)
		ids[id] = true
	}
	bound := hasList && len(listed) == len(authPassing) && strings.TrimSpace(instructions) != "" &&
		spec["input_digest"] == inputDigest && artifacts["tested_tree_sha256"] == testedTree &&
		artifacts["reviewed_selection_digest"] == reviewedSel
	seen := make(map[string]bool)
	hits := make(map[string]int)
	rawChecks, _ := record["checks"].([]any)
	for _, raw := range rawChecks {
		check, _ := raw.(map[string]any)
		id, _ := check["check_id"].(string)
		name, _ := check["name"].(string)
		evidenceOK = evidenceOK && id != "" && !seen[id]
		seen[id] = true
		hits[id]++
		if name != id {
			hits[name]++
		}
	}
	for req := range reqSet {
		evidenceOK = evidenceOK && hits[req] <= 1
	}
	for _, check := range authPassing {
		id, _ := check["check_id"].(string)
		attempt, _ := check["attempt_id"].(string)
		digest, _ := check["evidence_digest"].(string)
		evidenceOK = evidenceOK && attempt != "" && attempt == actors["attempt_id"] && sdkV2Hex64Re.MatchString(digest)
		bound = bound && ids[id]
	}
	if !evidenceOK {
		coverage = "invalid"
		appendUniqueString(&reasons, "DELIVERY_INVALID_EVIDENCE")
	}
	if !bound || !sdkV2Hex64Re.MatchString(inputDigest) || !sdkV2Hex64Re.MatchString(testedTree) {
		appendUniqueString(&reasons, "DELIVERY_REPRODUCTION_SPEC_INVALID")
	}
	if bound && sdkV2Hex64Re.MatchString(inputDigest) && sdkV2Hex64Re.MatchString(testedTree) && len(authPassing) > 0 && withheldRequired == 0 {
		reproduction = "reproducible"
		supplied := strings.TrimSpace(opts.ReproducedArtifactSha256)
		if supplied != "" {
			if strings.EqualFold(supplied, testedTree) {
				reproduction = "verified_reproduced"
			} else {
				reproduction = "reproduction_mismatch"
				appendUniqueString(&reasons, "DELIVERY_REPRODUCTION_MISMATCH")
				errs = append(errs, "Reproduced artifact digest mismatch.")
			}
		}
	}

	overall := integrity == "verified" &&
		coverage == "complete" &&
		freshness == "fresh" &&
		reproduction != "reproduction_mismatch" &&
		reproduction != "not_reproducible"

	return CrossOrgDeliveryVerificationResult{
		OverallAcceptable: overall,
		Verdicts: DeliveryFourVerdicts{
			Integrity:    integrity,
			Coverage:     coverage,
			Freshness:    freshness,
			Reproduction: reproduction,
		},
		ReasonCodes:        reasons,
		Errors:             errs,
		RequiresLiveLookup: liveLookup,
		TrustedSignerID:    trustedSignerID,
		ExecutedBundled:    false,
		MadeNetworkCalls:   false,
	}
}
