export type SchPrimitiveKind =
  | 'wire'
  | 'component'
  | 'netflag'
  | 'netport'
  | 'rectangle'
  | 'line'
  | 'junction'
  | 'noconnect'
  | 'text';

export type SchPostBatchHook = 'erc' | 'audit' | 'save';

export type SchBatchOp =
  | {
      op: 'delete_primitives';
      kind: SchPrimitiveKind;
      ids: string[];
    }
  | {
      op: 'move_component';
      id?: string;
      ref?: string;
      x: number;
      y: number;
      rotation?: number;
      mirror?: boolean;
      designator?: string;
      value?: string;
    }
  | {
      op: 'add_wire';
      points: number[];
      net?: string;
      enforceOrthogonal?: boolean;
    }
  | {
      op: 'add_netflag';
      kind: 'power' | 'gnd';
      net: string;
      x: number;
      y: number;
      rotation?: number;
    }
  | {
      op: 'add_netport';
      net: string;
      x: number;
      y: number;
      direction?: 'left' | 'right';
      rotation?: number;
      portType?: string;
    }
  | {
      op: 'add_rectangle';
      x: number;
      y: number;
      width: number;
      height: number;
      strokeWidth?: number;
      strokeStyle?: string;
      color?: string;
    }
  | {
      op: 'add_text';
      x: number;
      y: number;
      text: string;
      rotation?: number;
      fontSize?: number;
    }
  | {
      op: 'modify_text';
      id: string;
      text?: string;
      x?: number;
      y?: number;
      rotation?: number;
    }
  | {
      op: 'add_junction';
      x: number;
      y: number;
    }
  | {
      op: 'add_noconnect';
      x: number;
      y: number;
    }
  | {
      op: 'erc';
      strict?: boolean;
      failOnViolations?: boolean;
    }
  | {
      op: 'save';
    };

export interface IndexedSchBatchOp {
  index: number;
  op: SchBatchOp;
}

export interface SchBatchOpResult {
  index: number;
  op: SchBatchOp['op'];
  status:
    | 'ok'
    | 'neutralized'
    | 'dry_run_ok'
    | 'skipped_committed'
    | 'deferred_to_hook'
    | 'failed'
    | 'rolled_back';
  primitiveId?: string;
  detail?: string;
  data?: unknown;
  error?: string;
  errorCode?: string;
  durationMs: number;
}

export interface SchBatchHookResult {
  hook: SchPostBatchHook;
  ok: boolean;
  status: 'ok' | 'gui-required' | 'failed';
  detail?: string;
  data?: unknown;
  error?: string;
  durationMs: number;
}

export interface SchBatchDeferredOp {
  index: number;
  op: 'save';
}

export interface SchReadbackDeltaCheck {
  ok: boolean;
  before: Record<string, number>;
  after: Record<string, number>;
  expectedDelta: Record<string, number>;
  actualDelta: Record<string, number>;
  mismatches: Array<{ kind: string; expected: number; actual: number }>;
  missingCreatedIds?: string[];
  lingeringDeletedIds?: string[];
  warnings?: string[];
}

export interface SchBatchApplyResult {
  ok: boolean;
  status?: 'ok' | 'partial' | 'failed' | 'rolled_back' | 'dry_run';
  pendingHooks?: string[];
  applied: boolean;
  dryRun?: boolean;
  totalOps: number;
  executedCount: number;
  okCount: number;
  skippedCount: number;
  failedCount: number;
  failedAtIndex?: number;
  failedOp?: string;
  rolledBackCount: number;
  rollbackErrors: string[];
  rollbackIdMap?: Record<string, string>;
  rollbackIncomplete?: string[];
  textNeutralized?: string[];
  readbackDelta?: SchReadbackDeltaCheck;
  revertSummary?: {
    baselineFingerprint?: string;
    afterFingerprint?: string;
    fingerprintMatched: boolean;
    generatedOps: number;
  };
  totalDurationMs: number;
  deferredOps?: SchBatchDeferredOp[];
  hookResults?: SchBatchHookResult[];
  sheetSaved?: boolean;
  results: SchBatchOpResult[];
}
