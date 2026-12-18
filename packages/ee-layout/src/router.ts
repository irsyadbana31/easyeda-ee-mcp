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

export interface RouteOptions {
  yAxis?: 'down' | 'up';
}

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

  return !(maxX < rx1 || minX > rx2 || maxY < ry1 || minY > ry2);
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

function emitNetLabelWithStub(
  wires: WireSegment[],
  netLabels: NetLabel[],
  pin: PlacedPin,
  net: NetDef,
  grid: number,
  yAxis: 'down' | 'up' = 'down',
): void {
  const upSign = yAxis === 'up' ? 1 : -1;
  const downSign = -upSign;
  const stubLen = 5 * grid; // 50 units
  const { x, y } = pin.tipPoint;

  if (pin.side === 'left') {
    const endX = snapToGrid(x - stubLen, grid);
    addNonZeroSegment(wires, x, y, endX, y, net.name, net.kind);
    netLabels.push({
      x,
      y,
      net: net.name,
      direction: 'left',
      kind: net.kind,
    });
  } else if (pin.side === 'right') {
    const endX = snapToGrid(x + stubLen, grid);
    addNonZeroSegment(wires, x, y, endX, y, net.name, net.kind);
    netLabels.push({
      x,
      y,
      net: net.name,
      direction: 'right',
      kind: net.kind,
    });
  } else {
    // top or bottom signal pin on vertical passive: step out 10 vertically then 50 right
    const stepY =
      pin.side === 'top'
        ? snapToGrid(y + upSign * grid, grid)
        : snapToGrid(y + downSign * grid, grid);
    const endX = snapToGrid(x + stubLen, grid);
    addNonZeroSegment(wires, x, y, x, stepY, net.name, net.kind);
    addNonZeroSegment(wires, x, stepY, endX, stepY, net.name, net.kind);
    netLabels.push({
      x,
      y: stepY,
      net: net.name,
      direction: 'right',
      kind: net.kind,
    });
  }
}

export function routeNets(
  bp: SchematicBlueprint,
  components: PlacedComponent[],
  options: RouteOptions = {},
): RoutingOutput {
  const grid = bp.gridUnit ?? GRID_UNIT;
  const yAxis = options.yAxis ?? 'down';
  const upSign = yAxis === 'up' ? 1 : -1;
  const downSign = -upSign;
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
      const placedForNet: PowerSymbol[] = [];
      for (const { pin } of resolved) {
        const { x, y } = pin.tipPoint;
        let targetX = x;
        let targetY = y;
        if (pin.side === 'left' || pin.side === 'right') {
          targetX =
            pin.side === 'left'
              ? snapToGrid(x - 2 * grid, grid)
              : snapToGrid(x + 2 * grid, grid);
          targetY = snapToGrid(y + upSign * 2 * grid, grid);
        } else if (pin.side === 'bottom') {
          targetX = snapToGrid(x + 2 * grid, grid);
          targetY = snapToGrid(y + upSign * 2 * grid, grid);
        }

        const nearby = placedForNet.find(
          (ps) => Math.abs(ps.x - targetX) <= 2 * grid && Math.abs(ps.y - targetY) <= 4 * grid,
        );
        if (nearby) {
          addNonZeroSegment(wires, x, y, nearby.x, y, net.name, 'power');
          addNonZeroSegment(wires, nearby.x, y, nearby.x, nearby.y, net.name, 'power');
          continue;
        }

        if (targetX !== x || targetY !== y) {
          addNonZeroSegment(wires, x, y, targetX, y, net.name, 'power');
          addNonZeroSegment(wires, targetX, y, targetX, targetY, net.name, 'power');
        }
        const sym: PowerSymbol = {
          x: targetX,
          y: targetY,
          net: net.name,
          kind: 'vcc',
          orientation: 'up',
        };
        powerSymbols.push(sym);
        placedForNet.push(sym);
      }
      continue;
    }

    if (net.kind === 'gnd') {
      const placedForNet: PowerSymbol[] = [];
      for (const { pin } of resolved) {
        const { x, y } = pin.tipPoint;
        let targetX = x;
        let targetY = y;
        if (pin.side === 'left' || pin.side === 'right') {
          targetX =
            pin.side === 'left'
              ? snapToGrid(x - 4 * grid, grid)
              : snapToGrid(x + 4 * grid, grid);
          targetY = snapToGrid(y + downSign * 2 * grid, grid);
        } else if (pin.side === 'top') {
          targetX = snapToGrid(x + 2 * grid, grid);
          targetY = snapToGrid(y + downSign * 2 * grid, grid);
        }

        const nearby = placedForNet.find(
          (ps) => Math.abs(ps.x - targetX) <= 2 * grid && Math.abs(ps.y - targetY) <= 4 * grid,
        );
        if (nearby) {
          addNonZeroSegment(wires, x, y, nearby.x, y, net.name, 'gnd');
          addNonZeroSegment(wires, nearby.x, y, nearby.x, nearby.y, net.name, 'gnd');
          continue;
        }

        if (targetX !== x || targetY !== y) {
          addNonZeroSegment(wires, x, y, targetX, y, net.name, 'gnd');
          addNonZeroSegment(wires, targetX, y, targetX, targetY, net.name, 'gnd');
        }
        const sym: PowerSymbol = {
          x: targetX,
          y: targetY,
          net: net.name,
          kind: 'gnd',
          orientation: 'down',
        };
        powerSymbols.push(sym);
        placedForNet.push(sym);
      }
      continue;
    }

    // Signal or Bus net
    const blocksTouched = new Set(resolved.map((r) => r.comp.blockId));

    if (blocksTouched.size > 1 || resolved.length > 3 || resolved.length === 1) {
      for (const { pin } of resolved) {
        emitNetLabelWithStub(wires, netLabels, pin, net, grid, yAxis);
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

      const lSegs1 = [
        { x1: p1.x, y1: p1.y, x2: p1.x, y2: p2.y },
        { x1: p1.x, y1: p2.y, x2: p2.x, y2: p2.y },
      ];
      if (!pathHitsAnyBody(lSegs1, allBodies)) {
        candidateSegments.push(...lSegs1);
        continue;
      }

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
      for (const { pin } of resolved) {
        emitNetLabelWithStub(wires, netLabels, pin, net, grid, yAxis);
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
