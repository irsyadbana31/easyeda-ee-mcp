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

export interface CanonicalWireSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  net?: string;
}

export interface CanonicalWireDedupStats {
  rawSegments: number;
  dedupedSegments: number;
  duplicateSegmentsRemoved: number;
  zeroLengthSegmentsRemoved: number;
  collinearMergedSegments: number;
}

export interface CanonicalWireDedupResult {
  /** Deduped + collinear-unioned segments before T/cross splitting */
  mergedSegments: CanonicalWireSegment[];
  /** Deduped + collinear-unioned + split segments at T-junctions & cross intersections */
  segments: CanonicalWireSegment[];
  stats: CanonicalWireDedupStats;
}

function normWireCoord(v: number): number {
  const r = Math.round(v * 1000) / 1000;
  return r === 0 ? 0 : r;
}

/**
 * Canonical undirected deduplication, collinear overlap union, and T/cross splitting
 * for EasyEDA wire segments before schematic auditing.
 *
 * Groups by net so same-net EasyEDA merge duplicates/reverses/overlaps collapse cleanly
 * while foreign-net overlaps remain distinct for `collinearWireOverlaps` detection.
 */
export function dedupCanonicalWireSegments(
  rawSegments: readonly CanonicalWireSegment[],
): CanonicalWireDedupResult {
  const rawCount = rawSegments.length;
  let zeroLengthSegmentsRemoved = 0;
  let duplicateSegmentsRemoved = 0;
  let collinearMergedSegments = 0;

  interface NetGroup {
    net?: string;
    seen: Set<string>;
    horiz: Map<number, Array<[number, number]>>;
    vert: Map<number, Array<[number, number]>>;
    diag: CanonicalWireSegment[];
  }

  const groups = new Map<string, NetGroup>();
  const getGroup = (net?: string): NetGroup => {
    const trimmed = typeof net === 'string' && net.trim().length > 0 ? net.trim() : undefined;
    const key = trimmed ?? '__anon__';
    let g = groups.get(key);
    if (!g) {
      g = { net: trimmed, seen: new Set(), horiz: new Map(), vert: new Map(), diag: [] };
      groups.set(key, g);
    }
    return g;
  };

  for (const seg of rawSegments) {
    let x1 = normWireCoord(seg.x1);
    let y1 = normWireCoord(seg.y1);
    let x2 = normWireCoord(seg.x2);
    let y2 = normWireCoord(seg.y2);

    if (x1 === x2 && y1 === y2) {
      zeroLengthSegmentsRemoved++;
      continue;
    }

    // Undirected lexicographic normalization
    if (x1 > x2 || (x1 === x2 && y1 > y2)) {
      const tx = x1;
      const ty = y1;
      x1 = x2;
      y1 = y2;
      x2 = tx;
      y2 = ty;
    }

    const g = getGroup(seg.net);
    const canonKey = `${x1},${y1},${x2},${y2}`;
    if (g.seen.has(canonKey)) {
      duplicateSegmentsRemoved++;
      continue;
    }
    g.seen.add(canonKey);

    if (y1 === y2) {
      let arr = g.horiz.get(y1);
      if (!arr) {
        arr = [];
        g.horiz.set(y1, arr);
      }
      arr.push([x1, x2]);
    } else if (x1 === x2) {
      let arr = g.vert.get(x1);
      if (!arr) {
        arr = [];
        g.vert.set(x1, arr);
      }
      arr.push([y1, y2]);
    } else {
      g.diag.push({ x1, y1, x2, y2, ...(g.net !== undefined ? { net: g.net } : {}) });
    }
  }

  const mergedSegments: CanonicalWireSegment[] = [];
  const splitSegments: CanonicalWireSegment[] = [];

  for (const g of groups.values()) {
    const netProp = g.net !== undefined ? { net: g.net } : {};
    const hSegs: Array<{ y: number; x1: number; x2: number }> = [];
    const vSegs: Array<{ x: number; y1: number; y2: number }> = [];
    const groupPts: Array<[number, number]> = [];

    // Union strictly overlapping collinear horizontal intervals (a < prev.b)
    for (const [y, intervals] of g.horiz.entries()) {
      intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const merged: Array<[number, number]> = [];
      for (const [a, b] of intervals) {
        const prev = merged[merged.length - 1];
        if (prev && a < prev[1]) {
          prev[1] = Math.max(prev[1], b);
          collinearMergedSegments++;
        } else {
          merged.push([a, b]);
        }
      }
      for (const [x1, x2] of merged) {
        hSegs.push({ y, x1, x2 });
        mergedSegments.push({ x1, y1: y, x2, y2: y, ...netProp });
        groupPts.push([x1, y], [x2, y]);
      }
    }

    // Union strictly overlapping collinear vertical intervals (a < prev.b)
    for (const [x, intervals] of g.vert.entries()) {
      intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const merged: Array<[number, number]> = [];
      for (const [a, b] of intervals) {
        const prev = merged[merged.length - 1];
        if (prev && a < prev[1]) {
          prev[1] = Math.max(prev[1], b);
          collinearMergedSegments++;
        } else {
          merged.push([a, b]);
        }
      }
      for (const [y1, y2] of merged) {
        vSegs.push({ x, y1, y2 });
        mergedSegments.push({ x1: x, y1, x2: x, y2, ...netProp });
        groupPts.push([x, y1], [x, y2]);
      }
    }

    for (const d of g.diag) {
      mergedSegments.push(d);
      splitSegments.push(d);
      groupPts.push([d.x1, d.y1], [d.x2, d.y2]);
    }

    // Split horizontal segments at touching endpoints (T-junctions) & interior ortho crossings (+)
    for (const h of hSegs) {
      const splitXs = new Set<number>([h.x1, h.x2]);
      for (const [px, py] of groupPts) {
        if (py === h.y && px > h.x1 && px < h.x2) {
          splitXs.add(px);
        }
      }
      for (const v of vSegs) {
        if (v.x > h.x1 && v.x < h.x2 && h.y > v.y1 && h.y < v.y2) {
          splitXs.add(v.x);
        }
      }
      const sorted = Array.from(splitXs).sort((a, b) => a - b);
      for (let i = 0; i + 1 < sorted.length; i++) {
        splitSegments.push({ x1: sorted[i], y1: h.y, x2: sorted[i + 1], y2: h.y, ...netProp });
      }
    }

    // Split vertical segments at touching endpoints (T-junctions) & interior ortho crossings (+)
    for (const v of vSegs) {
      const splitYs = new Set<number>([v.y1, v.y2]);
      for (const [px, py] of groupPts) {
        if (px === v.x && py > v.y1 && py < v.y2) {
          splitYs.add(py);
        }
      }
      for (const h of hSegs) {
        if (h.y > v.y1 && h.y < v.y2 && v.x > h.x1 && v.x < h.x2) {
          splitYs.add(h.y);
        }
      }
      const sorted = Array.from(splitYs).sort((a, b) => a - b);
      for (let i = 0; i + 1 < sorted.length; i++) {
        splitSegments.push({ x1: v.x, y1: sorted[i], x2: v.x, y2: sorted[i + 1], ...netProp });
      }
    }
  }

  return {
    mergedSegments,
    segments: splitSegments,
    stats: {
      rawSegments: rawCount,
      dedupedSegments: mergedSegments.length,
      duplicateSegmentsRemoved,
      zeroLengthSegmentsRemoved,
      collinearMergedSegments,
    },
  };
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
  textOverlaps: number;
  annotationTextOverlaps: number;
  annotationBodyOverlaps: number;
  textOverlapSource: 'bbox' | 'inferred' | 'mixed' | 'none';
  wireBodyCollisions: number;
  diagonalOrOffGridWires: number;
  diagonalWires: number;
  offGridOrthoWires: number;
  fourWayJunctions: number;
  collinearWireOverlaps: number;
  rawSegments: number;
  dedupedSegments: number;
  duplicateSegmentsRemoved: number;
  zeroLengthSegmentsRemoved: number;
  collinearMergedSegments: number;
  sheetOverflows: number;
  titleBlockCollisions: number;
  zoneHeaderCount: number;
}

export type AuditGrade = 'A' | 'B' | 'C' | 'D' | 'F';

export interface LiveAuditReport {
  score: number;
  grade: AuditGrade;
  electricalDraftingScore: number;
  electricalDraftingGrade: AuditGrade;
  gridCosmeticScore: number;
  gridCosmeticGrade: AuditGrade;
  passed: boolean;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  highestSeverity?: DiagnosticSeverity;
  metrics: LiveAuditMetrics;
  diagnostics: VerificationDiagnostic[];
}
