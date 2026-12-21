import type {
  PcbBBox2D,
  PcbLiveArcGeometry,
  PcbLiveFillGeometry,
  PcbLiveGeometryCapabilities,
  PcbLiveGeometrySnapshot,
  PcbLivePadGeometry,
  PcbLivePourGeometry,
  PcbLiveRegionGeometry,
  PcbLiveSilkTextGeometry,
  PcbLiveTrackGeometry,
  PcbLiveViaGeometry,
  PcbOutlineSegment,
  PcbPoint2D,
  PcbRawCleanStat,
} from '@easyeda-ee-mcp/shared';
import type { EdaRuntime } from './edaTypes.js';
import {
  ensureActivePcbDocument,
  extractPrimitiveId,
  getEditorStatus,
  safeReadState,
} from './edaHelpers.js';

function num(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function normalizePadLayer(raw: unknown, throughHole: boolean): 'top' | 'bottom' | 'multi' {
  if (throughHole) return 'multi';
  if (raw === 12) return 'multi';
  if (raw === 2) return 'bottom';
  if (raw === 1) return 'top';
  const s = String(raw ?? '').trim().toLowerCase();
  if (s.includes('multi') || s === '12') return 'multi';
  if (s.includes('bot') || s === '2' || s === 'gbl') return 'bottom';
  return 'top';
}

function normalizeSilkLayer(raw: unknown): 'top' | 'bottom' | null {
  if (raw === 3) return 'top';
  if (raw === 4) return 'bottom';
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === '3' || s === 'gto' || s.includes('top_silk') || s.includes('topsilk') || s === 'top silkscreen') {
    return 'top';
  }
  if (s === '4' || s === 'gbo' || s.includes('bottom_silk') || s.includes('bottomsilk') || s === 'bottom silkscreen') {
    return 'bottom';
  }
  return null;
}

function normalizeLayerInfo(raw: unknown): { id: number; name: string; isCopper: boolean; isOutline: boolean } {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw === 1) return { id: 1, name: 'TopLayer', isCopper: true, isOutline: false };
    if (raw === 2) return { id: 2, name: 'BottomLayer', isCopper: true, isOutline: false };
    if (raw === 11) return { id: 11, name: 'BoardOutline', isCopper: false, isOutline: true };
    if (raw === 12) return { id: 12, name: 'MultiLayer', isCopper: true, isOutline: false };
    if (raw >= 15 && raw <= 46) return { id: raw, name: `InnerLayer${raw - 14}`, isCopper: true, isOutline: false };
    return { id: raw, name: `Layer${raw}`, isCopper: false, isOutline: false };
  }
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return { id: 0, name: 'Unknown', isCopper: false, isOutline: false };
  if (s === '11' || s.includes('outline') || s.includes('gko') || s.includes('gm1')) {
    return { id: 11, name: 'BoardOutline', isCopper: false, isOutline: true };
  }
  if (s === '1' || s === 'gtl' || s === 'top' || s.includes('toplayer') || s.includes('top layer') || s.includes('top_copper')) {
    return { id: 1, name: 'TopLayer', isCopper: true, isOutline: false };
  }
  if (s === '2' || s === 'gbl' || s === 'bottom' || s.includes('bottomlayer') || s.includes('bottom layer') || s.includes('bot_copper')) {
    return { id: 2, name: 'BottomLayer', isCopper: true, isOutline: false };
  }
  if (s === '12' || s.includes('multi')) {
    return { id: 12, name: 'MultiLayer', isCopper: true, isOutline: false };
  }
  const innerMatch = s.match(/^(?:inner(?:layer)?|l)(\d+)$/);
  if (innerMatch) {
    const n = Number(innerMatch[1]);
    if (n >= 15 && n <= 46) {
      return { id: n, name: `InnerLayer${n - 14}`, isCopper: true, isOutline: false };
    }
    if (n >= 1 && n <= 32) {
      return { id: 14 + n, name: `InnerLayer${n}`, isCopper: true, isOutline: false };
    }
  }
  const parsed = Number(s);
  if (Number.isFinite(parsed)) return normalizeLayerInfo(parsed);
  return { id: 0, name: String(raw), isCopper: false, isOutline: false };
}

function normalizePadShape(raw: unknown): PcbLivePadGeometry['shape'] {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s.includes('circle') || s.includes('ellipse') || s === 'round') return 'circle';
  if (s.includes('oval') || s.includes('oblong') || s.includes('slot')) return 'oval';
  if (s.includes('round_rect') || s.includes('roundrect') || s.includes('rounded')) return 'roundrect';
  if (s.includes('poly')) return 'polygon';
  return 'rect';
}

function extractPadDimensions(pad: unknown): {
  widthMil: number;
  heightMil: number;
  shape: PcbLivePadGeometry['shape'];
} {
  const padTuple = safeReadState(pad, 'Pad');
  if (Array.isArray(padTuple) && padTuple.length >= 2) {
    const shape = normalizePadShape(padTuple[0]);
    const w = num(padTuple[1]);
    const h = padTuple.length >= 3 ? num(padTuple[2]) ?? w : w;
    if (w !== undefined && w > 0 && h !== undefined && h > 0) {
      return { widthMil: w, heightMil: h, shape };
    }
    if (shape === 'polygon' || Array.isArray(padTuple[1])) {
      const pts = parsePointArray(padTuple[1]);
      if (pts.length >= 2) {
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (const pt of pts) {
          if (pt.xMil < minX) minX = pt.xMil;
          if (pt.xMil > maxX) maxX = pt.xMil;
          if (pt.yMil < minY) minY = pt.yMil;
          if (pt.yMil > maxY) maxY = pt.yMil;
        }
        const pw = maxX - minX;
        const ph = maxY - minY;
        if (pw > 0 && ph > 0) {
          return { widthMil: pw, heightMil: ph, shape: 'polygon' };
        }
      }
    }
  }

  const shape = normalizePadShape(
    safeReadState(pad, 'Shape') ?? safeReadState(pad, 'PadShape'),
  );
  const wRaw =
    num(safeReadState(pad, 'Width')) ??
    num(safeReadState(pad, 'SizeX')) ??
    num(safeReadState(pad, 'OuterDiameter')) ??
    num(safeReadState(pad, 'Diameter'));
  const hRaw =
    num(safeReadState(pad, 'Height')) ??
    num(safeReadState(pad, 'SizeY')) ??
    num(safeReadState(pad, 'OuterDiameter')) ??
    num(safeReadState(pad, 'Diameter')) ??
    wRaw;

  const widthMil = wRaw !== undefined && wRaw > 0 ? wRaw : 0;
  const heightMil = hRaw !== undefined && hRaw > 0 ? hRaw : widthMil;
  return { widthMil, heightMil, shape };
}

function extractThroughHole(pad: unknown, rawLayer: unknown): boolean {
  const th = safeReadState(pad, 'ThroughHole') ?? safeReadState(pad, 'IsThroughHole');
  if (typeof th === 'boolean') return th;
  if (rawLayer === 12) return true;
  const holeTuple = safeReadState(pad, 'Hole');
  if (Array.isArray(holeTuple) && holeTuple.length >= 2) {
    const d = num(holeTuple[1]);
    if (d !== undefined && d > 0) return true;
  }
  const holeDia = num(safeReadState(pad, 'HoleDiameter') ?? safeReadState(pad, 'DrillDiameter'));
  if (holeDia !== undefined && holeDia > 0) return true;
  return false;
}

function extractBounds(obj: unknown): PcbBBox2D | undefined {
  const b = safeReadState(obj, 'Bounds') ?? safeReadState(obj, 'BBox');
  if (!b || typeof b !== 'object') return undefined;
  const rec = b as Record<string, unknown>;
  const minX = num(rec.minX ?? rec.min_x ?? rec.x1);
  const minY = num(rec.minY ?? rec.min_y ?? rec.y1);
  const maxX = num(rec.maxX ?? rec.max_x ?? rec.x2);
  const maxY = num(rec.maxY ?? rec.max_y ?? rec.y2);
  if (minX !== undefined && minY !== undefined && maxX !== undefined && maxY !== undefined) {
    return { minX, minY, maxX, maxY };
  }
  return undefined;
}

