# `agentosbridge-concordium` — Optional Go Concordium On-Chain Verifier

Optional companion Go module for [`github.com/ronnikc/agent-os-protocol/sdks/go/agentosbridge`](../agentosbridge) built on Concordium's official Go SDK (`github.com/Concordium/concordium-go-sdk`).

Keeps the core `agentosbridge` module 100% zero-dependency stdlib while giving Go integrators **one-line strict fail-closed verification with Concordium as the cryptographic root of trust**.

## Install

```bash
go get github.com/ronnikc/agent-os-protocol/sdks/go/agentosbridge
go get github.com/ronnikc/agent-os-protocol/sdks/go/agentosbridge-concordium
```

## One-Line Strict Mode with Concordium

```go
package main

import (
	"github.com/ronnikc/agent-os-protocol/sdks/go/agentosbridge"
	concordium "github.com/ronnikc/agent-os-protocol/sdks/go/agentosbridge-concordium"
)

func main() {
	verifier := concordium.NewMainnetVerifier() // or concordium.NewTestnetVerifier()
	defer verifier.Close()

	bridge := agentosbridge.NewLocalGovernanceBridge("lobby-prod", "go-agent-1", 50.0, true)
	bridge.TrustedConcordiumAccounts = []string{"3XSLuJcXg6xEua6iBPnWacc3iWh93yEDMCqX8FbE3RDSbEnT9P"}
	bridge.ConcordiumVerifier = verifier.Verify

	// bridge.GuardMutatingTool(...) now verifies concordium-account DecisionReceipts
	// directly against the approver's live on-chain credential keys and thresholds.
}
```
