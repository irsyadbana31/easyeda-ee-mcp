import { z } from 'zod';

export const SchPrimitiveKindSchema = z.enum([
  'wire',
  'component',
  'netflag',
  'netport',
  'rectangle',
  'line',
  'junction',
  'noconnect',
  'text',
]);

export const SchPostBatchHookSchema = z.enum(['erc', 'audit', 'save']);

export const SchBatchOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('delete_primitives'),
    kind: SchPrimitiveKindSchema,
    ids: z.array(z.string().min(1)).min(1),
  }),
  z.object({
    op: z.literal('move_component'),
    id: z.string().min(1).optional(),
    ref: z.string().min(1).optional(),
    x: z.number(),
    y: z.number(),
    rotation: z.number().optional(),
    mirror: z.boolean().optional(),
    designator: z.string().min(1).optional(),
    value: z.string().optional(),
  }),
  z.object({
    op: z.literal('add_wire'),
    points: z
      .array(z.number())
      .min(4)
      .refine((pts) => pts.length % 2 === 0, {
        message: 'points must have an even number of coordinates [x1, y1, x2, y2, ...]',
      }),
    net: z.string().optional(),
    enforceOrthogonal: z.boolean().optional(),
  }),
  z.object({
    op: z.literal('add_netflag'),
    kind: z.enum(['power', 'gnd']),
    net: z.string().min(1),
    x: z.number(),
    y: z.number(),
    rotation: z.number().optional(),
  }),
  z.object({
    op: z.literal('add_netport'),
    net: z.string().min(1),
    x: z.number(),
    y: z.number(),
    direction: z.enum(['left', 'right']).optional(),
    rotation: z.number().optional(),
    portType: z.string().min(1).optional(),
  }),
  z.object({
    op: z.literal('add_rectangle'),
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
    strokeWidth: z.number().positive().optional(),
    strokeStyle: z.string().min(1).optional(),
    color: z.string().min(1).optional(),
  }),
  z.object({
    op: z.literal('add_text'),
    x: z.number(),
    y: z.number(),
    text: z.string().min(1),
    rotation: z.number().optional(),
    fontSize: z.number().positive().optional(),
  }),
  z.object({
    op: z.literal('modify_text'),
    id: z.string().min(1),
    text: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    rotation: z.number().optional(),
  }),
  z.object({
    op: z.literal('add_junction'),
    x: z.number(),
    y: z.number(),
  }),
  z.object({
    op: z.literal('add_noconnect'),
    x: z.number(),
    y: z.number(),
  }),
  z.object({
    op: z.literal('erc'),
    strict: z.boolean().optional(),
    failOnViolations: z.boolean().optional(),
  }),
  z.object({
    op: z.literal('save'),
  }),
]);

export const SchBatchRequestSchema = z.object({
  ops: z.array(SchBatchOpSchema).min(1).max(1000).optional(),
  confirmWrite: z.boolean(),
  dryRun: z.boolean().optional(),
  verifyReadbackDelta: z.boolean().optional(),
  neutralizeTextOnFailure: z.boolean().optional(),
  stopOnError: z.boolean().optional(),
  rollbackOnError: z.boolean().optional(),
  onSuccess: z.array(SchPostBatchHookSchema).optional(),
  journalPath: z.string().min(1).optional(),
  sheetUuid: z.string().min(1).optional(),
  batchId: z.string().min(1).optional(),
});
