import type { VerificationDiagnostic } from '@easyeda-ee-mcp/shared';
import { auditBomAndStock, type LcscFetcher } from './bomLcscAuditor.js';
import { runPcbDfmLint } from './pcbDfmLinter.js';
import type {
  BoardSnapshot,
  PatchPlan,
  PcbLayer,
} from './snapshotTypes.js';

export interface PatchConflict {
  code:
    | 'CONFLICT_COMPONENT_MOVE'
    | 'CONFLICT_BOM_SWAP'
    | 'CONFLICT_TRACK_REPLACE'
    | 'DISALLOWED_RAW_TOOL';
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
  unresolvedPlaceholders: string[];
  liveStockVerified: boolean;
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

function collectPlaceholders(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    const matches = value.match(/<RESOLVE_[^>]+>/g);
    if (matches) {
      for (const m of matches) out.add(m);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPlaceholders(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectPlaceholders(v, out);
    }
  }
}

function compileOperations(
  snapshot: BoardSnapshot,
  plans: PatchPlan[],
): CompiledOaslanankaCall[] {
  const compiledCalls: CompiledOaslanankaCall[] = [];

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
            projectId: snapshot.boardUuid,
            confirmWrite: true,
          },
          reason: op.reason,
        });
        continue;
      }

      if (op.op === 'replace_track') {
        const deleteIds =
          op.deletePrimitiveIds && op.deletePrimitiveIds.length > 0
            ? op.deletePrimitiveIds
            : [op.trackId ?? `<RESOLVE_TRACK_PRIMITIVE_ID:${op.net}>`];

        compiledCalls.push({
          stepIndex: stepIndex++,
          stepKey: `del_track:${op.trackId ?? op.net}:${stepIndex}`,
          toolName: 'easyeda_pcb_delete_component',
          args: {
            primitiveIds: deleteIds,
            confirmWrite: true,
          },
          reason: `Delete old track before replacement (${op.reason})`,
        });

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
          },
          reason: op.reason,
        });
        continue;
      }

      if (op.op === 'add_component') {
        addedComponentsCount++;
        const rawDev = op.deviceItem as
          | { libraryUuid?: unknown; uuid?: unknown }
          | undefined;
        const hasValidDevice =
          rawDev &&
          typeof rawDev.libraryUuid === 'string' &&
          rawDev.libraryUuid.trim().length > 0 &&
          typeof rawDev.uuid === 'string' &&
          rawDev.uuid.trim().length > 0;

        const deviceItem = hasValidDevice
          ? op.deviceItem!
          : {
              libraryUuid: `<RESOLVE_LIBRARY_UUID:${op.component.lcsc ?? op.component.value}>`,
              uuid: `<RESOLVE_DEVICE_UUID:${op.component.lcsc ?? op.component.value}>`,
              name: op.component.value,
              ...(op.component.lcsc ? { supplierId: op.component.lcsc } : {}),
            };

        compiledCalls.push({
          stepIndex: stepIndex++,
          stepKey: `add_comp:${op.component.ref}`,
          toolName: 'easyeda_schematic_place_component',
          args: {
            deviceItem,
            x: op.component.xMil,
            y: op.component.yMil,
            designator: op.component.ref,
            rotation: op.component.rotationDeg,
            addIntoBom: !op.component.dnp,
            addIntoPcb: true,
            projectId: snapshot.boardUuid,
            confirmWrite: true,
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
          },
          reason: op.reason,
        });
        continue;
      }

      if (op.op === 'raw_oaslananka_call') {
        if (
          !/^easyeda_(pcb|schematic)_/.test(op.toolName) ||
          /delete_project/i.test(op.toolName)
        ) {
          continue;
        }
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
      },
      reason: reasons,
    });
  }

  if (addedComponentsCount > 0) {
    compiledCalls.push({
      stepIndex: compiledCalls.length,
      stepKey: 'sync_to_pcb',
      toolName: 'easyeda_pcb_import_from_schematic',
      args: {
        projectId: snapshot.boardUuid,
        confirmWrite: true,
      },
      reason: `Sync ${addedComponentsCount} newly added schematic component(s) to PCB`,
    });
  }

  return compiledCalls.map((c, idx) => ({ ...c, stepIndex: idx }));
}

export async function mergeAndSimulatePatches(
  snapshot: BoardSnapshot,
  plans: PatchPlan[],
  options: { checkLiveStock?: boolean; strictLiveStock?: boolean; fetcher?: LcscFetcher } = {},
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
      } else if (op.op === 'raw_oaslananka_call') {
        if (
          !/^easyeda_(pcb|schematic)_/.test(op.toolName) ||
          /delete_project/i.test(op.toolName)
        ) {
          conflicts.push({
            code: 'DISALLOWED_RAW_TOOL',
            target: op.toolName,
            agents: [plan.agentRole],
            message: `Agent "${plan.agentRole}" attempted disallowed raw tool "${op.toolName}".`,
          });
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
          const dx = op.xMil - target.xMil;
          const dy = op.yMil - target.yMil;
          if (target.boundsMil) {
            target.boundsMil = {
              minX: target.boundsMil.minX + dx,
              minY: target.boundsMil.minY + dy,
              maxX: target.boundsMil.maxX + dx,
              maxY: target.boundsMil.maxY + dy,
            };
          }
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
  const placeholderSet = new Set<string>();
  for (const call of compiledCalls) {
    collectPlaceholders(call.args, placeholderSet);
  }
  const unresolvedPlaceholders = [...placeholderSet];

  const checkLiveStock = options.checkLiveStock ?? false;
  const afterLint = runPcbDfmLint(sim);
  const afterBom = await auditBomAndStock(sim, {
    checkLiveStock,
    strictLiveStock: options.strictLiveStock ?? true,
    fetcher: options.fetcher,
  });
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
    unresolvedPlaceholders,
    liveStockVerified: checkLiveStock,
    readyForReplay:
      conflicts.length === 0 &&
      afterErrors === 0 &&
      unresolvedPlaceholders.length === 0,
    compiledCalls,
    simulatedSnapshot: sim,
  };
}
