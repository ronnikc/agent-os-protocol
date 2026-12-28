// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridge

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strings"
	"time"
)

const (
	SdkV2HandoffResultSchema           = "agent-os/sdk-v2-handoff-result/v1"
	DeliveryRecordSchemaVersion        = "1.0"
	DeliveryRecordDomainPrefix         = "agent-os-delivery-record-v1:"
	DeliveryRecordEnvelopeSchema       = "agent-os/delivery-record-envelope/v1"
	DeliveryRecordEnvelopeDomainPrefix = "agent-os-delivery-record-envelope-v1:"
	DeliveryDefaultMaxCheckAgeSeconds  = 86400
	DeliveryClockSkewSeconds           = 300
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

// VerifyDeliveryRecordCrossOrgJSON verifies a Delivery Record v1.0 envelope strictly offline.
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

	var doc map[string]any
	dec := json.NewDecoder(strings.NewReader(string(rawJSON)))
	dec.UseNumber()
	if err := dec.Decode(&doc); err != nil || doc == nil || !json.Valid(rawJSON) {
		return failInvalid("DELIVERY_INVALID_ENVELOPE", "Delivery envelope must be a valid JSON object.")
	}
	if s, _ := doc["envelope_schema"].(string); s != DeliveryRecordEnvelopeSchema {
		return failInvalid("DELIVERY_INVALID_ENVELOPE", "Unsupported envelope_schema.")
	}
	record, ok := doc["record"].(map[string]any)
	if !ok {
		return failInvalid("DELIVERY_INVALID_ENVELOPE", "Missing record object.")
	}
	if sv, _ := record["schema_version"].(string); sv != DeliveryRecordSchemaVersion {
		return failInvalid("DELIVERY_INVALID_ENVELOPE", "Unsupported record.schema_version.")
	}

	if manifest := doc["redaction_manifest"]; manifest != nil {
		m, _ := manifest.(map[string]any)
		get := func(obj map[string]any, key string) string {
			s, _ := obj[key].(string)
			return strings.TrimSpace(s)
		}
		items, _ := m["omissions"].([]any)
		valid := m["redaction_schema"] == "agent-os/delivery-redaction-manifest/v1" &&
			get(m, "recipient_scope") != "" && get(m, "exported_by") != "" && get(m, "exported_at") != "" &&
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
	recSum := sha256.Sum256([]byte(DeliveryRecordDomainPrefix + canonRec))
	expectedRecSha := hex.EncodeToString(recSum[:])
	claimedRecSha, _ := record["record_sha256"].(string)
	if claimedRecSha != expectedRecSha {
		integrity = "tampered"
		appendUniqueString(&reasons, "DELIVERY_RECORD_TAMPERED")
		errs = append(errs, "record.record_sha256 mismatch.")
	}

	envBody := map[string]any{
		"envelope_schema":    DeliveryRecordEnvelopeSchema,
		"record":             record,
		"redaction_manifest": doc["redaction_manifest"],
		"reproduction_spec":  doc["reproduction_spec"],
	}
	canonEnv, err := CanonicalJSON(envBody)
	if err != nil {
		return failInvalid("DELIVERY_INVALID_ENVELOPE", err.Error())
	}
	signingInput := DeliveryRecordEnvelopeDomainPrefix + canonEnv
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

	actors, _ := record["actors"].(map[string]any)
	evidenceOK := len(reqSet) > 0 && len(reqSet) == len(requiredChecks)
	for _, role := range []string{"worker", "reviewer"} {
		actor, _ := actors[role].(map[string]any)
		id, _ := actor["agent_id"].(string)
		evidenceOK = evidenceOK && strings.TrimSpace(id) != ""
	}
	withheldRequired := 0
	if rm, ok := doc["redaction_manifest"].(map[string]any); ok {
		if rawOm, ok := rm["omissions"].([]any); ok {
			for _, item := range rawOm {
				om, ok := item.(map[string]any)
				if !ok {
					continue
				}
				isReq, _ := om["is_required_evidence"].(bool)
				fp, _ := om["field_path"].(string)
				if isReq || strings.HasPrefix(fp, "changes.tested_tree_sha256") || strings.HasPrefix(fp, "agreement.input_digest") {
					withheldRequired++
				} else if strings.HasPrefix(fp, "checks[") && strings.HasSuffix(fp, "]") {
					inner := fp[len("checks[") : len(fp)-1]
					if reqSet[inner] {
						withheldRequired++
					}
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
