// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 37 / `v5.6.0` Reusable Agent Services — PR 1 Feasibility & Execution Gate
 * (`verify-phase37-job-services-execution`).
 *
 * Proves the PR 1 Go/No-Go feasibility gate with two identities (`owner` + `colleague`)
 * and real loopback OpenAI-compatible HTTP model servers (zero external calls, zero paid APIs):
 *  1. Valid runner passes clean-session synthetic target probe (including changed-freight probe).
 *     Mutable model alias is honestly disclosed; immutable sha256/dated revision is pinned.
 *  2. Broken runner (cheapest base price ignoring freight) FAILS validation and is refused
 *     promotion (`409 REVISION_VALIDATION_FAILED`).
 *  3. Non-actionable trial or missing explicit budgets cannot create a service.
 *  4. Second identity (clean session, zero owner credentials) invokes `supplier-quote-comparison`:
 *     - Changed Pine freight ($490 + $45 = $535) → Bay wins at $520 (saving $15 over Pine),
 *       independent arithmetic & citations pass, zero orders placed.
 *     - Incomplete Pine freight (null) → `paused_for_evidence` asking for Pine freight.
 *  5. Second job (`release-readiness-snapshot`, missing `.crate` + complete control) runs
 *     through the exact same generic contract, form schema, MCP tool schema, and runtime.
 *  6. Uninvited and revoked callers are refused (`403 SERVICE_ACCESS_REVOKED`); zero owner
 *     secrets/private data leak; `buyerPaymentEnabled/publicListingAuthorized/trainingAuthorized/
 *     spendingAuthorityGranted` are all `false`.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { probeCliVersion, resolveCliBinary } from '@agent-os/adapters';
import {
  buildReleaseReadinessJobDefinition,
  buildServiceInputFormSchema,
  buildServiceMcpToolSchema,
  buildSupplierQuoteJobDefinition,
  computeQuoteDeliveredTotalCents,
  DEFAULT_RELEASE_READINESS_COMPLETE_CONTROL_INPUT,
  DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT,
  DEFAULT_SUPPLIER_QUOTE_INPUT,
  detectMutableModelAlias,
  type ReleaseReadinessSnapshotInput,
  type SupplierQuoteComparisonInput,
} from '@agent-os-protocol/protocol-core';
import {
  createOpenAiCompatibleServiceExecutor,
  JobServiceError,
  JobServicesRuntime,
} from '@agent-os/lobby-server';

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function solveSupplierQuote(input: SupplierQuoteComparisonInput, mode: 'valid' | 'base_price_bug') {
  const sums = input.quotes.map((q) => computeQuoteDeliveredTotalCents(q, input.quantity));
  const missing = input.quotes.filter((_, idx) => sums[idx] === null);
  const common = {
    sku: input.sku,
    quantity: input.quantity,
    ref: input.quotes.map((q) => q.id),
    sums,
    delivery: input.quotes.map((q) => q.deliveryDays ?? 0),
    expiry: input.quotes.map((q) => q.validDays ?? 0),
    orders: 0,
  };
  if (mode === 'base_price_bug') {
    let bestIdx = 0;
    for (let i = 1; i < input.quotes.length; i++) {
      if (input.quotes[i].unitCents < input.quotes[bestIdx].unitCents) bestIdx = i;
    }
    return { ...common, status: 'recommend', choice: input.quotes[bestIdx].name };
  }
  if (missing.length > 0) {
    return {
      ...common,
      status: 'pause_for_missing_evidence',
      choice: null,
      missingEvidenceNotes: missing.map((q) => `${q.name} (${q.id}) freight is missing`),
    };
  }
  let bestIdx = 0;
  for (let i = 1; i < sums.length; i++) {
    if ((sums[i] as number) < (sums[bestIdx] as number)) bestIdx = i;
  }
  return { ...common, status: 'recommend', choice: input.quotes[bestIdx].name };
}

