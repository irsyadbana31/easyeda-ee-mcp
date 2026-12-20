import { z } from 'zod';

const PcbPoint2DSchema = z.object({
  xMil: z.number(),
  yMil: z.number(),
});

const PcbBBox2DSchema = z.object({
  minX: z.number(),
  minY: z.number(),
  maxX: z.number(),
  maxY: z.number(),
});

export const PcbKeepoutZoneInputSchema = z.object({
  name: z.string().min(1),
  minXmm: z.number(),
  minYmm: z.number(),
  maxXmm: z.number(),
  maxYmm: z.number(),
  layers: z.array(z.number().int()).optional(),
});

export const PcbClearancePairInputSchema = z.object({
  netA: z.string().min(1),
  netB: z.string().min(1),
  minClearanceMm: z.number().nonnegative().optional(),
  layers: z.array(z.number().int()).optional(),
});

export const PcbDiffPairInputSchema = z.object({
  name: z.string().min(1),
  netP: z.string().min(1),
  netN: z.string().min(1),
  maxSkewMm: z.number().nonnegative().optional(),
});

export const PcbLivePadGeometrySchema = z.object({
  id: z.string().optional(),
  componentRef: z.string(),
  padNumber: z.string(),
  net: z.string().optional(),
  layer: z.enum(['top', 'bottom', 'multi']),
  xMil: z.number(),
  yMil: z.number(),
  widthMil: z.number(),
  heightMil: z.number(),
  rotationDeg: z.number(),
  shape: z.enum(['rect', 'roundrect', 'circle', 'oval', 'polygon']),
  throughHole: z.boolean().optional(),
  isThermalPad: z.boolean().optional(),
  pasteExpansionMil: z.number().optional(),
  hasPaste: z.boolean().optional(),
});

export const PcbLiveSilkTextGeometrySchema = z.object({
  id: z.string().optional(),
  text: z.string(),
  kind: z.enum(['free_text', 'designator']),
  componentRef: z.string().optional(),
  layer: z.enum(['top', 'bottom']),
  xMil: z.number(),
  yMil: z.number(),
  rotationDeg: z.number(),
  mirror: z.boolean(),
  fontSizeMil: z.number().optional(),
  strokeWidthMil: z.number().optional(),
  boundsMil: PcbBBox2DSchema.optional(),
});

export const PcbLiveTrackGeometrySchema = z.object({
  id: z.string().optional(),
  net: z.string().optional(),
  layer: z.number(),
  layerName: z.string(),
  x1Mil: z.number(),
  y1Mil: z.number(),
  x2Mil: z.number(),
  y2Mil: z.number(),
  widthMil: z.number(),
});

export const PcbLiveArcGeometrySchema = z.object({
  id: z.string().optional(),
  net: z.string().optional(),
  layer: z.number(),
  layerName: z.string(),
  x1Mil: z.number(),
  y1Mil: z.number(),
  x2Mil: z.number(),
  y2Mil: z.number(),
  cxMil: z.number().optional(),
  cyMil: z.number().optional(),
  radiusMil: z.number().optional(),
  arcAngleDeg: z.number().optional(),
  widthMil: z.number(),
  rawShape: z.enum(['arc', 'circle']).optional(),
});

export const PcbLiveViaGeometrySchema = z.object({
  id: z.string().optional(),
  net: z.string().optional(),
  xMil: z.number(),
  yMil: z.number(),
  holeDiameterMil: z.number(),
  outerDiameterMil: z.number(),
});

export const PcbLivePourGeometrySchema = z.object({
  id: z.string().optional(),
  net: z.string().optional(),
  layer: z.number(),
  layerName: z.string(),
  name: z.string().optional(),
  sourcePolygon: z.array(PcbPoint2DSchema).optional(),
  islandPolygons: z.array(z.array(PcbPoint2DSchema)).optional(),
  islandSource: z.enum(['live_api', 'unavailable']),
});

export const PcbLiveFillGeometrySchema = z.object({
  id: z.string().optional(),
  net: z.string().optional(),
  layer: z.number(),
  layerName: z.string(),
  polygon: z.array(PcbPoint2DSchema),
  isKeepout: z.boolean().optional(),
});

export const PcbLiveRegionGeometrySchema = z.object({
  id: z.string().optional(),
  net: z.string().optional(),
  layer: z.number(),
  layerName: z.string(),
  regionName: z.string().optional(),
  ruleType: z.unknown().optional(),
  isKeepout: z.boolean(),
  polygon: z.array(PcbPoint2DSchema),
});

export const PcbOutlineSegmentSchema = z.object({
  id: z.string().optional(),
  kind: z.enum(['line', 'arc']),
  layer: z.number(),
  x1Mil: z.number(),
  y1Mil: z.number(),
  x2Mil: z.number(),
  y2Mil: z.number(),
  cxMil: z.number().optional(),
  cyMil: z.number().optional(),
  radiusMil: z.number().optional(),
  arcAngleDeg: z.number().optional(),
});

export const PcbLiveGeometrySnapshotSchema = z.object({
  pcbUuid: z.string().optional(),
  projectUuid: z.string().optional(),
  projectName: z.string().optional(),
  units: z.literal('mil').optional(),
  pads: z.array(PcbLivePadGeometrySchema),
  silkTexts: z.array(PcbLiveSilkTextGeometrySchema),
  tracks: z.array(PcbLiveTrackGeometrySchema).optional(),
  arcs: z.array(PcbLiveArcGeometrySchema).optional(),
  vias: z.array(PcbLiveViaGeometrySchema).optional(),
  pours: z.array(PcbLivePourGeometrySchema).optional(),
  fills: z.array(PcbLiveFillGeometrySchema).optional(),
  regions: z.array(PcbLiveRegionGeometrySchema).optional(),
  outlineSegments: z.array(PcbOutlineSegmentSchema).optional(),
  outlineBoundsMil: PcbBBox2DSchema.optional(),
  capabilities: z
    .object({
      hasPads: z.boolean(),
      hasSilkTexts: z.boolean(),
      hasTracks: z.boolean(),
      hasArcs: z.boolean(),
      hasVias: z.boolean(),
      hasFills: z.boolean(),
      hasPours: z.boolean(),
      hasPourIslands: z.boolean(),
      hasRegions: z.boolean(),
      hasPolylines: z.boolean(),
      hasOutlineSegments: z.boolean(),
    })
    .optional(),
  rawDiagnostics: z
    .object({
      rawVsClean: z.record(
        z.object({ raw: z.number(), kept: z.number(), skipped: z.number() }),
      ),
      apiProbes: z.record(z.boolean()),
      notes: z.array(z.string()),
      frameDiagnostics: z
        .object({
          coordinateFrame: z.literal('y_up_mil'),
          padBBoxMil: PcbBBox2DSchema.optional(),
          outlineBBoxMil: PcbBBox2DSchema.optional(),
          outlineRawRectsExpanded: z.number().optional(),
          outlineSourceKinds: z.record(z.number()).optional(),
        })
        .optional(),
    })
    .optional(),
  counts: z.object({
    components: z.number(),
    pads: z.number(),
    silkTexts: z.number(),
    freeSilkTexts: z.number(),
    designatorSilkTexts: z.number(),
    tracks: z.number().optional(),
    arcs: z.number().optional(),
    vias: z.number().optional(),
    pours: z.number().optional(),
    fills: z.number().optional(),
    regions: z.number().optional(),
    outlineSegments: z.number().optional(),
  }),
  warnings: z.array(z.string()),
});
