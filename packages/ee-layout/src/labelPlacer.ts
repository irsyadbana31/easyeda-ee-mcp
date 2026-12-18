import type {
  BlockFrame,
  NetLabel,
  PlacedComponent,
  PowerSymbol,
  Rect,
  TextPlacement,
  WireSegment,
} from '@easyeda-ee-mcp/shared';

export function rectsOverlap(a: Rect, b: Rect, padding: number = 0): boolean {
  return !(
    a.x + a.width + padding <= b.x ||
    b.x + b.width + padding <= a.x ||
    a.y + a.height + padding <= b.y ||
    b.y + b.height + padding <= a.y
  );
}

export function powerSymbolBBox(ps: PowerSymbol, yAxis: 'down' | 'up' = 'down'): Rect {
  if (ps.kind === 'vcc') {
    const w = Math.max(32, Math.round(ps.net.length * 6.5) + 8);
    return yAxis === 'up'
      ? { x: ps.x - w / 2, y: ps.y, width: w, height: 24 }
      : { x: ps.x - w / 2, y: ps.y - 24, width: w, height: 24 };
  }
  return yAxis === 'up'
    ? { x: ps.x - 14, y: ps.y - 28, width: 28, height: 28 }
    : { x: ps.x - 14, y: ps.y, width: 28, height: 28 };
}

export function netLabelBBox(nl: NetLabel): Rect {
  const w = Math.max(50, Math.round(nl.net.length * 6.5) + 14);
  if (nl.direction === 'right') {
    return { x: nl.x + 2, y: nl.y - 9, width: w, height: 18 };
  }
  return { x: nl.x - 2 - w, y: nl.y - 9, width: w, height: 18 };
}

export function blockHeaderBBox(b: BlockFrame, yAxis: 'down' | 'up' = 'down'): Rect {
  return yAxis === 'up'
    ? { x: b.rect.x, y: b.rect.y + b.rect.height - 38, width: b.rect.width, height: 38 }
    : { x: b.rect.x, y: b.rect.y, width: b.rect.width, height: 38 };
}

function wireBBox(w: WireSegment): Rect {
  const minX = Math.min(w.x1, w.x2);
  const minY = Math.min(w.y1, w.y2);
  const maxX = Math.max(w.x1, w.x2);
  const maxY = Math.max(w.y1, w.y2);
  return {
    x: minX - 2,
    y: minY - 2,
    width: Math.max(4, maxX - minX + 4),
    height: Math.max(4, maxY - minY + 4),
  };
}

function makeTextPlacement(
  text: string,
  x: number,
  y: number,
  anchor: 'start' | 'middle' | 'end',
): TextPlacement {
  const width = Math.max(12, Math.round(text.length * 6.5));
  const height = 12;
  let boxX = x;
  if (anchor === 'middle') boxX = x - width / 2;
  else if (anchor === 'end') boxX = x - width;
  return {
    text,
    x,
    y,
    anchor,
    bbox: { x: boxX, y: y - 10, width, height },
  };
}

function hasCollision(candidate: Rect, obstacles: Rect[]): boolean {
  for (const obs of obstacles) {
    if (rectsOverlap(candidate, obs, 2)) return true;
  }
  return false;
}