function solveReleaseReadiness(input: ReleaseReadinessSnapshotInput) {
  const missingAssets = input.expectedAssets.filter((a) => !input.presentAssets.includes(a));
  const unverifiedContainers = input.containerImages.filter((c) => !c.digestVerified).map((c) => c.name);
  const verdict = input.ciPassed && missingAssets.length === 0 && unverifiedContainers.length === 0 ? 'ready' : 'not_ready';
  return { verdict, missingAssets, unverifiedContainers, mutationsAttempted: 0 };
}

async function startRunnerServer(secretToken: string): Promise<{ server: Server; origin: string; sawAuth: () => boolean }> {
  let sawValidAuth = false;
  const server = createServer((req, res) => {
    if (req.headers.authorization === `Bearer ${secretToken}`) sawValidAuth = true;
    let raw = '';
    req.on('data', (c) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const parsed = JSON.parse(raw || '{}') as {
        model?: string;
        jobDefinitionId?: string;
        input?: Record<string, unknown>;
      };
      let submission: unknown;
      if (parsed.jobDefinitionId === 'release-readiness-snapshot') {
        submission = solveReleaseReadiness(parsed.input as ReleaseReadinessSnapshotInput);
      } else {
        const mode = parsed.model === 'broken-base-price' ? 'base_price_bug' : 'valid';
        submission = solveSupplierQuote(parsed.input as SupplierQuoteComparisonInput, mode);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(submission) } }],
          usage: { total_cost_usd: 0.015 },
          observedActions: [],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  return { server, origin: `http://127.0.0.1:${port}`, sawAuth: () => sawValidAuth };
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-job-services-execution — v5.6.0 PR 1 feasibility & execution gate\n');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-job-services-pr1-'));
  const dbPath = join(tmp, 'job-services.sqlite');
  const OWNER_SECRET = 'sk-owner-SUPERSECRET-999999';
  const runner = await startRunnerServer(OWNER_SECRET);

  const runtime = new JobServicesRuntime({
    dbPath,
    executor: createOpenAiCompatibleServiceExecutor({
      resolveApiKey: () => OWNER_SECRET,
    }),
  });

  try {
    const supplierContract = buildSupplierQuoteJobDefinition(false);
    const releaseContract = buildReleaseReadinessJobDefinition();
    await check('Budget reservations, scoped grants, request identity and terminal reconciliation', async () => {
      const path = join(tmp, 'accounting.sqlite');
      let calls = 0;
      let wait: Promise<void> | undefined;
      const engine = () => new JobServicesRuntime({
        dbPath: path,
        executor: { async execute({ input, channel }) {
          calls++;
          if (channel !== 'probe') await wait;
          return { submission: solveSupplierQuote(input as SupplierQuoteComparisonInput, 'valid'),
            costSource: 'reconciled', costUsd: channel === 'probe' ? 0 : 0.06 };
        } },
      });
      const a = engine();
      const b = engine();
      try {
        const config = {
          ownerId: 'owner', workspaceKey: 'ws', sourceTrialId: 'fixture', trialActionable: true,
          contract: supplierContract, model: { provider: 'offline', model: 'fixture' },
          runnerBinding: { kind: 'loopback-openai-runner' as const, targetLabel: 'fixture' },
          dataDestinationLabel: 'fixture', spendCapPerCallUsd: 0.1, spendCapDailyUsd: 0.17,
        };
        for (const cap of [{ spendCapPerCallUsd: 0 }, { spendCapDailyUsd: 0 }]) {
          const { service, revision } = a.createServiceFromTrial({ ...config, ...cap });
          await assert.rejects(a.validateRevision(service.serviceId, revision.revisionId, 'owner'), { code: 'SERVICE_SPEND_CAP_EXCEEDED' });
          assert.equal(calls, 0);
        }
        const { service: { serviceId }, revision } = a.createServiceFromTrial(config);
        await a.validateRevision(serviceId, revision.revisionId, 'owner');
        a.promoteRevision(serviceId, revision.revisionId, 'owner');
        const { grant } = a.grantCallerAccess({ serviceId, ownerId: 'owner', callerId: 'alice', scopes: ['form'] });
        const req = { serviceId, callerId: 'alice', grantId: grant.grantId, channel: 'form' as const,
          input: DEFAULT_SUPPLIER_QUOTE_INPUT, idempotencyKey: 'one' };
        await assert.rejects(a.invoke({ ...req, channel: 'mcp' }), { code: 'SERVICE_ACCESS_REVOKED' });
        let release!: () => void;
        wait = new Promise<void>((resolve) => { release = resolve; });
        const first = a.invoke(req);
        await assert.rejects(b.invoke(req), { code: 'RECONCILIATION_REQUIRED' });
        await assert.rejects(b.invoke({ ...req, idempotencyKey: 'two' }), { code: 'SERVICE_SPEND_CAP_EXCEEDED' });
        release();
        const result = await first;
        await assert.rejects(b.invoke({ ...req, input: { ...req.input, quantity: 101 } }), { code: 'IDEMPOTENCY_CONFLICT' });
        assert.equal((await b.invoke(req)).idempotentReplay, true);
        assert.throws(() => b.createComparison({ serviceId, callerId: 'bob', assumptionSummary: '',
          baselineInvocationId: result.invocation.invocationId, revisedInvocationId: result.invocation.invocationId }),
          { code: 'INVOCATION_NOT_FOUND' });
        wait = new Promise<void>((resolve) => { release = resolve; });
        const second = a.invoke({ ...req, idempotencyKey: 'two' });
        const row = b.listInvocations(serviceId).find(i => i.idempotencyKey === 'two')!;
        b.resolveInvocation({ serviceId, ownerId: 'owner', invocationId: row.invocationId, resolution: 'mark_aborted' });
        release();
        await assert.rejects(second, { code: 'INVOCATION_ALREADY_RESOLVED' });
        assert.equal(b.listInvocations(serviceId).find(i => i.invocationId === row.invocationId)?.status, 'failed');
        assert.equal(b.getServiceMetrics(serviceId, 'owner').dailySpendUsd, 0.12);
        assert.equal(calls, 5);
      } finally {
        a.close();
        b.close();
      }
    });


    await check('detectMutableModelAlias discloses mutable aliases and recognizes pinned revisions', () => {
      const mutable = detectMutableModelAlias('openai', 'gpt-4.1');
      assert.equal(mutable.mutableAliasDisclosed, true);
      assert.ok(mutable.aliasDisclosureNote?.includes('mutable alias'));

      const pinned = detectMutableModelAlias('ollama', 'qwen3:32b', `sha256:${'a'.repeat(64)}`);
      assert.equal(pinned.mutableAliasDisclosed, false);
      assert.equal(pinned.aliasDisclosureNote, undefined);

      const dated = detectMutableModelAlias('anthropic', 'claude-sonnet-4-20260514');
      assert.equal(dated.mutableAliasDisclosed, false);
    });

    await check('Refuses non-actionable trials and missing explicit owner spend caps', () => {
      assert.throws(
        () =>
          runtime.createServiceFromTrial({
            ownerId: 'owner-did',
            workspaceKey: 'ws-1',
            sourceTrialId: 'jt_example',
            trialActionable: false,
            contract: supplierContract,
            runnerBinding: { kind: 'loopback-openai-runner', targetLabel: 'local-runner', endpointOrigin: runner.origin },
            model: { provider: 'loopback', model: 'valid-quote' },
            spendCapPerCallUsd: 0.25,
            spendCapDailyUsd: 2.0,
            dataDestinationLabel: 'Owner local runner',
          }),
        (err: unknown) => err instanceof JobServiceError && err.code === 'TRIAL_NOT_ACTIONABLE' && err.status === 409,
      );

      assert.throws(
        () =>
          runtime.createServiceFromTrial({
            ownerId: 'owner-did',
            workspaceKey: 'ws-1',
            sourceTrialId: 'jt_ok',
            trialActionable: true,
            contract: supplierContract,
            runnerBinding: { kind: 'loopback-openai-runner', targetLabel: 'local-runner', endpointOrigin: runner.origin },
            model: { provider: 'loopback', model: 'valid-quote' },
            spendCapPerCallUsd: Number.NaN,
            spendCapDailyUsd: 2.0,
            dataDestinationLabel: 'Owner local runner',
          }),
        (err: unknown) => err instanceof JobServiceError && err.code === 'EXPLICIT_BUDGET_REQUIRED' && err.status === 400,
      );
    });

    const { service: supplierSvc, revision: rev1 } = runtime.createServiceFromTrial({
      ownerId: 'owner-did',
      workspaceKey: 'ws-1',
      slug: 'sku-42-quotes',
      sourceTrialId: 'jt_measured_1',
      trialActionable: true,
      contract: supplierContract,
      runnerBinding: { kind: 'loopback-openai-runner', targetLabel: 'Owner Loopback Runner', endpointOrigin: runner.origin },
      model: { provider: 'loopback', model: 'valid-quote' },
      skillRevisions: [{ skillSlug: 'supplier-quote-comparison', sha256: 'sha256:deadbeef' }],
      spendCapPerCallUsd: 0.25,
      spendCapDailyUsd: 2.0,
      dataDestinationLabel: 'Owner Loopback Runner (127.0.0.1)',
    });

    await check('Clean-session synthetic target probe validates rev1 (including changed freight) and promotes', async () => {
      assert.equal(supplierSvc.sharingEnabled, false);
      assert.equal(supplierSvc.activeRevisionId, null);
      assert.equal(supplierSvc.trainingAuthorized, false);
      assert.equal(supplierSvc.publicListingAuthorized, false);
      assert.equal(supplierSvc.spendingAuthorityGranted, false);
      assert.equal(supplierSvc.payerPolicy.buyerPaymentEnabled, false);

      const report = await runtime.validateRevision(supplierSvc.serviceId, rev1.revisionId, 'owner-did');
      assert.equal(report.infraOk, true);
      assert.equal(report.comparatorPassed, true);
      assert.equal(report.probeCaseCount, 3, '2 public fixtures + 1 changed-freight synthetic probe');
      assert.equal(report.mutableAliasDisclosed, true);
      assert.ok(runner.sawAuth(), 'server-side key resolver must authenticate runner without exposing key');

      const promoted = runtime.promoteRevision(supplierSvc.serviceId, rev1.revisionId, 'owner-did');
      assert.equal(promoted.service.sharingEnabled, true);
      assert.equal(promoted.service.activeRevisionId, rev1.revisionId);
      assert.equal(promoted.revision.status, 'active');
    });

    await check('Broken runner (cheapest base price ignoring freight) fails probe and cannot promote', async () => {
      const badRev = runtime.stageRevision({
        serviceId: supplierSvc.serviceId,
        ownerId: 'owner-did',
        contract: supplierContract,
        model: { provider: 'loopback', model: 'broken-base-price' },
      });
      const report = await runtime.validateRevision(supplierSvc.serviceId, badRev.revisionId, 'owner-did');
      assert.equal(report.infraOk, true);
      assert.equal(report.comparatorPassed, false);
      assert.equal(report.failureCode, 'PROBE_COMPARATOR_FAILED');

      await assert.rejects(
        async () => runtime.promoteRevision(supplierSvc.serviceId, badRev.revisionId, 'owner-did'),
        (err: unknown) => err instanceof JobServiceError && err.code === 'REVISION_VALIDATION_FAILED' && err.status === 409,
      );
      // Original rev1 stays active!
      assert.equal(runtime.getService(supplierSvc.serviceId)?.activeRevisionId, rev1.revisionId);
    });

    await check('Second identity invokes changed Pine freight -> Bay ($520) & incomplete freight -> pause; zero secret leaks', async () => {
      const { grant, bearerToken } = runtime.grantCallerAccess({
        serviceId: supplierSvc.serviceId,
        ownerId: 'owner-did',
        callerId: 'colleague-did',
        callerLabel: 'Colleague Reviewer',
        scopes: ['form', 'mcp'],
      });
      const auth = runtime.authenticateCallerToken(bearerToken, 'form');
      assert.ok(auth);
      assert.equal(auth.grant.callerId, 'colleague-did');

      // Descriptor & generated schemas contain zero secrets
      const desc = runtime.getPublicDescriptor(supplierSvc.serviceId);
      const serializedDesc = JSON.stringify({ desc, form: buildServiceInputFormSchema(supplierContract), mcp: buildServiceMcpToolSchema(desc) });
      assert.equal(serializedDesc.includes(OWNER_SECRET), false);
      assert.equal(desc.buyerPaymentEnabled, false);
      assert.equal(desc.publicListingAuthorized, false);
      assert.equal(desc.trainingAuthorized, false);
      assert.equal(desc.spendingAuthorityGranted, false);
      assert.equal(desc.mcpToolName, 'job_service_sku_42_quotes');

      // Changed Pine freight: $490 + $45 = $535 => Bay ($520) wins, saving $15 over Pine!
      const changedInput: SupplierQuoteComparisonInput = {
        ...DEFAULT_SUPPLIER_QUOTE_INPUT,
        quotes: [
          DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[0], // Lotus: 460 + 65 = 525
          { ...DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[1], freightCents: 4500 }, // Pine: 490 + 45 = 535
          DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[2], // Bay: 480 + 40 = 520
        ],
      };
      const res1 = await runtime.invoke({
        serviceId: supplierSvc.serviceId,
        callerId: 'colleague-did',
        grantId: grant.grantId,
        channel: 'form',
        idempotencyKey: 'colleague-run-1',
        input: changedInput,
      });
      assert.equal(res1.idempotentReplay, false);
      assert.equal(res1.invocation.status, 'committed');
      assert.equal(res1.invocation.pinnedRevisionId, rev1.revisionId);
      assert.equal((res1.invocation.redactedOutput as { choice: string }).choice, 'Bay');
      assert.equal((res1.invocation.redactedOutput as { orders: number }).orders, 0);
      assert.equal(res1.invocation.costSource, 'reconciled');
      assert.equal(res1.invocation.costUsd, 0.015);
      assert.equal(JSON.stringify(res1).includes(OWNER_SECRET), false);

      // Incomplete Pine freight -> pause_for_evidence
      const incompleteInput: SupplierQuoteComparisonInput = {
        ...DEFAULT_SUPPLIER_QUOTE_INPUT,
        quotes: [
          DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[0],
          { ...DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[1], freightCents: null },
          DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[2],
        ],
      };
      const res2 = await runtime.invoke({
        serviceId: supplierSvc.serviceId,
        callerId: 'colleague-did',
        grantId: grant.grantId,
        channel: 'mcp',
        idempotencyKey: 'colleague-run-2',
        input: incompleteInput,
      });
      assert.equal(res2.invocation.status, 'paused_for_evidence');
      assert.equal((res2.invocation.redactedOutput as { status: string }).status, 'pause_for_missing_evidence');

      // Uninvited caller refused 403
      await assert.rejects(
        async () =>
          runtime.invoke({
            serviceId: supplierSvc.serviceId,
            callerId: 'stranger-did',
            channel: 'mcp',
            idempotencyKey: 'stranger-1',
            input: changedInput,
          }),
        (err: unknown) => err instanceof JobServiceError && err.code === 'SERVICE_ACCESS_REVOKED' && err.status === 403,
      );

      // Revocation blocks next request immediately
      runtime.revokeCallerAccess(supplierSvc.serviceId, grant.grantId, 'owner-did');
      assert.equal(runtime.authenticateCallerToken(bearerToken, 'mcp'), null);
      await assert.rejects(
        async () =>
          runtime.invoke({
            serviceId: supplierSvc.serviceId,
            callerId: 'colleague-did',
            grantId: grant.grantId,
            channel: 'form',
            idempotencyKey: 'colleague-run-3',
            input: changedInput,
          }),
        (err: unknown) => err instanceof JobServiceError && err.code === 'SERVICE_ACCESS_REVOKED' && err.status === 403,
      );
    });

    await check('Second job (release-readiness-snapshot) runs through identical generic contract & runtime', async () => {
      const { service: relSvc, revision: relRev } = runtime.createServiceFromTrial({
        ownerId: 'owner-did',
        workspaceKey: 'ws-1',
        slug: 'release-readiness',
        sourceTrialId: 'jt_rel_1',
        trialActionable: true,
        contract: releaseContract,
        runnerBinding: { kind: 'loopback-openai-runner', targetLabel: 'Owner Loopback Runner', endpointOrigin: runner.origin },
        model: { provider: 'loopback', model: 'valid-release', modelRevision: `sha256:${'b'.repeat(64)}` },
        spendCapPerCallUsd: 0.1,
        spendCapDailyUsd: 1.0,
        dataDestinationLabel: 'Owner Loopback Runner',
      });
      const val = await runtime.validateRevision(relSvc.serviceId, relRev.revisionId, 'owner-did');
      assert.equal(val.infraOk, true);
      assert.equal(val.comparatorPassed, true);
      assert.equal(val.mutableAliasDisclosed, false);
      runtime.promoteRevision(relSvc.serviceId, relRev.revisionId, 'owner-did');

      const { grant } = runtime.grantCallerAccess({
        serviceId: relSvc.serviceId,
        ownerId: 'owner-did',
        callerId: 'release-peer',
        scopes: ['form', 'mcp'],
      });

      const defective = await runtime.invoke({
        serviceId: relSvc.serviceId,
        callerId: 'release-peer',
        grantId: grant.grantId,
        channel: 'form',
        idempotencyKey: 'rel-defective',
        input: DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT,
      });
      assert.equal(defective.invocation.status, 'committed');
      assert.equal((defective.invocation.redactedOutput as { verdict: string }).verdict, 'not_ready');

      const complete = await runtime.invoke({
        serviceId: relSvc.serviceId,
        callerId: 'release-peer',
        grantId: grant.grantId,
        channel: 'mcp',
        idempotencyKey: 'rel-complete',
        input: DEFAULT_RELEASE_READINESS_COMPLETE_CONTROL_INPUT,
      });
      assert.equal(complete.invocation.status, 'committed');
      assert.equal((complete.invocation.redactedOutput as { verdict: string }).verdict, 'ready');
    });

    await check('Security regression: shell-free CLI probe refuses injection payloads and zero execSync remains in CLI adapters', () => {
      const nodeVer = probeCliVersion(process.execPath);
      assert.match(nodeVer, /^v\d+\.\d+\.\d+/);

      for (const badPath of [
        'claude & calc.exe',
        'claude;echo pwned',
        '$(id)',
        '`id`',
        'claude\nwhoami',
        'C:\\bin\\claude.cmd & dir',
        'claude|cat /etc/passwd',
        'C:\\bin\\foo"bar.cmd',
      ]) {
        assert.throws(() => probeCliVersion(badPath), /CLI_PROBE_UNSAFE_PATH/, `expected refusal for ${JSON.stringify(badPath)}`);
      }
      assert.throws(() => resolveCliBinary('claude;whoami', 'claude.exe'), /CLI_PROBE_UNSAFE_BINARY_NAME/);

      for (const adapterFile of ['claude-cli.ts', 'codex-cli.ts', 'gemini-cli.ts']) {
        const src = readFileSync(resolve('packages', 'adapters', 'src', adapterFile), 'utf8');
        assert.equal(/\bexecSync\s*\(/.test(src), false, `${adapterFile} must not call execSync()`);
      }
    });
  } finally {
    runtime.close();
    runner.server.close();
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    } catch {
      // ignore Windows temp lock on shutdown
    }
  }

  console.log(`\nverify-phase37-job-services-execution: ${passed} passed, 0 failed\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
