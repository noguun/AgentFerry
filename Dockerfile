# Offline MCP introspection demo. The deployed bridge runs on Cloudflare Workers.
FROM node:24-bookworm-slim
WORKDIR /app
COPY --chown=node:node package.json ./
COPY --chown=node:node src/*.js ./src/
COPY --chown=node:node public/setup/oauth-config.js ./public/setup/
COPY --chown=node:node migrations/*.sql ./migrations/
COPY --chown=node:node test/helpers/d1.js ./test/helpers/
COPY --chown=node:node scripts/demo-mcp.mjs ./scripts/
USER node
CMD ["node", "scripts/demo-mcp.mjs"]