function unwrapPolygonSource(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.getSource === 'function') {
    try {
      const src = (rec.getSource as () => unknown)();
      if (src !== undefined) return src;
    } catch {
      // fall through to plain object fields
    }
  }
  for (const key of ['source', 'polygon', 'complexPolygon', 'points', 'path']) {
    if (rec[key] !== undefined) return rec[key];
  }
  return raw;
}

/**
 * Expand EasyEDA Pro `TPcbSinglePolygon` rectangle `["R", x, y, width, height, rotDeg?, cornerRadius?]`
 * in PCB **Y-UP** coordinates (1 mil). `(x, y)` is the **top-left** corner, so Y spans `[y - h, y]`.
 */
function expandRectCommandYUp(
  x: number,
  y: number,
  w: number,
  h: number,
  rotDeg = 0,
  cornerRadius = 0,
  layer = 11,
  id?: string,
): { points: PcbPoint2D[]; segments: PcbOutlineSegment[] } {
  const cx = x + w / 2;
  const cy = y - h / 2;
  const rad = (rotDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rotPt = (px: number, py: number): PcbPoint2D => {
    if (Math.abs(rotDeg) < 1e-6) return { xMil: px, yMil: py };
    const dx = px - cx;
    const dy = py - cy;
    return {
      xMil: cx + dx * cos - dy * sin,
      yMil: cy + dx * sin + dy * cos,
    };
  };

  const r =
    w > 0 && h > 0 && cornerRadius > 0
      ? Math.min(cornerRadius, w / 2, h / 2)
      : 0;

  if (r > 1e-6) {
    // Clockwise traversal starting near top-left in Y-UP space (each rounded corner turns CW: -90 deg)
    const nodes: Array<{ p: PcbPoint2D; arcDeg?: number; c?: PcbPoint2D }> = [
      { p: rotPt(x + r, y) },
      { p: rotPt(x + w - r, y) },
      { p: rotPt(x + w, y - r), arcDeg: -90, c: rotPt(x + w - r, y - r) },
      { p: rotPt(x + w, y - h + r) },
      { p: rotPt(x + w - r, y - h), arcDeg: -90, c: rotPt(x + w - r, y - h + r) },
      { p: rotPt(x + r, y - h) },
      { p: rotPt(x, y - h + r), arcDeg: -90, c: rotPt(x + r, y - h + r) },
      { p: rotPt(x, y - r) },
      { p: rotPt(x + r, y), arcDeg: -90, c: rotPt(x + r, y - r) },
    ];
    const segments: PcbOutlineSegment[] = [];
    const points: PcbPoint2D[] = [];
    for (let i = 0; i + 1 < nodes.length; i++) {
      const a = nodes[i].p;
      const b = nodes[i + 1].p;
      const next = nodes[i + 1];
      points.push(a);
      if (next.arcDeg !== undefined && next.c !== undefined) {
        segments.push({
          ...(id ? { id } : {}),
          kind: 'arc',
          layer,
          x1Mil: a.xMil,
          y1Mil: a.yMil,
          x2Mil: b.xMil,
          y2Mil: b.yMil,
          cxMil: next.c.xMil,
          cyMil: next.c.yMil,
          radiusMil: r,
          arcAngleDeg: next.arcDeg,
        });
      } else {
        segments.push({
          ...(id ? { id } : {}),
          kind: 'line',
          layer,
          x1Mil: a.xMil,
          y1Mil: a.yMil,
          x2Mil: b.xMil,
          y2Mil: b.yMil,
        });
      }
    }
    return { points, segments };
  }

  const corners: PcbPoint2D[] = [
    rotPt(x, y),
    rotPt(x + w, y),
    rotPt(x + w, y - h),
    rotPt(x, y - h),
  ];
  const segments: PcbOutlineSegment[] = [];
  for (let i = 0; i < 4; i++) {
    const a = corners[i];
    const b = corners[(i + 1) % 4];
    segments.push({
      ...(id ? { id } : {}),
      kind: 'line',
      layer,
      x1Mil: a.xMil,
      y1Mil: a.yMil,
      x2Mil: b.xMil,
      y2Mil: b.yMil,
    });
  }
  return { points: corners, segments };
}

function parsePointArray(rawInput: unknown): PcbPoint2D[] {
  const raw = unwrapPolygonSource(rawInput);
  if (!raw) return [];
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    for (const key of ['polygon', 'complexPolygon', 'source', 'points', 'path']) {
      if (rec[key] !== undefined) {
        const res = parsePointArray(rec[key]);
        if (res.length > 0) return res;
      }
    }
    return [];
  }
  if (!Array.isArray(raw) || raw.length === 0) return [];

  // EasyEDA compact command stream: ['R', x, y, w, h, rot?, cornerRadius?] (Y-UP top-left anchor)
  if (typeof raw[0] === 'string' && raw[0].toUpperCase() === 'R' && raw.length >= 5) {
    const x = num(raw[1]);
    const y = num(raw[2]);
    const w = num(raw[3]);
    const h = num(raw[4]);
    const rot = raw.length >= 6 ? (num(raw[5]) ?? 0) : 0;
    const cornerRadius = raw.length >= 7 ? (num(raw[6]) ?? 0) : 0;
    if (x !== undefined && y !== undefined && w !== undefined && h !== undefined) {
      return expandRectCommandYUp(x, y, w, h, rot, cornerRadius).points;
    }
  }

  const hasCmdStrings = raw.some((item) => typeof item === 'string');
  if (hasCmdStrings) {
    const pts: PcbPoint2D[] = [];
    let i = 0;
    while (i < raw.length) {
      const tok = raw[i];
      if (typeof tok === 'string') {
        const cmd = tok.toUpperCase();
        if (cmd === 'L' || cmd === 'M') {
          i++;
          while (i + 1 < raw.length && typeof raw[i] === 'number' && typeof raw[i + 1] === 'number') {
            pts.push({ xMil: raw[i] as number, yMil: raw[i + 1] as number });
            i += 2;
          }
          continue;
        }
        if (cmd === 'ARC' && i + 3 < raw.length) {
          const ex = num(raw[i + 2]);
          const ey = num(raw[i + 3]);
          if (ex !== undefined && ey !== undefined) pts.push({ xMil: ex, yMil: ey });
          i += 4;
          continue;
        }
        i++;
        continue;
      }
      const x = num(raw[i]);
      const y = num(raw[i + 1]);
      if (x !== undefined && y !== undefined) {
        pts.push({ xMil: x, yMil: y });
        i += 2;
      } else {
        i++;
      }
    }
    return pts;
  }

  // Array of {x, y} objects
  if (typeof raw[0] === 'object' && raw[0] !== null && !Array.isArray(raw[0])) {
    const pts: PcbPoint2D[] = [];
    for (const item of raw) {
      const rec = item as Record<string, unknown>;
      const x = num(rec.x ?? rec.xMil ?? rec.X);
      const y = num(rec.y ?? rec.yMil ?? rec.Y);
      if (x !== undefined && y !== undefined) pts.push({ xMil: x, yMil: y });
    }
    return pts;
  }

  // Nested polygon array: pick flattened first ring if array of [x, y] pairs
  if (Array.isArray(raw[0])) {
    if (raw[0].length === 2 && typeof raw[0][0] === 'number' && typeof raw[0][1] === 'number') {
      const pts: PcbPoint2D[] = [];
      for (const item of raw) {
        if (Array.isArray(item) && item.length >= 2) {
          const x = num(item[0]);
          const y = num(item[1]);
          if (x !== undefined && y !== undefined) pts.push({ xMil: x, yMil: y });
        }
      }
      return pts;
    }
    return parsePointArray(raw[0]);
  }

  // Flat [x0, y0, x1, y1, ...]
  const pts: PcbPoint2D[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const x = num(raw[i]);
    const y = num(raw[i + 1]);
    if (x !== undefined && y !== undefined) pts.push({ xMil: x, yMil: y });
  }
  return pts;
}

