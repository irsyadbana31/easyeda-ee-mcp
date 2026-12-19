import { z } from 'zod';

export const ComponentRoleSchema = z.enum([
  'ic',
  'decoupling',
  'antenna_module',
  'inductor',
  'connector',
  'passive',
  'test_point',
  'fiducial',
  'mounting_hole',
]);
export type ComponentRole = z.infer<typeof ComponentRoleSchema>;

export const ComponentBoundsMilSchema = z.object({
  minX: z.number(),
  minY: z.number(),
  maxX: z.number(),
  maxY: z.number(),
});
export type ComponentBoundsMil = z.infer<typeof ComponentBoundsMilSchema>;

export const PcbComponentSnapshotSchema = z.object({
  ref: z.string().min(1),
  value: z.string().min(1),
  mpn: z.string().optional(),
  lcsc: z.string().optional(),
  footprint: z.string().optional(),
  layer: z.enum(['top', 'bottom']).default('top'),
  xMil: z.number(),
  yMil: z.number(),
  rotationDeg: z.number().default(0),
  widthMil: z.number().positive(),
  heightMil: z.number().positive(),
  boundsMil: ComponentBoundsMilSchema.optional(),
  isThroughHole: z.boolean().optional(),
  dnp: z.boolean().optional(),
  role: ComponentRoleSchema.optional(),
  targetIcRef: z.string().optional(),
  primitiveId: z.string().optional(),
  schematicPrimitiveId: z.string().optional(),
});
export type PcbComponentSnapshot = z.infer<typeof PcbComponentSnapshotSchema>;

export const NetClassSchema = z.enum([
  'signal',
  'usb_diff',
  'gate_drive',
  'power_low',
  'power_mid',
  'power_high',
]);
export type NetClass = z.infer<typeof NetClassSchema>;

export const PcbLayerSchema = z.enum(['L1', 'L2', 'L15', 'L16']);
export type PcbLayer = z.infer<typeof PcbLayerSchema>;

export const TrackPointSchema = z.object({
  xMil: z.number(),
  yMil: z.number(),
});
export type TrackPoint = z.infer<typeof TrackPointSchema>;

export const PcbTrackSnapshotSchema = z.object({
  id: z.string().optional(),
  net: z.string().min(1),
  netClass: NetClassSchema.optional(),
  layer: PcbLayerSchema,
  widthMil: z.number().positive(),
  points: z.array(TrackPointSchema).min(2),
});
export type PcbTrackSnapshot = z.infer<typeof PcbTrackSnapshotSchema>;

export const PcbViaSnapshotSchema = z.object({
  xMil: z.number(),
  yMil: z.number(),
  net: z.string().min(1),
  drillMil: z.number().positive(),
  padMil: z.number().positive(),
});
export type PcbViaSnapshot = z.infer<typeof PcbViaSnapshotSchema>;

export const PcbKeepoutSnapshotSchema = z.object({
  id: z.string().optional(),
  xMil: z.number(),
  yMil: z.number(),
  widthMil: z.number().positive(),
  heightMil: z.number().positive(),
  layers: z.array(z.string().min(1)).min(1),
});
export type PcbKeepoutSnapshot = z.infer<typeof PcbKeepoutSnapshotSchema>;

export const PcbPadShapeSchema = z.enum([
  'rect',
  'roundrect',
  'circle',
  'oval',
  'polygon',
]);
export type PcbPadShape = z.infer<typeof PcbPadShapeSchema>;

export const PcbPadSnapshotSchema = z.object({
  id: z.string().optional(),
  componentRef: z.string().min(1),
  padNumber: z.string().min(1),
  net: z.string().optional(),
  layer: z.enum(['top', 'bottom', 'multi']).default('top'),
  xMil: z.number(),
  yMil: z.number(),
  widthMil: z.number().positive(),
  heightMil: z.number().positive(),
  rotationDeg: z.number().default(0),
  shape: PcbPadShapeSchema.default('rect'),
  throughHole: z.boolean().optional(),
  isThermalPad: z.boolean().optional(),
  pasteExpansionMil: z.number().optional(),
  hasPaste: z.boolean().optional(),
});
export type PcbPadSnapshot = z.infer<typeof PcbPadSnapshotSchema>;

