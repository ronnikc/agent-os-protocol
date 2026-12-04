// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

export {
  detectSiteFramework,
  scanWorkspacePrivacy,
  type DetectedFramework,
  type PrivacyScanReport,
  type TrackerFinding,
} from './scanner.js';

export {
  cmpConfigureConsent,
  cmpEnableAgentNegotiation,
  cmpEnableVerifyAndAccess,
  cmpInstall,
  cmpRollback,
  type AesirxSiteConfig,
  type InstallerToolResult,
  type PlannedFileWrite,
} from './installer.js';

export {
  CMP_MCP_TOOLS,
  createAesirxCmpMcpServer,
  type McpJsonRpcRequest,
  type McpJsonRpcResponse,
} from './mcp-server.js';
