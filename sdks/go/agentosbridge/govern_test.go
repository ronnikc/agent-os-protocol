// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridge

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type governVectorFile struct {
	SchemaVersion     string `json:"schemaVersion"`
	MediationBoundary string `json:"mediationBoundary"`
	Vectors           []struct {
		ID         string                 `json:"id"`
		Policy     GovernPolicy           `json:"policy"`
		Invocation GovernPolicyInvocation `json:"invocation"`
		Expected   struct {
			Allowed          bool   `json:"allowed"`
			Code             string `json:"code"`
			RequiresApproval bool   `json:"requiresApproval"`
		} `json:"expected"`
	} `json:"vectors"`
}

func TestGovernPolicyConformanceVectors(t *testing.T) {
	path := filepath.Join("..", "..", "..", "spec", "conformance", "govern-policy-v1.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read govern-policy-v1.json: %v", err)
	}
	var doc governVectorFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal govern-policy-v1.json: %v", err)
	}
	if doc.MediationBoundary != GovernMediationBoundary {
		t.Fatalf("mediation boundary mismatch")
	}
	if len(doc.Vectors) < 12 {
		t.Fatalf("expected at least 12 golden vectors, got %d", len(doc.Vectors))
	}
	for _, v := range doc.Vectors {
		got := EvaluateGovernPolicy(v.Policy, v.Invocation)
		if got.Allowed != v.Expected.Allowed || got.Code != v.Expected.Code || got.RequiresApproval != v.Expected.RequiresApproval {
			t.Errorf("%s: got (allowed=%v code=%s reqApproval=%v), want (allowed=%v code=%s reqApproval=%v)",
				v.ID, got.Allowed, got.Code, got.RequiresApproval,
				v.Expected.Allowed, v.Expected.Code, v.Expected.RequiresApproval)
		}
	}
}

func TestTwoLineDropInGovernWrapper(t *testing.T) {
	calls := 0
	safeRead := Govern("read_file", GovernPolicy{
		DefaultEffect:          "deny",
		AllowedTools:           []string{"read_file"},
		DeniedResourcePrefixes: []string{".env", "~/.ssh"},
	}, func(path string) (string, error) {
		calls++
		return "ok:" + path, nil
	})

	out, dec, err := safeRead.Call("src/main.go", GovernCallOptions{Resource: "workspace:src/main.go"})
	if err != nil || !dec.Allowed || out != "ok:src/main.go" {
		t.Fatalf("expected allowed call, got out=%q dec=%+v err=%v", out, dec, err)
	}
	_, decDeny, errDeny := safeRead.Call(".env", GovernCallOptions{Resource: ".env"})
	if errDeny == nil || decDeny.Code != "RESOURCE_DENIED" {
		t.Fatalf("expected RESOURCE_DENIED, got dec=%+v err=%v", decDeny, errDeny)
	}
	safeRead.Revoke()
	_, decKill, errKill := safeRead.Call("src/main.go", GovernCallOptions{Resource: "workspace:src/main.go"})
	if errKill == nil || decKill.Code != "KILL_SWITCH_ACTIVE" {
		t.Fatalf("expected KILL_SWITCH_ACTIVE after Revoke, got dec=%+v err=%v", decKill, errKill)
	}
	if calls != 1 {
		t.Fatalf("expected underlying fn called exactly once, got %d", calls)
	}
}
