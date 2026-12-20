import { z } from 'zod';

export const PinContractElectricalTypeSchema = z.enum([
  'power_in',
  'power_out',
  'gnd',
  'io',
  'input',
  'output',
  'bidirectional',
  'passive',
  'nc',
  'analog',
]);
export type PinContractElectricalType = z.infer<typeof PinContractElectricalTypeSchema>;

export const PinContractPinRuleSchema = z.object({
  pin: z.string().min(1),
  name: z.string().min(1),
  aliases: z.array(z.string().min(1)).optional(),
  electricalType: PinContractElectricalTypeSchema.optional(),
  ncOnly: z.boolean().optional(),
  mustConnectNetPattern: z.string().min(1).optional(),
  forbiddenNetPattern: z.string().min(1).optional(),
  requiresPull: z.enum(['up', 'down']).optional(),
  requiresDecoupling: z.boolean().optional(),
  maxVoltageV: z.number().positive().optional(),
  note: z.string().optional(),
  datasheetPage: z.string().min(1),
});
export type PinContractPinRule = z.infer<typeof PinContractPinRuleSchema>;

export const PinContractSchema = z.object({
  ref: z.string().min(1),
  partNumber: z.string().min(1),
  sourceDoc: z.string().min(1),
  verifiedBy: z.string().min(1).optional(),
  pins: z.array(PinContractPinRuleSchema).min(1),
});
export type PinContract = z.infer<typeof PinContractSchema>;
