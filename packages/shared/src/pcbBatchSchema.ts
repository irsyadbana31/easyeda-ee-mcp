import { z } from 'zod';

export const PcbPrimitiveKindSchema = z.enum([
  'component',
  'line',
  'via',
  'string',
  'pour',
  'region',
]);

export const PcbPostBatchHookSchema = z.enum(['rebuild_pours', 'save']);

export const PcbBatchOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('move_component'),
    id: z.string().min(1).optional(),
    ref: z.string().min(1).optional(),
    x: z.number(),
    y: z.number(),
    rotation: z.number().optional(),
    layer: z.number().int().optional(),
  }),
  z.object({
    op: z.literal('delete_primitives'),
    kind: PcbPrimitiveKindSchema,
    ids: z.array(z.string().min(1)).min(1),
  }),
  z.object({
    op: z.literal('add_track'),
    net: z.string(),
    layer: z.number().int(),
    x1: z.number(),
    y1: z.number(),
    x2: z.number(),
    y2: z.number(),
    width: z.number().positive(),
  }),
  z.object({
    op: z.literal('add_via'),
    net: z.string(),
    x: z.number(),
    y: z.number(),
    holeDiameter: z.number().positive(),
    diameter: z.number().positive(),
  }),
  z.object({
    op: z.literal('add_text'),
    layer: z.number().int(),
    x: z.number(),
    y: z.number(),
    text: z.string().min(1),
    rotation: z.number().optional(),
    mirror: z.boolean().optional(),
    fontSize: z.number().positive().optional(),
    lineWidth: z.number().positive().optional(),
  }),
  z.object({
    op: z.literal('modify_text'),
    id: z.string().min(1),
    text: z.string().min(1).optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    rotation: z.number().optional(),
    mirror: z.boolean().optional(),
    layer: z.number().int().optional(),
  }),
  z.object({ op: z.literal('list_teardrops') }),
  z.object({
    op: z.literal('delete_teardrops'),
    ids: z.array(z.string().min(1)).min(1).optional(),
    orphanOnly: z.boolean().optional(),
    all: z.boolean().optional(),
  }),
  z.object({
    op: z.literal('swap_bom_code'),
    id: z.string().min(1).optional(),
    ref: z.string().min(1).optional(),
    lcsc: z.string().min(1),
    mpn: z.string().min(1).optional(),
    manufacturer: z.string().min(1).optional(),
    value: z.string().min(1).optional(),
    expectedPadCount: z.number().int().positive().optional(),
  }),
  z.object({
    op: z.literal('replace_footprint'),
    id: z.string().min(1).optional(),
    ref: z.string().min(1).optional(),
    device: z.object({
      libraryUuid: z.string().min(1),
      uuid: z.string().min(1),
    }),
    x: z.number().optional(),
    y: z.number().optional(),
    rotation: z.number().optional(),
    layer: z.number().int().optional(),
    pinRemap: z.record(z.string(), z.string()),
    allowUnmappedOldPins: z.boolean().optional(),
  }),
  z.object({
    op: z.literal('cleanup_silk'),
    moves: z
      .array(
        z.object({
          id: z.string().min(1).optional(),
          ref: z.string().min(1).optional(),
          x: z.number(),
          y: z.number(),
          rotation: z.number().optional(),
          layer: z.number().int().optional(),
          fontSize: z.number().positive().optional(),
          lineWidth: z.number().positive().optional(),
          visible: z.boolean().optional(),
        }),
      )
      .min(1),
    minPadClearanceMil: z.number().nonnegative().optional(),
    abortOnClearanceViolation: z.boolean().optional(),
  }),
  z.object({ op: z.literal('rebuild_pours') }),
  z.object({
    op: z.literal('drc'),
    strict: z.boolean().optional(),
    failOnViolations: z.boolean().optional(),
  }),
  z.object({ op: z.literal('save') }),
]);

export const PcbBatchRequestSchema = z.object({
  ops: z.array(PcbBatchOpSchema).min(1).max(1000),
  confirmWrite: z.boolean(),
  dryRun: z.boolean().optional(),
  stopOnError: z.boolean().optional(),
  rollbackOnError: z.boolean().optional(),
  onSuccess: z.array(PcbPostBatchHookSchema).optional(),
  journalPath: z.string().min(1).optional(),
  boardUuid: z.string().min(1).optional(),
  batchId: z.string().min(1).optional(),
  eproPath: z.string().min(1).optional(),
});
