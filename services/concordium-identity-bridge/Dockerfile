# SPDX-License-Identifier: Apache-2.0
FROM node:22-alpine

WORKDIR /app
COPY src ./src
COPY test ./test
COPY README.md ./README.md

ENV PORT=7022
EXPOSE 7022

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:7022/health || exit 1

USER node
CMD ["node", "src/server.mjs"]
