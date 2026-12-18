import type { VerificationDiagnostic } from '@easyeda-ee-mcp/shared';
import { auditBomAndStock } from './bomLcscAuditor.js';
import { runPcbDfmLint } from './pcbDfmLinter.js';
import type {
  BoardSnapshot,
  PatchOperation,
  PatchPlan,
  PcbLayer,
} from './snapshotTypes.js';

export interface PatchConflict {
  code:
    | 'CONFLICT_COMPONENT_MOVE'
    | 'CONFLICT_BOM_SWAP'
    | 'CONFLICT_TRACK_REPLACE';
  target: string;
  agents: string[];
  message: string;
}

export interface CompiledOaslanankaCall {
  stepIndex: number;
  stepKey: string;
  toolName: string;
  args: Record<string, unknown>;
  reason: string;
}

export interface SimulationResult {
  boardUuid: string;
  conflicts: PatchConflict[];
  beforeSummary: { errorCount: number; warningCount: number };
  afterSummary: { errorCount: number; warningCount: number };
  afterDiagnostics: VerificationDiagnostic[];
  readyForReplay: boolean;
  compiledCalls: CompiledOaslanankaCall[];
  simulatedSnapshot: BoardSnapshot;
}

function layerToNumber(layer: PcbLayer | string): number {
  if (layer === 'L1' || layer === 'TOP' || layer === '1') return 1;
  if (layer === 'L2' || layer === 'BOTTOM' || layer === '2') return 2;
  if (layer === 'L15' || layer === '15') return 15;
  if (layer === 'L16' || layer === '16') return 16;
  return 1;
}

