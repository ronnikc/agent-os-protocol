// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useEffect, useRef } from 'react';
import { fetchJson } from '../api';
import { openInlineEditor, type MarkedScreenshot } from '../../../lobby-web/panel/inline-image-editor.js';

export type { MarkedScreenshot };
export function InlineImageMarkupModal(props: {
  threadId: string;
  source?: Blob | string;
  open: boolean;
  onCancel: () => void;
  onSubmitAnnotated: (markup: MarkedScreenshot) => void;
}) {
  const latest = useRef(props);
  latest.current = props;
  const { open, threadId, source } = props;
  useEffect(() => {
    if (!open) return;
    return openInlineEditor({
      root: document.body, threadId, source,
      validate: (body, signal) => fetchJson('/api/workbench/phase54/markup/validate',
        { method: 'POST', body: JSON.stringify(body), signal }),
      cancel: () => latest.current.onCancel(),
      attach: markup => {
        if (threadId === latest.current.threadId) latest.current.onSubmitAnnotated(markup);
      },
    });
  }, [open, threadId, source]);
  return null;
}
