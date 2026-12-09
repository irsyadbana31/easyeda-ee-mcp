import {
  GRID_UNIT,
  snapToGrid,
  type ComponentDef,
  type ComponentKind,
  type NetDef,
  type PinDef,
  type PlacedPin,
  type Rect,
} from '@easyeda-ee-mcp/shared';

export interface LocalSymbolGeometry {
  orientation: 'horizontal' | 'vertical';
  body: Rect;
  pins: PlacedPin[];
}

export type NetLookup = Map<string, NetDef>;

export function pinKey(ref: string, pinId: string): string {
  return `${ref}::${pinId}`;
}

export function buildNetLookup(nets: NetDef[]): NetLookup {
  const map: NetLookup = new Map();
  for (const net of nets) {
    for (const conn of net.connections) {
      map.set(pinKey(conn.ref, conn.pin), net);
    }
  }
  return map;
}

export function findPinNet(
  lookup: NetLookup,
  ref: string,
  pin: Pick<PinDef, 'number' | 'name'>,
): NetDef | undefined {
  return (
    lookup.get(pinKey(ref, pin.number)) ?? lookup.get(pinKey(ref, pin.name))
  );
}

const TWO_PIN_PASSIVES = new Set<ComponentKind>([
  'resistor',
  'capacitor',
  'cap_polarized',
  'inductor',
  'diode',
  'led',
  'tvs',
]);

export function isTwoPinPassive(comp: ComponentDef): boolean {
  return TWO_PIN_PASSIVES.has(comp.kind) && comp.pins.length === 2;
}

function choosePassiveOrientation(
  comp: ComponentDef,
  netLookup: NetLookup,
): 'horizontal' | 'vertical' {
  if (
    comp.roleHint === 'decoupling' ||
    comp.roleHint === 'pullup' ||
    comp.roleHint === 'pulldown' ||
    comp.roleHint === 'indicator'
  ) {
    return 'vertical';
  }
  if (comp.roleHint === 'series') {
    return 'horizontal';
  }

  for (const pin of comp.pins) {
    const net = findPinNet(netLookup, comp.ref, pin);
    if (net && (net.kind === 'power' || net.kind === 'gnd')) {
      return 'vertical';
    }
  }
  return 'horizontal';
}

