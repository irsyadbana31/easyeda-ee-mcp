import {
  GRID_UNIT,
  snapToGrid,
  type BlockFrame,
  type JunctionDot,
  type NetDef,
  type NetLabel,
  type NoConnectFlag,
  type PlacedComponent,
  type PlacedPin,
  type PowerSymbol,
  type Rect,
  type SchematicBlueprint,
  type WireSegment,
} from '@easyeda-ee-mcp/shared';

export interface RouteOptions {
  yAxis?: 'down' | 'up';
  blocks?: BlockFrame[];
  titleBlock?: Rect;
}

export interface RoutingOutput {
  wires: WireSegment[];
  junctions: JunctionDot[];
  powerSymbols: PowerSymbol[];
  netLabels: NetLabel[];
  noConnects: NoConnectFlag[];
  interBlockSpaghettiWires: number;
  directWireNetRatio: number;
  isolatedPassiveIslands: number;
  wireCrossings: number;
  fourWayJunctions: number;
  wireBodyCollisions: number;
}

interface ResolvedPin {
  comp: PlacedComponent;
  pin: PlacedPin;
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

function pointInRect(x: number, y: number, r: Rect, pad: number): boolean {
  return (
    x > r.x - pad &&
    x < r.x + r.width + pad &&
    y > r.y - pad &&
    y < r.y + r.height + pad
  );
}

function segmentIntersectsRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  r: Rect,
  margin: number = 2,
): boolean {
  const minX = Math.min(x1, x2);
  const maxX = Math.max(x1, x2);
  const minY = Math.min(y1, y2);
  const maxY = Math.max(y1, y2);
  return !(
    maxX <= r.x - margin ||
    minX >= r.x + r.width + margin ||
    maxY <= r.y - margin ||
    minY >= r.y + r.height + margin
  );
}

function emitNetLabelWithStub(
  wires: WireSegment[],
  netLabels: NetLabel[],
  pin: PlacedPin,
  net: NetDef,
  grid: number,
  yAxis: 'down' | 'up',
  preferSide: 'left' | 'right' = 'right',
  obstacles: Rect[] = [],
  occ?: GridOccupancy,
): void {
  const upSign = yAxis === 'up' ? 1 : -1;
  const downSign = -upSign;
  const stubLen = 4 * grid; // 40 units
  const { x, y } = pin.tipPoint;

  const makeBox = (lx: number, ly: number, dir: 'left' | 'right'): Rect => {
    const w = Math.max(50, Math.round(net.name.length * 6.5) + 14);
    return dir === 'right'
      ? { x: lx + 2, y: ly - 9, width: w, height: 18 }
      : { x: lx - 2 - w, y: ly - 9, width: w, height: 18 };
  };

  const wireEdgeFree = (x1: number, y1: number, x2: number, y2: number): boolean => {
    if (!occ) return true;
    const dx = Math.sign(x2 - x1) * grid;
    const dy = Math.sign(y2 - y1) * grid;
    const steps = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1)) / grid;
    let cx = x1;
    let cy = y1;
    for (let i = 0; i < steps; i++) {
      const nx = cx + dx;
      const ny = cy + dy;
      const owner = occ.edgeNet.get(edgeKey(cx, cy, nx, ny));
      if (owner && owner !== net.name) return false;
      cx = nx;
      cy = ny;
    }
    return true;
  };

  const labelFits = (lx: number, ly: number, dir: 'left' | 'right'): boolean => {
    const box = makeBox(lx, ly, dir);
    return !obstacles.some((obs) =>
      segmentIntersectsRect(box.x, box.y, box.x + box.width, box.y + box.height, obs, 2),
    );
  };

  const commitLabel = (lx: number, ly: number, dir: 'left' | 'right') => {
    netLabels.push({ x: lx, y: ly, net: net.name, direction: dir, kind: net.kind });
    obstacles.push(makeBox(lx, ly, dir));
  };

  const recordSeg = (x1: number, y1: number, x2: number, y2: number) => {
    if (x1 === x2 && y1 === y2) return;
    const seg: WireSegment = { x1, y1, x2, y2, net: net.name, kind: net.kind };
    wires.push(seg);
    if (occ) recordWireIntoOccupancy(occ, seg, grid);
  };

  if (pin.side === 'left' || pin.side === 'right') {
    const dir: 'left' | 'right' = pin.side === 'left' ? 'left' : 'right';
    const sign = dir === 'left' ? -1 : 1;
    const dyCandidates = [
      0,
      downSign * 2 * grid,
      upSign * 2 * grid,
      downSign * 4 * grid,
      upSign * 4 * grid,
      downSign * 6 * grid,
      upSign * 6 * grid,
      downSign * 10 * grid,
      upSign * 10 * grid,
    ];
    for (const dy of dyCandidates) {
      const sy = snapToGrid(y + dy, grid);
      for (const len of [4 * grid, 2 * grid, 6 * grid]) {
        const endX = snapToGrid(x + sign * len, grid);
        if (
          labelFits(endX, sy, dir) &&
          (sy === y || wireEdgeFree(x, y, x, sy)) &&
          wireEdgeFree(x, sy, endX, sy)
        ) {
          recordSeg(x, y, x, sy);
          recordSeg(x, sy, endX, sy);
          commitLabel(endX, sy, dir);
          return;
        }
      }
    }
    const endX = snapToGrid(x + sign * stubLen, grid);
    recordSeg(x, y, endX, y);
    commitLabel(endX, y, dir);
  } else {
    const stepY =
      pin.side === 'top'
        ? snapToGrid(y + upSign * grid, grid)
        : snapToGrid(y + downSign * grid, grid);
    const dir = preferSide;
    const endX = dir === 'left' ? snapToGrid(x - stubLen, grid) : snapToGrid(x + stubLen, grid);
    recordSeg(x, y, x, stepY);
    recordSeg(x, stepY, endX, stepY);
    commitLabel(endX, stepY, dir);
  }
}