export const PcbSilkTextSnapshotSchema = z.object({
  id: z.string().optional(),
  text: z.string().min(1),
  kind: z.enum(['free_text', 'designator']).default('free_text'),
  componentRef: z.string().optional(),
  layer: z.enum(['top', 'bottom']),
  xMil: z.number(),
  yMil: z.number(),
  rotationDeg: z.number().default(0),
  mirror: z.boolean().default(false),
  fontSizeMil: z.number().positive().optional(),
  strokeWidthMil: z.number().positive().optional(),
  boundsMil: ComponentBoundsMilSchema.optional(),
});
export type PcbSilkTextSnapshot = z.infer<typeof PcbSilkTextSnapshotSchema>;

export const BomParseMetaSchema = z.object({
  parsedRows: z.number().int().nonnegative(),
  mappedColumns: z.record(z.string()),
  unmappedColumns: z.array(z.string()),
  delimiter: z.enum([',', ';', '\t']).optional(),
  missingRequired: z.array(z.string()).optional(),
  headers: z.array(z.string()).optional(),
});
export type BomParseMeta = z.infer<typeof BomParseMetaSchema>;

export const BoardSnapshotSchema = z.object({
  boardUuid: z.string().min(1),
  pcbUuid: z.string().optional(),
  schematicPageUuid: z.string().optional(),
  boardName: z.string().min(1),
  widthMil: z.number().positive(),
  heightMil: z.number().positive(),
  originXMil: z.number().optional(),
  originYMil: z.number().optional(),
  layerCount: z.union([z.literal(2), z.literal(4)]),
  components: z.array(PcbComponentSnapshotSchema),
  tracks: z.array(PcbTrackSnapshotSchema),
  vias: z.array(PcbViaSnapshotSchema),
  keepouts: z.array(PcbKeepoutSnapshotSchema),
  pads: z.array(PcbPadSnapshotSchema).optional(),
  silkTexts: z.array(PcbSilkTextSnapshotSchema).optional(),
  bomParseMeta: BomParseMetaSchema.optional(),
});
export type BoardSnapshot = z.infer<typeof BoardSnapshotSchema>;

export const PatchOperationSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('move_component'),
    ref: z.string().min(1),
    primitiveId: z.string().optional(),
    xMil: z.number(),
    yMil: z.number(),
    rotationDeg: z.number().optional(),
    reason: z.string().min(1),
  }),
  z.object({
    op: z.literal('swap_bom_part'),
    ref: z.string().min(1),
    schematicPrimitiveId: z.string().optional(),
    newValue: z.string().min(1),
    newLcsc: z.string().min(1),
    newMpn: z.string().optional(),
    reason: z.string().min(1),
  }),
  z.object({
    op: z.literal('replace_track'),
    trackId: z.string().optional(),
    deletePrimitiveIds: z.array(z.string().min(1)).optional(),
    net: z.string().min(1),
    netClass: NetClassSchema.optional(),
    layer: PcbLayerSchema,
    widthMil: z.number().positive(),
    points: z.array(TrackPointSchema).min(2),
    reason: z.string().min(1),
  }),
  z.object({
    op: z.literal('add_component'),
    component: PcbComponentSnapshotSchema,
    deviceItem: z.record(z.unknown()).optional(),
    reason: z.string().min(1),
  }),
  z.object({
    op: z.literal('add_keepout'),
    keepout: PcbKeepoutSnapshotSchema,
    reason: z.string().min(1),
  }),
  z.object({
    op: z.literal('raw_oaslananka_call'),
    toolName: z.string().min(1),
    args: z.record(z.unknown()),
    reason: z.string().min(1),
  }),
]);
export type PatchOperation = z.infer<typeof PatchOperationSchema>;

export const PatchPlanSchema = z.object({
  agentRole: z.string().min(1),
  boardUuid: z.string().min(1),
  operations: z.array(PatchOperationSchema),
});
export type PatchPlan = z.infer<typeof PatchPlanSchema>;