function parsePolygonList(raw: unknown): PcbPoint2D[][] {
  if (!raw) return [];
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    for (const key of ['islands', 'polygons', 'complexPolygons', 'fillPolygons', 'copper']) {
      if (rec[key] !== undefined) return parsePolygonList(rec[key]);
    }
    const single = parsePointArray(raw);
    return single.length >= 3 ? [single] : [];
  }
  if (!Array.isArray(raw) || raw.length === 0) return [];
  if (Array.isArray(raw[0]) || (typeof raw[0] === 'object' && raw[0] !== null && !('x' in raw[0]) && !('xMil' in raw[0]))) {
    const rings: PcbPoint2D[][] = [];
    for (const item of raw) {
      const pts = parsePointArray(item);
      if (pts.length >= 3) rings.push(pts);
    }
    if (rings.length > 0) return rings;
  }
  const single = parsePointArray(raw);
  return single.length >= 3 ? [single] : [];
}

function parsePolylineSegments(
  rawSource: unknown,
  layer: number,
  id?: string,
): { segments: PcbOutlineSegment[]; rectExpanded: boolean } {
  const segs: PcbOutlineSegment[] = [];
  const raw = unwrapPolygonSource(rawSource);
  if (!Array.isArray(raw) || raw.length === 0) {
    return { segments: segs, rectExpanded: false };
  }

  // Command stream: ['R', x, y, w, h, rot?, cornerRadius?] (Y-UP top-left anchor)
  // or [x0, y0, 'L', x1, y1, 'ARC', sweepDeg, x2, y2, ...]
  if (raw.some((tok) => typeof tok === 'string')) {
    if (typeof raw[0] === 'string' && raw[0].toUpperCase() === 'R' && raw.length >= 5) {
      const x = num(raw[1]);
      const y = num(raw[2]);
      const w = num(raw[3]);
      const h = num(raw[4]);
      const rot = raw.length >= 6 ? (num(raw[5]) ?? 0) : 0;
      const cornerRadius = raw.length >= 7 ? (num(raw[6]) ?? 0) : 0;
      if (x !== undefined && y !== undefined && w !== undefined && h !== undefined) {
        return {
          segments: expandRectCommandYUp(x, y, w, h, rot, cornerRadius, layer, id).segments,
          rectExpanded: true,
        };
      }
      return { segments: segs, rectExpanded: false };
    }

    let curX: number | undefined;
    let curY: number | undefined;
    let startX: number | undefined;
    let startY: number | undefined;
    let i = 0;
    while (i < raw.length) {
      const tok = raw[i];
      if (typeof tok === 'string') {
        const cmd = tok.toUpperCase();
        if (cmd === 'L' || cmd === 'M') {
          i++;
          while (i + 1 < raw.length && typeof raw[i] === 'number' && typeof raw[i + 1] === 'number') {
            const nx = raw[i] as number;
            const ny = raw[i + 1] as number;
            if (cmd === 'L' && curX !== undefined && curY !== undefined) {
              segs.push({ ...(id ? { id } : {}), kind: 'line', layer, x1Mil: curX, y1Mil: curY, x2Mil: nx, y2Mil: ny });
            }
            curX = nx;
            curY = ny;
            if (startX === undefined) {
              startX = nx;
              startY = ny;
            }
            i += 2;
          }
          continue;
        }
        if (cmd === 'ARC' && i + 3 < raw.length) {
          const angle = num(raw[i + 1]);
          const nx = num(raw[i + 2]);
          const ny = num(raw[i + 3]);
          if (curX !== undefined && curY !== undefined && nx !== undefined && ny !== undefined) {
            segs.push({
              ...(id ? { id } : {}),
              kind: angle && Math.abs(angle) > 1e-6 ? 'arc' : 'line',
              layer,
              x1Mil: curX,
              y1Mil: curY,
              x2Mil: nx,
              y2Mil: ny,
              ...(angle && Math.abs(angle) > 1e-6 ? { arcAngleDeg: angle } : {}),
            });
          }
          curX = nx;
          curY = ny;
          i += 4;
          continue;
        }
        if (cmd === 'Z' && curX !== undefined && curY !== undefined && startX !== undefined && startY !== undefined) {
          if (Math.hypot(curX - startX, curY - startY) > 1e-6) {
            segs.push({ ...(id ? { id } : {}), kind: 'line', layer, x1Mil: curX, y1Mil: curY, x2Mil: startX, y2Mil: startY });
          }
          curX = startX;
          curY = startY;
          i++;
          continue;
        }
        i++;
        continue;
      }
      const nx = num(raw[i]);
      const ny = num(raw[i + 1]);
      if (nx !== undefined && ny !== undefined) {
        if (curX !== undefined && curY !== undefined) {
          segs.push({ ...(id ? { id } : {}), kind: 'line', layer, x1Mil: curX, y1Mil: curY, x2Mil: nx, y2Mil: ny });
        }
        curX = nx;
        curY = ny;
        if (startX === undefined) {
          startX = nx;
          startY = ny;
        }
        i += 2;
      } else {
        i++;
      }
    }
    return { segments: segs, rectExpanded: false };
  }

  // Fallback: simple point list
  const pts = parsePointArray(raw);
  for (let i = 0; i + 1 < pts.length; i++) {
    segs.push({
      ...(id ? { id } : {}),
      kind: 'line',
      layer,
      x1Mil: pts[i].xMil,
      y1Mil: pts[i].yMil,
      x2Mil: pts[i + 1].xMil,
      y2Mil: pts[i + 1].yMil,
    });
  }
  return { segments: segs, rectExpanded: false };
}

function extractArcGeometry(rawArc: unknown): {
  x1Mil: number;
  y1Mil: number;
  x2Mil: number;
  y2Mil: number;
  cxMil?: number;
  cyMil?: number;
  radiusMil?: number;
  arcAngleDeg?: number;
  rawShape: 'arc' | 'circle';
} | null {
  const sx = num(safeReadState(rawArc, 'StartX') ?? safeReadState(rawArc, 'X1'));
  const sy = num(safeReadState(rawArc, 'StartY') ?? safeReadState(rawArc, 'Y1'));
  const ex = num(safeReadState(rawArc, 'EndX') ?? safeReadState(rawArc, 'X2'));
  const ey = num(safeReadState(rawArc, 'EndY') ?? safeReadState(rawArc, 'Y2'));
  const cx = num(safeReadState(rawArc, 'CenterX') ?? safeReadState(rawArc, 'CX'));
  const cy = num(safeReadState(rawArc, 'CenterY') ?? safeReadState(rawArc, 'CY'));
  const radius = num(safeReadState(rawArc, 'Radius'));
  const arcAngle = num(
    safeReadState(rawArc, 'ArcAngle') ?? safeReadState(rawArc, 'SweepAngle') ?? safeReadState(rawArc, 'Angle'),
  );
  const startAngle = num(safeReadState(rawArc, 'StartAngle'));
  const endAngle = num(safeReadState(rawArc, 'EndAngle'));

  if (sx !== undefined && sy !== undefined && ex !== undefined && ey !== undefined) {
    const fullCircle =
      Math.hypot(ex - sx, ey - sy) < 1e-4 && arcAngle !== undefined && Math.abs(Math.abs(arcAngle) - 360) < 1;
    return {
      x1Mil: sx,
      y1Mil: sy,
      x2Mil: ex,
      y2Mil: ey,
      ...(cx !== undefined ? { cxMil: cx } : {}),
      ...(cy !== undefined ? { cyMil: cy } : {}),
      ...(radius !== undefined && radius > 0 ? { radiusMil: radius } : {}),
      ...(arcAngle !== undefined ? { arcAngleDeg: arcAngle } : {}),
      rawShape: fullCircle ? 'circle' : 'arc',
    };
  }

  if (
    cx !== undefined &&
    cy !== undefined &&
    radius !== undefined &&
    radius > 0 &&
    startAngle !== undefined &&
    (endAngle !== undefined || arcAngle !== undefined)
  ) {
    const sweep = arcAngle !== undefined ? arcAngle : (endAngle! - startAngle);
    const a1 = (startAngle * Math.PI) / 180;
    const a2 = ((startAngle + sweep) * Math.PI) / 180;
    return {
      x1Mil: cx + radius * Math.cos(a1),
      y1Mil: cy + radius * Math.sin(a1),
      x2Mil: cx + radius * Math.cos(a2),
      y2Mil: cy + radius * Math.sin(a2),
      cxMil: cx,
      cyMil: cy,
      radiusMil: radius,
      arcAngleDeg: sweep,
      rawShape: Math.abs(Math.abs(sweep) - 360) < 1 ? 'circle' : 'arc',
    };
  }

  return null;
}

