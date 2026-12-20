import type {
  PcbAuditDiagnostic,
  PcbBBox2D,
  PcbDiffPairAudit,
  PcbKeepoutLayerAudit,
  PcbKeepoutZoneAudit,
  PcbLiveArcGeometry,
  PcbLiveAuditOptions,
  PcbLiveAuditReport,
  PcbLiveGeometryCapabilities,
  PcbLiveGeometrySnapshot,
  PcbLivePadGeometry,
  PcbLiveSilkTextGeometry,
  PcbLiveTrackGeometry,
  PcbNetClearanceAudit,
  PcbOutlineNotch,
  PcbOutlineSegment,
  PcbPadOutsideOutline,
  PcbPoint2D,
  PcbSilkPadViolation,
} from '@easyeda-ee-mcp/shared';
import {
  buildPadPolygon,
  convexPolygonDistance,
  convexPolygonIntersectionArea,
  estimateSilkTextBounds,
  polyAABB,
} from './pcbGeometryAudit.js';

interface Pt {
  x: number;
  y: number;
}

interface Seg2D {
  ax: number;
  ay: number;
  bx: number;
  by: number;
}

const MIL_TO_MM = 0.0254;
const MM_TO_MIL = 1 / MIL_TO_MM;
const EPS = 1e-9;

function r3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function r4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function layerNameForId(layer: number): string {
  if (layer === 1) return 'TopLayer';
  if (layer === 2) return 'BottomLayer';
  if (layer === 11) return 'BoardOutline';
  if (layer === 12) return 'MultiLayer';
  if (layer >= 15 && layer <= 46) return `InnerLayer${layer - 14}`;
  return `Layer${layer}`;
}

function padAppliesToLayer(pad: PcbLivePadGeometry, layer: number): boolean {
  if (pad.throughHole || pad.layer === 'multi') return true;
  if (layer === 1 && pad.layer === 'top') return true;
  if (layer === 2 && pad.layer === 'bottom') return true;
  return false;
}

function silkAppliesToPad(silk: PcbLiveSilkTextGeometry, pad: PcbLivePadGeometry): boolean {
  if (pad.throughHole || pad.layer === 'multi') return true;
  return silk.layer === pad.layer;
}

function bboxToMm(b: PcbBBox2D): PcbBBox2D {
  return {
    minX: r3(b.minX * MIL_TO_MM),
    minY: r3(b.minY * MIL_TO_MM),
    maxX: r3(b.maxX * MIL_TO_MM),
    maxY: r3(b.maxY * MIL_TO_MM),
  };
}

function bboxFromPoints(pts: Pt[]): PcbBBox2D {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

function bboxesOverlap(a: PcbBBox2D, b: PcbBBox2D, margin = 0): boolean {
  return !(
    a.maxX + margin < b.minX ||
    b.maxX + margin < a.minX ||
    a.maxY + margin < b.minY ||
    b.maxY + margin < a.minY
  );
}

function signedArea(poly: Pt[]): number {
  let area = 0;
  for (let i = 0; i < poly.length; i++) {
    const p1 = poly[i];
    const p2 = poly[(i + 1) % poly.length];
    area += p1.x * p2.y - p2.x * p1.y;
  }
  return area / 2;
}

function distPointToSeg(px: number, py: number, s: Seg2D): number {
  const dx = s.bx - s.ax;
  const dy = s.by - s.ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < EPS) return Math.hypot(px - s.ax, py - s.ay);
  let t = ((px - s.ax) * dx + (py - s.ay) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(px - (s.ax + t * dx), py - (s.ay + t * dy));
}

function orient2D(a: Pt, b: Pt, c: Pt): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function onSegment(a: Pt, b: Pt, p: Pt): boolean {
  return (
    Math.min(a.x, b.x) - EPS <= p.x &&
    p.x <= Math.max(a.x, b.x) + EPS &&
    Math.min(a.y, b.y) - EPS <= p.y &&
    p.y <= Math.max(a.y, b.y) + EPS
  );
}

function segmentsIntersect(s1: Seg2D, s2: Seg2D): boolean {
  const a: Pt = { x: s1.ax, y: s1.ay };
  const b: Pt = { x: s1.bx, y: s1.by };
  const c: Pt = { x: s2.ax, y: s2.ay };
  const d: Pt = { x: s2.bx, y: s2.by };
  const o1 = orient2D(a, b, c);
  const o2 = orient2D(a, b, d);
  const o3 = orient2D(c, d, a);
  const o4 = orient2D(c, d, b);
  if ((o1 > EPS && o2 < -EPS || o1 < -EPS && o2 > EPS) && (o3 > EPS && o4 < -EPS || o3 < -EPS && o4 > EPS)) {
    return true;
  }
  if (Math.abs(o1) <= EPS && onSegment(a, b, c)) return true;
  if (Math.abs(o2) <= EPS && onSegment(a, b, d)) return true;
  if (Math.abs(o3) <= EPS && onSegment(c, d, a)) return true;
  if (Math.abs(o4) <= EPS && onSegment(c, d, b)) return true;
  return false;
}

function distSegToSeg(s1: Seg2D, s2: Seg2D): number {
  if (segmentsIntersect(s1, s2)) return 0;
  return Math.min(
    distPointToSeg(s1.ax, s1.ay, s2),
    distPointToSeg(s1.bx, s1.by, s2),
    distPointToSeg(s2.ax, s2.ay, s1),
    distPointToSeg(s2.bx, s2.by, s1),
  );
}

function pointInPolygon(px: number, py: number, poly: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const intersects =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-18) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function distPointToPolygonBoundary(px: number, py: number, poly: Pt[]): number {
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const d = distPointToSeg(px, py, { ax: a.x, ay: a.y, bx: b.x, by: b.y });
    if (d < best) best = d;
  }
  return best;
}