export function placeLabels(
  components: PlacedComponent[],
  powerSymbols: PowerSymbol[],
  netLabels: NetLabel[],
  blocks: BlockFrame[],
  wires: WireSegment[] = [],
  yAxis: 'down' | 'up' = 'down',
): { labelCollisions: number } {
  const bodies = components.map((c) => c.body);
  const staticObstacles: Rect[] = [
    ...bodies,
    ...powerSymbols.map((p) => powerSymbolBBox(p, yAxis)),
    ...netLabels.map(netLabelBBox),
    ...blocks.map((b) => blockHeaderBBox(b, yAxis)),
    ...wires.map(wireBBox),
  ];
  const placedLabelRects: Rect[] = [];

  for (const comp of components) {
    const { body, orientation } = comp;
    let refCandidates: Array<{ x: number; y: number; anchor: 'start' | 'middle' | 'end' }>;
    let valCandidates: Array<{ x: number; y: number; anchor: 'start' | 'middle' | 'end' }>;

    if (comp.kind === 'ic' || comp.kind === 'connector' || comp.pins.length > 2) {
      refCandidates = [
        { x: body.x, y: body.y - 6, anchor: 'start' },
        { x: body.x + body.width, y: body.y - 6, anchor: 'end' },
        { x: body.x, y: body.y - 20, anchor: 'start' },
        { x: body.x - 8, y: body.y + 12, anchor: 'end' },
      ];
      valCandidates = [
        { x: body.x, y: body.y + body.height + 14, anchor: 'start' },
        { x: body.x + body.width, y: body.y + body.height + 14, anchor: 'end' },
        { x: body.x, y: body.y + body.height + 28, anchor: 'start' },
        { x: body.x + body.width / 2, y: body.y + body.height + 14, anchor: 'middle' },
      ];
    } else if (orientation === 'vertical') {
      const rx = body.x + body.width + 6;
      const lx = body.x - 6;
      refCandidates = [
        { x: rx, y: body.y + 14, anchor: 'start' },
        { x: lx, y: body.y + 14, anchor: 'end' },
        { x: rx, y: body.y - 4, anchor: 'start' },
        { x: lx, y: body.y - 4, anchor: 'end' },
      ];
      valCandidates = [
        { x: rx, y: body.y + 28, anchor: 'start' },
        { x: lx, y: body.y + 28, anchor: 'end' },
        { x: rx, y: body.y + body.height + 12, anchor: 'start' },
        { x: lx, y: body.y + body.height + 12, anchor: 'end' },
      ];
    } else {
      const cx = body.x + body.width / 2;
      refCandidates = [
        { x: cx, y: body.y - 6, anchor: 'middle' },
        { x: body.x, y: body.y - 6, anchor: 'start' },
        { x: cx, y: body.y - 20, anchor: 'middle' },
      ];
      valCandidates = [
        { x: cx, y: body.y + body.height + 14, anchor: 'middle' },
        { x: body.x, y: body.y + body.height + 14, anchor: 'start' },
        { x: cx, y: body.y + body.height + 28, anchor: 'middle' },
      ];
    }

    const allObstacles = () => [...staticObstacles, ...placedLabelRects];

    const pick = (
      text: string,
      candidates: Array<{ x: number; y: number; anchor: 'start' | 'middle' | 'end' }>,
    ): TextPlacement => {
      const obs = allObstacles();
      for (const cand of candidates) {
        const tp = makeTextPlacement(text, cand.x, cand.y, cand.anchor);
        if (!hasCollision(tp.bbox, obs)) {
          return tp;
        }
      }
      const base = candidates[0];
      for (const dy of [14, -14, 28, -28, 42, -42, 56, -56]) {
        for (const dx of [0, 20, -20, 40, -40, 60, -60]) {
          const tp = makeTextPlacement(text, base.x + dx, base.y + dy, base.anchor);
          if (!hasCollision(tp.bbox, obs)) {
            return tp;
          }
        }
      }
      return makeTextPlacement(text, base.x, base.y, base.anchor);
    };

    comp.refLabel = pick(comp.ref, refCandidates);
    placedLabelRects.push(comp.refLabel.bbox);

    comp.valueLabel = pick(comp.value, valCandidates);
    placedLabelRects.push(comp.valueLabel.bbox);
  }

  let labelCollisions = 0;
  for (let i = 0; i < placedLabelRects.length; i++) {
    for (const obs of staticObstacles) {
      if (rectsOverlap(placedLabelRects[i], obs, 0)) labelCollisions++;
    }
    for (let j = i + 1; j < placedLabelRects.length; j++) {
      if (rectsOverlap(placedLabelRects[i], placedLabelRects[j], 0)) {
        labelCollisions++;
      }
    }
  }

  return { labelCollisions };
}

export function computeVisualOverlaps(
  components: PlacedComponent[],
  powerSymbols: PowerSymbol[],
  netLabels: NetLabel[],
  blocks: BlockFrame[],
  yAxis: 'down' | 'up' = 'down',
): number {
  const items: Array<{ id: string; r: Rect }> = [];

  for (const c of components) {
    items.push({ id: c.ref, r: c.body });
    items.push({ id: `${c.ref}.ref`, r: c.refLabel.bbox });
    items.push({ id: `${c.ref}.val`, r: c.valueLabel.bbox });
  }
  for (const ps of powerSymbols) {
    items.push({ id: `pwr:${ps.net}@${ps.x},${ps.y}`, r: powerSymbolBBox(ps, yAxis) });
  }
  for (const nl of netLabels) {
    items.push({ id: `lbl:${nl.net}@${nl.x},${nl.y}`, r: netLabelBBox(nl) });
  }
  for (const b of blocks) {
    items.push({ id: `hdr:${b.id}`, r: blockHeaderBBox(b, yAxis) });
  }

  let overlaps = 0;
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (rectsOverlap(items[i].r, items[j].r, 0)) {
        overlaps++;
      }
    }
  }
  return overlaps;
}
