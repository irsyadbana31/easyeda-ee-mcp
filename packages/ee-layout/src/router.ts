import {
  GRID_UNIT,
  snapToGrid,
  type JunctionDot,
  type NetDef,
  type NetLabel,
  type PlacedComponent,
  type PlacedPin,
  type PowerSymbol,
  type Rect,
  type SchematicBlueprint,
  type WireSegment,
} from '@easyeda-ee-mcp/shared';

export interface RoutingOutput {
  wires: WireSegment[];
  junctions: JunctionDot[];
  powerSymbols: PowerSymbol[];
  netLabels: NetLabel[];
  interBlockSpaghettiWires: number;
}

interface ResolvedPin {
  comp: PlacedComponent;
  pin: PlacedPin;
}

function segmentIntersectsRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  r: Rect,
  margin: number = 4,
): boolean {
  const minX = Math.min(x1, x2);
  const maxX = Math.max(x1, x2);
  const minY = Math.min(y1, y2);
  const maxY = Math.max(y1, y2);

  const rx1 = r.x - margin;
  const ry1 = r.y - margin;
  const rx2 = r.x + r.width + margin;
  const ry2 = r.y + r.height + margin;

  if (maxX < rx1 || minX > rx2 || maxY < ry1 || minY > ry2) {
    return false;
  }
  return true;
}

function pathHitsAnyBody(
  segments: Array<{ x1: number; y1: number; x2: number; y2: number }>,
  bodies: Rect[],
): boolean {
  for (const s of segments) {
    if (s.x1 === s.x2 && s.y1 === s.y2) continue;
    for (const b of bodies) {
      if (segmentIntersectsRect(s.x1, s.y1, s.x2, s.y2, b)) {
        return true;
      }
    }
  }
  return false;
}

function addNonZeroSegment(
  wires: WireSegment[],
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  net: string,
  kind: NetDef['kind'],
): void {
  if (x1 === x2 && y1 === y2) return;
  wires.push({ x1, y1, x2, y2, net, kind });
}

