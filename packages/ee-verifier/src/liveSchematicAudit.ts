import {
  GRID_UNIT,
  PAPER_DIMENSIONS,
  extractLiveWireSegments,
  type AuditGrade,
  type LiveAuditMetrics,
  type LiveAuditReport,
  type LiveComponent,
  type LiveSchematicSnapshot,
  type PaperSize,
  type VerificationDiagnostic,
} from '@easyeda-ee-mcp/shared';

export interface LiveAuditOptions {
  paper?: PaperSize;
  maxStubSoupRatio?: number;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Seg {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  net?: string;
}

function rectsOverlap(a: Rect, b: Rect, pad: number = 0): boolean {
  return !(
    a.x + a.width + pad <= b.x ||
    b.x + b.width + pad <= a.x ||
    a.y + a.height + pad <= b.y ||
    b.y + b.height + pad <= a.y
  );
}

function inferCompBBox(c: LiveComponent): Rect {
  if (c.bbox) return c.bbox;
  if (c.pins.length === 0) return { x: c.x - 10, y: c.y - 10, width: 20, height: 20 };
  const xs = c.pins.map((p) => p.x);
  const ys = c.pins.map((p) => p.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const insetX = maxX - minX > 12 ? 4 : 0;
  const insetY = maxY - minY > 12 ? 4 : 0;
  return {
    x: minX + insetX,
    y: minY + insetY,
    width: Math.max(8, maxX - minX - 2 * insetX),
    height: Math.max(8, maxY - minY - 2 * insetY),
  };
}

function isTwoPinPassiveComp(c: LiveComponent): boolean {
  if (c.pins.length !== 2) return false;
  return /^(R|C|L|D|LED|TVS|FB|Z)\d+/i.test(c.ref.trim());
}

function isPowerOrGndName(name: string): boolean {
  return /^(GND|PGND|AGND|DGND|VSS|VCC|VDD|VBUS|\+\d|\d+V\d|VBAT|VREF)/i.test(name.trim());
}

function isGndName(name: string): boolean {
  return /^(GND|PGND|AGND|DGND|VSS)$/i.test(name.trim());
}

function isNcName(name: string): boolean {
  return /^(NC|N\/C|N\.C\.|NO_?CONNECT)$/i.test(name.trim());
}

function isOnGrid(v: number, grid: number): boolean {
  return Math.abs(v % grid) < 1e-4;
}

function ptKey(x: number, y: number): string {
  return `${Math.round(x)},${Math.round(y)}`;
}

function segIntersectsInnerRect(s: Seg, r: Rect): boolean {
  const inner: Rect = {
    x: r.x + 2,
    y: r.y + 2,
    width: Math.max(0, r.width - 4),
    height: Math.max(0, r.height - 4),
  };
  if (inner.width <= 0 || inner.height <= 0) return false;
  const minX = Math.min(s.x1, s.x2);
  const maxX = Math.max(s.x1, s.x2);
  const minY = Math.min(s.y1, s.y2);
  const maxY = Math.max(s.y1, s.y2);
  return !(
    maxX <= inner.x ||
    minX >= inner.x + inner.width ||
    maxY <= inner.y ||
    minY >= inner.y + inner.height
  );
}

export function auditLiveSchematic(
  snapshot: LiveSchematicSnapshot,
  options: LiveAuditOptions = {},
): LiveAuditReport {
  const diagnostics: VerificationDiagnostic[] = [];
  let deduction = 0;
  const addDiag = (diag: VerificationDiagnostic, points: number) => {
    diagnostics.push(diag);
    deduction += points;
  };

  const caps = snapshot.capabilities ?? {
    hasNetFlags: true,
    hasNetPorts: true,
    hasTexts: true,
    hasSheetInfo: Boolean(snapshot.sheet),
  };

  if (!caps.hasNetFlags || !caps.hasNetPorts || !caps.hasTexts) {
    diagnostics.push({
      code: 'SCH_SNAPSHOT_PARTIAL',
      severity: 'info',
      category: 'layout',
      message: `Live EasyEDA runtime did not expose all primitive lists (flags=${caps.hasNetFlags}, ports=${caps.hasNetPorts}, texts=${caps.hasTexts}); checks requiring missing lists were skipped.`,
    });
  }

  // Extract wire segments (supports both explicit 4-tuple segments & legacy 1D/2D points)
  const segs: Seg[] = [];
  let diagonalOrOffGridWires = 0;
  for (const w of snapshot.wires) {
    const wireSegs =
      Array.isArray(w.segments) && w.segments.length > 0
        ? w.segments
        : extractLiveWireSegments(w.points).segments;
    for (const [x1, y1, x2, y2] of wireSegs) {
      if (x1 === x2 && y1 === y2) continue;
      if ((x1 !== x2 && y1 !== y2) || !isOnGrid(x1, GRID_UNIT) || !isOnGrid(y1, GRID_UNIT) || !isOnGrid(x2, GRID_UNIT) || !isOnGrid(y2, GRID_UNIT)) {
        diagonalOrOffGridWires++;
      }
      segs.push({ x1, y1, x2, y2, net: w.net });
    }
  }
  if (diagonalOrOffGridWires > 0) {
    addDiag(
      {
        code: 'SCH_DIAGONAL_OR_OFF_GRID_WIRE',
        severity: 'error',
        category: 'layout',
        message: `Found ${diagonalOrOffGridWires} non-orthogonal or off-10-unit-grid wire segment(s).`,
        suggestion: 'Snap all wire endpoints to the 10-unit (100 mil) grid and route strictly horizontally/vertically.',
      },
      Math.min(30, diagonalOrOffGridWires * 10),
    );
  }

  // Map points -> attached net names (from wires, netFlags, netPorts)
  const pointNets = new Map<string, Set<string>>();
  const addPointNet = (x: number, y: number, net?: string) => {
    if (!net) return;
    const k = ptKey(x, y);
    if (!pointNets.has(k)) pointNets.set(k, new Set());
    pointNets.get(k)!.add(net);
  };
  for (const nf of snapshot.netFlags) addPointNet(nf.x, nf.y, nf.net);
  for (const np of snapshot.netPorts) addPointNet(np.x, np.y, np.net);

  // Connected components of wire vertices to propagate nets along wire chains
  const adj = new Map<string, Set<string>>();
  const addEdge = (a: string, b: string) => {
    if (!adj.has(a)) adj.set(a, new Set());
    if (!adj.has(b)) adj.set(b, new Set());
    adj.get(a)!.add(b);
    adj.get(b)!.add(a);
  };
  for (const s of segs) {
    const k1 = ptKey(s.x1, s.y1);
    const k2 = ptKey(s.x2, s.y2);
    addEdge(k1, k2);
    addPointNet(s.x1, s.y1, s.net);
    addPointNet(s.x2, s.y2, s.net);
  }

  const visited = new Set<string>();
  const wireClusters: Array<{ pts: Set<string>; nets: Set<string>; pinCount: number }> = [];
  const pinPtSet = new Map<string, Array<{ ref: string; pin: string }>>();
  for (const c of snapshot.components) {
    for (const p of c.pins) {
      const k = ptKey(p.x, p.y);
      if (!pinPtSet.has(k)) pinPtSet.set(k, []);
      pinPtSet.get(k)!.push({ ref: c.ref, pin: p.number });
    }
  }

  const pointToCluster = new Map<string, number>();
  for (const start of new Set([...adj.keys(), ...pointNets.keys()])) {
    if (visited.has(start)) continue;
    const queue = [start];
    const pts = new Set<string>();
    const nets = new Set<string>();
    let pinCount = 0;
    visited.add(start);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      pts.add(cur);
      for (const n of pointNets.get(cur) ?? []) nets.add(n);
      pinCount += pinPtSet.get(cur)?.length ?? 0;
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    const idx = wireClusters.length;
    wireClusters.push({ pts, nets, pinCount });
    for (const pt of pts) pointToCluster.set(pt, idx);
  }

  // 1 & 2. Two-pin passive checks: Pin-Stub Soup & Horizontal Power Passives
  let twoPinPassiveCount = 0;
  let isolatedPassiveIslands = 0;
  let horizontalPowerPassives = 0;

  for (const c of snapshot.components) {
    if (!isTwoPinPassiveComp(c)) continue;
    twoPinPassiveCount++;
    const [p0, p1] = c.pins;
    const cl0 = pointToCluster.get(ptKey(p0.x, p0.y));
    const cl1 = pointToCluster.get(ptKey(p1.x, p1.y));
    const p0IsFlag = snapshot.netFlags.some((nf) => nf.x === p0.x && nf.y === p0.y) ||
      (cl0 !== undefined && Array.from(wireClusters[cl0].nets).some(isPowerOrGndName) &&
       snapshot.netFlags.some((nf) => wireClusters[cl0].pts.has(ptKey(nf.x, nf.y))));
    const p1IsFlag = snapshot.netFlags.some((nf) => nf.x === p1.x && nf.y === p1.y) ||
      (cl1 !== undefined && Array.from(wireClusters[cl1].nets).some(isPowerOrGndName) &&
       snapshot.netFlags.some((nf) => wireClusters[cl1].pts.has(ptKey(nf.x, nf.y))));
    const p0PinOnly = cl0 !== undefined && wireClusters[cl0].pinCount <= 1 && !p0IsFlag;
    const p1PinOnly = cl1 !== undefined && wireClusters[cl1].pinCount <= 1 && !p1IsFlag;
    if (p0PinOnly && p1PinOnly) {
      isolatedPassiveIslands++;
    }

    const isHorizontal = Math.abs(p0.y - p1.y) <= Math.abs(p0.x - p1.x);
    const n0 = cl0 !== undefined ? Array.from(wireClusters[cl0].nets) : [];
    const n1 = cl1 !== undefined ? Array.from(wireClusters[cl1].nets) : [];
    const touchesPowerOrGnd = [...n0, ...n1].some(isPowerOrGndName);
    if (isHorizontal && touchesPowerOrGnd) {
      horizontalPowerPassives++;
    }
  }

  const stubbedTwoPinPassivesRatio =
    twoPinPassiveCount > 0 ? isolatedPassiveIslands / twoPinPassiveCount : 0;
  const maxRatio = options.maxStubSoupRatio ?? 0.4;
  if (isolatedPassiveIslands >= 3 || (twoPinPassiveCount >= 4 && stubbedTwoPinPassivesRatio > maxRatio)) {
    addDiag(
      {
        code: 'SCH_PIN_STUB_SOUP',
        severity: 'error',
        category: 'layout',
        message: `Detected pin-stub soup: ${isolatedPassiveIslands}/${twoPinPassiveCount} (${Math.round(stubbedTwoPinPassivesRatio * 100)}%) 2-pin passives sit isolated with net-label stubs on both pins.`,
        suggestion: 'Group subcircuits (filters, dividers, feedback bridges, decoupling) and connect intra-block pins with direct orthogonal wires.',
      },
      25,
    );
  }

  if (horizontalPowerPassives > 0) {
    addDiag(
      {
        code: 'SCH_HORIZONTAL_POWER_PASSIVE',
        severity: 'error',
        category: 'layout',
        message: `Found ${horizontalPowerPassives} horizontal 2-pin passive(s) tied to power/GND rails.`,
        suggestion: 'Orient decoupling, pull-up, pull-down, and divider passives vertically (positive rail top, GND bottom).',
      },
      Math.min(25, horizontalPowerPassives * 10),
    );
  }

  // 3. Power/GND Flag Orientation
  let wrongPowerGndOrientations = 0;
  if (caps.hasNetFlags) {
    for (const nf of snapshot.netFlags) {
      if (nf.rotation === undefined) continue;
      const rot = ((Math.round(nf.rotation / 90) * 90) % 360 + 360) % 360;
      if (rot === 180) wrongPowerGndOrientations++;
    }
    if (wrongPowerGndOrientations > 0) {
      addDiag(
        {
          code: 'SCH_WRONG_POWER_GND_ORIENTATION',
          severity: 'error',
          category: 'layout',
          message: `Found ${wrongPowerGndOrientations} upside-down Power/GND net flag(s).`,
        },
        Math.min(24, wrongPowerGndOrientations * 8),
      );
    }
  }

  // 4. IC GND Label Wall (>= 4 GND pins on same IC ending in separate 1-pin stubs)
  let icGndLabelWalls = 0;
  for (const c of snapshot.components) {
    if (c.pins.length < 6) continue;
    let isolatedGndStubs = 0;
    for (const p of c.pins) {
      const clIdx = pointToCluster.get(ptKey(p.x, p.y));
      if (clIdx === undefined) continue;
      const cl = wireClusters[clIdx];
      if (cl.pinCount <= 1 && Array.from(cl.nets).some(isGndName)) {
        isolatedGndStubs++;
      }
    }
    if (isolatedGndStubs >= 4) {
      icGndLabelWalls++;
      addDiag(
        {
          code: 'SCH_IC_GND_LABEL_WALL',
          severity: 'error',
          category: 'layout',
          refs: [c.ref],
          message: `IC ${c.ref} has ${isolatedGndStubs} separate GND pin stubs forming a label wall instead of a single shared GND collector bus.`,
          suggestion: `Bus ${c.ref}'s GND pins onto one horizontal/vertical rail tied to a single GND symbol.`,
        },
        15,
      );
    }
  }

  // 5. NC Net Short (>= 2 pins sharing a net named NC / N.C. / NO_CONNECT)
  const ncNetPinCounts = new Map<string, number>();
  for (const cl of wireClusters) {
    for (const netName of cl.nets) {
      if (isNcName(netName)) {
        ncNetPinCounts.set(netName, (ncNetPinCounts.get(netName) ?? 0) + Math.max(1, cl.pinCount));
      }
    }
  }
  let ncNetShorts = 0;
  for (const [netName, count] of ncNetPinCounts.entries()) {
    if (count >= 2) {
      ncNetShorts++;
      addDiag(
        {
          code: 'SCH_NC_NET_SHORT',
          severity: 'error',
          category: 'connectivity',
          nets: [netName],
          message: `${count} unused pins share net "${netName}", which shorts them together in netlist/PCB.`,
          suggestion: 'Replace "NC" net labels with individual No-Connect (X) flags.',
        },
        20,
      );
    }
  }

  // 6. Component Overlaps & 7. Label Overlaps
  const compBBoxes = snapshot.components.map((c) => ({ ref: c.ref, r: inferCompBBox(c) }));
  let componentOverlaps = 0;
  for (let i = 0; i < compBBoxes.length; i++) {
    for (let j = i + 1; j < compBBoxes.length; j++) {
      if (rectsOverlap(compBBoxes[i].r, compBBoxes[j].r, 0)) {
        componentOverlaps++;
      }
    }
  }
  if (componentOverlaps > 0) {
    addDiag(
      {
        code: 'SCH_COMPONENT_OVERLAP',
        severity: 'error',
        category: 'layout',
        message: `Detected ${componentOverlaps} overlapping component body pair(s).`,
      },
      Math.min(30, componentOverlaps * 15),
    );
  }

  let labelOverlaps = 0;
  const labelBoxes: Rect[] = [];
  for (const c of snapshot.components) {
    if (c.refBBox) labelBoxes.push(c.refBBox);
    if (c.valueBBox) labelBoxes.push(c.valueBBox);
  }
  for (const np of snapshot.netPorts) {
    if (np.bbox) labelBoxes.push(np.bbox);
  }
  for (let i = 0; i < labelBoxes.length; i++) {
    for (const cb of compBBoxes) {
      if (rectsOverlap(labelBoxes[i], cb.r, 0)) labelOverlaps++;
    }
    for (let j = i + 1; j < labelBoxes.length; j++) {
      if (rectsOverlap(labelBoxes[i], labelBoxes[j], 0)) labelOverlaps++;
    }
  }
  if (labelOverlaps > 0) {
    addDiag(
      {
        code: 'SCH_LABEL_OVERLAP',
        severity: 'warning',
        category: 'layout',
        message: `Detected ${labelOverlaps} overlapping text/port label collision(s).`,
      },
      Math.min(20, labelOverlaps * 5),
    );
  }

  // 8. Wire Through Body
  let wireBodyCollisions = 0;
  for (const s of segs) {
    for (const cb of compBBoxes) {
      if (segIntersectsInnerRect(s, cb.r)) {
        wireBodyCollisions++;
      }
    }
  }
  if (wireBodyCollisions > 0) {
    addDiag(
      {
        code: 'SCH_WIRE_THROUGH_BODY',
        severity: 'error',
        category: 'layout',
        message: `Detected ${wireBodyCollisions} wire segment(s) routing through component bodies.`,
      },
      Math.min(30, wireBodyCollisions * 10),
    );
  }

  // 9. 4-Way Junctions (same-net degree >= 4) & Collinear Foreign Wire Overlaps
  const vertexNetDeg = new Map<string, Map<string, number>>();
  const unitEdgeNets = new Map<string, Set<string>>();
  let collinearWireOverlaps = 0;
  for (const s of segs) {
    if (s.x1 !== s.x2 && s.y1 !== s.y2) continue;
    const dx = Math.sign(s.x2 - s.x1) * GRID_UNIT;
    const dy = Math.sign(s.y2 - s.y1) * GRID_UNIT;
    const steps = Math.max(Math.abs(s.x2 - s.x1), Math.abs(s.y2 - s.y1)) / GRID_UNIT;
    const netKey = s.net ?? '__anon__';
    let cx = s.x1;
    let cy = s.y1;
    for (let i = 0; i < steps && i < 500; i++) {
      const nx = cx + dx;
      const ny = cy + dy;
      const k1 = ptKey(cx, cy);
      const k2 = ptKey(nx, ny);
      for (const vk of [k1, k2]) {
        if (!vertexNetDeg.has(vk)) vertexNetDeg.set(vk, new Map());
        const nm = vertexNetDeg.get(vk)!;
        nm.set(netKey, (nm.get(netKey) ?? 0) + 1);
      }
      const ek = k1 < k2 ? `${k1}|${k2}` : `${k2}|${k1}`;
      if (!unitEdgeNets.has(ek)) unitEdgeNets.set(ek, new Set());
      const netSet = unitEdgeNets.get(ek)!;
      if (s.net) {
        if (netSet.size > 0 && !netSet.has(s.net)) collinearWireOverlaps++;
        netSet.add(s.net);
      }
      cx = nx;
      cy = ny;
    }
  }
  let fourWayJunctions = 0;
  for (const nm of vertexNetDeg.values()) {
    for (const deg of nm.values()) {
      if (deg >= 4) fourWayJunctions++;
    }
  }
  if (fourWayJunctions > 0 || collinearWireOverlaps > 0) {
    addDiag(
      {
        code: collinearWireOverlaps > 0 ? 'SCH_COLLINEAR_WIRE_OVERLAP' : 'SCH_FOUR_WAY_JUNCTION',
        severity: 'error',
        category: 'layout',
        message: `Detected ${fourWayJunctions} 4-way (+) junction(s) and ${collinearWireOverlaps} collinear foreign wire overlap(s).`,
      },
      Math.min(24, (fourWayJunctions + collinearWireOverlaps) * 8),
    );
  }

  // 10. Sheet Overflow & Title Block Collision
  let sheetOverflows = 0;
  let titleBlockCollisions = 0;
  const paper = snapshot.sheet?.paper ?? options.paper;
  if (snapshot.sheet || paper) {
    const spec = PAPER_DIMENSIONS[paper ?? 'A4'];
    const sw = snapshot.sheet?.width ?? spec.width;
    const sh = snapshot.sheet?.height ?? spec.height;
    const ox = snapshot.sheet?.originX ?? 0;
    const oy = snapshot.sheet?.originY ?? 0;
    const yAxis = snapshot.sheet?.yAxis ?? 'down';
    const M = 20;
    const tb: Rect =
      yAxis === 'up'
        ? { x: ox + sw - spec.margin - spec.titleBlockWidth, y: oy + spec.margin, width: spec.titleBlockWidth, height: spec.titleBlockHeight }
        : { x: ox + sw - spec.margin - spec.titleBlockWidth, y: oy + sh - spec.margin - spec.titleBlockHeight, width: spec.titleBlockWidth, height: spec.titleBlockHeight };

    for (const cb of compBBoxes) {
      if (
        cb.r.x < ox + M ||
        cb.r.x + cb.r.width > ox + sw - M ||
        cb.r.y < oy + M ||
        cb.r.y + cb.r.height > oy + sh - M
      ) {
        sheetOverflows++;
      }
      if (rectsOverlap(cb.r, tb, 0)) titleBlockCollisions++;
    }
    if (sheetOverflows > 0 || titleBlockCollisions > 0) {
      addDiag(
        {
          code: sheetOverflows > 0 ? 'SCH_SHEET_OVERFLOW' : 'SCH_TITLE_BLOCK_COLLISION',
          severity: 'error',
          category: 'layout',
          message: `Detected ${sheetOverflows} out-of-sheet component(s) and ${titleBlockCollisions} title-block collision(s).`,
        },
        20,
      );
    }
  }

  // 11. Functional Zones Check
  const zoneHeaderCount = snapshot.texts.filter((t) =>
    /^(ZONE|BLOCK|POWER|USB|MCU|ANALOG|SENSOR|DRIVER|INTERFACE)/i.test(t.text.trim()),
  ).length;
  if (caps.hasTexts && snapshot.components.length >= 15 && zoneHeaderCount < 2) {
    addDiag(
      {
        code: 'SCH_MISSING_FUNCTIONAL_ZONES',
        severity: 'warning',
        category: 'layout',
        message: `Schematic has ${snapshot.components.length} components but only ${zoneHeaderCount} functional zone header(s).`,
      },
      5,
    );
  }

  const score = Math.max(0, 100 - deduction);
  const grade: AuditGrade =
    score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : score >= 60 ? 'D' : 'F';
  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;
  const infoCount = diagnostics.filter((d) => d.severity === 'info').length;

  return {
    score,
    grade,
    passed: errorCount === 0 && score >= 75,
    errorCount,
    warningCount,
    infoCount,
    highestSeverity: errorCount > 0 ? 'error' : warningCount > 0 ? 'warning' : infoCount > 0 ? 'info' : undefined,
    metrics: {
      componentCount: snapshot.components.length,
      twoPinPassiveCount,
      isolatedPassiveIslands,
      stubbedTwoPinPassivesRatio,
      horizontalPowerPassives,
      wrongPowerGndOrientations,
      icGndLabelWalls,
      ncNetShorts,
      componentOverlaps,
      labelOverlaps,
      wireBodyCollisions,
      diagonalOrOffGridWires,
      fourWayJunctions,
      collinearWireOverlaps,
      sheetOverflows,
      titleBlockCollisions,
      zoneHeaderCount,
    },
    diagnostics,
  };
}
