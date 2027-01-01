// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// The MCP endpoint for agent apps: five tools, no sessions. It answers clients of the 2026-07-28 revision, which send
// everything with each request, and older ones, which call "initialize" first.

import type { IncomingHttpHeaders } from 'node:http';
import type { Answer } from './wallets.js';

const MODERN = '2026-07-28';
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26'];
const serverInfo = { name: 'concordium-agent-wallet', title: 'Concordium Agent Wallet', version: '0.1.0' };
const instructions =
  'Real payments from the Concordium wallet of the user. The user approves each one in the wallet, unless the user turned on automatic payments; get_budget tells which. Never ask for a seed phrase, passcode or private key.';

const id = { id: { type: 'string', maxLength: 40, description: 'The id that propose_payment or pay_x402 returned' } };
const schema = (properties: object = {}, required = Object.keys(properties)) =>
  ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });
const read = { readOnlyHint: true, openWorldHint: false };
const write = (destructiveHint: boolean) => ({ readOnlyHint: false, destructiveHint, idempotentHint: true, openWorldHint: destructiveHint });
export const tools = [
  {
    name: 'get_budget', title: 'Read the budget', annotations: read, inputSchema: schema(),
    description: 'Read the network, your Agent ID, the accounts you may pay, the assets with their decimals, the remaining limits and the network fee. largestPaymentNow is the most that fits with its fee. Call this before proposing a payment.',
  },
  {
    name: 'propose_payment', title: 'Ask for a payment', annotations: write(true),
    description: 'Ask the wallet for a REAL payment. The user approves it in the wallet, or the wallet pays at once if the user turned on automatic payments. Propose only what the user wants to buy. Amount in atomic units, so 1 CCD is "1000000". Reuse the same order ID when retrying the same purchase.',
    inputSchema: schema({
      order: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$', description: 'Your own ID for this purchase' },
      origin: { type: 'string', maxLength: 255, description: 'HTTPS origin of the merchant' },
      payTo: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{50}$', description: 'Concordium account' },
      asset: { type: 'string', maxLength: 128, description: 'CCD or a protocol-level token ID' },
      amount: { type: 'string', pattern: '^[1-9][0-9]{0,19}$', description: 'Atomic units' },
    }),
  },
  {
    name: 'pay_x402', title: 'Pay an x402 service in USDC', annotations: write(true),
    description: 'Ask the wallet to pay an x402 service in USDC, on a network that get_budget lists. First request the service. It answers 402 with the header PAYMENT-REQUIRED. Pass that header on unchanged, or the JSON body of the answer if there is no such header. The wallet checks the price and the limits like propose_payment. Then read payment_status until it has payment_signature, and send the same request again at once with the header PAYMENT-SIGNATURE set to it. Use the signature for this one request only. It expires after a few minutes.',
    inputSchema: schema({
      order: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$', description: 'Your own ID for this purchase' },
      payment_required: { type: 'string', maxLength: 8192, description: 'Value of the PAYMENT-REQUIRED header, or the JSON body' },
    }),
  },
  {
    name: 'payment_status', title: 'Check a payment', annotations: read, inputSchema: schema(id),
    description: 'Read an order. Only "finalized" means paid. "submitted" is not final. Never pay again while an order is pending, approved or submitted.',
  },
  {
    name: 'cancel_proposal', title: 'Withdraw a request', annotations: write(false), inputSchema: schema(id),
    description: 'Withdraw a proposal that has not been approved or paid yet.',
  },
];
const hints: Record<string, string> = {
  wallet_offline: 'The wallet is not connected. Ask the user to open Chrome on the computer with the Agent Wallet, then try again.',
  wallet_timeout: 'The wallet did not answer in time. If this was a payment request, send it again with the SAME order ID, so that it cannot be paid twice.',
  unknown_method: 'This wallet cannot do that. Paying x402 services in USDC needs the Agent OS Wallet. Other wallets pay with propose_payment.',
  not_paired: 'Ask the user to connect the agent again in the Agent Wallet.',
  inactive: 'The user paused the agent. It can be resumed in the wallet.',
  expired: 'This request or your access has expired. Ask the user to look in the Agent Wallet.',
  over_limit: 'This is above a limit set by the user. Network fees count too. Do not split the payment. The user can edit the limits.',
  network_fee_over_limit: 'The amount fits, but the network fee takes this payment above a limit set by the user. get_budget shows the fee and the largest payment that fits now. The user can raise the daily limit, or wait until it starts again at 00:00 UTC.',
  recipient_blocked: 'The user has not allowed this recipient. They can add it in the wallet with Edit limits.',
  review_pending: 'Another payment is still waiting for the user. Resolve that one first.',
  order_conflict: 'This order ID was used for another payment. Use a new one only for a new purchase.',
  too_many_requests: 'Too many requests. Wait before you try again.',
};

