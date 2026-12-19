import type { DiagnosticSeverity, VerificationDiagnostic } from './verifierTypes.js';

export interface LivePin {
  number: string;
  name: string;
  x: number;
  y: number;
  rotation?: number;
  side?: 'left' | 'right' | 'top' | 'bottom';
  noConnect?: boolean;
}

export interface LiveComponent {
  primitiveId?: string;
  ref: string;
  value: string;
  lcsc?: string;
  componentType?: string;
  x: number;
  y: number;
  rotation?: number;
  mirror?: boolean;
  bbox?: { x: number; y: number; width: number; height: number };
  refBBox?: { x: number; y: number; width: number; height: number };
  valueBBox?: { x: number; y: number; width: number; height: number };
  pins: LivePin[];
}

export interface LiveWire {
  primitiveId?: string;
  points: number[];
  net?: string;
}

export interface LiveNetFlag {
  primitiveId?: string;
  kind: 'power' | 'gnd';
  net: string;
  x: number;
  y: number;
  rotation?: number;
}

export interface LiveNetPort {
  primitiveId?: string;
  net: string;
  x: number;
  y: number;
  direction?: 'left' | 'right';
  rotation?: number;
  bbox?: { x: number; y: number; width: number; height: number };
}

export interface LiveText {
  primitiveId?: string;
  text: string;
  x: number;
  y: number;
  rotation?: number;
  bbox?: { x: number; y: number; width: number; height: number };
}

export interface LiveRectangle {
  primitiveId?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  strokeWidth?: number;
}

export interface LiveSheetFrame {
  primitiveId?: string;
  name?: string;
  x: number;
  y: number;
  rotation?: number;
}

export interface LiveSchematicCapabilities {
  hasNetFlags: boolean;
  hasNetPorts: boolean;
  hasTexts: boolean;
  hasRectangles?: boolean;
  hasSheetInfo: boolean;
}

export interface LiveSchematicSnapshot {
  projectUuid?: string;
  projectName?: string;
  documentUuid?: string;
  connectivityFingerprint?: string;
  counts?: Record<string, number>;
  missingKinds?: string[];
  sheet?: {
    paper?: 'A4' | 'A3' | 'A2';
    width: number;
    height: number;
    originX?: number;
    originY?: number;
    yAxis?: 'up' | 'down';
  };
  capabilities?: LiveSchematicCapabilities;
  components: LiveComponent[];
  sheets?: LiveSheetFrame[];
  wires: LiveWire[];
  netFlags: LiveNetFlag[];
  netPorts: LiveNetPort[];
  texts: LiveText[];
  rectangles?: LiveRectangle[];
  junctions?: Array<{ primitiveId?: string; x: number; y: number }>;
  noConnects?: Array<{ primitiveId?: string; x: number; y: number }>;
}

export interface NetlistParityDiff {
  matched: boolean;
  baselineNetCount: number;
  candidateNetCount: number;
  matchedNetCount: number;
  missingConnections: Array<{ net: string; pins: string[] }>;
  extraConnections: Array<{ net: string; pins: string[] }>;
  mergedNetShorts: Array<{ candidateNet: string; baselineNets: string[]; pins: string[] }>;
  splitNets: Array<{ baselineNet: string; candidateNets: string[]; pins: string[] }>;
}

export interface LiveAuditMetrics {
  componentCount: number;
  twoPinPassiveCount: number;
  isolatedPassiveIslands: number;
  stubbedTwoPinPassivesRatio: number;
  horizontalPowerPassives: number;
  wrongPowerGndOrientations: number;
  icGndLabelWalls: number;
  ncNetShorts: number;
  componentOverlaps: number;
  labelOverlaps: number;
  wireBodyCollisions: number;
  diagonalOrOffGridWires: number;
  fourWayJunctions: number;
  collinearWireOverlaps: number;
  sheetOverflows: number;
  titleBlockCollisions: number;
  zoneHeaderCount: number;
}

export type AuditGrade = 'A' | 'B' | 'C' | 'D' | 'F';

export interface LiveAuditReport {
  score: number;
  grade: AuditGrade;
  passed: boolean;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  highestSeverity?: DiagnosticSeverity;
  metrics: LiveAuditMetrics;
  diagnostics: VerificationDiagnostic[];
}
