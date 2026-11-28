// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import type { RuntimeId } from './runtime-adapter.js';

export type TaskRunState = 'running' | 'completed' | 'failed' | 'interrupted';
export type TaskRunEventType =
  | 'started' | 'session-ready' | 'output-received' | 'completed' | 'failed' | 'interrupted' | 'resumed';

export interface TaskRun {
  id: string;
  taskId: string;
  runtime: RuntimeId;
  workspace: string;
  state: TaskRunState;
  events: { sequence: number; at: string; type: TaskRunEventType }[];
}
