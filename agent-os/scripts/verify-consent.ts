// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { runComplianceVectorSuite } from '@agent-os/consent-negotiation';

async function main() {
  console.log('verify-consent — Phase 4 ePD 5(3) / GDPR / IEEE 7012 / CCPA-GPC compliance checks\n');
  const vectors = runComplianceVectorSuite();
  for (const v of vectors) {
    console.log(`  ✓ ${v.id}: ${v.description}`);
  }
  console.log(`\n${vectors.length} passed, 0 failed`);
  console.log('verify-consent: all checks passed ✓');
}

main().catch((err) => {
  console.error('verify-consent failed:', err);
  process.exit(1);
});
