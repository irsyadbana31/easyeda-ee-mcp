import type {
  BlockRole,
  ComponentKind,
  NetKind,
  PinElectricalType,
  PinSide,
} from './blueprint.js';

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PlacedPin {
  number: string;
  name: string;
  side: PinSide;
  electricalType: PinElectricalType;
  bodyPoint: Point;
  tipPoint: Point;
  net?: string;
}

export interface TextPlacement {
  text: string;
  x: number;
  y: number;
  anchor: 'start' | 'middle' | 'end';
  bbox: Rect;
}

export interface PlacedComponent {
  ref: string;
  kind: ComponentKind;
  value: string;
  partName?: string;
  lcsc?: string;
  blockId: string;
  orientation: 'horizontal' | 'vertical';
  body: Rect;
  pins: PlacedPin[];
  refLabel: TextPlacement;
  valueLabel: TextPlacement;
}

export interface BlockFrame {
  id: string;
  title: string;
  role: BlockRole;
  column: number;
  rect: Rect;
}

export interface WireSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  net: string;
  kind: NetKind;
}

export interface JunctionDot {
  x: number;
  y: number;
  net: string;
}

export interface PowerSymbol {
  x: number;
  y: number;
  net: string;
  kind: 'vcc' | 'gnd';
  orientation: 'up' | 'down';
}

export interface NetLabel {
  x: number;
  y: number;
  net: string;
  direction: 'left' | 'right';
  kind: NetKind;
}

export interface NoConnectFlag {
  x: number;
  y: number;
  ref: string;
  pin: string;
}

export interface SymbolPinOffset {
  number: string;
  name: string;
  side: PinSide;
  dx: number;
  dy: number;
}

export interface MeasuredSymbolGeometry {
  width: number;
  height: number;
  originOffsetX: number;
  originOffsetY: number;
  rotationOverride?: number;
  pins: SymbolPinOffset[];
}

export type SymbolGeometryMap = Record<string, MeasuredSymbolGeometry>;

export interface LayoutMetrics {
  gridUnit: number;
  allGridSnapped: boolean;
  blockCount: number;
  componentCount: number;
  netCount: number;
  wireCount: number;
  powerSymbolCount: number;
  netLabelCount: number;
  componentOverlaps: number;
  labelCollisions: number;
  visualOverlaps: number;
  interBlockSpaghettiWires: number;
  directWireNetRatio: number;
  isolatedPassiveIslands: number;
  wireCrossings: number;
  fourWayJunctions: number;
  wireBodyCollisions: number;
  sheetOverflows: number;
}

export interface LayoutResult {
  title: string;
  revision: string;
  author: string;
  paper: 'A4' | 'A3' | 'A2';
  sheet: Rect;
  titleBlock: Rect;
  blocks: BlockFrame[];
  components: PlacedComponent[];
  wires: WireSegment[];
  junctions: JunctionDot[];
  powerSymbols: PowerSymbol[];
  netLabels: NetLabel[];
  noConnects: NoConnectFlag[];
  metrics: LayoutMetrics;
}
