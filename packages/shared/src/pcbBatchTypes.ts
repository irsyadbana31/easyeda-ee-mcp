export type PcbPrimitiveKind =
  | 'component'
  | 'line'
  | 'via'
  | 'string'
  | 'pour'
  | 'region';

export type PcbPostBatchHook = 'rebuild_pours' | 'save';

export interface PcbTeardropInfo {
  id: string;
  net: string;
  layer: number;
  regionName?: string;
  ruleType?: unknown;
  bbox?: { minX: number; minY: number; maxX: number; maxY: number };
  orphanByGeometry: boolean;
  orphanByDrc: boolean;
}

export type PcbBatchOp =
  | {
      op: 'move_component';
      id?: string;
      ref?: string;
      x: number;
      y: number;
      rotation?: number;
      layer?: number;
    }
  | {
      op: 'delete_primitives';
      kind: PcbPrimitiveKind;
      ids: string[];
    }
  | {
      op: 'add_track';
      net: string;
      layer: number;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      width: number;
    }
  | {
      op: 'add_via';
      net: string;
      x: number;
      y: number;
      holeDiameter: number;
      diameter: number;
    }
  | {
      op: 'add_text';
      layer: number;
      x: number;
      y: number;
      text: string;
      rotation?: number;
      mirror?: boolean;
      fontSize?: number;
      lineWidth?: number;
    }
  | {
      op: 'modify_text';
      id: string;
      text?: string;
      x?: number;
      y?: number;
      rotation?: number;
      mirror?: boolean;
      layer?: number;
    }
  | { op: 'list_teardrops' }
  | {
      op: 'delete_teardrops';
      ids?: string[];
      orphanOnly?: boolean;
      all?: boolean;
    }
  | { op: 'rebuild_pours' }
  | { op: 'drc'; strict?: boolean; failOnViolations?: boolean }
  | { op: 'save' };

export interface IndexedPcbBatchOp {
  index: number;
  op: PcbBatchOp;
}

export interface PcbBatchOpResult {
  index: number;
  op: PcbBatchOp['op'];
  status: 'ok' | 'skipped_committed' | 'deferred_to_hook' | 'failed' | 'rolled_back';
  primitiveId?: string;
  detail?: string;
  data?: unknown;
  error?: string;
  durationMs: number;
}

export interface PcbBatchHookResult {
  hook: PcbPostBatchHook;
  ok: boolean;
  status: 'ok' | 'gui-required' | 'bridge-required' | 'failed';
  detail?: string;
  error?: string;
  durationMs: number;
}

export interface PcbBatchDeferredOp {
  index: number;
  op: PcbPostBatchHook;
}

export interface PcbBatchApplyResult {
  ok: boolean;
  applied: boolean;
  totalOps: number;
  executedCount: number;
  okCount: number;
  skippedCount: number;
  failedCount: number;
  failedAtIndex?: number;
  failedOp?: string;
  rolledBackCount: number;
  rollbackErrors: string[];
  totalDurationMs: number;
  deferredOps?: PcbBatchDeferredOp[];
  hookResults?: PcbBatchHookResult[];
  boardSaved?: boolean;
  results: PcbBatchOpResult[];
}
