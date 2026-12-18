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
  x: number;
  y: number;
  rotation?: number;
  bbox?: { x: number; y: number; width: number; height: number };
  refBBox?: { x: number; y: number; width: number; height: number };
  valueBBox?: { x: number; y: number; width: number; height: number };
  pins: LivePin[];
}

export interface LiveWire {
  points: number[];
  net?: string;
}

export interface LiveNetFlag {
  kind: 'power' | 'gnd';
  net: string;
  x: number;
  y: number;
  rotation?: number;
}

export interface LiveNetPort {
  net: string;
  x: number;
  y: number;
  direction?: 'left' | 'right';
  rotation?: number;
  bbox?: { x: number; y: number; width: number; height: number };
}

export interface LiveText {
  text: string;
  x: number;
  y: number;
  bbox?: { x: number; y: number; width: number; height: number };
}

export interface LiveSchematicCapabilities {
  hasNetFlags: boolean;
  hasNetPorts: boolean;
  hasTexts: boolean;
  hasSheetInfo: boolean;
}

export interface LiveSchematicSnapshot {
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
  wires: LiveWire[];
  netFlags: LiveNetFlag[];
  netPorts: LiveNetPort[];
  texts: LiveText[];
  junctions?: Array<{ x: number; y: number }>;
  noConnects?: Array<{ x: number; y: number }>;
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
