import { z } from 'zod';
import { GRID_UNIT, snapToGrid } from './grid.js';

export { GRID_UNIT, snapToGrid };

export const PinSideSchema = z.enum(['left', 'right', 'top', 'bottom']);
export type PinSide = z.infer<typeof PinSideSchema>;

export const PinElectricalTypeSchema = z.enum([
  'power_in',
  'power_out',
  'gnd',
  'input',
  'output',
  'bidirectional',
  'passive',
  'nc',
]);
export type PinElectricalType = z.infer<typeof PinElectricalTypeSchema>;

export const ComponentKindSchema = z.enum([
  'ic',
  'resistor',
  'capacitor',
  'cap_polarized',
  'inductor',
  'diode',
  'led',
  'connector',
  'crystal',
  'mosfet',
  'tvs',
]);
export type ComponentKind = z.infer<typeof ComponentKindSchema>;

export const BlockRoleSchema = z.enum([
  'input',
  'power',
  'processing',
  'interface',
  'output',
  'support',
]);
export type BlockRole = z.infer<typeof BlockRoleSchema>;

export const NetKindSchema = z.enum(['signal', 'power', 'gnd', 'bus']);
export type NetKind = z.infer<typeof NetKindSchema>;

export const RoleHintSchema = z.enum([
  'decoupling',
  'pullup',
  'pulldown',
  'series',
  'indicator',
  'feedback',
  'divider_top',
  'divider_bottom',
  'sense',
  'main',
]);
export type RoleHint = z.infer<typeof RoleHintSchema>;

export const PinDefSchema = z.object({
  number: z.string().min(1),
  name: z.string().min(1),
  side: PinSideSchema,
  electricalType: PinElectricalTypeSchema,
  noConnect: z.boolean().optional(),
});
export type PinDef = z.infer<typeof PinDefSchema>;

export const ComponentDefSchema = z.object({
  ref: z.string().min(1),
  kind: ComponentKindSchema,
  value: z.string().min(1),
  footprint: z.string().optional(),
  lcsc: z.string().optional(),
  partName: z.string().optional(),
  pins: z.array(PinDefSchema).min(1),
  roleHint: RoleHintSchema.optional(),
});
export type ComponentDef = z.infer<typeof ComponentDefSchema>;

export const BlockDefSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  role: BlockRoleSchema,
  column: z.number().int().nonnegative().optional(),
  components: z.array(ComponentDefSchema).min(1),
});
export type BlockDef = z.infer<typeof BlockDefSchema>;

export const NetConnectionSchema = z.object({
  ref: z.string().min(1),
  pin: z.string().min(1),
});
export type NetConnection = z.infer<typeof NetConnectionSchema>;

export const NetDefSchema = z.object({
  name: z.string().min(1),
  kind: NetKindSchema,
  connections: z.array(NetConnectionSchema).min(1),
});
export type NetDef = z.infer<typeof NetDefSchema>;

export const SchematicBlueprintSchema = z
  .object({
    title: z.string().min(1),
    revision: z.string().min(1),
    author: z.string().optional(),
    paper: z.enum(['A4', 'A3', 'A2', 'auto']).optional(),
    gridUnit: z.number().int().positive().optional(),
    blocks: z.array(BlockDefSchema).min(1),
    nets: z.array(NetDefSchema),
  })
  .superRefine((bp, ctx) => {
    const seenBlocks = new Set<string>();
    const seenRefs = new Set<string>();

    for (const block of bp.blocks) {
      if (seenBlocks.has(block.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate block id: "${block.id}"`,
          path: ['blocks'],
        });
      }
      seenBlocks.add(block.id);

      for (const comp of block.components) {
        if (seenRefs.has(comp.ref)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Duplicate component ref: "${comp.ref}"`,
            path: ['blocks'],
          });
        }
        seenRefs.add(comp.ref);
      }
    }

    const seenNets = new Set<string>();
    for (const net of bp.nets) {
      if (seenNets.has(net.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate net name: "${net.name}"`,
          path: ['nets'],
        });
      }
      seenNets.add(net.name);
    }
  });

export type SchematicBlueprint = z.infer<typeof SchematicBlueprintSchema>;

export function parseBlueprint(input: unknown): SchematicBlueprint {
  return SchematicBlueprintSchema.parse(input);
}
