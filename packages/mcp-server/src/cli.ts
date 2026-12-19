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
  const fallbackOnPortInUse = process.env.EASYEDA_EE_STRICT_PORT !== '1';
  const followerOnPortInUse = process.env.EASYEDA_EE_STRICT_PORT !== '1';

  const bridge = new EasyEdaBridgeServer({
    host,
    port,
    authToken,
    fallbackOnPortInUse,
    followerOnPortInUse,
  });
  const bound = await bridge.start();
  const status = bridge.getStatus();
  if (status.bridgeRole === 'follower') {
    console.error(
      `[easyeda-ee-mcp] Port ${bound.port} owned by primary session; connected as follower proxy on ws://${bound.host}:${bound.port} (extensionConnected=${status.connected})`,
    );
  } else if (status.portConflictPort !== undefined) {
    console.error(
      `[easyeda-ee-mcp] Port ${status.portConflictPort} owned by another process; running companion fallback on ws://${bound.host}:${bound.port}`,
    );
  } else {
    console.error(
      `[easyeda-ee-mcp] WebSocket bridge listening as owner on ws://${bound.host}:${bound.port}`,
    );
  }

  const mcpServer = createMcpServer(bridge);
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
  console.error('[easyeda-ee-mcp] MCP stdio transport connected');

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await mcpServer.close().catch(() => {});
    await bridge.stop().catch(() => {});
    process.exit(0);
  };

  process.stdin.on('end', () => void shutdown());
  process.stdin.on('close', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[easyeda-ee-mcp] Fatal error:', err);
  process.exit(1);
});