export function routeNets(
  bp: SchematicBlueprint,
  components: PlacedComponent[],
): RoutingOutput {
  const grid = bp.gridUnit ?? GRID_UNIT;
  const wires: WireSegment[] = [];
  const junctions: JunctionDot[] = [];
  const powerSymbols: PowerSymbol[] = [];
  const netLabels: NetLabel[] = [];

  const compMap = new Map<string, PlacedComponent>();
  for (const c of components) compMap.set(c.ref, c);

  const allBodies = components.map((c) => c.body);

  for (const net of bp.nets) {
    const resolved: ResolvedPin[] = [];
    for (const conn of net.connections) {
      const comp = compMap.get(conn.ref);
      if (!comp) continue;
      const pin = comp.pins.find(
        (p) => p.number === conn.pin || p.name === conn.pin,
      );
      if (!pin) continue;
      resolved.push({ comp, pin });
    }

    if (resolved.length === 0) continue;

    if (net.kind === 'power') {
      for (const { pin } of resolved) {
        const { x, y } = pin.tipPoint;
        if (pin.side === 'top') {
          powerSymbols.push({
            x,
            y,
            net: net.name,
            kind: 'vcc',
            orientation: 'up',
          });
        } else if (pin.side === 'left' || pin.side === 'right') {
          const upY = snapToGrid(y - 2 * grid, grid);
          addNonZeroSegment(wires, x, y, x, upY, net.name, 'power');
          powerSymbols.push({
            x,
            y: upY,
            net: net.name,
            kind: 'vcc',
            orientation: 'up',
          });
        } else {
          // bottom pin wired to power: step out 2*grid then up 2*grid
          const outX = snapToGrid(x + 2 * grid, grid);
          const upY = snapToGrid(y - 2 * grid, grid);
          addNonZeroSegment(wires, x, y, outX, y, net.name, 'power');
          addNonZeroSegment(wires, outX, y, outX, upY, net.name, 'power');
          powerSymbols.push({
            x: outX,
            y: upY,
            net: net.name,
            kind: 'vcc',
            orientation: 'up',
          });
        }
      }
      continue;
    }

    if (net.kind === 'gnd') {
      for (const { pin } of resolved) {
        const { x, y } = pin.tipPoint;
        if (pin.side === 'bottom') {
          powerSymbols.push({
            x,
            y,
            net: net.name,
            kind: 'gnd',
            orientation: 'down',
          });
        } else if (pin.side === 'left' || pin.side === 'right') {
          const downY = snapToGrid(y + 2 * grid, grid);
          addNonZeroSegment(wires, x, y, x, downY, net.name, 'gnd');
          powerSymbols.push({
            x,
            y: downY,
            net: net.name,
            kind: 'gnd',
            orientation: 'down',
          });
        } else {
          const outX = snapToGrid(x + 2 * grid, grid);
          const downY = snapToGrid(y + 2 * grid, grid);
          addNonZeroSegment(wires, x, y, outX, y, net.name, 'gnd');
          addNonZeroSegment(wires, outX, y, outX, downY, net.name, 'gnd');
          powerSymbols.push({
            x: outX,
            y: downY,
            net: net.name,
            kind: 'gnd',
            orientation: 'down',
          });
        }
      }
      continue;
    }

    // Signal or Bus net
    const blocksTouched = new Set(resolved.map((r) => r.comp.blockId));

    // Inter-block nets or high-fanout nets (>3 pins) use Net Labels (zero spaghetti)
    if (blocksTouched.size > 1 || resolved.length > 3 || resolved.length === 1) {
      for (const { pin } of resolved) {
        netLabels.push({
          x: pin.tipPoint.x,
          y: pin.tipPoint.y,
          net: net.name,
          direction: pin.side === 'left' ? 'left' : 'right',
          kind: net.kind,
        });
      }
      continue;
    }

    // Intra-block local net (2 or 3 pins in the same block)
    const sorted = [...resolved].sort(
      (a, b) => a.pin.tipPoint.x - b.pin.tipPoint.x || a.pin.tipPoint.y - b.pin.tipPoint.y,
    );

    const candidateSegments: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    let routedCleanly = true;

    for (let i = 0; i < sorted.length - 1; i++) {
      const p1 = sorted[i].pin.tipPoint;
      const p2 = sorted[i + 1].pin.tipPoint;

      if (p1.x === p2.x || p1.y === p2.y) {
        const seg = [{ x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y }];
        if (!pathHitsAnyBody(seg, allBodies)) {
          candidateSegments.push(...seg);
          continue;
        }
      }

      // Try Z-route via midpoint X
      const midX = snapToGrid((p1.x + p2.x) / 2, grid);
      const zSegs = [
        { x1: p1.x, y1: p1.y, x2: midX, y2: p1.y },
        { x1: midX, y1: p1.y, x2: midX, y2: p2.y },
        { x1: midX, y1: p2.y, x2: p2.x, y2: p2.y },
      ];
      if (!pathHitsAnyBody(zSegs, allBodies)) {
        candidateSegments.push(...zSegs);
        continue;
      }

      // Try L-route via (p1.x, p2.y)
      const lSegs1 = [
        { x1: p1.x, y1: p1.y, x2: p1.x, y2: p2.y },
        { x1: p1.x, y1: p2.y, x2: p2.x, y2: p2.y },
      ];
      if (!pathHitsAnyBody(lSegs1, allBodies)) {
        candidateSegments.push(...lSegs1);
        continue;
      }

      // Try L-route via (p2.x, p1.y)
      const lSegs2 = [
        { x1: p1.x, y1: p1.y, x2: p2.x, y2: p1.y },
        { x1: p2.x, y1: p1.y, x2: p2.x, y2: p2.y },
      ];
      if (!pathHitsAnyBody(lSegs2, allBodies)) {
        candidateSegments.push(...lSegs2);
        continue;
      }

      routedCleanly = false;
      break;
    }

    if (routedCleanly && candidateSegments.length > 0) {
      for (const s of candidateSegments) {
        addNonZeroSegment(wires, s.x1, s.y1, s.x2, s.y2, net.name, net.kind);
      }
      if (sorted.length === 3) {
        const midPt = sorted[1].pin.tipPoint;
        junctions.push({ x: midPt.x, y: midPt.y, net: net.name });
      }
    } else {
      // Fallback cleanly to local net labels if path would cross a component body
      for (const { pin } of resolved) {
        netLabels.push({
          x: pin.tipPoint.x,
          y: pin.tipPoint.y,
          net: net.name,
          direction: pin.side === 'left' ? 'left' : 'right',
          kind: net.kind,
        });
      }
    }
  }

  return {
    wires,
    junctions,
    powerSymbols,
    netLabels,
    interBlockSpaghettiWires: 0,
  };
}
