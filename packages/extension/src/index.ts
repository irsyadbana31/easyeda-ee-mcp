import type { EdaRuntime } from './edaTypes.js';
import { ExtensionBridgeClient } from './bridgeClient.js';
import { resolveEdaRuntime } from './runtimeShim.js';

export { ExtensionBridgeClient, type ExtensionBridgeClientOptions, type MinimalWebSocket } from './bridgeClient.js';
export { handleBridgeRequest, getEditorStatus } from './handlers.js';
export { resolveEdaRuntime } from './runtimeShim.js';
export type { EdaRuntime, EdaPinInfo, EdaComponentInfo, EdaDeviceSearchItem } from './edaTypes.js';

declare const eda: EdaRuntime | undefined;

let globalClient: ExtensionBridgeClient | null = null;

function getRuntime(): EdaRuntime {
  return resolveEdaRuntime(typeof eda !== 'undefined' ? eda : undefined);
}

function getClient(): ExtensionBridgeClient {
  if (!globalClient) {
    globalClient = new ExtensionBridgeClient({ eda: getRuntime() });
  }
  return globalClient;
}

function showToast(msg: string, type: 'info' | 'success' | 'warn' | 'error'): void {
  getRuntime().sys_Message?.showToastMessage?.(msg, type);
}

export async function activate(): Promise<void> {
  // Manual connect only (EE MCP Bridge -> Connect) to avoid unauthenticated auto-connect
}

export async function eeMcpConnect(): Promise<void> {
  try {
    await getClient().connect();
    showToast('EE MCP Bridge connected (ws://127.0.0.1:8765)', 'success');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showToast(`EE MCP Bridge failed to connect ws://127.0.0.1:8765: ${msg}`, 'error');
  }
}

export async function eeMcpReconnect(): Promise<void> {
  try {
    await getClient().reconnect();
    showToast('EE MCP Bridge reconnected (ws://127.0.0.1:8765)', 'info');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showToast(`EE MCP Bridge failed to reconnect: ${msg}`, 'error');
  }
}

export function eeMcpDisconnect(): void {
  globalClient?.disconnect();
  showToast('EE MCP Bridge disconnected', 'info');
}

export function eeMcpShowStatus(): void {
  const connected = globalClient?.isConnected() ?? false;
  showToast(
    connected ? 'EE MCP Bridge: Connected (ws://127.0.0.1:8765)' : 'EE MCP Bridge: Disconnected',
    connected ? 'success' : 'warn',
  );
}

// Keep module-level aliases for callers, but expose ONLY prefixed eeMcp* names on globals
export {
  eeMcpConnect as connect,
  eeMcpReconnect as reconnect,
  eeMcpDisconnect as disconnect,
  eeMcpShowStatus as showStatus,
};

export function exposeEeMcpCommands(): void {
  const targets: unknown[] = [globalThis, typeof eda !== 'undefined' ? eda : undefined];
  for (const target of targets) {
    if (!target || typeof target !== 'object') continue;
    const rec = target as Record<string, unknown>;
    rec.eeMcpConnect = eeMcpConnect;
    rec.eeMcpReconnect = eeMcpReconnect;
    rec.eeMcpDisconnect = eeMcpDisconnect;
    rec.eeMcpShowStatus = eeMcpShowStatus;
  }
}

exposeEeMcpCommands();
