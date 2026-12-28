// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
// Node 24. The pinned action runs directly from source without installing dependencies.
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';

registerHooks({
  resolve(id, context, next) {
    if (id.startsWith('.') && id.endsWith('.js') && context.parentURL) {
      const source = id.slice(0, -2) + 'ts';
      if (existsSync(new URL(source, context.parentURL))) return next(source, context);
    }
    return next(id, context);
  },
});
