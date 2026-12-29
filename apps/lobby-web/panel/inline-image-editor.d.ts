// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
export interface MarkedScreenshot {
  threadId: string;
  sourceArtifactId: string;
  annotatedPngBase64: string;
  operations: readonly {kind: string}[];
  bindingSha256: string;
}
export function openInlineEditor(options: {
  root: HTMLElement;
  threadId: string;
  source?: Blob | string;
  validate: (body: object, signal: AbortSignal) => Promise<unknown>;
  attach: (item: MarkedScreenshot) => void;
  cancel: () => void;
}): () => void;
