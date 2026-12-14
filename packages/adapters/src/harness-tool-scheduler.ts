// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 32 (AO-32A) — Parallel Read / Ordered Write Tool Scheduler,
 * Structured Argument & Size-Overrun Validator, and Paginated Lazy Tool Catalog.
 */

export interface HarnessToolSchemaProperty {
  type?: string;
  enum?: readonly unknown[];
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  description?: string;
}

export interface HarnessToolSchema {
  name: string;
  description: string;
  fullInstructions?: string;
  readOnly?: boolean;
  rarelyUsed?: boolean;
  inputSchema?: {
    type?: string;
    properties?: Record<string, HarnessToolSchemaProperty>;
    required?: readonly string[];
  };
}

export interface HarnessToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface HarnessToolExecutionResult {
  toolCallId: string;
  name: string;
  ok: boolean;
  output: string;
  executedInParallel: boolean;
  validationError?: {
    argument: string;
    code: string;
    bytesOverLimit?: number;
  };
}

export const DEFAULT_READ_ONLY_TOOLS = new Set<string>([
  'read_file',
  'list_files',
  'search_files',
  'git_status',
  'git_diff',
  'get_roster',
  'inspect_board',
  'read_ci_evidence',
  'read_workspace_evidence',
  'context_manage',
  'cbom_scan_workspace',
  'cbom_summarize_quantum_risk',
  'browser_inspect',
  'poll_shell_job',
]);

export function isReadOnlyTool(name: string, schema?: HarnessToolSchema): boolean {
  if (typeof schema?.readOnly === 'boolean') return schema.readOnly;
  return DEFAULT_READ_ONLY_TOOLS.has(name);
}

export interface ToolValidationOptions {
  maxArgBytes?: number;
  allowedWorkspacePrefix?: string;
}

export interface ToolValidationResult {
  ok: boolean;
  argument?: string;
  code?: string;
  message?: string;
  bytesOverLimit?: number;
}

/**
 * Validates tool arguments against both JSON Schema rules (required, types, enums)
 * AND non-JSON-Schema rules (path traversal, byte-overrun limits, non-empty commands),
 * explicitly telling the model which argument failed and how far over the limit it went.
 */
export function validateToolArguments(
  name: string,
  args: Record<string, unknown> | null | undefined,
  schema?: HarnessToolSchema,
  options?: ToolValidationOptions,
): ToolValidationResult {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return {
      ok: false,
      argument: '<root>',
      code: 'TOOL_ARG_NOT_OBJECT',
      message: `Tool "${name}" argument validation failed: expected a JSON object.`,
    };
  }

  const maxArgBytes = options?.maxArgBytes ?? 256 * 1024;
  for (const [key, val] of Object.entries(args)) {
    if (typeof val === 'string') {
      const byteLen = Buffer.byteLength(val, 'utf8');
      if (byteLen > maxArgBytes) {
        const over = byteLen - maxArgBytes;
        return {
          ok: false,
          argument: key,
          code: 'TOOL_ARG_SIZE_EXCEEDED',
          bytesOverLimit: over,
          message: `Tool "${name}" argument "${key}" exceeded max size (${byteLen} bytes > ${maxArgBytes} byte limit; ${over} bytes over limit).`,
        };
      }
      const prop = schema?.inputSchema?.properties?.[key];
      if (prop?.maxLength !== undefined && val.length > prop.maxLength) {
        const over = val.length - prop.maxLength;
        return {
          ok: false,
          argument: key,
          code: 'TOOL_ARG_MAX_LENGTH_EXCEEDED',
          bytesOverLimit: over,
          message: `Tool "${name}" argument "${key}" exceeded maxLength (${val.length} > ${prop.maxLength}; ${over} chars over limit).`,
        };
      }
    }
  }

  // Non-JSON-schema safety rules that do not survive JSON Schema conversion
  if ((name === 'read_file' || name === 'write_file' || name === 'edit_file' || name === 'list_files') && typeof args.path === 'string') {
    const normalized = args.path.replaceAll('\\', '/');
    if (normalized.split('/').includes('..') || normalized.includes('\0')) {
      return {
        ok: false,
        argument: 'path',
        code: 'TOOL_ARG_PATH_TRAVERSAL',
        message: `Tool "${name}" argument "path" failed non-schema validation: path traversal or NUL byte is forbidden.`,
      };
    }
  }
  if (name === 'run_shell' && typeof args.command === 'string' && args.command.trim().length === 0) {
    return {
      ok: false,
      argument: 'command',
      code: 'TOOL_ARG_EMPTY_COMMAND',
      message: `Tool "run_shell" argument "command" failed validation: command must not be blank or whitespace-only.`,
    };
  }

  const required = schema?.inputSchema?.required ?? [];
  for (const reqKey of required) {
    if (args[reqKey] === undefined || args[reqKey] === null || args[reqKey] === '') {
      return {
        ok: false,
        argument: reqKey,
        code: 'TOOL_ARG_REQUIRED',
        message: `Tool "${name}" argument "${reqKey}" is required.`,
      };
    }
  }

  const properties = schema?.inputSchema?.properties ?? {};
  for (const [key, prop] of Object.entries(properties)) {
    const val = args[key];
    if (val === undefined) continue;
    if (prop.type === 'string' && typeof val !== 'string') {
      return {
        ok: false,
        argument: key,
        code: 'TOOL_ARG_TYPE_MISMATCH',
        message: `Tool "${name}" argument "${key}" must be a string (got ${typeof val}).`,
      };
    }
    if (prop.type === 'number' && (typeof val !== 'number' || !Number.isFinite(val))) {
      return {
        ok: false,
        argument: key,
        code: 'TOOL_ARG_TYPE_MISMATCH',
        message: `Tool "${name}" argument "${key}" must be a finite number (got ${typeof val}).`,
      };
    }
    if (prop.type === 'boolean' && typeof val !== 'boolean') {
      return {
        ok: false,
        argument: key,
        code: 'TOOL_ARG_TYPE_MISMATCH',
        message: `Tool "${name}" argument "${key}" must be a boolean (got ${typeof val}).`,
      };
    }
    if (prop.type === 'array' && !Array.isArray(val)) {
      return {
        ok: false,
        argument: key,
        code: 'TOOL_ARG_TYPE_MISMATCH',
        message: `Tool "${name}" argument "${key}" must be an array (got ${typeof val}).`,
      };
    }
    if (prop.enum && !prop.enum.includes(val)) {
      return {
        ok: false,
        argument: key,
        code: 'TOOL_ARG_ENUM_MISMATCH',
        message: `Tool "${name}" argument "${key}" must be one of [${prop.enum.join(', ')}] (got ${JSON.stringify(val)}).`,
      };
    }
  }

  return { ok: true };
}

