import {
  parseBlueprint,
  type LayoutResult,
  type SchematicBlueprint,
} from '@easyeda-ee-mcp/shared';
import {
  layoutFromValidatedBlueprint,
  layoutToLiveSnapshot,
  type LayoutOptions,
} from './coreLayout.js';

export { layoutFromValidatedBlueprint, layoutToLiveSnapshot, type LayoutOptions };

export function layoutSchematic(
  input: SchematicBlueprint,
  options: LayoutOptions = {},
): LayoutResult {
  const bp = parseBlueprint(input);
  return layoutFromValidatedBlueprint(bp, options);
}
