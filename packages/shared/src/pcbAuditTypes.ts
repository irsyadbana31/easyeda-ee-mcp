/**
 * Coordinate-frame contract: ALL PCB geometry coordinates in `PcbLiveGeometrySnapshot`
 * are normalized into a single EasyEDA Pro PCB **Y-UP** frame in **1 mil** units.
 *
 * In EasyEDA Pro `TPcbSinglePolygon`, standalone rectangles `["R", x, y, width, height, rot?, cornerRadius?]`
 * store `(x, y)` as the **top-left** corner in Y-UP space (so Y spans `[y - height, y]`).
 * Ingestion handlers must expand `"R"` and unwrap polygon sources once before auditing.
 */
export interface PcbPoint2D {
  xMil: number;
  yMil: number;
}

export interface PcbBBox2D {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface PcbLiveTrackGeometry {
  id?: string;
  net?: string;
  layer: number;
  layerName: string;
  x1Mil: number;
  y1Mil: number;
  x2Mil: number;
  y2Mil: number;
  widthMil: number;
}

export interface PcbLiveArcGeometry {
  id?: string;
  net?: string;
  layer: number;
  layerName: string;
  x1Mil: number;
  y1Mil: number;
  x2Mil: number;
  y2Mil: number;
  cxMil?: number;
  cyMil?: number;
  radiusMil?: number;
  /** Signed sweep angle in degrees (CCW positive when > 0, EasyEDA arc convention) */
  arcAngleDeg?: number;
  widthMil: number;
  rawShape?: 'arc' | 'circle';
}

export interface PcbLiveViaGeometry {
  id?: string;
  net?: string;
  xMil: number;
  yMil: number;
  holeDiameterMil: number;
  outerDiameterMil: number;
}

export interface PcbLivePourGeometry {
  id?: string;
  net?: string;
  layer: number;
  layerName: string;
  name?: string;
  sourcePolygon?: PcbPoint2D[];
  islandPolygons?: PcbPoint2D[][];
  islandSource: 'live_api' | 'unavailable';
}

export interface PcbLiveFillGeometry {
  id?: string;
  net?: string;
  layer: number;
  layerName: string;
  polygon: PcbPoint2D[];
  isKeepout?: boolean;
}

export interface PcbLiveRegionGeometry {
  id?: string;
  net?: string;
  layer: number;
  layerName: string;
  regionName?: string;
  ruleType?: unknown;
  isKeepout: boolean;
  polygon: PcbPoint2D[];
}

export interface PcbOutlineSegment {
  id?: string;
  kind: 'line' | 'arc';
  layer: number;
  x1Mil: number;
  y1Mil: number;
  x2Mil: number;
  y2Mil: number;
  cxMil?: number;
  cyMil?: number;
  radiusMil?: number;
  arcAngleDeg?: number;
}

export interface PcbLiveGeometryCapabilities {
  hasPads: boolean;
  hasSilkTexts: boolean;
  hasTracks: boolean;
  hasArcs: boolean;
  hasVias: boolean;
  hasFills: boolean;
  hasPours: boolean;
  hasPourIslands: boolean;
  hasRegions: boolean;
  hasPolylines: boolean;
  hasOutlineSegments: boolean;
}

export interface PcbRawCleanStat {
  raw: number;
  kept: number;
  skipped: number;
}

export interface PcbFrameDiagnostics {
  coordinateFrame: 'y_up_mil';
  padBBoxMil?: PcbBBox2D;
  outlineBBoxMil?: PcbBBox2D;
  outlineRawRectsExpanded?: number;
  outlineSourceKinds?: Record<string, number>;
}

export interface PcbGeometryRawDiagnostics {
  rawVsClean: Record<string, PcbRawCleanStat>;
  apiProbes: Record<string, boolean>;
  notes: string[];
  frameDiagnostics?: PcbFrameDiagnostics;
}

export interface PcbKeepoutZoneInput {
  name: string;
  minXmm: number;
  minYmm: number;
  maxXmm: number;
  maxYmm: number;
  layers?: number[];
}

export interface PcbClearancePairInput {
  netA: string;
  netB: string;
  minClearanceMm?: number;
  layers?: number[];
}

export interface PcbDiffPairInput {
  name: string;
  netP: string;
  netN: string;
  maxSkewMm?: number;
}

export interface PcbLiveAuditOptions {
  expectedProjectUuid?: string;
  silkPadMinClearanceMm?: number;
  silkOverhangAllow?: string[];
  keepoutZones?: PcbKeepoutZoneInput[];
  clearancePairs?: PcbClearancePairInput[];
  diffPairs?: PcbDiffPairInput[];
}

export interface PcbSilkPadViolation {
  text: string;
  kind: 'free_text' | 'designator';
  textLayer: 'top' | 'bottom';
  padRef: string;
  padNumber: string;
  padLayer: 'top' | 'bottom' | 'multi';
  distanceMm: number;
  overlapAreaMm2: number;
  textEstimated: boolean;
}

export interface PcbOutlineNotch {
  bboxMm: PcbBBox2D;
  widthMm: number;
  heightMm: number;
  areaMm2: number;
  source: 'concave_indent' | 'inner_cutout';
}

export interface PcbPadOutsideOutline {
  componentRef: string;
  padNumber: string;
  layer: 'top' | 'bottom' | 'multi';
  xMm: number;
  yMm: number;
  distanceOutsideMm: number;
}

export interface PcbKeepoutLayerAudit {
  layer: number;
  layerName: string;
  copperPercent: number | null;
  source: 'track_arc_pad_fill_pour_island' | 'pour_island_unavailable';
  trackPadFillCopperPercent: number;
  pourIslandCount: number;
  notes?: string[];
}

export interface PcbKeepoutZoneAudit {
  name: string;
  source: 'option' | 'live_region';
  bboxMm: PcbBBox2D;
  copperStatus: 'measured' | 'pour_island_unavailable';
  byLayer: PcbKeepoutLayerAudit[];
}

export interface PcbNetClearanceAudit {
  netA: string;
  netB: string;
  minClearanceMm?: number;
  measuredClearanceMm: number | null;
  passed: boolean | null;
  layer?: number;
  layerName?: string;
  pairKind?: string;
  detail?: string;
}

export interface PcbDiffPairAudit {
  name: string;
  netP: string;
  netN: string;
  lengthPMm: number;
  lengthNMm: number;
  skewMm: number;
  maxSkewMm?: number;
  passed: boolean | null;
  trackSegmentCountP: number;
  trackSegmentCountN: number;
  arcSegmentCountP: number;
  arcSegmentCountN: number;
  missingNets: string[];
}

export interface PcbAuditDiagnostic {
  code: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
  refs?: string[];
  nets?: string[];
}

export interface SchematicPcbParity {
  matched: boolean;
  baselineNetCount: number;
  candidateNetCount: number;
  matchedNetCount: number;
  missingConnections: Array<{ net: string; pins: string[] }>;
  extraConnections: Array<{ net: string; pins: string[] }>;
  mergedNetShorts: Array<{ candidateNet: string; baselineNets: string[]; pins: string[] }>;
  splitNets: Array<{ baselineNet: string; candidateNets: string[]; pins: string[] }>;
  unassignedPcbPads: string[];
  ignoredRefs: string[];
  compoundPadsExpanded?: string[];
  note: 'pad_net_assignment_only_not_copper_continuity';
}

export interface PcbLiveAuditReport {
  ok: boolean;
  pcbUuid?: string;
  projectUuid?: string;
  projectName?: string;
  capabilities: PcbLiveGeometryCapabilities;
  summary: {
    componentCount: number;
    padCount: number;
    silkTextCount: number;
    trackCount: number;
    arcCount: number;
    viaCount: number;
    pourCount: number;
    fillCount: number;
    regionCount: number;
    silkPadOverlapCount: number;
    padsOutsideOutlineCount: number;
    notchCount: number;
    keepoutStatus: 'ok' | 'pour_island_unavailable' | 'no_zones';
    worstClearanceMm: number | null;
    worstDiffSkewMm: number | null;
  };
  silkToPad: {
    thresholdMm: number;
    overlapCount: number;
    rawViolationCount: number;
    overlappingDesignators: string[];
    freeTextOverlaps: string[];
    allowedOverlaps: string[];
    violations: PcbSilkPadViolation[];
    rawTextCount: number;
    skippedSilkTexts: number;
  };
  outline: {
    hasOutline: boolean;
    status: 'ok' | 'outline_unavailable' | 'open_outline_bbox_fallback' | 'coordinate_frame_mismatch';
    bboxMil?: PcbBBox2D;
    bboxMm?: PcbBBox2D;
    widthMm?: number;
    heightMm?: number;
    segmentCount: number;
    arcSegmentCount: number;
    notchCount: number;
    notches: PcbOutlineNotch[];
    padsOutsideOutline: PcbPadOutsideOutline[];
    rawPadsOutsideCount?: number;
  };
  keepoutCopper: {
    status: 'ok' | 'pour_island_unavailable' | 'no_zones';
    zones: PcbKeepoutZoneAudit[];
  };
  netClearances: PcbNetClearanceAudit[];
  diffPairs: PcbDiffPairAudit[];
  vias: {
    totalCount: number;
    byNet: Record<string, number>;
    viaInPadCount: number;
    viaInPadRefs: string[];
  };
  schematicPcbParity?: SchematicPcbParity;
  diagnostics: PcbAuditDiagnostic[];
  rawDiagnostics: {
    rawVsClean: Record<string, PcbRawCleanStat>;
    apiProbes: Record<string, boolean>;
    warnings: string[];
    notes: string[];
    frameDiagnostics?: PcbFrameDiagnostics;
  };
}
