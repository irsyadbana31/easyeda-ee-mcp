import type { DiagnosticSeverity, VerificationDiagnostic } from './verifierTypes.js';

export interface LivePin {
  number: string;
  name: string;
  x: number;
  y: number;
  rotation?: number;
  side?: 'left' | 'right' | 'top' | 'bottom';
  noConnect?: boolean;
}

export interface LiveComponent {
  primitiveId?: string;
  ref: string;
  value: string;
  lcsc?: string;
  componentType?: string;
  x: number;
  y: number;
  rotation?: number;
  mirror?: boolean;
  bbox?: { x: number; y: number; width: number; height: number };
  refBBox?: { x: number; y: number; width: number; height: number };
  valueBBox?: { x: number; y: number; width: number; height: number };
  pins: LivePin[];
}

export type LiveWireSegment = [number, number, number, number];

export interface LiveWire {
  primitiveId?: string;
  points: number[];
  segments?: LiveWireSegment[];
  net?: string;
}

/**
 * Normalize EasyEDA wire `Line`/`Points` payloads into canonical 4-tuple segments
 * `[x1, y1, x2, y2]` without introducing fake diagonal bridge segments when EasyEDA
 * returns 2D segment arrays (`[[x1,y1,x2,y2], ...]`) or flat 4-tuple segment lists.
 */
export function extractLiveWireSegments(rawLine: unknown): {
  points: number[];
  segments: LiveWireSegment[];
} {
  if (!Array.isArray(rawLine) || rawLine.length === 0) {
    return { points: [], segments: [] };
  }

  // Case 1: 2D array of segments/sub-polylines (e.g. EasyEDA Pro 4.1.128 merged wires)
  if (rawLine.some((item) => Array.isArray(item))) {
    const segments: LiveWireSegment[] = [];
    const points: number[] = [];
    for (const item of rawLine) {
      if (!Array.isArray(item)) continue;
      const nums = item.filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
      if (nums.length < 4) continue;
      points.push(...nums);
      for (let i = 0; i + 3 < nums.length; i += 2) {
        segments.push([nums[i], nums[i + 1], nums[i + 2], nums[i + 3]]);
      }
    }
    return { points, segments };
  }

  // Case 2: Flat 1D array of numbers
  const nums = rawLine.filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  if (nums.length < 4) {
    return { points: nums, segments: [] };
  }
  if (nums.length === 4) {
    return { points: nums, segments: [[nums[0], nums[1], nums[2], nums[3]]] };
  }

  // Detect already-flattened 4-tuple disjoint orthogonal segment lists (length = 4*k, k >= 2)
  if (nums.length % 4 === 0 && nums.length >= 8) {
    let allTuplesOrtho = true;
    let hasDisjointDiagonalJump = false;
    for (let i = 0; i < nums.length; i += 4) {
      const x1 = nums[i];
      const y1 = nums[i + 1];
      const x2 = nums[i + 2];
      const y2 = nums[i + 3];
      if (x1 !== x2 && y1 !== y2) {
        allTuplesOrtho = false;
        break;
      }
      if (i + 5 < nums.length) {
        const nx = nums[i + 4];
        const ny = nums[i + 5];
        if (x2 !== nx && y2 !== ny) {
          hasDisjointDiagonalJump = true;
        }
      }
    }
    if (allTuplesOrtho && hasDisjointDiagonalJump) {
      const segments: LiveWireSegment[] = [];
      for (let i = 0; i < nums.length; i += 4) {
        segments.push([nums[i], nums[i + 1], nums[i + 2], nums[i + 3]]);
      }
      return { points: nums, segments };
    }
  }

  // Standard continuous 1D polyline: [x0, y0, x1, y1, x2, y2, ...]
  const segments: LiveWireSegment[] = [];
  for (let i = 0; i + 3 < nums.length; i += 2) {
    segments.push([nums[i], nums[i + 1], nums[i + 2], nums[i + 3]]);
  }
  return { points: nums, segments };
}

export interface LiveNetFlag {
  primitiveId?: string;
  kind: 'power' | 'gnd';
  net: string;
  x: number;
  y: number;
  rotation?: number;
}

export interface LiveNetPort {
  primitiveId?: string;
  net: string;
  x: number;
  y: number;
  direction?: 'left' | 'right';
  rotation?: number;
  bbox?: { x: number; y: number; width: number; height: number };
}

export interface LiveText {
  primitiveId?: string;
  text: string;
  x: number;
  y: number;
  rotation?: number;
  bbox?: { x: number; y: number; width: number; height: number };
}

export interface LiveRectangle {
  primitiveId?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  strokeWidth?: number;
}

export interface LiveSheetFrame {
  primitiveId?: string;
  name?: string;
  x: number;
  y: number;
  rotation?: number;
}

export interface LiveSchematicCapabilities {
  hasNetFlags: boolean;
  hasNetPorts: boolean;
  hasTexts: boolean;
  hasRectangles?: boolean;
  hasSheetInfo: boolean;
}

export interface LiveSchematicSnapshot {
  projectUuid?: string;
  projectName?: string;
  documentUuid?: string;
  connectivityFingerprint?: string;
  counts?: Record<string, number>;
  missingKinds?: string[];
  sheet?: {
    paper?: 'A4' | 'A3' | 'A2';
    width: number;
    height: number;
    originX?: number;
    originY?: number;
    yAxis?: 'up' | 'down';
  };
  capabilities?: LiveSchematicCapabilities;
  components: LiveComponent[];
  sheets?: LiveSheetFrame[];
  wires: LiveWire[];
  netFlags: LiveNetFlag[];
  netPorts: LiveNetPort[];
  texts: LiveText[];
  rectangles?: LiveRectangle[];
  junctions?: Array<{ primitiveId?: string; x: number; y: number }>;
  noConnects?: Array<{ primitiveId?: string; x: number; y: number }>;
}

export interface NetlistParityDiff {
  matched: boolean;
  baselineNetCount: number;
  candidateNetCount: number;
  matchedNetCount: number;
  missingConnections: Array<{ net: string; pins: string[] }>;
  extraConnections: Array<{ net: string; pins: string[] }>;
  mergedNetShorts: Array<{ candidateNet: string; baselineNets: string[]; pins: string[] }>;
  splitNets: Array<{ baselineNet: string; candidateNets: string[]; pins: string[] }>;
}

export interface LiveAuditMetrics {
  componentCount: number;
  twoPinPassiveCount: number;
  isolatedPassiveIslands: number;
  stubbedTwoPinPassivesRatio: number;
  horizontalPowerPassives: number;
  wrongPowerGndOrientations: number;
  icGndLabelWalls: number;
  ncNetShorts: number;
  componentOverlaps: number;
  labelOverlaps: number;
  wireBodyCollisions: number;
  diagonalOrOffGridWires: number;
  fourWayJunctions: number;
  collinearWireOverlaps: number;
  sheetOverflows: number;
  titleBlockCollisions: number;
  zoneHeaderCount: number;
}

export type AuditGrade = 'A' | 'B' | 'C' | 'D' | 'F';

export interface LiveAuditReport {
  score: number;
  grade: AuditGrade;
  passed: boolean;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  highestSeverity?: DiagnosticSeverity;
  metrics: LiveAuditMetrics;
  diagnostics: VerificationDiagnostic[];
}