type EdgeKey = string;
type PtKey = string;
const ptKey = (x: number, y: number): PtKey => `${x},${y}`;
const edgeKey = (x1: number, y1: number, x2: number, y2: number): EdgeKey =>
  x1 < x2 || (x1 === x2 && y1 <= y2)
    ? `${x1},${y1}|${x2},${y2}`
    : `${x2},${y2}|${x1},${y1}`;

interface GridOccupancy {
  edgeNet: Map<EdgeKey, string>;
  vertexNets: Map<PtKey, Set<string>>;
  vertexNetDegree: Map<PtKey, Map<string, number>>;
}

function recordWireIntoOccupancy(occ: GridOccupancy, w: WireSegment, grid: number): void {
  const dx = Math.sign(w.x2 - w.x1) * grid;
  const dy = Math.sign(w.y2 - w.y1) * grid;
  if (dx === 0 && dy === 0) return;
  if (w.x1 !== w.x2 && w.y1 !== w.y2) return;

  const steps = Math.max(Math.abs(w.x2 - w.x1), Math.abs(w.y2 - w.y1)) / grid;
  let cx = w.x1;
  let cy = w.y1;
  for (let i = 0; i < steps; i++) {
    const nx = cx + dx;
    const ny = cy + dy;
    const ek = edgeKey(cx, cy, nx, ny);
    occ.edgeNet.set(ek, w.net);
    for (const [vx, vy] of [
      [cx, cy],
      [nx, ny],
    ]) {
      const vk = ptKey(vx, vy);
      if (!occ.vertexNets.has(vk)) occ.vertexNets.set(vk, new Set());
      occ.vertexNets.get(vk)!.add(w.net);
      if (!occ.vertexNetDegree.has(vk)) occ.vertexNetDegree.set(vk, new Map());
      const dm = occ.vertexNetDegree.get(vk)!;
      dm.set(w.net, (dm.get(w.net) ?? 0) + 1);
    }
    cx = nx;
    cy = ny;
  }
}