export function computeLocalSymbolGeometry(
  comp: ComponentDef,
  netLookup: NetLookup,
  grid: number = GRID_UNIT,
): LocalSymbolGeometry {
  const stub = 2 * grid; // 20 units

  if (isTwoPinPassive(comp)) {
    const orientation = choosePassiveOrientation(comp, netLookup);
    const [p0, p1] = comp.pins;
    const n0 = findPinNet(netLookup, comp.ref, p0);
    const n1 = findPinNet(netLookup, comp.ref, p1);

    if (orientation === 'vertical') {
      // Ensure power pin is always on TOP and GND pin is always on BOTTOM
      let topPin = p0;
      let bottomPin = p1;
      let topNet = n0;
      let bottomNet = n1;

      const p0IsGnd = n0?.kind === 'gnd' || p0.electricalType === 'gnd';
      const p1IsGnd = n1?.kind === 'gnd' || p1.electricalType === 'gnd';
      const p0IsPower = n0?.kind === 'power' || p0.electricalType === 'power_in';
      const p1IsPower = n1?.kind === 'power' || p1.electricalType === 'power_in';

      if ((p0IsGnd && !p1IsGnd) || (p1IsPower && !p0IsPower)) {
        topPin = p1;
        bottomPin = p0;
        topNet = n1;
        bottomNet = n0;
      }

      const bodyW = 2 * grid; // 20
      const bodyH = 4 * grid; // 40
      const cx = grid; // 10

      return {
        orientation: 'vertical',
        body: { x: 0, y: 0, width: bodyW, height: bodyH },
        pins: [
          {
            number: topPin.number,
            name: topPin.name,
            side: 'top',
            electricalType: topPin.electricalType,
            bodyPoint: { x: cx, y: 0 },
            tipPoint: { x: cx, y: -stub },
            net: topNet?.name,
          },
          {
            number: bottomPin.number,
            name: bottomPin.name,
            side: 'bottom',
            electricalType: bottomPin.electricalType,
            bodyPoint: { x: cx, y: bodyH },
            tipPoint: { x: cx, y: bodyH + stub },
            net: bottomNet?.name,
          },
        ],
      };
    }

    // Horizontal 2-pin passive
    const bodyW = 4 * grid; // 40
    const bodyH = 2 * grid; // 20
    const cy = grid; // 10

    return {
      orientation: 'horizontal',
      body: { x: 0, y: 0, width: bodyW, height: bodyH },
      pins: [
        {
          number: p0.number,
          name: p0.name,
          side: 'left',
          electricalType: p0.electricalType,
          bodyPoint: { x: 0, y: cy },
          tipPoint: { x: -stub, y: cy },
          net: n0?.name,
        },
        {
          number: p1.number,
          name: p1.name,
          side: 'right',
          electricalType: p1.electricalType,
          bodyPoint: { x: bodyW, y: cy },
          tipPoint: { x: bodyW + stub, y: cy },
          net: n1?.name,
        },
      ],
    };
  }

  // Multi-pin IC / Connector / Crystal / MOSFET
  const leftPins = comp.pins.filter((p) => p.side === 'left');
  const rightPins = comp.pins.filter((p) => p.side === 'right');
  const topPins = comp.pins.filter((p) => p.side === 'top');
  const bottomPins = comp.pins.filter((p) => p.side === 'bottom');

  const maxLeftLen = leftPins.reduce((m, p) => Math.max(m, p.name.length), 0);
  const maxRightLen = rightPins.reduce(
    (m, p) => Math.max(m, p.name.length),
    0,
  );

  const pinSpacingY = 2 * grid; // 20
  const pinSpacingX = 3 * grid; // 30

  const minWidthForNames = snapToGrid(
    (maxLeftLen + maxRightLen) * 6 + 4 * grid,
    2 * grid,
  );
  const minWidthForTopBottom =
    (Math.max(topPins.length, bottomPins.length) + 1) * pinSpacingX;

  const bodyW = Math.max(8 * grid, minWidthForNames, minWidthForTopBottom);
  const maxVertCount = Math.max(leftPins.length, rightPins.length);
  const bodyH = Math.max(6 * grid, (maxVertCount + 1) * pinSpacingY);

  const placedPins: PlacedPin[] = [];

  leftPins.forEach((p, idx) => {
    const y = (idx + 1) * pinSpacingY;
    placedPins.push({
      number: p.number,
      name: p.name,
      side: 'left',
      electricalType: p.electricalType,
      bodyPoint: { x: 0, y },
      tipPoint: { x: -stub, y },
      net: findPinNet(netLookup, comp.ref, p)?.name,
    });
  });

  rightPins.forEach((p, idx) => {
    const y = (idx + 1) * pinSpacingY;
    placedPins.push({
      number: p.number,
      name: p.name,
      side: 'right',
      electricalType: p.electricalType,
      bodyPoint: { x: bodyW, y },
      tipPoint: { x: bodyW + stub, y },
      net: findPinNet(netLookup, comp.ref, p)?.name,
    });
  });

  topPins.forEach((p, idx) => {
    const x = snapToGrid(
      ((idx + 1) * bodyW) / (topPins.length + 1),
      grid,
    );
    placedPins.push({
      number: p.number,
      name: p.name,
      side: 'top',
      electricalType: p.electricalType,
      bodyPoint: { x, y: 0 },
      tipPoint: { x, y: -stub },
      net: findPinNet(netLookup, comp.ref, p)?.name,
    });
  });

  bottomPins.forEach((p, idx) => {
    const x = snapToGrid(
      ((idx + 1) * bodyW) / (bottomPins.length + 1),
      grid,
    );
    placedPins.push({
      number: p.number,
      name: p.name,
      side: 'bottom',
      electricalType: p.electricalType,
      bodyPoint: { x, y: bodyH },
      tipPoint: { x, y: bodyH + stub },
      net: findPinNet(netLookup, comp.ref, p)?.name,
    });
  });

  return {
    orientation: 'horizontal',
    body: { x: 0, y: 0, width: bodyW, height: bodyH },
    pins: placedPins,
  };
}
