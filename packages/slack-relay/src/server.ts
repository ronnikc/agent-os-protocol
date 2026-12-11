// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import express, { type Request, type Response } from 'express';
import { verifyDiscordSignature, verifySlackSignature } from './verifier.js';
import { handleSlackCommand, type SlackCommandPayload } from './commands.js';
import { handleInteractiveApprovalCallback } from './approval-cards.js';
import type { LobbyStore } from '../../lobby-server/src/store.js';
import type { DecisionReceipt, LobbyMessage } from '@agent-os-protocol/protocol-core';

export * from './blocks.js';
export * from './approval-cards.js';
export * from './commands.js';
export * from './verifier.js';

export interface SlackRelayOptions {
  port: number;
  signingSecret: string;
  /** Optional 64-hex Ed25519 Discord application public key. Required for `/api/v1/discord/interactions` (fails closed when omitted). */
  discordPublicKey?: string;
  store: LobbyStore;
  lobbyId: string;
  sendMessageToLobby: (lobbyId: string, msg: LobbyMessage) => Promise<void>;
}

export function startSlackRelayServer(options: SlackRelayOptions) {
  const app = express();

  // Capture the raw body buffer for signature verification checks
  app.use(
    express.urlencoded({
      extended: true,
      verify: (req: any, _res: any, buf: Buffer) => {
        req.rawBody = buf.toString('utf8');
      }
    })
  );
  app.use(
    express.json({
      verify: (req: any, _res: any, buf: Buffer) => {
        req.rawBody = buf.toString('utf8');
      }
    })
  );

  const processedRequests = new Map<string, number>();

  app.post('/api/v1/slack/commands', async (req: Request, res: Response) => {
    const rawBody = (req as any).rawBody || '';
    const timestamp = req.headers['x-slack-request-timestamp'] as string;
    const signature = req.headers['x-slack-signature'] as string;

    // Enforce Slack timestamp tolerance (5 minutes / 300 seconds)
    const nowSec = Math.floor(Date.now() / 1000);
    const requestSec = parseInt(timestamp, 10);
    if (isNaN(requestSec) || Math.abs(nowSec - requestSec) > 300) {
      return res.status(401).json({ error: 'Slack request timestamp outside of tolerable window' });
    }

    // Validate request signature against Slack's signing secret
    const isValid = verifySlackSignature(options.signingSecret, rawBody, timestamp, signature);
    if (!isValid) {
      return res.status(401).json({ error: 'Invalid Slack request signature verification' });
    }

    // Deduplicate duplicate command retries
    const reqId = req.body.trigger_id || `${req.body.user_id}:${req.body.command}:${req.body.text}:${timestamp}`;
    const now = Date.now();
    
    // Evict expired entries
    for (const [id, exp] of processedRequests.entries()) {
      if (now > exp) processedRequests.delete(id);
    }

    if (processedRequests.has(reqId)) {
      return res.json({
        response_type: 'ephemeral',
        text: 'Duplicate request discarded.'
      });
    }
    processedRequests.set(reqId, now + 10 * 60 * 1000); // cache for 10 minutes

    const payload: SlackCommandPayload = {
      command: req.body.command,
      text: req.body.text,
      user_id: req.body.user_id,
      team_id: req.body.team_id,
      channel_id: req.body.channel_id,
      response_url: req.body.response_url
    };

    try {
      const response = await handleSlackCommand(
        payload,
        options.lobbyId,
        options.store,
        options.sendMessageToLobby
      );
      return res.json(response);
    } catch (err) {
      return res.json({
        response_type: 'ephemeral',
        text: `Internal processing error: ${(err as Error).message}`
      });
    }
  });

  app.post('/api/v1/slack/interactions', (req: Request, res: Response) => {
    const rawBody = (req as any).rawBody || '';
    const timestamp = req.headers['x-slack-request-timestamp'] as string;
    const signature = req.headers['x-slack-signature'] as string;

    const nowSec = Math.floor(Date.now() / 1000);
    const requestSec = parseInt(timestamp, 10);
    if (isNaN(requestSec) || Math.abs(nowSec - requestSec) > 300) {
      return res.status(401).json({ error: 'Slack request timestamp outside of tolerable window' });
    }
    if (!verifySlackSignature(options.signingSecret, rawBody, timestamp, signature)) {
      return res.status(401).json({ error: 'Invalid Slack request signature verification' });
    }

    let interactivePayload: Record<string, any> = {};
    try {
      interactivePayload =
        typeof req.body?.payload === 'string'
          ? JSON.parse(req.body.payload)
          : (req.body as Record<string, any>) || {};
    } catch {
      return res.status(400).json({ ok: false, error: 'Malformed Slack interactive payload.' });
    }

    const firstAction = Array.isArray(interactivePayload.actions) ? interactivePayload.actions[0] : undefined;
    const result = handleInteractiveApprovalCallback({
      platform: 'slack',
      actionId: String(firstAction?.action_id || interactivePayload.action_id || 'approve'),
      requestId: String(firstAction?.value || interactivePayload.request_id || 'unknown-request'),
      expectedTermsDigest: String(interactivePayload.terms_digest || ''),
      actorId: String(interactivePayload.user?.id || 'unknown'),
      decisionReceipt: (interactivePayload.decision_receipt as DecisionReceipt | undefined) ?? null,
    });
    return res.status(result.status).json(result);
  });

  app.post('/api/v1/discord/interactions', (req: Request, res: Response) => {
    if (!options.discordPublicKey) {
      return res.status(503).json({
        ok: false,
        error: 'Discord interactions endpoint is disabled because discordPublicKey is not configured.',
      });
    }
    const rawBody = (req as any).rawBody || '';
    const timestamp = req.headers['x-signature-timestamp'] as string | undefined;
    const signature = req.headers['x-signature-ed25519'] as string | undefined;
    if (!verifyDiscordSignature(options.discordPublicKey, rawBody, timestamp, signature)) {
      return res.status(401).json({ ok: false, error: 'Invalid Discord request signature verification' });
    }
    const body = (req.body as Record<string, any>) || {};
    if (body.type === 1) {
      return res.status(200).json({ type: 1 });
    }
    const result = handleInteractiveApprovalCallback({
      platform: 'discord',
      actionId: String(body.data?.custom_id || body.action_id || 'approve'),
      requestId: String(body.request_id || body.data?.request_id || 'unknown-request'),
      expectedTermsDigest: String(body.terms_digest || body.data?.terms_digest || ''),
      actorId: String(body.member?.user?.id || body.user?.id || 'unknown'),
      decisionReceipt: (body.decision_receipt as DecisionReceipt | undefined) ?? null,
    });
    return res.status(result.status).json(result);
  });

  const server = app.listen(options.port);
  return {
    close: () => server.close()
  };
}