function routeOrthogonalAStar(
  start: { x: number; y: number },
  targets: Array<{ x: number; y: number }>,
  netName: string,
  grid: number,
  bounds: Rect,
  obstacles: Rect[],
  occ: GridOccupancy,
  allowedPinKeys: Set<PtKey>,
): Array<{ x: number; y: number }> | null {
  if (targets.length === 0) return null;
  const targetSet = new Set(targets.map((t) => ptKey(t.x, t.y)));
  if (targetSet.has(ptKey(start.x, start.y))) return [start];

  const h = (x: number, y: number): number => {
    let best = Infinity;
    for (const t of targets) {
      const d = Math.abs(x - t.x) + Math.abs(y - t.y);
      if (d < best) best = d;
    }
    return best;
  };

  interface Node {
    x: number;
    y: number;
    dir: number; // -1 start, 0..3
    g: number;
    f: number;
    parent: Node | null;
  }

  const dirs = [
    [grid, 0],
    [-grid, 0],
    [0, grid],
    [0, -grid],
  ];

  const open: Node[] = [{ x: start.x, y: start.y, dir: -1, g: 0, f: h(start.x, start.y), parent: null }];
  const bestG = new Map<string, number>();
  bestG.set(`${start.x},${start.y},-1`, 0);

  let expansions = 0;
  const MAX_EXPANSIONS = 3500;

  while (open.length > 0 && expansions < MAX_EXPANSIONS) {
    // Pop lowest f
    let bestIdx = 0;
    for (let i = 1; i < open.length; i++) {
      if (open[i].f < open[bestIdx].f) bestIdx = i;
    }
    const cur = open.splice(bestIdx, 1)[0];
    expansions++;

    const cpk = ptKey(cur.x, cur.y);
    if (targetSet.has(cpk) && cur.parent !== null) {
      const path: Array<{ x: number; y: number }> = [];
      let p: Node | null = cur;
      while (p) {
        path.push({ x: p.x, y: p.y });
        p = p.parent;
      }
      return path.reverse();
    }

    for (let d = 0; d < 4; d++) {
      const nx = cur.x + dirs[d][0];
      const ny = cur.y + dirs[d][1];
      if (
        nx < bounds.x ||
        nx > bounds.x + bounds.width ||
        ny < bounds.y ||
        ny > bounds.y + bounds.height
      ) {
        continue;
      }

      const npk = ptKey(nx, ny);
      const isEndpoint = npk === ptKey(start.x, start.y) || targetSet.has(npk);

      if (!isEndpoint && !allowedPinKeys.has(npk)) {
        let hitsObstacle = false;
        for (const obs of obstacles) {
          if (pointInRect(nx, ny, obs, 2)) {
            hitsObstacle = true;
            break;
          }
        }
        if (hitsObstacle) continue;
      }

      const ek = edgeKey(cur.x, cur.y, nx, ny);
      const existingEdgeNet = occ.edgeNet.get(ek);
      if (existingEdgeNet && existingEdgeNet !== netName) {
        continue; // Hard block collinear foreign wire overlap
      }

      // Prevent 4-way '+' same-net junction if vertex already has degree >= 3
      const sameDeg = occ.vertexNetDegree.get(npk)?.get(netName) ?? 0;
      if (!isEndpoint && sameDeg >= 3) {
        continue;
      }

      // Check perpendicular crossing vs corner touching foreign net
      const foreignNetsAtNext = occ.vertexNets.get(npk);
      let crossingPenalty = 0;
      if (foreignNetsAtNext) {
        const hasForeign = Array.from(foreignNetsAtNext).some((n) => n !== netName);
        if (hasForeign) {
          // Only allow straight pass-through crossing, disallow turning onto a foreign wire vertex
          if (cur.dir !== -1 && cur.dir !== d) continue;
          crossingPenalty = 80;
        }
      }

      const stepCost = existingEdgeNet === netName ? 1 : grid;
      const bendPenalty = cur.dir !== -1 && cur.dir !== d ? 15 : 0;
      const ng = cur.g + stepCost + bendPenalty + crossingPenalty;

      const stateKey = `${nx},${ny},${d}`;
      if (ng >= (bestG.get(stateKey) ?? Infinity)) continue;
      bestG.set(stateKey, ng);

      open.push({
        x: nx,
        y: ny,
        dir: d,
        g: ng,
        f: ng + h(nx, ny),
        parent: cur,
      });
    }
  }

  return null;
}

