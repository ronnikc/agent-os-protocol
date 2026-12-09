# `@agent-os-protocol/conformance`

Standalone **Agent OS Open Protocol v1.0** conformance test runner and JSON Schema (Draft 2020-12) artifact verifier.

## Usage

### CLI

```bash
npx @agent-os-protocol/conformance --spec-dir ./spec/v1
npx @agent-os-protocol/conformance --spec-dir ./spec/v1 --json
npx @agent-os-protocol/conformance --artifact ./receipt.json --schema decision-receipt-v1 --spec-dir ./spec/v1
```

### Programmatic ESM

```ts
import { runProtocolConformanceSuite } from '@agent-os-protocol/conformance';

const report = await runProtocolConformanceSuite({ specDir: './spec/v1' });
console.log(report.ok, report.passed, report.failed, report.reportSha256);
```

## License

Apache-2.0 © 2026 R Digital