function compileOperations(
  snapshot: BoardSnapshot,
  plans: PatchPlan[],
): CompiledOaslanankaCall[] {
  const compiledCalls: CompiledOaslanankaCall[] = [];
  const pcbUuid = snapshot.pcbUuid;
  const schematicPageUuid = snapshot.schematicPageUuid;

  const primIdByRef = new Map<string, string>();
  const schIdByRef = new Map<string, string>();
  for (const c of snapshot.components) {
    if (c.primitiveId) primIdByRef.set(c.ref, c.primitiveId);
    if (c.schematicPrimitiveId) schIdByRef.set(c.ref, c.schematicPrimitiveId);
  }

  const batchPlacements: Array<{
    primitiveId: string;
    x: number;
    y: number;
    rotation?: number;
  }> = [];
  const batchReasons: string[] = [];
  let addedComponentsCount = 0;
  let stepIndex = 0;

  for (const plan of plans) {
    for (const op of plan.operations) {
      if (op.op === 'move_component') {
        const primId = op.primitiveId ?? primIdByRef.get(op.ref);
        if (primId) {
          batchPlacements.push({
            primitiveId: primId,
            x: op.xMil,
            y: op.yMil,
            ...(op.rotationDeg !== undefined ? { rotation: op.rotationDeg } : {}),
          });
          batchReasons.push(`${op.ref}: ${op.reason}`);
        } else {
          compiledCalls.push({
            stepIndex: stepIndex++,
            stepKey: `move:${op.ref}`,
            toolName: 'easyeda_pcb_modify_component',
            args: {
              primitiveId: `<RESOLVE_PRIMITIVE_ID:${op.ref}>`,
              mode: 'apply',
              xMil: op.xMil,
              yMil: op.yMil,
              ...(op.rotationDeg !== undefined ? { rotationDeg: op.rotationDeg } : {}),
              confirmWrite: true,
              ...(pcbUuid ? { expectedPcbUuid: pcbUuid } : {}),
            },
            reason: `${op.reason} (resolve primitiveId from easyeda_pcb_placement_context)`,
          });
        }
        continue;
      }

      if (op.op === 'swap_bom_part') {
        const schId = op.schematicPrimitiveId ?? schIdByRef.get(op.ref);
        compiledCalls.push({
          stepIndex: stepIndex++,
          stepKey: `swap_bom:${op.ref}:${op.newLcsc}`,
          toolName: 'easyeda_schematic_modify_primitive',
          args: {
            primitiveId: schId ?? `<RESOLVE_SCH_PRIMITIVE_ID:${op.ref}>`,
            property: {
              Value: op.newValue,
              'Supplier Part': op.newLcsc,
              ...(op.newMpn ? { 'Manufacturer Part': op.newMpn } : {}),
            },
            confirmWrite: true,
            ...(schematicPageUuid ? { expectedSchematicPageUuid: schematicPageUuid } : {}),
          },
          reason: op.reason,
        });
        continue;
      }

      if (op.op === 'replace_track') {
        compiledCalls.push({
          stepIndex: stepIndex++,
          stepKey: `track:${op.trackId ?? op.net}:${stepIndex}`,
          toolName: 'easyeda_pcb_add_track',
          args: {
            points: op.points.map((p) => ({ x: p.xMil, y: p.yMil })),
            layer: layerToNumber(op.layer),
            width: op.widthMil,
            netName: op.net,
            confirmWrite: true,
            ...(pcbUuid ? { expectedPcbUuid: pcbUuid } : {}),
          },
          reason: op.reason,
        });
        continue;
      }

      if (op.op === 'add_component') {
        addedComponentsCount++;
        compiledCalls.push({
          stepIndex: stepIndex++,
          stepKey: `add_comp:${op.component.ref}`,
          toolName: 'easyeda_schematic_place_component',
          args: {
            deviceItem: op.deviceItem ?? {
              name: op.component.value,
              supplierId: op.component.lcsc,
            },
            x: op.component.xMil,
            y: op.component.yMil,
            designator: op.component.ref,
            rotation: op.component.rotationDeg,
            addIntoBom: true,
            addIntoPcb: true,
            confirmWrite: true,
            ...(schematicPageUuid ? { expectedSchematicPageUuid: schematicPageUuid } : {}),
          },
          reason: op.reason,
        });
        continue;
      }

      if (op.op === 'add_keepout') {
        const layerVal =
          op.keepout.layers.length >= 2 ? 12 : layerToNumber(op.keepout.layers[0]);
        compiledCalls.push({
          stepIndex: stepIndex++,
          stepKey: `add_keepout:${op.keepout.id ?? stepIndex}`,
          toolName: 'easyeda_pcb_add_region',
          args: {
            layer: layerVal,
            polygon: [
              'R',
              op.keepout.xMil,
              op.keepout.yMil,
              op.keepout.widthMil,
              op.keepout.heightMil,
              0,
            ],
            ruleType: [
              'NO_COMPONENTS',
              'NO_WIRES',
              'NO_FILLS',
              'NO_POURS',
              'NO_INNER_ELECTRICAL_LAYERS',
            ],
            confirmWrite: true,
            ...(pcbUuid ? { expectedPcbUuid: pcbUuid } : {}),
          },
          reason: op.reason,
        });
        continue;
      }

      if (op.op === 'raw_oaslananka_call') {
        compiledCalls.push({
          stepIndex: stepIndex++,
          stepKey: `raw:${op.toolName}:${stepIndex}`,
          toolName: op.toolName,
          args: op.args,
          reason: op.reason,
        });
      }
    }
  }

  // Group resolved component moves into chunks of <= 64 for easyeda_pcb_place_batch
  for (let i = 0; i < batchPlacements.length; i += 64) {
    const chunk = batchPlacements.slice(i, i + 64);
    const reasons = batchReasons.slice(i, i + 64).join('; ');
    compiledCalls.unshift({
      stepIndex: 0,
      stepKey: `place_batch:${i}`,
      toolName: 'easyeda_pcb_place_batch',
      args: {
        mode: 'apply',
        placements: chunk,
        confirmWrite: true,
        ...(pcbUuid ? { expectedPcbUuid: pcbUuid } : {}),
      },
      reason: reasons,
    });
  }

  if (addedComponentsCount > 0) {
    compiledCalls.push({
      stepIndex: compiledCalls.length,
      stepKey: 'sync_to_pcb',
      toolName: 'easyeda_schematic_sync_to_pcb',
      args: {
        confirmWrite: true,
        ...(pcbUuid ? { expectedPcbUuid: pcbUuid } : {}),
      },
      reason: `Sync ${addedComponentsCount} newly added schematic component(s) to PCB`,
    });
  }

  return compiledCalls.map((c, idx) => ({ ...c, stepIndex: idx }));
}