/**
 * Executes a batch of model tool calls:
 * - Consecutive independent read-only calls run concurrently via `Promise.all`.
 * - Mutating / write calls act as ordering barriers and execute strictly sequentially.
 * - Missing/unknown tools and validation errors return recoverable tool errors (never kill the session).
 * - Output array always matches the exact input `toolCalls` order for faithful session resume.
 */
export async function executeToolBatch(
  toolCalls: HarnessToolCall[],
  options: {
    schemas?: Map<string, HarnessToolSchema>;
    knownTools?: Set<string>;
    maxArgBytes?: number;
    signal?: AbortSignal;
    executor: (call: HarnessToolCall) => Promise<string>;
  },
): Promise<HarnessToolExecutionResult[]> {
  const results: HarnessToolExecutionResult[] = new Array(toolCalls.length);

  const runSingle = async (
    call: HarnessToolCall,
    executedInParallel: boolean,
  ): Promise<HarnessToolExecutionResult> => {
    if (options.signal?.aborted) {
      return {
        toolCallId: call.id,
        name: call.name,
        ok: false,
        output: `Error [TURN_ABORTED]: Tool "${call.name}" skipped because turn was cancelled.`,
        executedInParallel,
      };
    }
    if (options.knownTools && !options.knownTools.has(call.name)) {
      return {
        toolCallId: call.id,
        name: call.name,
        ok: false,
        output: `Error [UNKNOWN_TOOL]: Tool "${call.name}" is not available in this session. Choose an available tool.`,
        executedInParallel,
        validationError: { argument: '<tool>', code: 'UNKNOWN_TOOL' },
      };
    }
    const schema = options.schemas?.get(call.name);
    const validation = validateToolArguments(call.name, call.arguments, schema, {
      maxArgBytes: options.maxArgBytes,
    });
    if (!validation.ok) {
      return {
        toolCallId: call.id,
        name: call.name,
        ok: false,
        output: `Error [${validation.code}]: ${validation.message}`,
        executedInParallel,
        validationError: {
          argument: validation.argument ?? '<unknown>',
          code: validation.code ?? 'VALIDATION_ERROR',
          ...(validation.bytesOverLimit !== undefined ? { bytesOverLimit: validation.bytesOverLimit } : {}),
        },
      };
    }
    try {
      const output = await options.executor(call);
      return {
        toolCallId: call.id,
        name: call.name,
        ok: true,
        output,
        executedInParallel,
      };
    } catch (err) {
      return {
        toolCallId: call.id,
        name: call.name,
        ok: false,
        output: `Error: ${err instanceof Error ? err.message : String(err)}`,
        executedInParallel,
      };
    }
  };

  let i = 0;
  while (i < toolCalls.length) {
    const cur = toolCalls[i]!;
    const curSchema = options.schemas?.get(cur.name);
    if (isReadOnlyTool(cur.name, curSchema)) {
      const readBatch: Array<{ idx: number; call: HarnessToolCall }> = [];
      while (i < toolCalls.length) {
        const candidate = toolCalls[i]!;
        const schema = options.schemas?.get(candidate.name);
        if (!isReadOnlyTool(candidate.name, schema)) break;
        readBatch.push({ idx: i, call: candidate });
        i += 1;
      }
      const isParallel = readBatch.length > 1;
      const settled = await Promise.all(readBatch.map((item) => runSingle(item.call, isParallel)));
      for (let k = 0; k < readBatch.length; k += 1) {
        results[readBatch[k]!.idx] = settled[k]!;
      }
    } else {
      results[i] = await runSingle(cur, false);
      i += 1;
    }
  }

  return results;
}

