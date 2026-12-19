export const DEFAULT_WS_HOST = '127.0.0.1';
export const DEFAULT_WS_PORT = 8765;

export type BridgeMethod =
  | 'status.get'
  | 'schematic.read_snapshot'
  | 'schematic.apply_layout'
  | 'schematic.batch_apply'
  | 'pcb.batch_apply'
  | 'pcb.read_geometry'
  | 'library.search'
  | 'erc.run'
  | 'drc.run'
  | 'document.save'
  | 'export.fab';

export interface BridgeHelloMessage {
  type: 'hello';
  extensionVersion: string;
  authToken?: string;
  easyedaVersion?: string;
  projectName?: string;
  documentType?: 'schematic' | 'pcb' | 'none';
  documentUuid?: string;
}

export interface BridgeRequest {
  type: 'request';
  id: string;
  method: BridgeMethod;
  params?: Record<string, unknown>;
}

export interface BridgeResponse {
  type: 'response';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: {
    code: string;
    message: string;
  };
}

export interface BridgeSessionInfo {
  connected: boolean;
  connectedAt?: string;
  extensionVersion?: string;
  easyedaVersion?: string;
  projectName?: string;
  documentType?: 'schematic' | 'pcb' | 'none';
  documentUuid?: string;
}
