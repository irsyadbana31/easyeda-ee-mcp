import type { VerificationDiagnostic } from '@easyeda-ee-mcp/shared';
import type {
  BoardSnapshot,
  ComponentBoundsMil,
  PcbPadSnapshot,
  PcbSilkTextSnapshot,
} from './snapshotTypes.js';

interface Pt {
  x: number;
  y: number;
}

interface AABB {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const MIL_TO_MM = 0.0254;
const SPATIAL_CELL_MIL = 200;
const EPS = 1e-9;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function buildPadPolygon(
  cx: number,
  cy: number,
  w: number,
  h: number,
  rotationDeg: number,
  shape: PcbPadSnapshot['shape'],
): Pt[] {
  const hw = Math.max(0.1, w / 2);
  const hh = Math.max(0.1, h / 2);
  const rad = (rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const localPts: Pt[] = [];
  if (shape === 'circle' || shape === 'oval') {
    const N = 16;
    for (let i = 0; i < N; i++) {
      const a = (2 * Math.PI * i) / N;
      localPts.push({ x: hw * Math.cos(a), y: hh * Math.sin(a) });
    }
  } else {
    // rect, roundrect, polygon (v1 approximated as oriented bounding rect)
    localPts.push(
      { x: -hw, y: -hh },
      { x: hw, y: -hh },
      { x: hw, y: hh },
      { x: -hw, y: hh },
    );
  }

  return localPts.map((p) => ({
    x: cx + p.x * cos - p.y * sin,
    y: cy + p.x * sin + p.y * cos,
  }));
}

export function polyAABB(pts: Pt[]): AABB {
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

function projectPoly(pts: Pt[], ax: number, ay: number): [number, number] {
  let min = Infinity;
  let max = -Infinity;
  for (const p of pts) {
    const d = p.x * ax + p.y * ay;
    if (d < min) min = d;
    if (d > max) max = d;
  }
  return [min, max];
}

function convexPolygonsIntersect(a: Pt[], b: Pt[]): boolean {
  const polys = [a, b];
  for (const poly of polys) {
    for (let i = 0; i < poly.length; i++) {
      const p1 = poly[i];
      const p2 = poly[(i + 1) % poly.length];
      const ex = p2.x - p1.x;
      const ey = p2.y - p1.y;
      const nx = -ey;
      const ny = ex;
      const len = Math.hypot(nx, ny);
      if (len < EPS) continue;
      const ax = nx / len;
      const ay = ny / len;
      const [minA, maxA] = projectPoly(a, ax, ay);
      const [minB, maxB] = projectPoly(b, ax, ay);
      if (maxA < minB - EPS || maxB < minA - EPS) {
        return false;
      }
    }
  }
  return true;
}

function distPointToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < EPS) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

export function convexPolygonDistance(a: Pt[], b: Pt[]): number {
  if (convexPolygonsIntersect(a, b)) return 0;
  let best = Infinity;
  for (const p of a) {
    for (let i = 0; i < b.length; i++) {
      const d = distPointToSegment(p, b[i], b[(i + 1) % b.length]);
      if (d < best) best = d;
    }
  }
  for (const p of b) {
    for (let i = 0; i < a.length; i++) {
      const d = distPointToSegment(p, a[i], a[(i + 1) % a.length]);
      if (d < best) best = d;
    }
  }
  return best;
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

function ensureCCW(poly: Pt[]): Pt[] {
  return signedArea(poly) < 0 ? [...poly].reverse() : poly;
}

/**
 * Exact convex polygon intersection area via Sutherland-Hodgman clipping.
 */
export function convexPolygonIntersectionArea(subjectRaw: Pt[], clipRaw: Pt[]): number {
  if (subjectRaw.length < 3 || clipRaw.length < 3) return 0;
  let output = ensureCCW(subjectRaw);
  const clip = ensureCCW(clipRaw);

  for (let i = 0; i < clip.length; i++) {
    const cp1 = clip[i];
    const cp2 = clip[(i + 1) % clip.length];
    const input = output;
    output = [];
    if (input.length === 0) break;

    const isInside = (p: Pt): boolean =>
      (cp2.x - cp1.x) * (p.y - cp1.y) - (cp2.y - cp1.y) * (p.x - cp1.x) >= -EPS;

    const intersect = (s: Pt, e: Pt): Pt => {
      const dcX = cp1.x - cp2.x;
      const dcY = cp1.y - cp2.y;
      const dpX = s.x - e.x;
      const dpY = s.y - e.y;
      const denom = dcX * dpY - dcY * dpX;
      if (Math.abs(denom) < EPS) return e;
      const n1 = cp1.x * cp2.y - cp1.y * cp2.x;
      const n2 = s.x * e.y - s.y * e.x;
      return {
        x: (n1 * dpX - n2 * dcX) / denom,
        y: (n1 * dpY - n2 * dcY) / denom,
      };
    };

    let s = input[input.length - 1];
    for (const e of input) {
      if (isInside(e)) {
        if (!isInside(s)) output.push(intersect(s, e));
        output.push(e);
      } else if (isInside(s)) {
        output.push(intersect(s, e));
      }
      s = e;
    }
  }

  if (output.length < 3) return 0;
  return Math.abs(signedArea(output));
}

function layersCanCollide(a: PcbPadSnapshot, b: PcbPadSnapshot): boolean {
  if (a.throughHole || b.throughHole) return true;
  if (a.layer === 'multi' || b.layer === 'multi') return true;
  return a.layer === b.layer;
}

export interface PadPairFindingSummary {
  padA: string;
  padB: string;
  netA: string;
  netB: string;
  gapMil: number;
  gapMm: number;
  pasteOverlapMil2: number;
  pasteAssumedFromPad: boolean;
  shapeApproximated: boolean;
}

export interface PadAuditResult {
  diagnostics: VerificationDiagnostic[];
  padOverlapCount: number;
  padGapTightCount: number;
  minPadGapMil: number | null;
  tightestPadPair: PadPairFindingSummary | null;
  pairs: PadPairFindingSummary[];
}

export function auditPadPairs(
  snapshot: BoardSnapshot,
  options: { padGapWarnMil?: number } = {},
): PadAuditResult {
  const padGapWarnMil = options.padGapWarnMil ?? 6;
  const pads = snapshot.pads ?? [];
  const diagnostics: VerificationDiagnostic[] = [];
  const pairs: PadPairFindingSummary[] = [];

  if (pads.length < 2) {
    return {
      diagnostics,
      padOverlapCount: 0,
      padGapTightCount: 0,
      minPadGapMil: null,
      tightestPadPair: null,
      pairs,
    };
  }

  // Precompute copper and paste polygons + spatial grid
  const prepared = pads.map((pad) => {
    const copperPoly = buildPadPolygon(
      pad.xMil,
      pad.yMil,
      pad.widthMil,
      pad.heightMil,
      pad.rotationDeg ?? 0,
      pad.shape ?? 'rect',
    );
    const hasPaste = pad.hasPaste ?? !pad.throughHole;
    const pasteExp = pad.pasteExpansionMil ?? 0;
    const pastePoly = hasPaste
      ? buildPadPolygon(
          pad.xMil,
          pad.yMil,
          Math.max(0.1, pad.widthMil + 2 * pasteExp),
          Math.max(0.1, pad.heightMil + 2 * pasteExp),
          pad.rotationDeg ?? 0,
          pad.shape ?? 'rect',
        )
      : null;
    const box = polyAABB(copperPoly);
    return { pad, copperPoly, pastePoly, box };
  });

  const grid = new Map<string, number[]>();
  const margin = Math.max(padGapWarnMil, 1);
  for (let i = 0; i < prepared.length; i++) {
    const b = prepared[i].box;
    const gx1 = Math.floor((b.minX - margin) / SPATIAL_CELL_MIL);
    const gx2 = Math.floor((b.maxX + margin) / SPATIAL_CELL_MIL);
    const gy1 = Math.floor((b.minY - margin) / SPATIAL_CELL_MIL);
    const gy2 = Math.floor((b.maxY + margin) / SPATIAL_CELL_MIL);
    for (let gx = gx1; gx <= gx2; gx++) {
      for (let gy = gy1; gy <= gy2; gy++) {
        const key = `${gx},${gy}`;
        let list = grid.get(key);
        if (!list) {
          list = [];
          grid.set(key, list);
        }
        list.push(i);
      }
    }
  }

  const seenPairs = new Set<string>();
  let padOverlapCount = 0;
  let padGapTightCount = 0;
  let minPadGapMil: number | null = null;
  let tightestPadPair: PadPairFindingSummary | null = null;

  for (const bucket of grid.values()) {
    for (let bi = 0; bi < bucket.length; bi++) {
      for (let bj = bi + 1; bj < bucket.length; bj++) {
        const i = Math.min(bucket[bi], bucket[bj]);
        const j = Math.max(bucket[bi], bucket[bj]);
        const pairKey = `${i}:${j}`;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);

        const a = prepared[i];
        const b = prepared[j];

        // Exclude pads belonging to the same component
        if (a.pad.componentRef === b.pad.componentRef) continue;
        if (!layersCanCollide(a.pad, b.pad)) continue;

        // Fast AABB rejection
        const aabbDx = Math.max(0, a.box.minX - b.box.maxX, b.box.minX - a.box.maxX);
        const aabbDy = Math.max(0, a.box.minY - b.box.maxY, b.box.minY - a.box.maxY);
        if (Math.hypot(aabbDx, aabbDy) >= padGapWarnMil) {
          // Still track global minPadGapMil if no closer pair found yet? Only nearby pairs matter for tightest.
          continue;
        }

        const gapMil = convexPolygonDistance(a.copperPoly, b.copperPoly);
        const gapMm = gapMil * MIL_TO_MM;
        const pasteAssumedFromPad =
          a.pad.pasteExpansionMil === undefined || b.pad.pasteExpansionMil === undefined;
        const shapeApproximated = a.pad.shape === 'polygon' || b.pad.shape === 'polygon';
        const pasteOverlapMil2 =
          a.pastePoly && b.pastePoly
            ? round2(convexPolygonIntersectionArea(a.pastePoly, b.pastePoly))
            : 0;

        const padALabel = `${a.pad.componentRef}.${a.pad.padNumber}`;
        const padBLabel = `${b.pad.componentRef}.${b.pad.padNumber}`;
        const netA = a.pad.net ?? 'UNCONNECTED';
        const netB = b.pad.net ?? 'UNCONNECTED';

        const summary: PadPairFindingSummary = {
          padA: padALabel,
          padB: padBLabel,
          netA,
          netB,
          gapMil: round2(gapMil),
          gapMm: Math.round(gapMm * 1000) / 1000,
          pasteOverlapMil2,
          pasteAssumedFromPad,
          shapeApproximated,
        };

        if (minPadGapMil === null || gapMil < minPadGapMil) {
          minPadGapMil = round2(gapMil);
          tightestPadPair = summary;
        }

        if (gapMil <= EPS || pasteOverlapMil2 > 0) {
          padOverlapCount++;
          pairs.push(summary);
          const sameNetNote = netA === netB ? ` (same net ${netA})` : ` (${netA} vs ${netB})`;
          const pasteNote =
            pasteOverlapMil2 > 0
              ? ` pasteOverlap=${pasteOverlapMil2} mil²${pasteAssumedFromPad ? ' [pasteAssumedFromPad]' : ''}`
              : '';
          const approxNote = shapeApproximated ? ' [custom polygon approximated as rect]' : '';
          diagnostics.push({
            code: 'PCB_PAD_OVERLAP',
            severity: 'error',
            category: 'layout',
            message: `Pad overlap between ${padALabel} and ${padBLabel}${sameNetNote}: gap=${summary.gapMil} mil (${summary.gapMm} mm).${pasteNote}${approxNote}`,
            refs: [a.pad.componentRef, b.pad.componentRef],
            nets: netA === netB ? [netA] : [netA, netB],
            suggestion: `Separate ${a.pad.componentRef} and ${b.pad.componentRef} so copper pads and paste apertures have >= ${padGapWarnMil} mil clearance.`,
          });
        } else if (gapMil < padGapWarnMil) {
          padGapTightCount++;
          pairs.push(summary);
          const netNote = netA === netB ? `net=${netA}` : `nets=${netA}/${netB}`;
          diagnostics.push({
            code: 'PCB_PAD_GAP_TIGHT',
            severity: 'warning',
            category: 'layout',
            message: `Tight pad gap between ${padALabel} and ${padBLabel} (${netNote}): ${summary.gapMil} mil (${summary.gapMm} mm) < ${padGapWarnMil} mil threshold.`,
            refs: [a.pad.componentRef, b.pad.componentRef],
            nets: netA === netB ? [netA] : [netA, netB],
            suggestion: `Increase pad-to-pad clearance between ${padALabel} and ${padBLabel} to at least ${padGapWarnMil} mil for reliable solder mask dam.`,
          });
        }
      }
    }
  }

  return {
    diagnostics,
    padOverlapCount,
    padGapTightCount,
    minPadGapMil,
    tightestPadPair,
    pairs,
  };
}

export interface SilkOverhangAllowEntry {
  ref: string;
  layer: 'GTO' | 'GBO';
  text: string;
  maxOverhangMil: number;
}

export interface SilkBoundsAuditResult {
  diagnostics: VerificationDiagnostic[];
  silkOffBoardCount: number;
  gtoBoundsMil: ComponentBoundsMil | null;
  gboBoundsMil: ComponentBoundsMil | null;
  allowedOverhang: SilkOverhangAllowEntry[];
}

export function estimateSilkTextBounds(item: PcbSilkTextSnapshot): {
  bounds: ComponentBoundsMil;
  estimated: boolean;
  estWidthMil: number;
} {
  if (item.boundsMil) {
    return {
      bounds: item.boundsMil,
      estimated: false,
      estWidthMil: Math.max(0, item.boundsMil.maxX - item.boundsMil.minX),
    };
  }

  const fontSize = item.fontSizeMil ?? 40;
  const stroke = item.strokeWidthMil ?? 6;
  const estWidthMil = Math.max(fontSize * 0.6, item.text.length * fontSize * 0.62 + stroke);
  const estHeightMil = fontSize + stroke;

  // Bottom-layer text with mirror=false extends leftward from anchor (-x direction)
  const extendsLeft = item.layer === 'bottom' && item.mirror === false;
  const localCorners: Pt[] = extendsLeft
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

  const rad = ((item.rotationDeg ?? 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const worldPts = localCorners.map((p) => ({
    x: item.xMil + p.x * cos - p.y * sin,
    y: item.yMil + p.x * sin + p.y * cos,
  }));
  const box = polyAABB(worldPts);
  return {
    bounds: {
      minX: round2(box.minX),
      minY: round2(box.minY),
      maxX: round2(box.maxX),
      maxY: round2(box.maxY),
    },
    estimated: true,
    estWidthMil: round2(estWidthMil),
  };
}

function mergeBounds(
  acc: ComponentBoundsMil | null,
  b: ComponentBoundsMil,
): ComponentBoundsMil {
  if (!acc) return { ...b };
  return {
    minX: Math.min(acc.minX, b.minX),
    minY: Math.min(acc.minY, b.minY),
    maxX: Math.max(acc.maxX, b.maxX),
    maxY: Math.max(acc.maxY, b.maxY),
  };
}

export function auditSilkBounds(
  snapshot: BoardSnapshot,
  options: { silkOverhangAllow?: string[] } = {},
): SilkBoundsAuditResult {
  const silkTexts = snapshot.silkTexts ?? [];
  const diagnostics: VerificationDiagnostic[] = [];
  const allowedOverhang: SilkOverhangAllowEntry[] = [];
  const allowSet = new Set(
    (options.silkOverhangAllow ?? []).map((r) => r.trim().toUpperCase()),
  );

  const ox = snapshot.originXMil ?? 0;
  const oy = snapshot.originYMil ?? 0;
  const maxX = ox + snapshot.widthMil;
  const maxY = oy + snapshot.heightMil;

  let silkOffBoardCount = 0;
  let gtoBoundsMil: ComponentBoundsMil | null = null;
  let gboBoundsMil: ComponentBoundsMil | null = null;

  for (const item of silkTexts) {
    const layerTag: 'GTO' | 'GBO' = item.layer === 'bottom' ? 'GBO' : 'GTO';
    const { bounds, estimated, estWidthMil } = estimateSilkTextBounds(item);

    if (layerTag === 'GTO') gtoBoundsMil = mergeBounds(gtoBoundsMil, bounds);
    else gboBoundsMil = mergeBounds(gboBoundsMil, bounds);

    const overLeft = Math.max(0, ox - bounds.minX);
    const overRight = Math.max(0, bounds.maxX - maxX);
    const overBottom = Math.max(0, oy - bounds.minY);
    const overTop = Math.max(0, bounds.maxY - maxY);
    const maxOverhangMil = round2(Math.max(overLeft, overRight, overBottom, overTop));

    if (maxOverhangMil <= EPS) continue;

    const ownerRef = (
      item.componentRef ??
      (item.kind === 'designator' ? item.text : '')
    )
      .trim()
      .toUpperCase();

    if (ownerRef && allowSet.has(ownerRef)) {
      allowedOverhang.push({
        ref: ownerRef,
        layer: layerTag,
        text: item.text,
        maxOverhangMil,
      });
      continue;
    }

    silkOffBoardCount++;
    const severity = item.kind === 'free_text' ? 'error' : 'warning';
    const srcTag = estimated ? 'estimated:true' : 'measured';
    const bottomMirrorHint =
      item.layer === 'bottom' && item.mirror === false
        ? ` Bottom-layer text with mirror=false extends leftward; set anchor x >= ${round2(ox + estWidthMil)} mil (or enable mirror=true).`
        : '';

    diagnostics.push({
      code: 'PCB_SILK_OFF_BOARD',
      severity,
      category: 'layout',
      message: `Silkscreen ${item.kind} "${item.text}" on ${layerTag} extends ${maxOverhangMil} mil (${round2(maxOverhangMil * MIL_TO_MM)} mm) outside board outline [${ox}..${maxX}, ${oy}..${maxY}]; bbox=[${bounds.minX}..${bounds.maxX}, ${bounds.minY}..${bounds.maxY}] (${srcTag}).`,
      refs: ownerRef ? [ownerRef] : undefined,
      suggestion: `Move "${item.text}" inside board outline.${bottomMirrorHint}`,
    });
  }

  return {
    diagnostics,
    silkOffBoardCount,
    gtoBoundsMil,
    gboBoundsMil,
    allowedOverhang,
  };
}
