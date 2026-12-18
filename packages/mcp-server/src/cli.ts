#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DEFAULT_WS_HOST, DEFAULT_WS_PORT } from '@easyeda-ee-mcp/shared';
import { EasyEdaBridgeServer } from './bridgeServer.js';
import { createMcpServer } from './server.js';

async function main() {
  const host = process.env.EASYEDA_EE_WS_HOST ?? DEFAULT_WS_HOST;
  const port = Number.parseInt(
    process.env.EASYEDA_EE_WS_PORT ?? String(DEFAULT_WS_PORT),
    10,
  );

  const authToken = process.env.EASYEDA_EE_WS_TOKEN || undefined;

  const bridge = new EasyEdaBridgeServer({ host, port, authToken });
  const bound = await bridge.start();
  console.error(
    `[easyeda-ee-mcp] WebSocket bridge listening on ws://${bound.host}:${bound.port}`,
  );

  const mcpServer = createMcpServer(bridge);
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
  console.error('[easyeda-ee-mcp] MCP stdio transport connected');

  const shutdown = async () => {
    await mcpServer.close();
    await bridge.stop();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[easyeda-ee-mcp] Fatal error:', err);
  process.exit(1);
});