function isKeepoutLike(name: unknown, ruleType: unknown): boolean {
  const n = String(name ?? '').trim().toLowerCase();
  if (n === 'teardrop') return false;
  if (
    n.includes('keepout') ||
    n.includes('keep-out') ||
    n.includes('keep_out') ||
    n.includes('no_pour') ||
    n.includes('no_copper') ||
    n.includes('prohibit') ||
    n.includes('cutout') ||
    n.includes('antenna')
  ) {
    return true;
  }
  const tokens = Array.isArray(ruleType) ? ruleType : ruleType !== undefined ? [ruleType] : [];
  for (const t of tokens) {
    const s = String(t ?? '').trim().toLowerCase();
    if (s.includes('no_pour') || s.includes('no_copper') || s.includes('keepout') || s.includes('prohibit')) {
      return true;
    }
  }
  return false;
}

function expandArcBBox(bbox: PcbBBox2D, seg: PcbOutlineSegment): PcbBBox2D {
  const next = {
    minX: Math.min(bbox.minX, seg.x1Mil, seg.x2Mil),
    minY: Math.min(bbox.minY, seg.y1Mil, seg.y2Mil),
    maxX: Math.max(bbox.maxX, seg.x1Mil, seg.x2Mil),
    maxY: Math.max(bbox.maxY, seg.y1Mil, seg.y2Mil),
  };
  if (seg.kind !== 'arc' || seg.arcAngleDeg === undefined || Math.abs(seg.arcAngleDeg) < 1e-6) {
    return next;
  }
  let cx = seg.cxMil;
  let cy = seg.cyMil;
  let r = seg.radiusMil;
  const sweepRad = (seg.arcAngleDeg * Math.PI) / 180;
  if (cx === undefined || cy === undefined || r === undefined) {
    const dx = seg.x2Mil - seg.x1Mil;
    const dy = seg.y2Mil - seg.y1Mil;
    const d = Math.hypot(dx, dy);
    const sinHalf = Math.sin(Math.abs(sweepRad) / 2);
    if (d < 1e-6 || Math.abs(sinHalf) < 1e-6) return next;
    r = d / (2 * sinHalf);
    const h = Math.sqrt(Math.max(0, r * r - (d * d) / 4));
    const mx = (seg.x1Mil + seg.x2Mil) / 2;
    const my = (seg.y1Mil + seg.y2Mil) / 2;
    const ux = -dy / d;
    const uy = dx / d;
    const sign = sweepRad > 0 ? (Math.abs(sweepRad) > Math.PI ? -1 : 1) : Math.abs(sweepRad) > Math.PI ? 1 : -1;
    cx = mx + sign * h * ux;
    cy = my + sign * h * uy;
  }
  const startAngle = Math.atan2(seg.y1Mil - cy, seg.x1Mil - cx);
  const steps = Math.max(8, Math.ceil(Math.abs(seg.arcAngleDeg) / 10));
  for (let i = 1; i < steps; i++) {
    const a = startAngle + (sweepRad * i) / steps;
    const px = cx + r * Math.cos(a);
    const py = cy + r * Math.sin(a);
    if (px < next.minX) next.minX = px;
    if (px > next.maxX) next.maxX = px;
    if (py < next.minY) next.minY = py;
    if (py > next.maxY) next.maxY = py;
  }
  return next;
}