export async function mergeAndSimulatePatches(
  snapshot: BoardSnapshot,
  plans: PatchPlan[],
): Promise<SimulationResult> {
  const beforeLint = runPcbDfmLint(snapshot);
  const beforeBom = await auditBomAndStock(snapshot, { checkLiveStock: false });
  const beforeAll = [...beforeLint, ...beforeBom.diagnostics];

  const conflicts: PatchConflict[] = [];
  const moveByRef = new Map<string, { agent: string; xMil: number; yMil: number }>();
  const swapByRef = new Map<string, { agent: string; newLcsc: string }>();
  const trackById = new Map<string, { agent: string }>();

  for (const plan of plans) {
    for (const op of plan.operations) {
      if (op.op === 'move_component') {
        const prev = moveByRef.get(op.ref);
        if (
          prev &&
          prev.agent !== plan.agentRole &&
          (Math.abs(prev.xMil - op.xMil) > 5 || Math.abs(prev.yMil - op.yMil) > 5)
        ) {
          conflicts.push({
            code: 'CONFLICT_COMPONENT_MOVE',
            target: op.ref,
            agents: [prev.agent, plan.agentRole],
            message: `Agents "${prev.agent}" and "${plan.agentRole}" move ${op.ref} to conflicting positions.`,
          });
        } else {
          moveByRef.set(op.ref, { agent: plan.agentRole, xMil: op.xMil, yMil: op.yMil });
        }
      } else if (op.op === 'swap_bom_part') {
        const prev = swapByRef.get(op.ref);
        if (prev && prev.agent !== plan.agentRole && prev.newLcsc !== op.newLcsc) {
          conflicts.push({
            code: 'CONFLICT_BOM_SWAP',
            target: op.ref,
            agents: [prev.agent, plan.agentRole],
            message: `Agents "${prev.agent}" and "${plan.agentRole}" swap ${op.ref} to different LCSC parts (${prev.newLcsc} vs ${op.newLcsc}).`,
          });
        } else {
          swapByRef.set(op.ref, { agent: plan.agentRole, newLcsc: op.newLcsc });
        }
      } else if (op.op === 'replace_track' && op.trackId) {
        const prev = trackById.get(op.trackId);
        if (prev && prev.agent !== plan.agentRole) {
          conflicts.push({
            code: 'CONFLICT_TRACK_REPLACE',
            target: op.trackId,
            agents: [prev.agent, plan.agentRole],
            message: `Agents "${prev.agent}" and "${plan.agentRole}" both modify track ${op.trackId}.`,
          });
        } else {
          trackById.set(op.trackId, { agent: plan.agentRole });
        }
      }
    }
  }

  const sim = structuredClone(snapshot);
  for (const plan of plans) {
    for (const op of plan.operations) {
      if (op.op === 'move_component') {
        const target = sim.components.find((c) => c.ref === op.ref);
        if (target) {
          target.xMil = op.xMil;
          target.yMil = op.yMil;
          if (op.rotationDeg !== undefined) target.rotationDeg = op.rotationDeg;
        }
      } else if (op.op === 'swap_bom_part') {
        const target = sim.components.find((c) => c.ref === op.ref);
        if (target) {
          target.value = op.newValue;
          target.lcsc = op.newLcsc;
          if (op.newMpn !== undefined) target.mpn = op.newMpn;
        }
      } else if (op.op === 'replace_track') {
        const idx = op.trackId
          ? sim.tracks.findIndex((t) => t.id === op.trackId)
          : -1;
        const newTrack = {
          id: op.trackId,
          net: op.net,
          netClass: op.netClass,
          layer: op.layer,
          widthMil: op.widthMil,
          points: op.points,
        };
        if (idx >= 0) sim.tracks[idx] = newTrack;
        else sim.tracks.push(newTrack);
      } else if (op.op === 'add_component') {
        sim.components.push(op.component);
      } else if (op.op === 'add_keepout') {
        sim.keepouts.push(op.keepout);
      }
    }
  }

  const compiledCalls = compileOperations(snapshot, plans);
  const afterLint = runPcbDfmLint(sim);
  const afterBom = await auditBomAndStock(sim, { checkLiveStock: false });
  const afterDiagnostics = [...afterLint, ...afterBom.diagnostics];

  const beforeErrors = beforeAll.filter((d) => d.severity === 'error').length;
  const beforeWarnings = beforeAll.filter((d) => d.severity === 'warning').length;
  const afterErrors = afterDiagnostics.filter((d) => d.severity === 'error').length;
  const afterWarnings = afterDiagnostics.filter((d) => d.severity === 'warning').length;

  return {
    boardUuid: snapshot.boardUuid,
    conflicts,
    beforeSummary: { errorCount: beforeErrors, warningCount: beforeWarnings },
    afterSummary: { errorCount: afterErrors, warningCount: afterWarnings },
    afterDiagnostics,
    readyForReplay: conflicts.length === 0 && afterErrors === 0,
    compiledCalls,
    simulatedSnapshot: sim,
  };
}
