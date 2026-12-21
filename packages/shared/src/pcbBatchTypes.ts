import type {
  PcbGeometryRawDiagnostics,
  PcbLiveArcGeometry,
  PcbLiveFillGeometry,
  PcbLiveGeometryCapabilities,
  PcbLivePourGeometry,
  PcbLiveRegionGeometry,
  PcbLiveTrackGeometry,
  PcbLiveViaGeometry,
  PcbOutlineSegment,
} from './pcbAuditTypes.js';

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
  | {
      op: 'swap_bom_code';
      id?: string;
      ref?: string;
      lcsc: string;
      mpn?: string;
      manufacturer?: string;
      value?: string;
      expectedPadCount?: number;
    }
  | {
      op: 'replace_footprint';
      id?: string;
      ref?: string;
      device: { libraryUuid: string; uuid: string };
      x?: number;
      y?: number;
      rotation?: number;
      layer?: number;
      pinRemap: Record<string, string>;
      allowUnmappedOldPins?: boolean;
    }
  | {
      op: 'cleanup_silk';
      moves: Array<{
        id?: string;
        ref?: string;
        x: number;
        y: number;
        rotation?: number;
        layer?: number;
        fontSize?: number;
        lineWidth?: number;
        visible?: boolean;
      }>;
      minPadClearanceMil?: number;
      abortOnClearanceViolation?: boolean;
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

export interface PcbLivePadGeometry {
  id?: string;
  componentRef: string;
  padNumber: string;
  net?: string;
  layer: 'top' | 'bottom' | 'multi';
  xMil: number;
  yMil: number;
  widthMil: number;
  heightMil: number;
  rotationDeg: number;
  shape: 'rect' | 'roundrect' | 'circle' | 'oval' | 'polygon';
  throughHole?: boolean;
  isThermalPad?: boolean;
  pasteExpansionMil?: number;
  hasPaste?: boolean;
}

export interface PcbLiveSilkTextGeometry {
  id?: string;
  text: string;
  kind: 'free_text' | 'designator';
  componentRef?: string;
  layer: 'top' | 'bottom';
  xMil: number;
  yMil: number;
  rotationDeg: number;
  mirror: boolean;
  fontSizeMil?: number;
  strokeWidthMil?: number;
  boundsMil?: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface PcbLiveGeometrySnapshot {
  pcbUuid?: string;
  projectUuid?: string;
  projectName?: string;
  units?: 'mil';
  pads: PcbLivePadGeometry[];
  silkTexts: PcbLiveSilkTextGeometry[];
  tracks?: PcbLiveTrackGeometry[];
  arcs?: PcbLiveArcGeometry[];
  vias?: PcbLiveViaGeometry[];
  pours?: PcbLivePourGeometry[];
  fills?: PcbLiveFillGeometry[];
  regions?: PcbLiveRegionGeometry[];
  outlineSegments?: PcbOutlineSegment[];
  outlineBoundsMil?: { minX: number; minY: number; maxX: number; maxY: number };
  capabilities?: PcbLiveGeometryCapabilities;
  rawDiagnostics?: PcbGeometryRawDiagnostics;
  counts: {
    components: number;
    pads: number;
    silkTexts: number;
    freeSilkTexts: number;
    designatorSilkTexts: number;
    tracks?: number;
    arcs?: number;
    vias?: number;
    pours?: number;
    fills?: number;
    regions?: number;
    outlineSegments?: number;
  };
  warnings: string[];
}

export type BatchOutcomeStatus =
  | 'ok'
  | 'partial'
  | 'failed'
  | 'rolled_back'
  | 'dry_run';

export interface PcbBatchApplyResult {
  ok: boolean;
  status?: BatchOutcomeStatus;
  dryRun?: boolean;
  pendingHooks?: string[];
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
  eproVerification?: { before?: unknown; after?: unknown; changed?: boolean };
  results: PcbBatchOpResult[];
}