function collapsePathToSegments(
  path: Array<{ x: number; y: number }>,
  netName: string,
  kind: NetDef['kind'],
): WireSegment[] {
  if (path.length < 2) return [];
  const segs: WireSegment[] = [];
  let sx = path[0].x;
  let sy = path[0].y;
  let prevDx = Math.sign(path[1].x - path[0].x);
  let prevDy = Math.sign(path[1].y - path[0].y);

  for (let i = 1; i < path.length - 1; i++) {
    const dx = Math.sign(path[i + 1].x - path[i].x);
    const dy = Math.sign(path[i + 1].y - path[i].y);
    if (dx !== prevDx || dy !== prevDy) {
      addNonZeroSegment(segs, sx, sy, path[i].x, path[i].y, netName, kind);
      sx = path[i].x;
      sy = path[i].y;
      prevDx = dx;
      prevDy = dy;
    }
  }
  const last = path[path.length - 1];
  addNonZeroSegment(segs, sx, sy, last.x, last.y, netName, kind);
  return segs;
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
  const powerSymbols: PowerSymbol[] = [];
  const netLabels: NetLabel[] = [];
  const noConnects: NoConnectFlag[] = [];

  const compMap = new Map<string, PlacedComponent>();
  for (const c of components) compMap.set(c.ref, c);

  // Track which pins are referenced by any net
  const wiredPins = new Set<string>();
  for (const net of bp.nets) {
    for (const conn of net.connections) {
      wiredPins.add(`${conn.ref}::${conn.pin}`);
    }
  }

  // Emit NoConnect X flags for explicit 'nc' / noConnect pins
  for (const block of bp.blocks) {
    for (const compDef of block.components) {
      const placed = compMap.get(compDef.ref);
      if (!placed) continue;
      for (const pDef of compDef.pins) {
        if (pDef.electricalType !== 'nc' && !pDef.noConnect) continue;
        if (wiredPins.has(`${compDef.ref}::${pDef.number}`) || wiredPins.has(`${compDef.ref}::${pDef.name}`)) {
          continue;
        }
        const pPlaced = placed.pins.find((p) => p.number === pDef.number);
        if (pPlaced) {
          noConnects.push({
            x: pPlaced.tipPoint.x,
            y: pPlaced.tipPoint.y,
            ref: compDef.ref,
            pin: pDef.number,
          });
        }
      }
    }
  }

  const allBodies = components.map((c) => c.body);
  const blockMap = new Map<string, BlockFrame>();
  for (const b of options.blocks ?? []) blockMap.set(b.id, b);

  // Route Power & GND nets first with ganged buses & IC collector bars
  for (const net of bp.nets) {
    if (net.kind !== 'power' && net.kind !== 'gnd') continue;
    const resolved: ResolvedPin[] = [];
    for (const conn of net.connections) {
      const comp = compMap.get(conn.ref);
      const pin = comp?.pins.find((p) => p.number === conn.pin || p.name === conn.pin);
      if (comp && pin) resolved.push({ comp, pin });
    }
    if (resolved.length === 0) continue;

    const isGnd = net.kind === 'gnd';
    const dirSign = isGnd ? downSign : upSign;
    const symKind = isGnd ? 'gnd' : 'vcc';
    const symOrient = isGnd ? 'down' : 'up';

    // 1. Group multi-pin GND/Power on the SAME IC side into 1 collector bus + 1 symbol
    const consumedPins = new Set<string>();
    const byCompSide = new Map<string, ResolvedPin[]>();
    for (const r of resolved) {
      const key = `${r.comp.ref}::${r.pin.side}`;
      const list = byCompSide.get(key) ?? [];
      list.push(r);
      byCompSide.set(key, list);
    }

    for (const group of byCompSide.values()) {
      if (group.length < 2) continue;
      const side = group[0].pin.side;
      if (side === 'left' || side === 'right') {
        const busX =
          side === 'left'
            ? snapToGrid(Math.min(...group.map((g) => g.pin.tipPoint.x)) - 2 * grid, grid)
            : snapToGrid(Math.max(...group.map((g) => g.pin.tipPoint.x)) + 2 * grid, grid);
        const ys = group.map((g) => g.pin.tipPoint.y);
        const minY = Math.min(...ys);
        const maxY = Math.max(...ys);
        addNonZeroSegment(wires, busX, minY, busX, maxY, net.name, net.kind);
        for (const g of group) {
          addNonZeroSegment(wires, g.pin.tipPoint.x, g.pin.tipPoint.y, busX, g.pin.tipPoint.y, net.name, net.kind);
          consumedPins.add(`${g.comp.ref}::${g.pin.number}`);
        }
        const termY = isGnd
          ? yAxis === 'up'
            ? snapToGrid(minY - 2 * grid, grid)
            : snapToGrid(maxY + 2 * grid, grid)
          : yAxis === 'up'
            ? snapToGrid(maxY + 2 * grid, grid)
            : snapToGrid(minY - 2 * grid, grid);
        const anchorY = isGnd ? (yAxis === 'up' ? minY : maxY) : (yAxis === 'up' ? maxY : minY);
        addNonZeroSegment(wires, busX, anchorY, busX, termY, net.name, net.kind);
        powerSymbols.push({ x: busX, y: termY, net: net.name, kind: symKind, orientation: symOrient });
      } else {
        // top or bottom side pins
        const ys = group.map((g) => g.pin.tipPoint.y);
        const busY = snapToGrid(
          (isGnd ? (yAxis === 'up' ? Math.min(...ys) : Math.max(...ys)) : (yAxis === 'up' ? Math.max(...ys) : Math.min(...ys))) +
            dirSign * 2 * grid,
          grid,
        );
        const xs = group.map((g) => g.pin.tipPoint.x);
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs);
        addNonZeroSegment(wires, minX, busY, maxX, busY, net.name, net.kind);
        for (const g of group) {
          addNonZeroSegment(wires, g.pin.tipPoint.x, g.pin.tipPoint.y, g.pin.tipPoint.x, busY, net.name, net.kind);
          consumedPins.add(`${g.comp.ref}::${g.pin.number}`);
        }
        const midX = snapToGrid((minX + maxX) / 2, grid);
        const symY = snapToGrid(busY + dirSign * 2 * grid, grid);
        addNonZeroSegment(wires, midX, busY, midX, symY, net.name, net.kind);
        powerSymbols.push({ x: midX, y: symY, net: net.name, kind: symKind, orientation: symOrient });
      }
    }

    // 2. Group remaining 2-pin passive pins in same block with aligned Y (decoupling capacitor banks) into 1 shared rail
    const remaining = resolved.filter((r) => !consumedPins.has(`${r.comp.ref}::${r.pin.number}`));
    const byBlockY = new Map<string, ResolvedPin[]>();
    for (const r of remaining) {
      if (r.comp.pins.length !== 2 || r.comp.kind === 'connector' || r.comp.kind === 'ic') {
        continue;
      }
      if ((isGnd && r.pin.side === 'bottom') || (!isGnd && r.pin.side === 'top')) {
        const key = `${r.comp.blockId}::${r.pin.tipPoint.y}`;
        const arr = byBlockY.get(key) ?? [];
        arr.push(r);
        byBlockY.set(key, arr);
      }
    }

    for (const row of byBlockY.values()) {
      if (row.length < 2) continue;
      row.sort((a, b) => a.pin.tipPoint.x - b.pin.tipPoint.x);
      // Split into contiguous clusters <= 260 units apart
      let cluster: ResolvedPin[] = [row[0]];
      const flushCluster = (cl: ResolvedPin[]) => {
        if (cl.length < 2) return;
        const y = cl[0].pin.tipPoint.y;
        const busY = snapToGrid(y + dirSign * 2 * grid, grid);
        const minX = cl[0].pin.tipPoint.x;
        const maxX = cl[cl.length - 1].pin.tipPoint.x;
        addNonZeroSegment(wires, minX, busY, maxX, busY, net.name, net.kind);
        for (const item of cl) {
          addNonZeroSegment(wires, item.pin.tipPoint.x, y, item.pin.tipPoint.x, busY, net.name, net.kind);
          consumedPins.add(`${item.comp.ref}::${item.pin.number}`);
        }
        let midX = snapToGrid((minX + maxX) / 2, grid);
        // Avoid 4-way '+' junction if a capacitor pin shares midX
        if (cl.some((item) => item.pin.tipPoint.x === midX)) {
          midX = snapToGrid(midX + grid, grid);
          if (midX > maxX) midX = snapToGrid(midX - 2 * grid, grid);
        }
        const symY = snapToGrid(busY + dirSign * grid, grid);
        addNonZeroSegment(wires, midX, busY, midX, symY, net.name, net.kind);
        powerSymbols.push({ x: midX, y: symY, net: net.name, kind: symKind, orientation: symOrient });
      };
      for (let i = 1; i < row.length; i++) {
        if (row[i].pin.tipPoint.x - row[i - 1].pin.tipPoint.x <= 260) {
          cluster.push(row[i]);
        } else {
          flushCluster(cluster);
          cluster = [row[i]];
        }
      }
      flushCluster(cluster);
    }

    // 3. Individual remaining power/GND pins
    const placedForNet: PowerSymbol[] = [];
    for (const r of remaining) {
      if (consumedPins.has(`${r.comp.ref}::${r.pin.number}`)) continue;
      const { x, y } = r.pin.tipPoint;
      let targetX = x;
      let targetY = y;

      if (r.pin.side === 'left' || r.pin.side === 'right') {
        const dx = isGnd ? 3 * grid : 2 * grid;
        targetX = r.pin.side === 'left' ? snapToGrid(x - dx, grid) : snapToGrid(x + dx, grid);
        targetY = snapToGrid(y + dirSign * 2 * grid, grid);
      } else if ((isGnd && r.pin.side === 'top') || (!isGnd && r.pin.side === 'bottom')) {
        targetX = snapToGrid(x + 2 * grid, grid);
        targetY = snapToGrid(y + dirSign * 2 * grid, grid);
      }

      const nearby = placedForNet.find(
        (ps) => Math.abs(ps.x - targetX) <= 2 * grid && Math.abs(ps.y - targetY) <= 3 * grid,
      );
      if (nearby) {
        addNonZeroSegment(wires, x, y, nearby.x, y, net.name, net.kind);
        addNonZeroSegment(wires, nearby.x, y, nearby.x, nearby.y, net.name, net.kind);
        continue;
      }

      if (targetX !== x || targetY !== y) {
        addNonZeroSegment(wires, x, y, targetX, y, net.name, net.kind);
        addNonZeroSegment(wires, targetX, y, targetX, targetY, net.name, net.kind);
      }
      const sym: PowerSymbol = { x: targetX, y: targetY, net: net.name, kind: symKind, orientation: symOrient };
      powerSymbols.push(sym);
      placedForNet.push(sym);
    }
  }

  // Build grid occupancy from power/GND wires before routing signal/bus nets
  const occ: GridOccupancy = {
    edgeNet: new Map(),
    vertexNets: new Map(),
    vertexNetDegree: new Map(),
  };
  for (const w of wires) recordWireIntoOccupancy(occ, w, grid);

  const staticObstacles: Rect[] = [...allBodies];
  if (options.titleBlock) staticObstacles.push(options.titleBlock);
  for (const b of options.blocks ?? []) {
    const hdrY = yAxis === 'up' ? b.rect.y + b.rect.height - 34 : b.rect.y;
    staticObstacles.push({ x: b.rect.x, y: hdrY, width: b.rect.width, height: 34 });
  }

  const labelObstacles: Rect[] = [...staticObstacles];
  for (const ps of powerSymbols) {
    if (ps.kind === 'vcc') {
      const w = Math.max(32, Math.round(ps.net.length * 6.5) + 8);
      labelObstacles.push(
        yAxis === 'up'
          ? { x: ps.x - w / 2, y: ps.y, width: w, height: 24 }
          : { x: ps.x - w / 2, y: ps.y - 24, width: w, height: 24 },
      );
    } else {
      labelObstacles.push(
        yAxis === 'up'
          ? { x: ps.x - 14, y: ps.y - 28, width: 28, height: 28 }
          : { x: ps.x - 14, y: ps.y, width: 28, height: 28 },
      );
    }
  }

  const allowedPinKeys = new Set<PtKey>();
  for (const c of components) {
    for (const p of c.pins) allowedPinKeys.add(ptKey(p.tipPoint.x, p.tipPoint.y));
  }

  let intraBlockCandidateNets = 0;
  let intraBlockDirectlyRouted = 0;
  const stubbedNetsPerComp = new Map<string, Set<string>>();

  // Route Signal & Bus nets
  for (const net of bp.nets) {
    if (net.kind === 'power' || net.kind === 'gnd') continue;
    const resolved: ResolvedPin[] = [];
    for (const conn of net.connections) {
      const comp = compMap.get(conn.ref);
      const pin = comp?.pins.find((p) => p.number === conn.pin || p.name === conn.pin);
      if (comp && pin) resolved.push({ comp, pin });
    }
    if (resolved.length === 0) continue;

    const blocksTouched = new Set(resolved.map((r) => r.comp.blockId));
    const isIntraBlock = blocksTouched.size === 1 && resolved.length >= 2 && resolved.length <= 8;
    if (isIntraBlock) intraBlockCandidateNets++;

    if (!isIntraBlock) {
      // Group pins by block: if a block has >= 2 pins on this net (e.g. J1+D1 or U3+R5),
      // wire them together inside the block and emit only 1 outward NetPort stub.
      const byBlk = new Map<string, ResolvedPin[]>();
      for (const r of resolved) {
        const arr = byBlk.get(r.comp.blockId) ?? [];
        arr.push(r);
        byBlk.set(r.comp.blockId, arr);
      }
      for (const [blkId, blkPins] of byBlk.entries()) {
        const blk = blockMap.get(blkId);
        if (blkPins.length >= 2 && blkPins.length <= 6) {
          const blkBounds: Rect = blk
            ? { x: blk.rect.x - 40, y: blk.rect.y - 40, width: blk.rect.width + 80, height: blk.rect.height + 80 }
            : { x: -200, y: -200, width: 2000, height: 2000 };
          const sortedBlk = [...blkPins].sort(
            (a, b) => a.pin.tipPoint.x - b.pin.tipPoint.x || a.pin.tipPoint.y - b.pin.tipPoint.y,
          );
          const treePts: Array<{ x: number; y: number }> = [sortedBlk[0].pin.tipPoint];
          const stagedSegs: WireSegment[] = [];
          const stagedOcc: GridOccupancy = {
            edgeNet: new Map(occ.edgeNet),
            vertexNets: new Map(Array.from(occ.vertexNets.entries()).map(([k, v]) => [k, new Set(v)])),
            vertexNetDegree: new Map(Array.from(occ.vertexNetDegree.entries()).map(([k, v]) => [k, new Map(v)])),
          };
          let ok = true;
          for (let i = 1; i < sortedBlk.length; i++) {
            const path = routeOrthogonalAStar(
              sortedBlk[i].pin.tipPoint,
              treePts,
              net.name,
              grid,
              blkBounds,
              staticObstacles,
              stagedOcc,
              allowedPinKeys,
            );
            if (!path) {
              ok = false;
              break;
            }
            for (const pt of path) {
              if (!treePts.some((t) => t.x === pt.x && t.y === pt.y)) treePts.push(pt);
            }
            for (const s of collapsePathToSegments(path, net.name, net.kind)) {
              stagedSegs.push(s);
              recordWireIntoOccupancy(stagedOcc, s, grid);
            }
          }
          if (ok && stagedSegs.length > 0) {
            for (const s of stagedSegs) {
              wires.push(s);
              recordWireIntoOccupancy(occ, s, grid);
            }
            // Emit 1 NetPort stub on the rightmost/outer pin of the wired sub-group
            const anchor = sortedBlk[sortedBlk.length - 1];
            const preferSide: 'left' | 'right' =
              blk && anchor.pin.tipPoint.x < blk.rect.x + blk.rect.width / 2 ? 'left' : 'right';
            emitNetLabelWithStub(wires, netLabels, anchor.pin, net, grid, yAxis, preferSide, labelObstacles, occ);
            continue;
          }
        }
        for (const { comp, pin } of blkPins) {
          const preferSide: 'left' | 'right' =
            blk && pin.tipPoint.x < blk.rect.x + blk.rect.width / 2 ? 'left' : 'right';
          emitNetLabelWithStub(wires, netLabels, pin, net, grid, yAxis, preferSide, labelObstacles, occ);
          const s = stubbedNetsPerComp.get(comp.ref) ?? new Set<string>();
          s.add(net.name);
          stubbedNetsPerComp.set(comp.ref, s);
        }
      }
      continue;
    }

    const blk = blockMap.get(resolved[0].comp.blockId);
    const bounds: Rect = blk
      ? {
          x: blk.rect.x - 40,
          y: blk.rect.y - 40,
          width: blk.rect.width + 80,
          height: blk.rect.height + 80,
        }
      : {
          x: Math.min(...resolved.map((r) => r.pin.tipPoint.x)) - 200,
          y: Math.min(...resolved.map((r) => r.pin.tipPoint.y)) - 200,
          width:
            Math.max(...resolved.map((r) => r.pin.tipPoint.x)) -
            Math.min(...resolved.map((r) => r.pin.tipPoint.x)) +
            400,
          height:
            Math.max(...resolved.map((r) => r.pin.tipPoint.y)) -
            Math.min(...resolved.map((r) => r.pin.tipPoint.y)) +
            400,
        };

    const sorted = [...resolved].sort(
      (a, b) => a.pin.tipPoint.x - b.pin.tipPoint.x || a.pin.tipPoint.y - b.pin.tipPoint.y,
    );

    const netTreePoints: Array<{ x: number; y: number }> = [sorted[0].pin.tipPoint];
    const stagedSegs: WireSegment[] = [];
    const stagedOcc: GridOccupancy = {
      edgeNet: new Map(occ.edgeNet),
      vertexNets: new Map(Array.from(occ.vertexNets.entries()).map(([k, v]) => [k, new Set(v)])),
      vertexNetDegree: new Map(
        Array.from(occ.vertexNetDegree.entries()).map(([k, v]) => [k, new Map(v)]),
      ),
    };

    let routedAll = true;
    for (let i = 1; i < sorted.length; i++) {
      const startPt = sorted[i].pin.tipPoint;
      const path = routeOrthogonalAStar(
        startPt,
        netTreePoints,
        net.name,
        grid,
        bounds,
        staticObstacles,
        stagedOcc,
        allowedPinKeys,
      );
      if (!path) {
        routedAll = false;
        break;
      }
      for (const pt of path) {
        if (!netTreePoints.some((t) => t.x === pt.x && t.y === pt.y)) {
          netTreePoints.push(pt);
        }
      }
      const segs = collapsePathToSegments(path, net.name, net.kind);
      for (const s of segs) {
        stagedSegs.push(s);
        recordWireIntoOccupancy(stagedOcc, s, grid);
      }
    }

    if (routedAll && stagedSegs.length > 0) {
      for (const s of stagedSegs) {
        wires.push(s);
        recordWireIntoOccupancy(occ, s, grid);
      }
      intraBlockDirectlyRouted++;
    } else {
      for (const { comp, pin } of resolved) {
        const preferSide: 'left' | 'right' =
          blk && pin.tipPoint.x < blk.rect.x + blk.rect.width / 2 ? 'left' : 'right';
        emitNetLabelWithStub(wires, netLabels, pin, net, grid, yAxis, preferSide);
        const s = stubbedNetsPerComp.get(comp.ref) ?? new Set<string>();
        s.add(net.name);
        stubbedNetsPerComp.set(comp.ref, s);
      }
    }
  }

  // Compute deterministic 3-way T-junction dots & fourWayJunctions from final wire occupancy
  const junctions: JunctionDot[] = [];
  let fourWayJunctions = 0;
  for (const [vk, degMap] of occ.vertexNetDegree.entries()) {
    for (const [netName, deg] of degMap.entries()) {
      if (deg >= 3) {
        const [xs, ys] = vk.split(',');
        junctions.push({ x: Number(xs), y: Number(ys), net: netName });
      }
      if (deg >= 4) {
        fourWayJunctions++;
      }
    }
  }

  // Count metrics: isolatedPassiveIslands, wireCrossings, wireBodyCollisions
  let isolatedPassiveIslands = 0;
  for (const c of components) {
    if (c.pins.length !== 2 || c.kind === 'connector' || c.kind === 'ic') continue;
    const stubbedCount = stubbedNetsPerComp.get(c.ref)?.size ?? 0;
    if (stubbedCount >= 2) isolatedPassiveIslands++;
  }

  let wireCrossings = 0;
  for (const degMap of occ.vertexNetDegree.values()) {
    if (degMap.size >= 2) wireCrossings++;
  }

  let wireBodyCollisions = 0;
  for (const w of wires) {
    for (const body of allBodies) {
      const inner: Rect = {
        x: body.x + 2,
        y: body.y + 2,
        width: Math.max(0, body.width - 4),
        height: Math.max(0, body.height - 4),
      };
      if (inner.width > 0 && inner.height > 0 && segmentIntersectsRect(w.x1, w.y1, w.x2, w.y2, inner, 0)) {
        wireBodyCollisions++;
      }
    }
  }

  const directWireNetRatio =
    intraBlockCandidateNets > 0 ? intraBlockDirectlyRouted / intraBlockCandidateNets : 1;

  return {
    wires,
    junctions,
    powerSymbols,
    netLabels,
    noConnects,
    interBlockSpaghettiWires: 0,
    directWireNetRatio,
    isolatedPassiveIslands,
    wireCrossings,
    fourWayJunctions,
    wireBodyCollisions,
  };
}