export async function handleReadPcbGeometry(
  eda: EdaRuntime,
  params?: Record<string, unknown>,
): Promise<PcbLiveGeometrySnapshot> {
  await ensureActivePcbDocument(eda);
  const status = await getEditorStatus(eda);
  const expectedProjectUuid =
    typeof params?.expectedProjectUuid === 'string' && params.expectedProjectUuid.trim()
      ? params.expectedProjectUuid.trim()
      : undefined;

  let projectUuid: string | undefined;
  let projectName: string | undefined;
  if (eda.dmt_Project?.getCurrentProjectInfo) {
    const pInfo = await eda.dmt_Project.getCurrentProjectInfo().catch(() => null);
    if (pInfo?.uuid) projectUuid = pInfo.uuid;
    if (pInfo?.name) projectName = pInfo.name;
  }
  if (expectedProjectUuid && (!projectUuid || projectUuid !== expectedProjectUuid)) {
    throw new Error(
      `PROJECT_IDENTITY_MISMATCH: expected project ${expectedProjectUuid}, active project is ${projectUuid ?? 'unknown'}`,
    );
  }

  const warnings: string[] = [];
  const notes: string[] = [];
  const rawVsClean: Record<string, PcbRawCleanStat> = {};
  const apiProbes: Record<string, boolean> = {
    pcb_PrimitiveComponent: typeof eda.pcb_PrimitiveComponent?.getAll === 'function',
    pcb_PrimitivePad: typeof eda.pcb_PrimitivePad?.getAll === 'function',
    pcb_PrimitiveString: typeof eda.pcb_PrimitiveString?.getAll === 'function',
    pcb_PrimitiveLine: typeof eda.pcb_PrimitiveLine?.getAll === 'function',
    pcb_PrimitiveArc: typeof eda.pcb_PrimitiveArc?.getAll === 'function',
    pcb_PrimitivePolyline: typeof eda.pcb_PrimitivePolyline?.getAll === 'function',
    pcb_PrimitiveVia: typeof eda.pcb_PrimitiveVia?.getAll === 'function',
    pcb_PrimitivePour: typeof eda.pcb_PrimitivePour?.getAll === 'function',
    pcb_PrimitiveFill: typeof eda.pcb_PrimitiveFill?.getAll === 'function',
    pcb_PrimitiveRegion: typeof eda.pcb_PrimitiveRegion?.getAll === 'function',
  };

  const compIdToRef = new Map<string, string>();
  const compIdToLayer = new Map<string, 'top' | 'bottom'>();
  const rawComps: unknown[] = [];

  if (apiProbes.pcb_PrimitiveComponent) {
    const comps = (await eda.pcb_PrimitiveComponent!.getAll!().catch(() => [])) ?? [];
    for (let i = 0; i < comps.length; i++) {
      const c = comps[i];
      rawComps.push(c);
      const cid = extractPrimitiveId(c);
      const desRaw = safeReadState(c, 'Designator') ?? safeReadState(c, 'Name');
      const ref = typeof desRaw === 'string' && desRaw.trim() ? desRaw.trim() : `COMP_${i + 1}`;
      const rawLayer = safeReadState(c, 'Layer') ?? safeReadState(c, 'Side');
      const layer: 'top' | 'bottom' =
        rawLayer === 2 || String(rawLayer ?? '').toLowerCase().includes('bot') ? 'bottom' : 'top';
      if (cid) {
        compIdToRef.set(cid, ref);
        compIdToLayer.set(cid, layer);
      }
    }
    rawVsClean.components = { raw: rawComps.length, kept: rawComps.length, skipped: 0 };
  } else {
    warnings.push('PCB_PrimitiveComponent.getAll unavailable');
  }

  // Sort component IDs longest-first for deterministic `<compId><padId>` prefix matching
  const compIdsDesc = Array.from(compIdToRef.keys())
    .filter((cid) => cid.length >= 4)
    .sort((a, b) => b.length - a.length);

  const matchParentIdByPrefix = (padId: string | undefined): string | undefined => {
    if (!padId) return undefined;
    for (const cid of compIdsDesc) {
      if (padId.length > cid.length && padId.startsWith(cid)) {
        return cid;
      }
    }
    return undefined;
  };

  // Pads (resolve real component designators via ParentComponentPrimitiveId, <compId><padId> prefix, and per-component fallback)
  const pads: PcbLivePadGeometry[] = [];
  const padById = new Map<string, PcbLivePadGeometry>();
  const padNumFallbackIds = new Set<PcbLivePadGeometry>();
  let rawPadCount = 0;
  let skippedPadCount = 0;
  let resolvedByParentState = 0;
  let resolvedByPrefix = 0;
  let resolvedByCompApi = 0;
  let resolvedByCompPads = 0;
  let upgradedPadCount = 0;
  let compFallbackSkipped = 0;

  const readExplicitPadNumber = (rawPad: unknown): string | undefined => {
    const padNumRaw =
      safeReadState(rawPad, 'PadNumber') ??
      safeReadState(rawPad, 'Number') ??
      safeReadState(rawPad, 'PinNumber') ??
      safeReadState(rawPad, 'Name');
    if (padNumRaw === undefined || padNumRaw === null) return undefined;
    const trimmed = String(padNumRaw).trim();
    return trimmed ? trimmed : undefined;
  };

  const pushRawPad = (
    rawPad: unknown,
    fallbackCompRef?: string,
    fallbackCompLayer?: 'top' | 'bottom',
    idx = 0,
    source: 'padAll' | 'compApi' | 'compPads' = 'padAll',
    fallbackCompId?: string,
  ) => {
    rawPadCount++;
    const rawId = extractPrimitiveId(rawPad);
    const prefixedId =
      rawId && fallbackCompId && !rawId.startsWith(fallbackCompId)
        ? `${fallbackCompId}${rawId}`
        : undefined;
    const existing =
      (rawId ? padById.get(rawId) : undefined) ??
      (prefixedId ? padById.get(prefixedId) : undefined);

    if (existing) {
      let didUpgrade = false;
      if (fallbackCompRef && existing.componentRef.startsWith('FREE_PAD_')) {
        existing.componentRef = fallbackCompRef;
        if (!existing.throughHole && existing.layer !== 'multi' && fallbackCompLayer) {
          existing.layer = fallbackCompLayer;
        }
        didUpgrade = true;
      }
      const incomingNetRaw = safeReadState(rawPad, 'Net');
      if (
        (!existing.net || !existing.net.trim()) &&
        typeof incomingNetRaw === 'string' &&
        incomingNetRaw.trim()
      ) {
        existing.net = incomingNetRaw.trim();
        didUpgrade = true;
      }
      const incomingPadNum = readExplicitPadNumber(rawPad);
      if (incomingPadNum && (padNumFallbackIds.has(existing) || !existing.padNumber.trim())) {
        existing.padNumber = incomingPadNum;
        padNumFallbackIds.delete(existing);
        didUpgrade = true;
      }
      if (didUpgrade) {
        upgradedPadCount++;
        if (source === 'compPads') resolvedByCompPads++;
        else if (source === 'compApi') resolvedByCompApi++;
      }
      skippedPadCount++;
      return;
    }

    const x = num(safeReadState(rawPad, 'X'));
    const y = num(safeReadState(rawPad, 'Y'));
    if (x === undefined || y === undefined) {
      skippedPadCount++;
      if (source !== 'padAll') compFallbackSkipped++;
      return;
    }

    const { widthMil, heightMil, shape } = extractPadDimensions(rawPad);
    if (widthMil <= 0 || heightMil <= 0) {
      skippedPadCount++;
      if (source !== 'padAll') compFallbackSkipped++;
      return;
    }

    // EasyEDA Pro IPCB_PrimitiveComponentPad exposes getState_ParentComponentPrimitiveId() on some builds,
    // and encodes `<compId><padId>` in primitiveId on 4.1.128 when the parent field is absent.
    const parentIdRaw =
      safeReadState(rawPad, 'ParentComponentPrimitiveId') ??
      safeReadState(rawPad, 'ComponentPrimitiveId') ??
      safeReadState(rawPad, 'ParentPrimitiveId') ??
      safeReadState(rawPad, 'FootprintPrimitiveId') ??
      safeReadState(rawPad, 'ParentId');
    const explicitParentId = typeof parentIdRaw === 'string' ? parentIdRaw : undefined;
    const prefixParentId = !explicitParentId ? matchParentIdByPrefix(rawId) : undefined;
    const parentId = explicitParentId ?? prefixParentId ?? fallbackCompId;
    const directRefRaw =
      safeReadState(rawPad, 'ComponentDesignator') ?? safeReadState(rawPad, 'Designator');
    const refFromDirect =
      typeof directRefRaw === 'string' && directRefRaw.trim() ? directRefRaw.trim() : undefined;
    const refFromExplicitParent = explicitParentId ? compIdToRef.get(explicitParentId) : undefined;
    const refFromPrefix = prefixParentId ? compIdToRef.get(prefixParentId) : undefined;
    if (refFromDirect || refFromExplicitParent) {
      resolvedByParentState++;
    } else if (refFromPrefix) {
      resolvedByPrefix++;
    } else if (fallbackCompRef) {
      if (source === 'compPads') resolvedByCompPads++;
      else resolvedByCompApi++;
    }
    const id = rawId ?? (fallbackCompId && readExplicitPadNumber(rawPad) ? `${fallbackCompId}:${readExplicitPadNumber(rawPad)}` : undefined);
    const componentRef =
      refFromDirect ||
      refFromExplicitParent ||
      refFromPrefix ||
      fallbackCompRef ||
      `FREE_PAD_${id ?? idx + 1}`;

    const explicitPadNum = readExplicitPadNumber(rawPad);
    const padNumber = explicitPadNum ?? String(idx + 1);

    const netRaw = safeReadState(rawPad, 'Net');
    const rawLayer =
      safeReadState(rawPad, 'Layer') ??
      (parentId ? compIdToLayer.get(parentId) : undefined) ??
      fallbackCompLayer;
    const throughHole = extractThroughHole(rawPad, rawLayer);
    const layer = normalizePadLayer(rawLayer, throughHole);
    const rotRaw = num(safeReadState(rawPad, 'Rotation'));
    const pasteExpRaw = num(
      safeReadState(rawPad, 'PasteMaskExpansion') ?? safeReadState(rawPad, 'SolderPasteExpansion'),
    );
    const hasPasteRaw = safeReadState(rawPad, 'HasPaste');
    const isThermalRaw = safeReadState(rawPad, 'IsThermalPad');

    const padEntry: PcbLivePadGeometry = {
      ...(id ? { id } : {}),
      componentRef,
      padNumber,
      ...(typeof netRaw === 'string' && netRaw.trim() ? { net: netRaw.trim() } : {}),
      layer,
      xMil: x,
      yMil: y,
      widthMil,
      heightMil,
      rotationDeg: rotRaw ?? 0,
      shape,
      ...(throughHole ? { throughHole: true } : {}),
      ...(typeof isThermalRaw === 'boolean' ? { isThermalPad: isThermalRaw } : {}),
      ...(pasteExpRaw !== undefined ? { pasteExpansionMil: pasteExpRaw } : {}),
      ...(typeof hasPasteRaw === 'boolean' ? { hasPaste: hasPasteRaw } : {}),
    };
    if (!explicitPadNum) padNumFallbackIds.add(padEntry);
    if (rawId) padById.set(rawId, padEntry);
    if (prefixedId) padById.set(prefixedId, padEntry);
    if (id && id !== rawId) padById.set(id, padEntry);
    pads.push(padEntry);
  };

  if (apiProbes.pcb_PrimitivePad) {
    const rawPads = (await eda.pcb_PrimitivePad!.getAll!().catch(() => [])) ?? [];
    rawPads.forEach((p, i) => pushRawPad(p, undefined, undefined, i, 'padAll'));
  } else {
    warnings.push('PCB_PrimitivePad.getAll unavailable');
  }

  // Per-component lookup upgrades FREE_PAD_*/missing-net/fallback-padNumber entries via
  // getAllPadsByPrimitiveId(), comp.getAllPins(), or comp.pads / getState_Pads().
  const getCompPads = eda.pcb_PrimitiveComponent?.getAllPadsByPrimitiveId;
  for (const c of rawComps) {
    const cid = extractPrimitiveId(c);
    const ref = cid ? compIdToRef.get(cid) : undefined;
    const layer = cid ? compIdToLayer.get(cid) : undefined;
    let compPads: unknown[] = [];
    let compSource: 'compApi' | 'compPads' = 'compApi';
    if (cid && typeof getCompPads === 'function') {
      compPads = (await getCompPads.call(eda.pcb_PrimitiveComponent, cid).catch(() => [])) ?? [];
    }
    if (
      compPads.length === 0 &&
      c &&
      typeof c === 'object' &&
      typeof (c as { getAllPins?: () => Promise<unknown[]> }).getAllPins === 'function'
    ) {
      compPads =
        (await (c as { getAllPins: () => Promise<unknown[]> }).getAllPins().catch(() => [])) ?? [];
    }
    if (compPads.length === 0) {
      const inlinePads = safeReadState(c, 'Pads');
      if (Array.isArray(inlinePads) && inlinePads.length > 0) {
        compPads = inlinePads;
        compSource = 'compPads';
      }
    }
    compPads.forEach((p, i) => pushRawPad(p, ref, layer, i, compSource, cid));
  }

  const unresolvedFreePads = pads.filter((p) => p.componentRef.startsWith('FREE_PAD_')).length;
  if (pads.length > 0) {
    notes.push(
      `padRefResolution: state=${resolvedByParentState}, prefix=${resolvedByPrefix}, compApi=${resolvedByCompApi}, compPads=${resolvedByCompPads}, upgraded=${upgradedPadCount}, compFallbackSkipped=${compFallbackSkipped}, unresolved=${unresolvedFreePads}`,
    );
  }
  rawVsClean.pads = { raw: rawPadCount, kept: pads.length, skipped: skippedPadCount };

  // Silkscreen strings (GTO layer 3 / GBO layer 4)
  const silkTexts: PcbLiveSilkTextGeometry[] = [];
  let rawStringCount = 0;
  let skippedStringCount = 0;

  if (apiProbes.pcb_PrimitiveString) {
    const rawStrings = (await eda.pcb_PrimitiveString!.getAll!().catch(() => [])) ?? [];
    rawStringCount = rawStrings.length;
    for (const s of rawStrings) {
      const layer = normalizeSilkLayer(safeReadState(s, 'Layer') ?? safeReadState(s, 'Side'));
      if (!layer) {
        skippedStringCount++;
        continue;
      }
      const textRaw = safeReadState(s, 'Text') ?? safeReadState(s, 'Content');
      const text = typeof textRaw === 'string' ? textRaw.trim() : '';
      if (!text) {
        skippedStringCount++;
        continue;
      }
      const x = num(safeReadState(s, 'X'));
      const y = num(safeReadState(s, 'Y'));
      if (x === undefined || y === undefined) {
        skippedStringCount++;
        continue;
      }
      const id = extractPrimitiveId(s);
      const parentIdRaw =
        safeReadState(s, 'ComponentPrimitiveId') ?? safeReadState(s, 'ParentPrimitiveId');
      const parentId = typeof parentIdRaw === 'string' ? parentIdRaw : undefined;
      const compRefRaw =
        safeReadState(s, 'ComponentDesignator') ??
        (parentId ? compIdToRef.get(parentId) : undefined);
      const isDesignatorFlag =
        safeReadState(s, 'IsDesignator') === true ||
        String(safeReadState(s, 'Type') ?? '').toLowerCase() === 'designator' ||
        Boolean(compRefRaw);
      const kind: 'free_text' | 'designator' = isDesignatorFlag ? 'designator' : 'free_text';
      const componentRef =
        typeof compRefRaw === 'string' && compRefRaw.trim()
          ? compRefRaw.trim()
          : kind === 'designator'
            ? text
            : undefined;
      const rotRaw = num(safeReadState(s, 'Rotation'));
      const mirrorRaw = safeReadState(s, 'Mirror');
      const fontSizeRaw = num(safeReadState(s, 'FontSize') ?? safeReadState(s, 'Height'));
      const strokeRaw = num(safeReadState(s, 'LineWidth') ?? safeReadState(s, 'StrokeWidth'));
      const boundsMil = extractBounds(s);

      silkTexts.push({
        ...(id ? { id } : {}),
        text,
        kind,
        ...(componentRef ? { componentRef } : {}),
        layer,
        xMil: x,
        yMil: y,
        rotationDeg: rotRaw ?? 0,
        mirror: typeof mirrorRaw === 'boolean' ? mirrorRaw : false,
        ...(fontSizeRaw !== undefined && fontSizeRaw > 0 ? { fontSizeMil: fontSizeRaw } : {}),
        ...(strokeRaw !== undefined && strokeRaw > 0 ? { strokeWidthMil: strokeRaw } : {}),
        ...(boundsMil ? { boundsMil } : {}),
      });
    }
    rawVsClean.silkTexts = { raw: rawStringCount, kept: silkTexts.length, skipped: skippedStringCount };
  } else {
    warnings.push('PCB_PrimitiveString.getAll unavailable');
  }

  // Lines -> copper tracks + BoardOutline segments
  const tracks: PcbLiveTrackGeometry[] = [];
  const outlineSegments: PcbOutlineSegment[] = [];
  const outlineSourceKinds: Record<string, number> = {};
  let outlineRawRectsExpanded = 0;
  const bumpOutlineKind = (k: string, count = 1) => {
    outlineSourceKinds[k] = (outlineSourceKinds[k] ?? 0) + count;
  };
  let rawLineCount = 0;
  let skippedLineCount = 0;

  if (apiProbes.pcb_PrimitiveLine) {
    const rawLines = (await eda.pcb_PrimitiveLine!.getAll!().catch(() => [])) ?? [];
    rawLineCount = rawLines.length;
    for (const ln of rawLines) {
      const layerInfo = normalizeLayerInfo(safeReadState(ln, 'Layer'));
      const x1 = num(safeReadState(ln, 'StartX') ?? safeReadState(ln, 'X1'));
      const y1 = num(safeReadState(ln, 'StartY') ?? safeReadState(ln, 'Y1'));
      const x2 = num(safeReadState(ln, 'EndX') ?? safeReadState(ln, 'X2'));
      const y2 = num(safeReadState(ln, 'EndY') ?? safeReadState(ln, 'Y2'));
      if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) {
        skippedLineCount++;
        continue;
      }
      const id = extractPrimitiveId(ln);
      if (layerInfo.isOutline) {
        outlineSegments.push({
          ...(id ? { id } : {}),
          kind: 'line',
          layer: 11,
          x1Mil: x1,
          y1Mil: y1,
          x2Mil: x2,
          y2Mil: y2,
        });
        bumpOutlineKind('line');
      } else if (layerInfo.isCopper) {
        const netRaw = safeReadState(ln, 'Net');
        const widthRaw = num(safeReadState(ln, 'LineWidth') ?? safeReadState(ln, 'Width')) ?? 0;
        tracks.push({
          ...(id ? { id } : {}),
          ...(typeof netRaw === 'string' && netRaw.trim() ? { net: netRaw.trim() } : {}),
          layer: layerInfo.id,
          layerName: layerInfo.name,
          x1Mil: x1,
          y1Mil: y1,
          x2Mil: x2,
          y2Mil: y2,
          widthMil: widthRaw,
        });
      } else {
        skippedLineCount++;
      }
    }
    rawVsClean.lines = {
      raw: rawLineCount,
      kept: tracks.length + outlineSegments.length,
      skipped: skippedLineCount,
    };
  } else {
    warnings.push('PCB_PrimitiveLine.getAll unavailable');
  }

  // Arcs -> copper arcs + BoardOutline arc segments
  const arcs: PcbLiveArcGeometry[] = [];
  let rawArcCount = 0;
  let keptArcCount = 0;
  let skippedArcCount = 0;

  if (apiProbes.pcb_PrimitiveArc) {
    const rawArcs = (await eda.pcb_PrimitiveArc!.getAll!().catch(() => [])) ?? [];
    rawArcCount = rawArcs.length;
    for (const a of rawArcs) {
      const layerInfo = normalizeLayerInfo(safeReadState(a, 'Layer'));
      const geom = extractArcGeometry(a);
      if (!geom) {
        skippedArcCount++;
        continue;
      }
      const id = extractPrimitiveId(a);
      if (layerInfo.isOutline) {
        outlineSegments.push({
          ...(id ? { id } : {}),
          kind: 'arc',
          layer: 11,
          x1Mil: geom.x1Mil,
          y1Mil: geom.y1Mil,
          x2Mil: geom.x2Mil,
          y2Mil: geom.y2Mil,
          ...(geom.cxMil !== undefined ? { cxMil: geom.cxMil } : {}),
          ...(geom.cyMil !== undefined ? { cyMil: geom.cyMil } : {}),
          ...(geom.radiusMil !== undefined ? { radiusMil: geom.radiusMil } : {}),
          ...(geom.arcAngleDeg !== undefined ? { arcAngleDeg: geom.arcAngleDeg } : {}),
        });
        bumpOutlineKind('arc');
        keptArcCount++;
      } else if (layerInfo.isCopper) {
        const netRaw = safeReadState(a, 'Net');
        const widthRaw = num(safeReadState(a, 'LineWidth') ?? safeReadState(a, 'Width')) ?? 0;
        arcs.push({
          ...(id ? { id } : {}),
          ...(typeof netRaw === 'string' && netRaw.trim() ? { net: netRaw.trim() } : {}),
          layer: layerInfo.id,
          layerName: layerInfo.name,
          x1Mil: geom.x1Mil,
          y1Mil: geom.y1Mil,
          x2Mil: geom.x2Mil,
          y2Mil: geom.y2Mil,
          ...(geom.cxMil !== undefined ? { cxMil: geom.cxMil } : {}),
          ...(geom.cyMil !== undefined ? { cyMil: geom.cyMil } : {}),
          ...(geom.radiusMil !== undefined ? { radiusMil: geom.radiusMil } : {}),
          ...(geom.arcAngleDeg !== undefined ? { arcAngleDeg: geom.arcAngleDeg } : {}),
          widthMil: widthRaw,
          rawShape: geom.rawShape,
        });
        keptArcCount++;
      } else {
        skippedArcCount++;
      }
    }
    rawVsClean.arcs = { raw: rawArcCount, kept: keptArcCount, skipped: skippedArcCount };
  } else {
    notes.push('PCB_PrimitiveArc.getAll unavailable on this runtime; arc geometry cannot be read live.');
  }

  // Polylines -> decompose into outline or copper line/arc segments
  let rawPolyCount = 0;
  let keptPolyCount = 0;
  let skippedPolyCount = 0;
  if (apiProbes.pcb_PrimitivePolyline) {
    const rawPolys = (await eda.pcb_PrimitivePolyline!.getAll!().catch(() => [])) ?? [];
    rawPolyCount = rawPolys.length;
    for (const pl of rawPolys) {
      const layerInfo = normalizeLayerInfo(safeReadState(pl, 'Layer'));
      if (!layerInfo.isOutline && !layerInfo.isCopper) {
        skippedPolyCount++;
        continue;
      }
      const rawSrc =
        safeReadState(pl, 'Polygon') ??
        safeReadState(pl, 'ComplexPolygon') ??
        safeReadState(pl, 'Source') ??
        safeReadState(pl, 'Points');
      const id = extractPrimitiveId(pl);
      const { segments: segs, rectExpanded } = parsePolylineSegments(rawSrc, layerInfo.id, id);
      if (segs.length === 0) {
        skippedPolyCount++;
        continue;
      }
      keptPolyCount++;
      if (layerInfo.isOutline) {
        outlineSegments.push(...segs);
        if (rectExpanded) {
          outlineRawRectsExpanded++;
          bumpOutlineKind('polyline_R');
        } else {
          bumpOutlineKind('polyline_path');
        }
      } else {
        const netRaw = safeReadState(pl, 'Net');
        const widthRaw = num(safeReadState(pl, 'LineWidth') ?? safeReadState(pl, 'Width')) ?? 0;
        for (const seg of segs) {
          if (seg.kind === 'arc') {
            arcs.push({
              ...(id ? { id } : {}),
              ...(typeof netRaw === 'string' && netRaw.trim() ? { net: netRaw.trim() } : {}),
              layer: layerInfo.id,
              layerName: layerInfo.name,
              x1Mil: seg.x1Mil,
              y1Mil: seg.y1Mil,
              x2Mil: seg.x2Mil,
              y2Mil: seg.y2Mil,
              ...(seg.arcAngleDeg !== undefined ? { arcAngleDeg: seg.arcAngleDeg } : {}),
              widthMil: widthRaw,
              rawShape: 'arc',
            });
          } else {
            tracks.push({
              ...(id ? { id } : {}),
              ...(typeof netRaw === 'string' && netRaw.trim() ? { net: netRaw.trim() } : {}),
              layer: layerInfo.id,
              layerName: layerInfo.name,
              x1Mil: seg.x1Mil,
              y1Mil: seg.y1Mil,
              x2Mil: seg.x2Mil,
              y2Mil: seg.y2Mil,
              widthMil: widthRaw,
            });
          }
        }
      }
    }
    rawVsClean.polylines = { raw: rawPolyCount, kept: keptPolyCount, skipped: skippedPolyCount };
  } else {
    notes.push('PCB_PrimitivePolyline.getAll unavailable on this runtime.');
  }

  // Vias
  const vias: PcbLiveViaGeometry[] = [];
  let rawViaCount = 0;
  let skippedViaCount = 0;
  if (apiProbes.pcb_PrimitiveVia) {
    const rawVias = (await eda.pcb_PrimitiveVia!.getAll!().catch(() => [])) ?? [];
    rawViaCount = rawVias.length;
    for (const v of rawVias) {
      const x = num(safeReadState(v, 'X'));
      const y = num(safeReadState(v, 'Y'));
      if (x === undefined || y === undefined) {
        skippedViaCount++;
        continue;
      }
      const hole = num(safeReadState(v, 'HoleDiameter') ?? safeReadState(v, 'DrillDiameter')) ?? 0;
      const outer = num(safeReadState(v, 'Diameter') ?? safeReadState(v, 'OuterDiameter')) ?? hole;
      const netRaw = safeReadState(v, 'Net');
      const id = extractPrimitiveId(v);
      vias.push({
        ...(id ? { id } : {}),
        ...(typeof netRaw === 'string' && netRaw.trim() ? { net: netRaw.trim() } : {}),
        xMil: x,
        yMil: y,
        holeDiameterMil: hole,
        outerDiameterMil: outer,
      });
    }
    rawVsClean.vias = { raw: rawViaCount, kept: vias.length, skipped: skippedViaCount };
  } else {
    notes.push('PCB_PrimitiveVia.getAll unavailable on this runtime.');
  }

  // Pours (explicitly distinguish source outline vs actual post-pour copper islands!)
  const pours: PcbLivePourGeometry[] = [];
  let hasPourIslands = false;
  if (apiProbes.pcb_PrimitivePour) {
    const rawPours = (await eda.pcb_PrimitivePour!.getAll!().catch(() => [])) ?? [];
    for (const p of rawPours) {
      const layerInfo = normalizeLayerInfo(safeReadState(p, 'Layer'));
      const netRaw = safeReadState(p, 'Net');
      const nameRaw = safeReadState(p, 'PourName') ?? safeReadState(p, 'Name');
      const id = extractPrimitiveId(p);
      const srcRaw =
        safeReadState(p, 'ComplexPolygon') ??
        safeReadState(p, 'Polygon') ??
        safeReadState(p, 'Source');
      const sourcePolygon = parsePointArray(srcRaw);

      // Probe known candidate getters for ACTUAL poured copper islands (never substitute sourcePolygon)
      const islandRaw =
        safeReadState(p, 'FillData') ??
        safeReadState(p, 'Islands') ??
        safeReadState(p, 'PouredPolygons') ??
        safeReadState(p, 'GeneratedPolygon') ??
        safeReadState(p, 'ResultPolygon') ??
        safeReadState(p, 'CopperPolygons');
      const islandPolygons = parsePolygonList(islandRaw);
      const islandSource: 'live_api' | 'unavailable' =
        islandPolygons.length > 0 ? 'live_api' : 'unavailable';
      if (islandSource === 'live_api') hasPourIslands = true;

      pours.push({
        ...(id ? { id } : {}),
        ...(typeof netRaw === 'string' && netRaw.trim() ? { net: netRaw.trim() } : {}),
        layer: layerInfo.id,
        layerName: layerInfo.name,
        ...(typeof nameRaw === 'string' && nameRaw.trim() ? { name: nameRaw.trim() } : {}),
        ...(sourcePolygon.length >= 3 ? { sourcePolygon } : {}),
        ...(islandPolygons.length > 0 ? { islandPolygons } : {}),
        islandSource,
      });
    }
    rawVsClean.pours = { raw: rawPours.length, kept: pours.length, skipped: 0 };
    if (pours.length > 0 && !hasPourIslands) {
      notes.push(
        `pour_island_unavailable: ${pours.length} pour(s) exposed source outlines only; post-pour copper islands unavailable on this EasyEDA runtime.`,
      );
    }
  } else {
    notes.push('PCB_PrimitivePour.getAll unavailable on this runtime.');
  }

  // Fills
  const fills: PcbLiveFillGeometry[] = [];
  let rawFillCount = 0;
  let skippedFillCount = 0;
  if (apiProbes.pcb_PrimitiveFill) {
    const rawFills = (await eda.pcb_PrimitiveFill!.getAll!().catch(() => [])) ?? [];
    rawFillCount = rawFills.length;
    for (const f of rawFills) {
      const layerInfo = normalizeLayerInfo(safeReadState(f, 'Layer'));
      const polyRaw =
        safeReadState(f, 'ComplexPolygon') ??
        safeReadState(f, 'Polygon') ??
        safeReadState(f, 'Source') ??
        safeReadState(f, 'Points');
      const polygon = parsePointArray(polyRaw);
      if (polygon.length < 3) {
        skippedFillCount++;
        continue;
      }
      const id = extractPrimitiveId(f);
      const netRaw = safeReadState(f, 'Net');
      const keepout = isKeepoutLike(
        safeReadState(f, 'Name') ?? safeReadState(f, 'RegionName'),
        safeReadState(f, 'RuleType'),
      );
      fills.push({
        ...(id ? { id } : {}),
        ...(typeof netRaw === 'string' && netRaw.trim() ? { net: netRaw.trim() } : {}),
        layer: layerInfo.id,
        layerName: layerInfo.name,
        polygon,
        ...(keepout ? { isKeepout: true } : {}),
      });
    }
    rawVsClean.fills = { raw: rawFillCount, kept: fills.length, skipped: skippedFillCount };
  } else {
    notes.push('PCB_PrimitiveFill.getAll unavailable on this runtime.');
  }

  // Regions (keepout / antenna / prohibit regions; excludes teardrop regions from keepout flag)
  const regions: PcbLiveRegionGeometry[] = [];
  let rawRegionCount = 0;
  let skippedRegionCount = 0;
  if (apiProbes.pcb_PrimitiveRegion) {
    const rawRegions = (await eda.pcb_PrimitiveRegion!.getAll!().catch(() => [])) ?? [];
    rawRegionCount = rawRegions.length;
    for (const r of rawRegions) {
      const layerInfo = normalizeLayerInfo(safeReadState(r, 'Layer'));
      const polyRaw =
        safeReadState(r, 'ComplexPolygon') ??
        safeReadState(r, 'Polygon') ??
        safeReadState(r, 'Source') ??
        safeReadState(r, 'Points');
      const polygon = parsePointArray(polyRaw);
      if (polygon.length < 3) {
        skippedRegionCount++;
        continue;
      }
      const id = extractPrimitiveId(r);
      const netRaw = safeReadState(r, 'Net');
      const regionName = safeReadState(r, 'RegionName') ?? safeReadState(r, 'Name');
      const ruleType = safeReadState(r, 'RuleType');
      regions.push({
        ...(id ? { id } : {}),
        ...(typeof netRaw === 'string' && netRaw.trim() ? { net: netRaw.trim() } : {}),
        layer: layerInfo.id,
        layerName: layerInfo.name,
        ...(typeof regionName === 'string' && regionName.trim() ? { regionName: regionName.trim() } : {}),
        ...(ruleType !== undefined ? { ruleType } : {}),
        isKeepout: isKeepoutLike(regionName, ruleType),
        polygon,
      });
    }
    rawVsClean.regions = { raw: rawRegionCount, kept: regions.length, skipped: skippedRegionCount };
  } else {
    notes.push('PCB_PrimitiveRegion.getAll unavailable on this runtime.');
  }

  // Arc-aware BoardOutline bounding box
  let outlineBoundsMil: PcbBBox2D | undefined;
  if (outlineSegments.length > 0) {
    let bbox: PcbBBox2D = {
      minX: Infinity,
      minY: Infinity,
      maxX: -Infinity,
      maxY: -Infinity,
    };
    for (const seg of outlineSegments) {
      bbox = expandArcBBox(bbox, seg);
    }
    if (Number.isFinite(bbox.minX)) outlineBoundsMil = bbox;
  }

  // Pad bounding box for raw frame diagnostics
  let padBBoxMil: PcbBBox2D | undefined;
  if (pads.length > 0) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of pads) {
      if (p.xMil < minX) minX = p.xMil;
      if (p.yMil < minY) minY = p.yMil;
      if (p.xMil > maxX) maxX = p.xMil;
      if (p.yMil > maxY) maxY = p.yMil;
    }
    padBBoxMil = { minX, minY, maxX, maxY };
  }

  if (outlineRawRectsExpanded > 0) {
    notes.push(
      `Expanded ${outlineRawRectsExpanded} outline 'R' rectangle primitive(s) using EasyEDA Pro Y-UP top-left convention [y - h, y].`,
    );
  }
  if (
    outlineBoundsMil &&
    padBBoxMil &&
    (outlineBoundsMil.maxX < padBBoxMil.minX ||
      padBBoxMil.maxX < outlineBoundsMil.minX ||
      outlineBoundsMil.maxY < padBBoxMil.minY ||
      padBBoxMil.maxY < outlineBoundsMil.minY)
  ) {
    notes.push(
      `coordinate_frame_mismatch: outline bbox [${outlineBoundsMil.minX.toFixed(1)}..${outlineBoundsMil.maxX.toFixed(1)}, ${outlineBoundsMil.minY.toFixed(1)}..${outlineBoundsMil.maxY.toFixed(1)}] mil does not intersect pad bbox [${padBBoxMil.minX.toFixed(1)}..${padBBoxMil.maxX.toFixed(1)}, ${padBBoxMil.minY.toFixed(1)}..${padBBoxMil.maxY.toFixed(1)}] mil.`,
    );
  }

  const freeSilkTexts = silkTexts.filter((s) => s.kind === 'free_text').length;
  const designatorSilkTexts = silkTexts.length - freeSilkTexts;

  const capabilities: PcbLiveGeometryCapabilities = {
    hasPads: apiProbes.pcb_PrimitivePad,
    hasSilkTexts: apiProbes.pcb_PrimitiveString,
    hasTracks: apiProbes.pcb_PrimitiveLine,
    hasArcs: apiProbes.pcb_PrimitiveArc,
    hasVias: apiProbes.pcb_PrimitiveVia,
    hasFills: apiProbes.pcb_PrimitiveFill,
    hasPours: apiProbes.pcb_PrimitivePour,
    hasPourIslands: hasPourIslands,
    hasRegions: apiProbes.pcb_PrimitiveRegion,
    hasPolylines: apiProbes.pcb_PrimitivePolyline,
    hasOutlineSegments: outlineSegments.length > 0,
  };

  return {
    ...(status.documentUuid ? { pcbUuid: status.documentUuid } : {}),
    ...(projectUuid ? { projectUuid } : {}),
    ...(projectName ? { projectName } : {}),
    units: 'mil',
    pads,
    silkTexts,
    tracks,
    arcs,
    vias,
    pours,
    fills,
    regions,
    outlineSegments,
    ...(outlineBoundsMil ? { outlineBoundsMil } : {}),
    capabilities,
    rawDiagnostics: {
      rawVsClean,
      apiProbes,
      notes,
      frameDiagnostics: {
        coordinateFrame: 'y_up_mil',
        ...(padBBoxMil ? { padBBoxMil } : {}),
        ...(outlineBoundsMil ? { outlineBBoxMil: outlineBoundsMil } : {}),
        outlineRawRectsExpanded,
        outlineSourceKinds,
      },
    },
    counts: {
      components: rawComps.length,
      pads: pads.length,
      silkTexts: silkTexts.length,
      freeSilkTexts,
      designatorSilkTexts,
      tracks: tracks.length,
      arcs: arcs.length,
      vias: vias.length,
      pours: pours.length,
      fills: fills.length,
      regions: regions.length,
      outlineSegments: outlineSegments.length,
    },
    warnings,
  };
}
