import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { EasyEdaBridgeServer } from './bridgeServer.js';
import { registerTools } from './tools.js';
import { registerSidecarTools } from './sidecarTools.js';

export function createMcpServer(bridge: EasyEdaBridgeServer): McpServer {
  const server = new McpServer({
    name: 'easyeda-ee-mcp',
    version: '0.1.0',
  });

  registerTools(server, bridge);
  registerSidecarTools(server, bridge);
  return server;
}