export interface ToolCatalogBudgetOptions {
  maxTokensPerTool?: number;
  maxTotalTokens?: number;
  pageSize?: number;
}

export interface PaginatedToolCatalogPage {
  page: number;
  pageSize: number;
  totalTools: number;
  totalPages: number;
  estimatedTokens: number;
  interactiveAuthAllowed: false;
  tools: Array<{
    name: string;
    description: string;
    loadedFullInstructions: boolean;
    inputSchema?: HarnessToolSchema['inputSchema'];
  }>;
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Manages large tool catalogs safely:
 * - Deterministic alphabetical ordering (keeps prompt-cache prefix stable even when optional tools toggle).
 * - Paginates large catalogs and budgets tokens per tool and across all tools.
 * - Loads full instructions only when a tool is first used (`markToolUsed`).
 * - Tool discovery is strictly non-interactive (`interactiveAuthAllowed: false` — never initiates OAuth).
 */
export class ToolCatalogManager {
  private readonly tools = new Map<string, HarnessToolSchema>();
  private readonly usedTools = new Set<string>();
  private readonly maxTokensPerTool: number;
  private readonly maxTotalTokens: number;
  private readonly defaultPageSize: number;

  constructor(options?: ToolCatalogBudgetOptions) {
    this.maxTokensPerTool = options?.maxTokensPerTool ?? 400;
    this.maxTotalTokens = options?.maxTotalTokens ?? 8000;
    this.defaultPageSize = options?.pageSize ?? 25;
  }

  register(tool: HarnessToolSchema): void {
    this.tools.set(tool.name, tool);
  }

  registerMany(list: HarnessToolSchema[]): void {
    for (const t of list) this.register(t);
  }

  markToolUsed(name: string): string | undefined {
    this.usedTools.add(name);
    return this.tools.get(name)?.fullInstructions;
  }

  hasFullInstructionsLoaded(name: string): boolean {
    return this.usedTools.has(name);
  }

  listPage(options?: {
    page?: number;
    pageSize?: number;
    includeRarelyUsed?: boolean;
  }): PaginatedToolCatalogPage {
    const page = Math.max(1, options?.page ?? 1);
    const pageSize = Math.max(1, options?.pageSize ?? this.defaultPageSize);
    const includeRare = options?.includeRarelyUsed ?? false;

    const sorted = [...this.tools.values()]
      .filter((t) => includeRare || !t.rarelyUsed || this.usedTools.has(t.name))
      .sort((a, b) => a.name.localeCompare(b.name));

    const totalTools = sorted.length;
    const totalPages = Math.max(1, Math.ceil(totalTools / pageSize));
    const slice = sorted.slice((page - 1) * pageSize, page * pageSize);

    let totalEst = 0;
    const out: PaginatedToolCatalogPage['tools'] = [];
    for (const t of slice) {
      const fullLoaded = this.usedTools.has(t.name) && Boolean(t.fullInstructions);
      let desc = fullLoaded ? `${t.description}\n${t.fullInstructions}` : t.description;
      const maxChars = this.maxTokensPerTool * 4;
      if (desc.length > maxChars) {
        desc = `${desc.slice(0, Math.max(20, maxChars - 16))}...[budget-cap]`;
      }
      const entryTokens = estimateTokens(desc) + estimateTokens(JSON.stringify(t.inputSchema ?? {}));
      if (totalEst + entryTokens > this.maxTotalTokens && out.length > 0) break;
      totalEst += entryTokens;
      out.push({
        name: t.name,
        description: desc,
        loadedFullInstructions: fullLoaded,
        ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}),
      });
    }

    return {
      page,
      pageSize,
      totalTools,
      totalPages,
      estimatedTokens: totalEst,
      interactiveAuthAllowed: false,
      tools: out,
    };
  }
}