type Reply = { status: number; body?: unknown };
type Message = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: Record<string, unknown> };
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** Values that are not plain ASCII arrive encoded. */
const decode = (value: unknown) => {
  const encoded = typeof value === 'string' && /^=\?base64\?(.*)\?=$/.exec(value);
  return encoded ? Buffer.from(encoded[1], 'base64').toString() : value;
};

export async function answerMcp(headers: IncomingHttpHeaders, body: unknown, call: (op: string, args: unknown) => Promise<Answer>): Promise<Reply> {
  const message = body as Message;
  if (!isObject(body) || message.jsonrpc !== '2.0' || typeof message.method !== 'string')
    return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } } };
  if (message.id === undefined) return { status: 202 };
  const { method, id: number } = message;
  const fail = (status: number, code: number, text: string, data?: object): Reply =>
    ({ status, body: { jsonrpc: '2.0', id: number, error: { code, message: text, ...(data ? { data } : {}) } } });
  if (typeof number !== 'string' && typeof number !== 'number') return fail(400, -32600, 'Invalid request');
  const params = isObject(message.params) ? message.params : {};
  const meta = isObject(params._meta) ? params._meta : {};
  const version = headers['mcp-protocol-version'];
  const named = meta['io.modelcontextprotocol/protocolVersion'];
  const isModern = version === MODERN || named !== undefined;
  if (version !== undefined && ![MODERN, ...LEGACY].includes(String(version)))
    return fail(400, -32022, 'Unsupported protocol version', { supported: [MODERN, ...LEGACY], requested: version });
  if (isModern) {
    if (named !== version) return fail(400, -32020, 'Header mismatch: MCP-Protocol-Version does not match the body');
    if (headers['mcp-method'] !== method) return fail(400, -32020, 'Header mismatch: Mcp-Method does not match the body');
    if (method === 'tools/call' && decode(headers['mcp-name']) !== params.name) return fail(400, -32020, 'Header mismatch: Mcp-Name does not match the body');
    if (!isObject(meta['io.modelcontextprotocol/clientCapabilities'])) return fail(400, -32602, 'Missing client capabilities');
  }
  const give = (result: object): Reply => ({
    status: 200,
    body: { jsonrpc: '2.0', id: number, result: isModern ? { resultType: 'complete', ...result, _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo } } : result },
  });
  const cache = isModern ? { ttlMs: 300_000, cacheScope: 'public' } : {};
  if (method === 'server/discover' && isModern)
    return give({ supportedVersions: [MODERN, ...LEGACY], capabilities: { tools: {} }, instructions, ...cache });
  if (method === 'initialize' && !isModern)
    return give({ protocolVersion: LEGACY.includes(String(params.protocolVersion)) ? params.protocolVersion : LEGACY[0], capabilities: { tools: {} }, serverInfo, instructions });
  if (method === 'ping' && !isModern) return give({});
  if (method === 'tools/list') return give({ tools, ...cache });
  if (method !== 'tools/call') return fail(isModern ? 404 : 200, -32601, 'Method not found');
  if (!tools.some((tool) => tool.name === params.name)) return fail(200, -32602, 'Unknown tool');
  const { result, error } = await call(String(params.name), params.arguments ?? {});
  const content = error ? { error, ...(hints[error] ? { hint: hints[error] } : {}) } : result;
  return give({
    content: [{ type: 'text', text: JSON.stringify(content) }],
    ...(isObject(content) && !error ? { structuredContent: content } : {}),
    isError: Boolean(error),
  });
}
