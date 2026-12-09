import type {
  PlacedComponent,
  Rect,
  TextPlacement,
} from '@easyeda-ee-mcp/shared';

export function rectsOverlap(a: Rect, b: Rect, padding: number = 0): boolean {
  return !(
    a.x + a.width + padding <= b.x ||
    b.x + b.width + padding <= a.x ||
    a.y + a.height + padding <= b.y ||
    b.y + b.height + padding <= a.y
  );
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
  // SVG text baseline y -> top of bbox is y - 10
  return {
    text,
    x,
    y,
    anchor,
    bbox: { x: boxX, y: y - 10, width, height },
  };
}

function hasCollision(
  candidate: Rect,
  placedLabels: Rect[],
  bodies: Rect[],
): boolean {
  for (const b of bodies) {
    if (rectsOverlap(candidate, b, 2)) return true;
  }
  for (const l of placedLabels) {
    if (rectsOverlap(candidate, l, 2)) return true;
  }
  return false;
}

export function placeLabels(components: PlacedComponent[]): {
  labelCollisions: number;
} {
  const bodies = components.map((c) => c.body);
  const placedLabelRects: Rect[] = [];

  for (const comp of components) {
    const { body, orientation } = comp;
    let refCandidates: Array<{ x: number; y: number; anchor: 'start' | 'middle' | 'end' }>;
    let valCandidates: Array<{ x: number; y: number; anchor: 'start' | 'middle' | 'end' }>;

    if (comp.kind === 'ic' || comp.kind === 'connector' || comp.pins.length > 2) {
      const cx = body.x + body.width / 2;
      refCandidates = [
        { x: cx, y: body.y - 20, anchor: 'middle' },
        { x: body.x, y: body.y - 20, anchor: 'start' },
        { x: cx, y: body.y + body.height + 16, anchor: 'middle' },
      ];
      valCandidates = [
        { x: cx, y: body.y - 6, anchor: 'middle' },
        { x: body.x, y: body.y - 6, anchor: 'start' },
        { x: cx, y: body.y + body.height + 30, anchor: 'middle' },
      ];
    } else if (orientation === 'vertical') {
      const rx = body.x + body.width + 6;
      refCandidates = [
        { x: rx, y: body.y + 14, anchor: 'start' },
        { x: body.x - 6, y: body.y + 14, anchor: 'end' },
        { x: rx, y: body.y - 4, anchor: 'start' },
      ];
      valCandidates = [
        { x: rx, y: body.y + 28, anchor: 'start' },
        { x: body.x - 6, y: body.y + 28, anchor: 'end' },
        { x: rx, y: body.y + body.height + 12, anchor: 'start' },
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

    const pick = (
      text: string,
      candidates: Array<{ x: number; y: number; anchor: 'start' | 'middle' | 'end' }>,
    ): TextPlacement => {
      for (const cand of candidates) {
        const tp = makeTextPlacement(text, cand.x, cand.y, cand.anchor);
        if (!hasCollision(tp.bbox, placedLabelRects, bodies)) {
          return tp;
        }
      }
      // Fallback: nudge downward by 14px increments until clear
      const base = candidates[0];
      for (let step = 1; step <= 8; step++) {
        const tp = makeTextPlacement(text, base.x, base.y + step * 14, base.anchor);
        if (!hasCollision(tp.bbox, placedLabelRects, bodies)) {
          return tp;
        }
      }
      return makeTextPlacement(text, base.x, base.y, base.anchor);
    };

    comp.refLabel = pick(comp.ref, refCandidates);
    placedLabelRects.push(comp.refLabel.bbox);

    comp.valueLabel = pick(comp.value, valCandidates);
    placedLabelRects.push(comp.valueLabel.bbox);
  }

  // Count any remaining collisions
  let labelCollisions = 0;
  for (let i = 0; i < placedLabelRects.length; i++) {
    for (const b of bodies) {
      if (rectsOverlap(placedLabelRects[i], b, 0)) labelCollisions++;
    }
    for (let j = i + 1; j < placedLabelRects.length; j++) {
      if (rectsOverlap(placedLabelRects[i], placedLabelRects[j], 0)) {
        labelCollisions++;
      }
    }
  }

  return { labelCollisions };
}
