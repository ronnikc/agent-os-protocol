// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Offline Colab / Kaggle `.ipynb` Notebook Exporter
 * (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * - Defaults to `mode: 'synthetic'` (safe synthetic sample, schema, approved Apache-2.0/MIT/BSD recipe).
 * - Custom dataset exports require an active `'notebook-export'` grant matching `manifestDigest`.
 * - Scans every generated notebook artifact before returning (blocking host paths, secrets, and AGPL-3.0 UI packages).
 */

import { redactSensitiveText } from '@agent-os-protocol/protocol-core';
import { ForgeError, type ForgePermissionStore } from './permissions-and-lineage.js';

export const FORGE_EXPORT_PERMISSION_REQUIRED_CODE = 'FORGE_EXPORT_PERMISSION_REQUIRED' as const;
export const FORGE_NOTEBOOK_POLICY_VIOLATION_CODE = 'FORGE_NOTEBOOK_POLICY_VIOLATION' as const;

export type NotebookTarget = 'colab' | 'kaggle';

export interface ForgeNotebookInput {
  target: NotebookTarget;
  baseModel: string;
  recipe: 'sft-qlora' | 'sft-lora' | 'dpo-lora' | 'grpo-lora';
  mode?: 'synthetic' | 'dataset';
  datasetId?: string;
  manifestDigest?: string;
  datasetRows?: readonly Record<string, unknown>[];
  workspaceDir?: string;
  permissionStore?: ForgePermissionStore;
  grantId?: string;
}

export interface ForgeNotebookArtifact {
  target: NotebookTarget;
  mode: 'synthetic' | 'dataset';
  filename: string;
  notebookJson: string;
  notebook: {
    nbformat: 4;
    nbformat_minor: 5;
    metadata: Record<string, unknown>;
    cells: Array<{
      cell_type: 'markdown' | 'code';
      metadata: Record<string, unknown>;
      source: string[];
      outputs?: unknown[];
      execution_count?: null;
    }>;
  };
}

export interface NotebookScanResult {
  safe: boolean;
  violations: string[];
}

const SYNTHETIC_SAMPLE_ROWS: readonly Record<string, unknown>[] = [
  {
    messages: [
      { role: 'system', content: 'You are a concise, schema-accurate coding assistant.' },
      { role: 'user', content: 'Return a JSON tool call to inspect README.md.' },
      { role: 'assistant', content: '{"tool_calls":[{"name":"read_file","arguments":{"path":"README.md"}}]}' },
    ],
  },
  {
    messages: [
      { role: 'system', content: 'You are a concise, schema-accurate coding assistant.' },
      { role: 'user', content: 'Explain why strict input validation matters before dispatch.' },
      { role: 'assistant', content: 'Validating arguments and permissions before dispatch prevents unauthorized or malformed side effects.' },
    ],
  },
];

/**
 * Verifies a generated notebook artifact contains no local host paths, secrets,
 * or disallowed AGPL-3.0 references.
 */
export function scanNotebookArtifact(notebookJson: string): NotebookScanResult {
  const violations: string[] = [];

  if (/[A-Za-z]:\\\\?Users\\\\?[^"\s]+/i.test(notebookJson) || /[A-Za-z]:\\Repos\\/i.test(notebookJson)) {
    violations.push('Contains Windows host path.');
  }
  if (/\/Users\/[A-Za-z0-9._-]+\//.test(notebookJson) || /\/home\/[A-Za-z0-9._-]+\//.test(notebookJson)) {
    violations.push('Contains POSIX host home path.');
  }
  if (/unsloth-studio|AGPL-3\.0/i.test(notebookJson)) {
    violations.push('Contains disallowed AGPL-3.0 / unsloth-studio reference.');
  }
  const secretCheck = redactSensitiveText(notebookJson);
  if (secretCheck.redacted) {
    violations.push(`Contains sensitive secret/PII pattern(s): ${secretCheck.categories.join(', ')}.`);
  }

  return { safe: violations.length === 0, violations };
}

function toLines(text: string): string[] {
  return text.split('\n').map((line, i, arr) => (i < arr.length - 1 ? `${line}\n` : line));
}

export function generateForgeNotebook(input: ForgeNotebookInput): ForgeNotebookArtifact {
  const mode = input.mode ?? 'synthetic';

  let rows: readonly Record<string, unknown>[] = SYNTHETIC_SAMPLE_ROWS;
  if (mode === 'dataset') {
    if (!input.datasetId || !input.manifestDigest || !input.workspaceDir || !input.permissionStore) {
      throw new ForgeError(
        FORGE_EXPORT_PERMISSION_REQUIRED_CODE,
        'Custom dataset notebook export requires datasetId, manifestDigest, workspaceDir, and permissionStore.',
        403,
      );
    }
    const grantCheck = input.permissionStore.checkGrant({
      grantId: input.grantId,
      workspaceDir: input.workspaceDir,
      purpose: 'notebook-export',
      datasetId: input.datasetId,
      manifestDigest: input.manifestDigest,
      destination: input.target,
    });
    if (!grantCheck.allowed) {
      throw new ForgeError(
        FORGE_EXPORT_PERMISSION_REQUIRED_CODE,
        grantCheck.reason ?? 'Missing valid notebook-export grant.',
        403,
      );
    }
    rows = input.datasetRows ?? [];
  }

  const installCmd =
    'pip install -q "transformers>=4.49,<5" "peft>=0.14,<1" "trl>=0.15,<1" "datasets>=3.2,<4" "accelerate>=1.3,<2"';

  const notebook: ForgeNotebookArtifact['notebook'] = {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
      language_info: { name: 'python', version: '3.11' },
      agent_os_forge: {
        target: input.target,
        mode,
        recipe: input.recipe,
        base_model: input.baseModel,
        license_boundary: 'Apache-2.0 / MIT / BSD approved dependencies only',
        ...(mode === 'dataset' ? { dataset_id: input.datasetId, manifest_digest: input.manifestDigest } : {}),
      },
    },
    cells: [
      {
        cell_type: 'markdown',
        metadata: {},
        source: toLines(
          `# Agent OS Forge — ${input.target === 'colab' ? 'Google Colab' : 'Kaggle'} Training Notebook\n\n` +
            `- **Base model:** \`${input.baseModel}\`\n` +
            `- **Recipe:** \`${input.recipe}\`\n` +
            `- **Mode:** \`${mode}\`${mode === 'synthetic' ? ' (safe synthetic sample default)' : ''}\n` +
            '- **Re-import:** Download the merged adapter + checksum manifest and run `agent-os forge promote` after local SelfForge evaluation.\n',
        ),
      },
      {
        cell_type: 'code',
        metadata: {},
        execution_count: null,
        outputs: [],
        source: toLines(`# Approved permissive-license training stack\n!${installCmd}\n`),
      },
      {
        cell_type: 'code',
        metadata: {},
        execution_count: null,
        outputs: [],
        source: toLines(
          `import json\n` +
            `SAMPLES = json.loads(${JSON.stringify(JSON.stringify(rows))})\n` +
            `print(f"Loaded {len(SAMPLES)} training sample(s) for recipe ${input.recipe}")\n`,
        ),
      },
      {
        cell_type: 'code',
        metadata: {},
        execution_count: null,
        outputs: [],
        source: toLines(
          `# Skeleton recipe placeholder — attach GPU runtime and execute training loop\n` +
            `BASE_MODEL = ${JSON.stringify(input.baseModel)}\n` +
            `RECIPE = ${JSON.stringify(input.recipe)}\n` +
            `print("Ready to train", BASE_MODEL, "with", RECIPE)\n`,
        ),
      },
    ],
  };

  const notebookJson = JSON.stringify(notebook, null, 2);
  const scan = scanNotebookArtifact(notebookJson);
  if (!scan.safe) {
    throw new ForgeError(
      FORGE_NOTEBOOK_POLICY_VIOLATION_CODE,
      `Generated notebook rejected by safety scan: ${scan.violations.join(' ')}`,
      400,
    );
  }

  return {
    target: input.target,
    mode,
    filename: `agent-os-forge-${input.target}-${input.recipe}-${mode}.ipynb`,
    notebookJson,
    notebook,
  };
}