function convexHull(pts: Pt[]): Pt[] {
  if (pts.length <= 3) return pts.slice();
  const sorted = pts.slice().sort((a, b) => a.x - b.x || a.y - b.y);
  const lower: Pt[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && orient2D(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Pt[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && orient2D(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/**
 * Resolve exact arc center/radius/sweep and compute true arc length + polyline samples.
 */
function resolveAndSampleArc(arc: {
  x1Mil: number;
  y1Mil: number;
  x2Mil: number;
  y2Mil: number;
  cxMil?: number;
  cyMil?: number;
  radiusMil?: number;
  arcAngleDeg?: number;
}): { lengthMil: number; points: Pt[]; segments: Seg2D[] } {
  const { x1Mil: x1, y1Mil: y1, x2Mil: x2, y2Mil: y2 } = arc;
  let cx = arc.cxMil;
  let cy = arc.cyMil;
  let r = arc.radiusMil;
  let sweepRad: number | undefined =
    arc.arcAngleDeg !== undefined ? (arc.arcAngleDeg * Math.PI) / 180 : undefined;

  if (cx !== undefined && cy !== undefined) {
    if (r === undefined || r <= 0) {
      r = Math.hypot(x1 - cx, y1 - cy);
    }
    if (sweepRad === undefined) {
      const a1 = Math.atan2(y1 - cy, x1 - cx);
      const a2 = Math.atan2(y2 - cy, x2 - cx);
      let d = a2 - a1;
      while (d <= -Math.PI) d += 2 * Math.PI;
      while (d > Math.PI) d -= 2 * Math.PI;
      sweepRad = d;
    }
  } else if (sweepRad !== undefined && Math.abs(sweepRad) > 1e-6) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const chord = Math.hypot(dx, dy);
    const sinHalf = Math.sin(Math.abs(sweepRad) / 2);
    if (chord > EPS && Math.abs(sinHalf) > EPS) {
      r = chord / (2 * sinHalf);
      const h = Math.sqrt(Math.max(0, r * r - (chord * chord) / 4));
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2;
      const ux = -dy / chord;
      const uy = dx / chord;
      const sign =
        sweepRad > 0
          ? Math.abs(sweepRad) > Math.PI
            ? -1
            : 1
          : Math.abs(sweepRad) > Math.PI
            ? 1
            : -1;
      cx = mx + sign * h * ux;
      cy = my + sign * h * uy;
    }
  }

  // Fallback to straight segment only when arc parameters are completely absent/degenerate
  if (cx === undefined || cy === undefined || r === undefined || r <= EPS || sweepRad === undefined || Math.abs(sweepRad) <= 1e-6) {
    const pts = [
      { x: x1, y: y1 },
      { x: x2, y: y2 },
    ];
    return {
      lengthMil: Math.hypot(x2 - x1, y2 - y1),
      points: pts,
      segments: [{ ax: x1, ay: y1, bx: x2, by: y2 }],
    };
  }

  const startAngle = Math.atan2(y1 - cy, x1 - cx);
  const absDeg = Math.abs((sweepRad * 180) / Math.PI);
  const steps = Math.max(6, Math.min(72, Math.ceil(absDeg / 5)));
  const points: Pt[] = [];
  for (let i = 0; i <= steps; i++) {
    const a = startAngle + (sweepRad * i) / steps;
    points.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
  }
  // Pin endpoints exactly for topological chaining
  points[0] = { x: x1, y: y1 };
  if (absDeg < 359.5) points[points.length - 1] = { x: x2, y: y2 };

  const segments: Seg2D[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    segments.push({
      ax: points[i].x,
      ay: points[i].y,
      bx: points[i + 1].x,
      by: points[i + 1].y,
    });
  }
  return {
    lengthMil: Math.abs(r * sweepRad),
    points,
    segments,
  };
}

function buildSilkOrientedPolygon(item: PcbLiveSilkTextGeometry): { poly: Pt[]; estimated: boolean } {
  const { bounds, estimated } = estimateSilkTextBounds(item);
  if (!estimated || item.rotationDeg === 0) {
    return {
      poly: [
        { x: bounds.minX, y: bounds.minY },
        { x: bounds.maxX, y: bounds.minY },
        { x: bounds.maxX, y: bounds.maxY },
        { x: bounds.minX, y: bounds.maxY },
      ],
      estimated,
    };
  }
  const fontSize = item.fontSizeMil ?? 40;
  const stroke = item.strokeWidthMil ?? 6;
  const estWidthMil = Math.max(fontSize * 0.6, item.text.length * fontSize * 0.62 + stroke);
  const estHeightMil = fontSize + stroke;
  const extendsLeft = item.layer === 'bottom' && item.mirror === false;
  const local: Pt[] = extendsLeft
    ? [
        { x: -estWidthMil, y: 0 },
        { x: 0, y: 0 },
        { x: 0, y: estHeightMil },
        { x: -estWidthMil, y: estHeightMil },
      ]
    : [
        { x: 0, y: 0 },
        { x: estWidthMil, y: 0 },
        { x: estWidthMil, y: estHeightMil },
        { x: 0, y: estHeightMil },
      ];
  const rad = (item.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return {
    poly: local.map((p) => ({
      x: item.xMil + p.x * cos - p.y * sin,
      y: item.yMil + p.x * sin + p.y * cos,
    })),
    estimated: true,
  };
}

function chainOutlineLoops(outlineSegments: PcbOutlineSegment[]): Pt[][] {
  if (outlineSegments.length === 0) return [];
  const chains: Pt[][] = outlineSegments.map((seg) =>
    seg.kind === 'arc'
      ? resolveAndSampleArc(seg).points
      : [
          { x: seg.x1Mil, y: seg.y1Mil },
          { x: seg.x2Mil, y: seg.y2Mil },
        ],
  );

  const tol = 1.5; // mil endpoint chaining tolerance
  const used = new Array<boolean>(chains.length).fill(false);
  const loops: Pt[][] = [];

  for (let startIdx = 0; startIdx < chains.length; startIdx++) {
    if (used[startIdx]) continue;
    used[startIdx] = true;
    const loop = chains[startIdx].slice();

    let extended = true;
    while (extended) {
      extended = false;
      const tail = loop[loop.length - 1];
      const head = loop[0];
      if (loop.length >= 4 && Math.hypot(tail.x - head.x, tail.y - head.y) <= tol) {
        break;
      }
      for (let i = 0; i < chains.length; i++) {
        if (used[i]) continue;
        const c = chains[i];
        const cStart = c[0];
        const cEnd = c[c.length - 1];
        if (Math.hypot(tail.x - cStart.x, tail.y - cStart.y) <= tol) {
          loop.push(...c.slice(1));
          used[i] = true;
          extended = true;
          break;
        }
        if (Math.hypot(tail.x - cEnd.x, tail.y - cEnd.y) <= tol) {
          loop.push(...c.slice(0, -1).reverse());
          used[i] = true;
          extended = true;
          break;
        }
      }
    }

    const first = loop[0];
    const last = loop[loop.length - 1];
    if (loop.length >= 4 && Math.hypot(last.x - first.x, last.y - first.y) <= tol) {
      loop.pop();
      if (Math.abs(signedArea(loop)) > 1) loops.push(loop);
    }
  }

  return loops.sort((a, b) => Math.abs(signedArea(b)) - Math.abs(signedArea(a)));
}

function detectConcaveNotches(outer: Pt[], cutouts: Pt[][]): PcbOutlineNotch[] {
  const notches: PcbOutlineNotch[] = [];
  const hull = convexHull(outer);
  if (hull.length < 3) return notches;

  const isInsideHull = (p: Pt): boolean => {
    const d = distPointToPolygonBoundary(p.x, p.y, hull);
    return d > 2.0 && pointInPolygon(p.x, p.y, hull);
  };

  const n = outer.length;
  const insideFlags = outer.map(isInsideHull);
  if (insideFlags.some(Boolean)) {
    const visited = new Array<boolean>(n).fill(false);
    for (let i = 0; i < n; i++) {
      if (!insideFlags[i] || visited[i]) continue;
      // Walk backward/forward to capture full notch run including hull boundary entry/exit
      let start = i;
      while (insideFlags[(start - 1 + n) % n] && start !== (i + 1) % n) {
        start = (start - 1 + n) % n;
      }
      const runPts: Pt[] = [outer[(start - 1 + n) % n]];
      let cur = start;
      while (insideFlags[cur]) {
        visited[cur] = true;
        runPts.push(outer[cur]);
        cur = (cur + 1) % n;
        if (runPts.length > n) break;
      }
      runPts.push(outer[cur]);
      if (runPts.length >= 3) {
        const bb = bboxFromPoints(runPts);
        const wMm = (bb.maxX - bb.minX) * MIL_TO_MM;
        const hMm = (bb.maxY - bb.minY) * MIL_TO_MM;
        const areaMm2 = Math.abs(signedArea(runPts)) * MIL_TO_MM * MIL_TO_MM;
        if (wMm >= 0.2 || hMm >= 0.2) {
          notches.push({
            bboxMm: bboxToMm(bb),
            widthMm: r3(wMm),
            heightMm: r3(hMm),
            areaMm2: r3(areaMm2),
            source: 'concave_indent',
          });
        }
      }
    }
  }

  for (const cutout of cutouts) {
    const bb = bboxFromPoints(cutout);
    notches.push({
      bboxMm: bboxToMm(bb),
      widthMm: r3((bb.maxX - bb.minX) * MIL_TO_MM),
      heightMm: r3((bb.maxY - bb.minY) * MIL_TO_MM),
      areaMm2: r3(Math.abs(signedArea(cutout)) * MIL_TO_MM * MIL_TO_MM),
      source: 'inner_cutout',
    });
  }

  return notches;
}

type CopperShape =
  | { kind: 'poly'; layer: number; bbox: PcbBBox2D; poly: Pt[] }
  | { kind: 'seg'; layer: number; bbox: PcbBBox2D; seg: Seg2D; halfW: number; pairKind: string }
  | { kind: 'circle'; layer: number; bbox: PcbBBox2D; x: number; y: number; r: number };

function shapeDistanceMil(a: CopperShape, b: CopperShape): { distMil: number; pairKind: string } {
  const kindOf = (s: CopperShape) => (s.kind === 'seg' ? s.pairKind : s.kind === 'circle' ? 'via' : 'pad_or_fill');
  const pairKind = `${kindOf(a)}-${kindOf(b)}`;

  if (a.kind === 'circle' && b.kind === 'circle') {
    return { distMil: Math.max(0, Math.hypot(a.x - b.x, a.y - b.y) - a.r - b.r), pairKind };
  }
  if (a.kind === 'seg' && b.kind === 'seg') {
    return { distMil: Math.max(0, distSegToSeg(a.seg, b.seg) - a.halfW - b.halfW), pairKind };
  }
  if (a.kind === 'poly' && b.kind === 'poly') {
    return { distMil: convexPolygonDistance(a.poly, b.poly), pairKind };
  }
  if (a.kind === 'seg' && b.kind === 'circle') {
    return { distMil: Math.max(0, distPointToSeg(b.x, b.y, a.seg) - a.halfW - b.r), pairKind };
  }
  if (a.kind === 'circle' && b.kind === 'seg') {
    return { distMil: Math.max(0, distPointToSeg(a.x, a.y, b.seg) - b.halfW - a.r), pairKind };
  }
  if (a.kind === 'poly' && b.kind === 'circle') {
    const inside = pointInPolygon(b.x, b.y, a.poly);
    const d = inside ? 0 : Math.max(0, distPointToPolygonBoundary(b.x, b.y, a.poly) - b.r);
    return { distMil: d, pairKind };
  }
  if (a.kind === 'circle' && b.kind === 'poly') {
    const inside = pointInPolygon(a.x, a.y, b.poly);
    const d = inside ? 0 : Math.max(0, distPointToPolygonBoundary(a.x, a.y, b.poly) - a.r);
    return { distMil: d, pairKind };
  }
  const segShape = a.kind === 'seg' ? a : (b as Extract<CopperShape, { kind: 'seg' }>);
  const polyShape = a.kind === 'poly' ? a : (b as Extract<CopperShape, { kind: 'poly' }>);
  const segPoly: Pt[] = [
    { x: segShape.seg.ax, y: segShape.seg.ay },
    { x: segShape.seg.bx, y: segShape.seg.by },
  ];
  let best = Infinity;
  if (pointInPolygon(segShape.seg.ax, segShape.seg.ay, polyShape.poly) || pointInPolygon(segShape.seg.bx, segShape.seg.by, polyShape.poly)) {
    best = 0;
  } else {
    for (let i = 0; i < polyShape.poly.length; i++) {
      const p1 = polyShape.poly[i];
      const p2 = polyShape.poly[(i + 1) % polyShape.poly.length];
      const d = distSegToSeg(segShape.seg, { ax: p1.x, ay: p1.y, bx: p2.x, by: p2.y });
      if (d < best) best = d;
    }
    for (const p of segPoly) {
      const d = distPointToPolygonBoundary(p.x, p.y, polyShape.poly);
      if (d < best) best = d;
    }
  }
  return { distMil: Math.max(0, best - segShape.halfW), pairKind };
}

function toPt(p: PcbPoint2D): Pt {
  return { x: p.xMil, y: p.yMil };
}

export function auditLivePcb(
  snapshot: PcbLiveGeometrySnapshot,
  options: PcbLiveAuditOptions = {},
): PcbLiveAuditReport {
  const diagnostics: PcbAuditDiagnostic[] = [];
  const pads = snapshot.pads ?? [];
  const silkTexts = snapshot.silkTexts ?? [];
  const tracks: PcbLiveTrackGeometry[] = snapshot.tracks ?? [];
  const arcs: PcbLiveArcGeometry[] = snapshot.arcs ?? [];
  const vias = snapshot.vias ?? [];
  const pours = snapshot.pours ?? [];
  const fills = snapshot.fills ?? [];
  const regions = snapshot.regions ?? [];
  const outlineSegments = snapshot.outlineSegments ?? [];

  const capabilities: PcbLiveGeometryCapabilities = snapshot.capabilities ?? {
    hasPads: pads.length > 0 || !snapshot.warnings.some((w) => w.includes('Pad')),
    hasSilkTexts: silkTexts.length > 0 || !snapshot.warnings.some((w) => w.includes('String')),
    hasTracks: snapshot.tracks !== undefined,
    hasArcs: snapshot.arcs !== undefined,
    hasVias: snapshot.vias !== undefined,
    hasFills: snapshot.fills !== undefined,
    hasPours: snapshot.pours !== undefined,
    hasPourIslands: pours.some((p) => p.islandSource === 'live_api'),
    hasRegions: snapshot.regions !== undefined,
    hasPolylines: false,
    hasOutlineSegments: outlineSegments.length > 0,
  };

  // Precompute pad polygons and arc sampled segments
  const preparedPads = pads.map((pad) => {
    const poly = buildPadPolygon(
      pad.xMil,
      pad.yMil,
      pad.widthMil,
      pad.heightMil,
      pad.rotationDeg ?? 0,
      pad.shape ?? 'rect',
    );
    return { pad, poly, bbox: polyAABB(poly) };
  });

  const sampledArcs = arcs.map((arc) => {
    const res = resolveAndSampleArc(arc);
    return {
      arc,
      lengthMil: res.lengthMil,
      segments: res.segments,
      bbox: bboxFromPoints(res.points),
    };
  });

  // 1. Silk-to-pad overlap & clearance
  const silkPadMinClearanceMm = options.silkPadMinClearanceMm ?? 0.15;
  const silkPadMinClearanceMil = silkPadMinClearanceMm * MM_TO_MIL;
  const allowSet = new Set((options.silkOverhangAllow ?? []).map((r) => r.trim().toUpperCase()));
  const silkViolations: PcbSilkPadViolation[] = [];
  const overlappingDesignatorsSet = new Set<string>();
  const freeTextOverlapsSet = new Set<string>();
  const allowedOverlapsSet = new Set<string>();
  let rawViolationCount = 0;

  for (const s of silkTexts) {
    const { poly: sPoly, estimated } = buildSilkOrientedPolygon(s);
    const sBox = polyAABB(sPoly);
    for (const pp of preparedPads) {
      if (!silkAppliesToPad(s, pp.pad)) continue;
      if (!bboxesOverlap(sBox, pp.bbox, silkPadMinClearanceMil)) continue;
      const distMil = convexPolygonDistance(sPoly, pp.poly);
      if (distMil >= silkPadMinClearanceMil - EPS) continue;

      rawViolationCount++;
      const ownerKey = (s.componentRef ?? (s.kind === 'designator' ? s.text : '')).trim().toUpperCase();
      if (ownerKey && allowSet.has(ownerKey)) {
        allowedOverlapsSet.add(ownerKey);
        continue;
      }

      const areaMil2 = distMil <= EPS ? convexPolygonIntersectionArea(sPoly, pp.poly) : 0;
      silkViolations.push({
        text: s.text,
        kind: s.kind,
        textLayer: s.layer,
        padRef: pp.pad.componentRef,
        padNumber: pp.pad.padNumber,
        padLayer: pp.pad.layer,
        distanceMm: r3(distMil * MIL_TO_MM),
        overlapAreaMm2: r4(areaMil2 * MIL_TO_MM * MIL_TO_MM),
        textEstimated: estimated,
      });
      if (s.kind === 'designator') {
        overlappingDesignatorsSet.add(s.componentRef ?? s.text);
      } else {
        freeTextOverlapsSet.add(s.text);
      }
    }
  }

  const overlappingDesignators = Array.from(overlappingDesignatorsSet).sort();
  const freeTextOverlaps = Array.from(freeTextOverlapsSet).sort();
  const allowedOverlaps = Array.from(allowedOverlapsSet).sort();
  if (silkViolations.length > 0) {
    diagnostics.push({
      code: 'PCB_SILK_TO_PAD_CLEARANCE',
      severity: silkViolations.some((v) => v.distanceMm <= 0.001) ? 'error' : 'warning',
      message: `${silkViolations.length} silkscreen-to-pad violation(s) (< ${silkPadMinClearanceMm} mm): designators=[${overlappingDesignators.join(', ')}], freeTexts=[${freeTextOverlaps.join(', ')}].`,
      refs: overlappingDesignators,
    });
  }

  // 2. Board outline + notches + pads outside outline
  const loops = chainOutlineLoops(outlineSegments);
  const outerLoop = loops.length > 0 ? loops[0] : null;
  const cutouts = loops.length > 1 ? loops.slice(1) : [];
  const arcOutlineCount = outlineSegments.filter((s) => s.kind === 'arc').length;

  let outlineStatus: 'ok' | 'outline_unavailable' | 'open_outline_bbox_fallback' | 'coordinate_frame_mismatch' = 'outline_unavailable';
  let outlineBBoxMil: PcbBBox2D | undefined = snapshot.outlineBoundsMil;
  let notches: PcbOutlineNotch[] = [];
  let padsOutsideOutline: PcbPadOutsideOutline[] = [];
  let rawPadsOutsideCount: number | undefined;
  const padBBoxMil: PcbBBox2D | undefined =
    preparedPads.length > 0
      ? bboxFromPoints(preparedPads.map((pp) => ({ x: pp.pad.xMil, y: pp.pad.yMil })))
      : undefined;

  if (outerLoop) {
    outlineStatus = 'ok';
    outlineBBoxMil = bboxFromPoints(outerLoop);
    notches = detectConcaveNotches(outerLoop, cutouts);

    for (const pp of preparedPads) {
      const inOuter = pointInPolygon(pp.pad.xMil, pp.pad.yMil, outerLoop);
      const inCutout = cutouts.some((c) => pointInPolygon(pp.pad.xMil, pp.pad.yMil, c));
      if (!inOuter || inCutout) {
        let dMil = distPointToPolygonBoundary(pp.pad.xMil, pp.pad.yMil, outerLoop);
        for (const c of cutouts) {
          dMil = Math.min(dMil, distPointToPolygonBoundary(pp.pad.xMil, pp.pad.yMil, c));
        }
        padsOutsideOutline.push({
          componentRef: pp.pad.componentRef,
          padNumber: pp.pad.padNumber,
          layer: pp.pad.layer,
          xMm: r3(pp.pad.xMil * MIL_TO_MM),
          yMm: r3(pp.pad.yMil * MIL_TO_MM),
          distanceOutsideMm: r3(dMil * MIL_TO_MM),
        });
      }
    }
  } else if (outlineBBoxMil) {
    outlineStatus = 'open_outline_bbox_fallback';
    for (const pp of preparedPads) {
      const dx = Math.max(0, outlineBBoxMil.minX - pp.pad.xMil, pp.pad.xMil - outlineBBoxMil.maxX);
      const dy = Math.max(0, outlineBBoxMil.minY - pp.pad.yMil, pp.pad.yMil - outlineBBoxMil.maxY);
      const dMil = Math.hypot(dx, dy);
      if (dMil > EPS) {
        padsOutsideOutline.push({
          componentRef: pp.pad.componentRef,
          padNumber: pp.pad.padNumber,
          layer: pp.pad.layer,
          xMm: r3(pp.pad.xMil * MIL_TO_MM),
          yMm: r3(pp.pad.yMil * MIL_TO_MM),
          distanceOutsideMm: r3(dMil * MIL_TO_MM),
        });
      }
    }
  }

  const frameMismatchDetected = Boolean(
    outlineBBoxMil &&
      padBBoxMil &&
      preparedPads.length >= 2 &&
      padsOutsideOutline.length === preparedPads.length &&
      !bboxesOverlap(outlineBBoxMil, padBBoxMil, 0),
  );

  if (frameMismatchDetected && outlineBBoxMil && padBBoxMil) {
    rawPadsOutsideCount = padsOutsideOutline.length;
    padsOutsideOutline = [];
    outlineStatus = 'coordinate_frame_mismatch';
    const oMm = bboxToMm(outlineBBoxMil);
    const pMm = bboxToMm(padBBoxMil);
    const dxMm = r3(((oMm.minX + oMm.maxX) - (pMm.minX + pMm.maxX)) / 2);
    const dyMm = r3(((oMm.minY + oMm.maxY) - (pMm.minY + pMm.maxY)) / 2);
    diagnostics.push({
      code: 'PCB_COORDINATE_FRAME_MISMATCH',
      severity: 'error',
      message: `coordinate_frame_mismatch: 100% of pads (${rawPadsOutsideCount}/${preparedPads.length}) lie outside outline and bounding boxes do not intersect (outline=[x:${oMm.minX}..${oMm.maxX}, y:${oMm.minY}..${oMm.maxY}] mm, pads=[x:${pMm.minX}..${pMm.maxX}, y:${pMm.minY}..${pMm.maxY}] mm, centerOffset=[${dxMm}, ${dyMm}] mm). Suppressed false PCB_PAD_OUTSIDE_OUTLINE flood.`,
    });
  } else if (padsOutsideOutline.length > 0) {
    diagnostics.push({
      code: 'PCB_PAD_OUTSIDE_OUTLINE',
      severity: 'error',
      message: `${padsOutsideOutline.length} pad(s) lie outside board outline or inside cutout.`,
      refs: Array.from(new Set(padsOutsideOutline.map((p) => p.componentRef))).sort(),
    });
  }

  // Determine copper layers present
  const copperLayersSet = new Set<number>([1, 2]);
  for (const t of tracks) if (t.layer > 0) copperLayersSet.add(t.layer);
  for (const a of arcs) if (a.layer > 0) copperLayersSet.add(a.layer);
  for (const f of fills) if (f.layer > 0) copperLayersSet.add(f.layer);
  for (const p of pours) if (p.layer > 0) copperLayersSet.add(p.layer);
  const allCopperLayers = Array.from(copperLayersSet).sort((a, b) => a - b);

  // 3. Copper % in rectangular keepout zones (explicit pour_island_unavailable handling)
  const keepoutZoneInputs: Array<{
    name: string;
    source: 'option' | 'live_region';
    bboxMil: PcbBBox2D;
    layers: number[];
  }> = [];

  for (const z of options.keepoutZones ?? []) {
    keepoutZoneInputs.push({
      name: z.name,
      source: 'option',
      bboxMil: {
        minX: Math.min(z.minXmm, z.maxXmm) * MM_TO_MIL,
        minY: Math.min(z.minYmm, z.maxYmm) * MM_TO_MIL,
        maxX: Math.max(z.minXmm, z.maxXmm) * MM_TO_MIL,
        maxY: Math.max(z.minYmm, z.maxYmm) * MM_TO_MIL,
      },
      layers: z.layers && z.layers.length > 0 ? z.layers : allCopperLayers,
    });
  }

  for (const r of regions) {
    if (!r.isKeepout || r.polygon.length < 3) continue;
    const bb = bboxFromPoints(r.polygon.map(toPt));
    keepoutZoneInputs.push({
      name: r.regionName ?? r.id ?? 'keepout_region',
      source: 'live_region',
      bboxMil: bb,
      layers: r.layer === 12 || r.layer === 0 ? allCopperLayers : [r.layer],
    });
  }

  const keepoutZonesAudit: PcbKeepoutZoneAudit[] = [];
  let anyPourIslandUnavailable = false;

  for (const zone of keepoutZoneInputs) {
    const zBox = zone.bboxMil;
    const zW = Math.max(EPS, zBox.maxX - zBox.minX);
    const zH = Math.max(EPS, zBox.maxY - zBox.minY);
    const nx = Math.max(12, Math.min(64, Math.ceil(zW / 2)));
    const ny = Math.max(12, Math.min(64, Math.ceil(zH / 2)));
    const totalSamples = nx * ny;

    const byLayer: PcbKeepoutLayerAudit[] = [];
    let zoneUnavailable = false;

    for (const layer of zone.layers) {
      const layerTracks = tracks.filter(
        (t) =>
          t.layer === layer &&
          bboxesOverlap(
            zBox,
            {
              minX: Math.min(t.x1Mil, t.x2Mil) - t.widthMil / 2,
              minY: Math.min(t.y1Mil, t.y2Mil) - t.widthMil / 2,
              maxX: Math.max(t.x1Mil, t.x2Mil) + t.widthMil / 2,
              maxY: Math.max(t.y1Mil, t.y2Mil) + t.widthMil / 2,
            },
          ),
      );
      const layerArcs = sampledArcs.filter(
        (a) =>
          a.arc.layer === layer &&
          bboxesOverlap(zBox, {
            minX: a.bbox.minX - a.arc.widthMil / 2,
            minY: a.bbox.minY - a.arc.widthMil / 2,
            maxX: a.bbox.maxX + a.arc.widthMil / 2,
            maxY: a.bbox.maxY + a.arc.widthMil / 2,
          }),
      );
      const layerPads = preparedPads.filter(
        (pp) => padAppliesToLayer(pp.pad, layer) && bboxesOverlap(zBox, pp.bbox),
      );
      const layerVias = vias.filter((v) =>
        bboxesOverlap(zBox, {
          minX: v.xMil - v.outerDiameterMil / 2,
          minY: v.yMil - v.outerDiameterMil / 2,
          maxX: v.xMil + v.outerDiameterMil / 2,
          maxY: v.yMil + v.outerDiameterMil / 2,
        }),
      );
      const layerFills = fills
        .filter((f) => f.layer === layer && !f.isKeepout && f.polygon.length >= 3)
        .map((f) => {
          const poly = f.polygon.map(toPt);
          return { poly, bbox: bboxFromPoints(poly) };
        })
        .filter((f) => bboxesOverlap(zBox, f.bbox));

      const overlappingPours = pours.filter((p) => {
        if (p.layer !== layer && p.layer !== 12) return false;
        if (p.islandPolygons && p.islandPolygons.length > 0) {
          return p.islandPolygons.some((ring) => bboxesOverlap(zBox, bboxFromPoints(ring.map(toPt))));
        }
        if (p.sourcePolygon && p.sourcePolygon.length >= 3) {
          return bboxesOverlap(zBox, bboxFromPoints(p.sourcePolygon.map(toPt)));
        }
        return true; // Unknown outline -> conservatively assume it may overlap this layer
      });

      const pourMissing =
        !capabilities.hasPours ||
        overlappingPours.some((p) => p.islandSource !== 'live_api');
      const pourIslands: Array<{ poly: Pt[]; bbox: PcbBBox2D }> = [];
      for (const p of overlappingPours) {
        if (p.islandSource !== 'live_api' || !p.islandPolygons) continue;
        for (const ring of p.islandPolygons) {
          const poly = ring.map(toPt);
          const bb = bboxFromPoints(poly);
          if (poly.length >= 3 && bboxesOverlap(zBox, bb)) pourIslands.push({ poly, bbox: bb });
        }
      }

      let baseHits = 0;
      let unionHits = 0;
      for (let ix = 0; ix < nx; ix++) {
        const px = zBox.minX + ((ix + 0.5) / nx) * zW;
        for (let iy = 0; iy < ny; iy++) {
          const py = zBox.minY + ((iy + 0.5) / ny) * zH;
          let hitBase = false;
          for (const t of layerTracks) {
            if (distPointToSeg(px, py, { ax: t.x1Mil, ay: t.y1Mil, bx: t.x2Mil, by: t.y2Mil }) <= Math.max(0.1, t.widthMil / 2)) {
              hitBase = true;
              break;
            }
          }
          if (!hitBase) {
            for (const a of layerArcs) {
              const halfW = Math.max(0.1, a.arc.widthMil / 2);
              for (const seg of a.segments) {
                if (distPointToSeg(px, py, seg) <= halfW) {
                  hitBase = true;
                  break;
                }
              }
              if (hitBase) break;
            }
          }
          if (!hitBase) {
            for (const pp of layerPads) {
              if (pointInPolygon(px, py, pp.poly)) {
                hitBase = true;
                break;
              }
            }
          }
          if (!hitBase) {
            for (const v of layerVias) {
              if (Math.hypot(px - v.xMil, py - v.yMil) <= v.outerDiameterMil / 2) {
                hitBase = true;
                break;
              }
            }
          }
          if (!hitBase) {
            for (const f of layerFills) {
              if (pointInPolygon(px, py, f.poly)) {
                hitBase = true;
                break;
              }
            }
          }
          if (hitBase) {
            baseHits++;
            unionHits++;
          } else if (pourIslands.length > 0) {
            for (const isl of pourIslands) {
              if (pointInPolygon(px, py, isl.poly)) {
                unionHits++;
                break;
              }
            }
          }
        }
      }

      const basePct = r3((baseHits / totalSamples) * 100);
      if (pourMissing) {
        zoneUnavailable = true;
        anyPourIslandUnavailable = true;
        byLayer.push({
          layer,
          layerName: layerNameForId(layer),
          copperPercent: null,
          source: 'pour_island_unavailable',
          trackPadFillCopperPercent: basePct,
          pourIslandCount: pourIslands.length,
          notes: [
            !capabilities.hasPours
              ? 'PCB_PrimitivePour.getAll unavailable; cannot verify absence of poured copper.'
              : 'pour_island_unavailable: live pour API returned source outline only (no post-pour copper islands).',
          ],
        });
      } else {
        byLayer.push({
          layer,
          layerName: layerNameForId(layer),
          copperPercent: r3((unionHits / totalSamples) * 100),
          source: 'track_arc_pad_fill_pour_island',
          trackPadFillCopperPercent: basePct,
          pourIslandCount: pourIslands.length,
        });
      }
    }

    keepoutZonesAudit.push({
      name: zone.name,
      source: zone.source,
      bboxMm: bboxToMm(zBox),
      copperStatus: zoneUnavailable ? 'pour_island_unavailable' : 'measured',
      byLayer,
    });
  }

  const keepoutStatus: 'ok' | 'pour_island_unavailable' | 'no_zones' =
    keepoutZonesAudit.length === 0
      ? 'no_zones'
      : anyPourIslandUnavailable
        ? 'pour_island_unavailable'
        : 'ok';

  if (keepoutStatus === 'pour_island_unavailable') {
    diagnostics.push({
      code: 'PCB_KEEPOUT_POUR_ISLAND_UNAVAILABLE',
      severity: 'warning',
      message:
        'Keepout copper % could not include post-pour copper islands on this runtime; copperPercent reported as null (trackPadFillCopperPercent is lower bound only).',
    });
  }

  // 4. Named net-pair clearance
  const netClearances: PcbNetClearanceAudit[] = [];
  let worstClearanceMm: number | null = null;

  const buildShapesForNet = (targetNet: string, layer: number): CopperShape[] => {
    const shapes: CopperShape[] = [];
    for (const pp of preparedPads) {
      if (pp.pad.net === targetNet && padAppliesToLayer(pp.pad, layer)) {
        shapes.push({ kind: 'poly', layer, bbox: pp.bbox, poly: pp.poly });
      }
    }
    for (const t of tracks) {
      if (t.net === targetNet && t.layer === layer) {
        const hw = Math.max(0, t.widthMil / 2);
        shapes.push({
          kind: 'seg',
          layer,
          bbox: {
            minX: Math.min(t.x1Mil, t.x2Mil) - hw,
            minY: Math.min(t.y1Mil, t.y2Mil) - hw,
            maxX: Math.max(t.x1Mil, t.x2Mil) + hw,
            maxY: Math.max(t.y1Mil, t.y2Mil) + hw,
          },
          seg: { ax: t.x1Mil, ay: t.y1Mil, bx: t.x2Mil, by: t.y2Mil },
          halfW: hw,
          pairKind: 'track',
        });
      }
    }
    for (const a of sampledArcs) {
      if (a.arc.net === targetNet && a.arc.layer === layer) {
        const hw = Math.max(0, a.arc.widthMil / 2);
        for (const seg of a.segments) {
          shapes.push({
            kind: 'seg',
            layer,
            bbox: {
              minX: Math.min(seg.ax, seg.bx) - hw,
              minY: Math.min(seg.ay, seg.by) - hw,
              maxX: Math.max(seg.ax, seg.bx) + hw,
              maxY: Math.max(seg.ay, seg.by) + hw,
            },
            seg,
            halfW: hw,
            pairKind: 'arc',
          });
        }
      }
    }
    for (const v of vias) {
      if (v.net === targetNet) {
        const r = Math.max(0, v.outerDiameterMil / 2);
        shapes.push({
          kind: 'circle',
          layer,
          bbox: { minX: v.xMil - r, minY: v.yMil - r, maxX: v.xMil + r, maxY: v.yMil + r },
          x: v.xMil,
          y: v.yMil,
          r,
        });
      }
    }
    for (const f of fills) {
      if (f.net === targetNet && f.layer === layer && !f.isKeepout && f.polygon.length >= 3) {
        const poly = f.polygon.map(toPt);
        shapes.push({ kind: 'poly', layer, bbox: bboxFromPoints(poly), poly });
      }
    }
    return shapes;
  };

  for (const pair of options.clearancePairs ?? []) {
    const layers = pair.layers && pair.layers.length > 0 ? pair.layers : allCopperLayers;
    let bestMil = Infinity;
    let bestLayer: number | undefined;
    let bestPairKind: string | undefined;
    let foundA = false;
    let foundB = false;

    for (const layer of layers) {
      const shapesA = buildShapesForNet(pair.netA, layer);
      const shapesB = buildShapesForNet(pair.netB, layer);
      if (shapesA.length > 0) foundA = true;
      if (shapesB.length > 0) foundB = true;
      for (const sa of shapesA) {
        for (const sb of shapesB) {
          const { distMil, pairKind } = shapeDistanceMil(sa, sb);
          if (distMil < bestMil) {
            bestMil = distMil;
            bestLayer = layer;
            bestPairKind = pairKind;
          }
        }
      }
    }

    if (!Number.isFinite(bestMil)) {
      netClearances.push({
        netA: pair.netA,
        netB: pair.netB,
        ...(pair.minClearanceMm !== undefined ? { minClearanceMm: pair.minClearanceMm } : {}),
        measuredClearanceMm: null,
        passed: null,
        detail: `No common-layer copper found (netA=${foundA}, netB=${foundB}).`,
      });
    } else {
      const measuredMm = r4(bestMil * MIL_TO_MM);
      const passed =
        pair.minClearanceMm !== undefined ? measuredMm >= pair.minClearanceMm - 1e-4 : null;
      if (worstClearanceMm === null || measuredMm < worstClearanceMm) worstClearanceMm = measuredMm;
      netClearances.push({
        netA: pair.netA,
        netB: pair.netB,
        ...(pair.minClearanceMm !== undefined ? { minClearanceMm: pair.minClearanceMm } : {}),
        measuredClearanceMm: measuredMm,
        passed,
        ...(bestLayer !== undefined ? { layer: bestLayer, layerName: layerNameForId(bestLayer) } : {}),
        ...(bestPairKind ? { pairKind: bestPairKind } : {}),
      });
      if (passed === false) {
        diagnostics.push({
          code: 'PCB_NET_CLEARANCE_VIOLATION',
          severity: 'error',
          message: `Clearance ${pair.netA} <-> ${pair.netB} is ${measuredMm} mm (< ${pair.minClearanceMm} mm) on ${layerNameForId(bestLayer ?? 0)}.`,
          nets: [pair.netA, pair.netB],
        });
      }
    }
  }

  // 5. Differential pair length & skew (exact arc length!)
  const diffPairs: PcbDiffPairAudit[] = [];
  let worstDiffSkewMm: number | null = null;

  const measureNetLength = (netName: string) => {
    let lengthMil = 0;
    let trackCount = 0;
    let arcCount = 0;
    for (const t of tracks) {
      if (t.net === netName) {
        lengthMil += Math.hypot(t.x2Mil - t.x1Mil, t.y2Mil - t.y1Mil);
        trackCount++;
      }
    }
    for (const a of sampledArcs) {
      if (a.arc.net === netName) {
        lengthMil += a.lengthMil;
        arcCount++;
      }
    }
    return { lengthMm: lengthMil * MIL_TO_MM, trackCount, arcCount };
  };

  for (const dp of options.diffPairs ?? []) {
    const p = measureNetLength(dp.netP);
    const n = measureNetLength(dp.netN);
    const missingNets: string[] = [];
    if (p.trackCount === 0 && p.arcCount === 0) missingNets.push(dp.netP);
    if (n.trackCount === 0 && n.arcCount === 0) missingNets.push(dp.netN);
    const skewMm = r4(Math.abs(p.lengthMm - n.lengthMm));
    const passed =
      missingNets.length > 0
        ? null
        : dp.maxSkewMm !== undefined
          ? skewMm <= dp.maxSkewMm + 1e-4
          : null;
    if (missingNets.length === 0 && (worstDiffSkewMm === null || skewMm > worstDiffSkewMm)) {
      worstDiffSkewMm = skewMm;
    }
    diffPairs.push({
      name: dp.name,
      netP: dp.netP,
      netN: dp.netN,
      lengthPMm: r4(p.lengthMm),
      lengthNMm: r4(n.lengthMm),
      skewMm,
      ...(dp.maxSkewMm !== undefined ? { maxSkewMm: dp.maxSkewMm } : {}),
      passed,
      trackSegmentCountP: p.trackCount,
      trackSegmentCountN: n.trackCount,
      arcSegmentCountP: p.arcCount,
      arcSegmentCountN: n.arcCount,
      missingNets,
    });
    if (passed === false) {
      diagnostics.push({
        code: 'PCB_DIFF_PAIR_SKEW',
        severity: 'error',
        message: `Diff pair "${dp.name}" skew ${skewMm} mm exceeds max ${dp.maxSkewMm} mm (${dp.netP}=${r4(p.lengthMm)} mm, ${dp.netN}=${r4(n.lengthMm)} mm).`,
        nets: [dp.netP, dp.netN],
      });
    } else if (missingNets.length > 0) {
      diagnostics.push({
        code: 'PCB_DIFF_PAIR_NET_MISSING',
        severity: 'warning',
        message: `Diff pair "${dp.name}" missing copper geometry for net(s): ${missingNets.join(', ')}.`,
        nets: missingNets,
      });
    }
  }

  // 6. Vias & via-in-pad
  const byNet: Record<string, number> = {};
  const viaInPadRefsSet = new Set<string>();
  for (const v of vias) {
    const netKey = v.net ?? 'UNCONNECTED';
    byNet[netKey] = (byNet[netKey] ?? 0) + 1;
    for (const pp of preparedPads) {
      if (pointInPolygon(v.xMil, v.yMil, pp.poly)) {
        viaInPadRefsSet.add(`${pp.pad.componentRef}.${pp.pad.padNumber}`);
      }
    }
  }
  const viaInPadRefs = Array.from(viaInPadRefsSet).sort();

  const rawVsClean = snapshot.rawDiagnostics?.rawVsClean ?? {
    pads: { raw: pads.length, kept: pads.length, skipped: 0 },
    silkTexts: { raw: silkTexts.length, kept: silkTexts.length, skipped: 0 },
    tracks: { raw: tracks.length, kept: tracks.length, skipped: 0 },
    arcs: { raw: arcs.length, kept: arcs.length, skipped: 0 },
    vias: { raw: vias.length, kept: vias.length, skipped: 0 },
    pours: { raw: pours.length, kept: pours.length, skipped: 0 },
    fills: { raw: fills.length, kept: fills.length, skipped: 0 },
    regions: { raw: regions.length, kept: regions.length, skipped: 0 },
  };
  const silkStat = rawVsClean.silkTexts ?? { raw: silkTexts.length, kept: silkTexts.length, skipped: 0 };

  const hasError = diagnostics.some((d) => d.severity === 'error');
  return {
    ok: !hasError,
    ...(snapshot.pcbUuid ? { pcbUuid: snapshot.pcbUuid } : {}),
    ...(snapshot.projectUuid ? { projectUuid: snapshot.projectUuid } : {}),
    ...(snapshot.projectName ? { projectName: snapshot.projectName } : {}),
    capabilities,
    summary: {
      componentCount: snapshot.counts.components,
      padCount: pads.length,
      silkTextCount: silkTexts.length,
      trackCount: tracks.length,
      arcCount: arcs.length,
      viaCount: vias.length,
      pourCount: pours.length,
      fillCount: fills.length,
      regionCount: regions.length,
      silkPadOverlapCount: silkViolations.length,
      padsOutsideOutlineCount: padsOutsideOutline.length,
      notchCount: notches.length,
      keepoutStatus,
      worstClearanceMm,
      worstDiffSkewMm,
    },
    silkToPad: {
      thresholdMm: silkPadMinClearanceMm,
      overlapCount: silkViolations.length,
      rawViolationCount,
      overlappingDesignators,
      freeTextOverlaps,
      allowedOverlaps,
      violations: silkViolations,
      rawTextCount: silkStat.raw,
      skippedSilkTexts: silkStat.skipped,
    },
    outline: {
      hasOutline: Boolean(outlineBBoxMil),
      status: outlineStatus,
      ...(outlineBBoxMil ? { bboxMil: outlineBBoxMil, bboxMm: bboxToMm(outlineBBoxMil) } : {}),
      ...(outlineBBoxMil
        ? {
            widthMm: r3((outlineBBoxMil.maxX - outlineBBoxMil.minX) * MIL_TO_MM),
            heightMm: r3((outlineBBoxMil.maxY - outlineBBoxMil.minY) * MIL_TO_MM),
          }
        : {}),
      segmentCount: outlineSegments.length,
      arcSegmentCount: arcOutlineCount,
      notchCount: notches.length,
      notches,
      padsOutsideOutline,
      ...(rawPadsOutsideCount !== undefined ? { rawPadsOutsideCount } : {}),
    },
    keepoutCopper: {
      status: keepoutStatus,
      zones: keepoutZonesAudit,
    },
    netClearances,
    diffPairs,
    vias: {
      totalCount: vias.length,
      byNet,
      viaInPadCount: viaInPadRefs.length,
      viaInPadRefs,
    },
    diagnostics,
    rawDiagnostics: {
      rawVsClean,
      apiProbes: snapshot.rawDiagnostics?.apiProbes ?? {},
      warnings: snapshot.warnings ?? [],
      notes: snapshot.rawDiagnostics?.notes ?? [],
      frameDiagnostics: {
        coordinateFrame: 'y_up_mil',
        ...(snapshot.rawDiagnostics?.frameDiagnostics?.padBBoxMil ?? padBBoxMil
          ? { padBBoxMil: snapshot.rawDiagnostics?.frameDiagnostics?.padBBoxMil ?? padBBoxMil }
          : {}),
        ...(snapshot.rawDiagnostics?.frameDiagnostics?.outlineBBoxMil ?? outlineBBoxMil
          ? { outlineBBoxMil: snapshot.rawDiagnostics?.frameDiagnostics?.outlineBBoxMil ?? outlineBBoxMil }
          : {}),
        ...(snapshot.rawDiagnostics?.frameDiagnostics?.outlineRawRectsExpanded !== undefined
          ? { outlineRawRectsExpanded: snapshot.rawDiagnostics.frameDiagnostics.outlineRawRectsExpanded }
          : {}),
        ...(snapshot.rawDiagnostics?.frameDiagnostics?.outlineSourceKinds
          ? { outlineSourceKinds: snapshot.rawDiagnostics.frameDiagnostics.outlineSourceKinds }
          : {}),
      },
    },
  };
}
