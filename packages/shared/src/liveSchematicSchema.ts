import { z } from 'zod';

const RectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});

export const LivePinSchema = z.object({
  number: z.string(),
  name: z.string(),
  x: z.number(),
  y: z.number(),
  rotation: z.number().optional(),
  side: z.enum(['left', 'right', 'top', 'bottom']).optional(),
  noConnect: z.boolean().optional(),
});

export const LiveComponentSchema = z.object({
  primitiveId: z.string().optional(),
  ref: z.string(),
  value: z.string(),
  lcsc: z.string().optional(),
  componentType: z.string().optional(),
  x: z.number(),
  y: z.number(),
  rotation: z.number().optional(),
  mirror: z.boolean().optional(),
  bbox: RectSchema.optional(),
  refBBox: RectSchema.optional(),
  valueBBox: RectSchema.optional(),
  pins: z.array(LivePinSchema),
});

export const LiveWireSchema = z.object({
  primitiveId: z.string().optional(),
  points: z.array(z.number()),
  segments: z.array(z.tuple([z.number(), z.number(), z.number(), z.number()])).optional(),
  net: z.string().optional(),
});

export const LiveNetFlagSchema = z.object({
  primitiveId: z.string().optional(),
  kind: z.enum(['power', 'gnd']),
  net: z.string(),
  x: z.number(),
  y: z.number(),
  rotation: z.number().optional(),
});

export const LiveNetPortSchema = z.object({
  primitiveId: z.string().optional(),
  net: z.string(),
  x: z.number(),
  y: z.number(),
  direction: z.enum(['left', 'right']).optional(),
  rotation: z.number().optional(),
  bbox: RectSchema.optional(),
});

export const LiveTextSchema = z.object({
  primitiveId: z.string().optional(),
  text: z.string(),
  x: z.number(),
  y: z.number(),
  rotation: z.number().optional(),
  bbox: RectSchema.optional(),
});

export const LiveRectangleSchema = z.object({
  primitiveId: z.string().optional(),
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
  strokeWidth: z.number().optional(),
});

export const LiveSheetFrameSchema = z.object({
  primitiveId: z.string().optional(),
  name: z.string().optional(),
  x: z.number(),
  y: z.number(),
  rotation: z.number().optional(),
});

export const LiveSchematicSnapshotSchema = z.object({
  projectUuid: z.string().optional(),
  projectName: z.string().optional(),
  documentUuid: z.string().optional(),
  connectivityFingerprint: z.string().optional(),
  counts: z.record(z.number()).optional(),
  missingKinds: z.array(z.string()).optional(),
  sheet: z
    .object({
      paper: z.enum(['A4', 'A3', 'A2']).optional(),
      width: z.number().positive(),
      height: z.number().positive(),
      originX: z.number().optional(),
      originY: z.number().optional(),
      yAxis: z.enum(['up', 'down']).optional(),
    })
    .optional(),
  capabilities: z
    .object({
      hasNetFlags: z.boolean(),
      hasNetPorts: z.boolean(),
      hasTexts: z.boolean(),
      hasRectangles: z.boolean().optional(),
      hasSheetInfo: z.boolean(),
    })
    .optional(),
  components: z.array(LiveComponentSchema),
  sheets: z.array(LiveSheetFrameSchema).optional(),
  wires: z.array(LiveWireSchema),
  netFlags: z.array(LiveNetFlagSchema),
  netPorts: z.array(LiveNetPortSchema),
  texts: z.array(LiveTextSchema),
  rectangles: z.array(LiveRectangleSchema).optional(),
  junctions: z.array(z.object({ primitiveId: z.string().optional(), x: z.number(), y: z.number() })).optional(),
  noConnects: z.array(z.object({ primitiveId: z.string().optional(), x: z.number(), y: z.number() })).optional(),
});
