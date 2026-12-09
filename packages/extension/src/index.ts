import type { EdaRuntime } from './edaTypes.js';
import { ExtensionBridgeClient } from './bridgeClient.js';

export { ExtensionBridgeClient, type ExtensionBridgeClientOptions, type MinimalWebSocket } from './bridgeClient.js';
export { handleBridgeRequest, getEditorStatus } from './handlers.js';
export type { EdaRuntime, EdaPinInfo, EdaComponentInfo, EdaDeviceSearchItem } from './edaTypes.js';

declare const eda: EdaRuntime | undefined;

let globalClient: ExtensionBridgeClient | null = null;

function getClient(): ExtensionBridgeClient | null {
  if (typeof eda === 'undefined') return null;
  if (!globalClient) {
    globalClient = new ExtensionBridgeClient({ eda });
  }
  return globalClient;
}

export async function activate(): Promise<void> {
  try {
    await connect();
  } catch {
    // Wait silently if MCP server is not started yet
  }
}

export async function connect(): Promise<void> {
  const client = getClient();
  if (!client) return;
  await client.connect();
  if (typeof eda !== 'undefined') {
    eda.sys_Message?.showToastMessage?.('EE MCP Bridge connected', 'success');
  }
}

export async function reconnect(): Promise<void> {
  const client = getClient();
  if (!client) return;
  await client.reconnect();
  if (typeof eda !== 'undefined') {
    eda.sys_Message?.showToastMessage?.('EE MCP Bridge reconnected', 'info');
  }
}

export function disconnect(): void {
  globalClient?.disconnect();
  if (typeof eda !== 'undefined') {
    eda.sys_Message?.showToastMessage?.('EE MCP Bridge disconnected', 'info');
  }
}

export function showStatus(): void {
  const connected = globalClient?.isConnected() ?? false;
  if (typeof eda !== 'undefined') {
    eda.sys_Message?.showToastMessage?.(
      connected ? 'EE MCP Bridge: Connected (ws://127.0.0.1:8765)' : 'EE MCP Bridge: Disconnected',
      connected ? 'success' : 'warn',
    );
  }
}
