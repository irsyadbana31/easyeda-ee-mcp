import type { VerificationDiagnostic } from '@easyeda-ee-mcp/shared';
import { auditBomAndStock } from './bomLcscAuditor.js';
import { runPcbDfmLint } from './pcbDfmLinter.js';
import type {
  BoardSnapshot,
  PatchOperation,
  PatchPlan,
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

function compileOperation(
  op: PatchOperation,
  stepIndex: number,
  boardUuid: string,
): CompiledOaslanankaCall {
  switch (op.op) {
    case 'move_component':
      return {
        stepIndex,
        stepKey: `move:${op.ref}`,
        toolName: 'easyeda_pcb_move_component',
        args: {
          boardUuid,
          designator: op.ref,
          xMil: op.xMil,
          yMil: op.yMil,
          ...(op.rotationDeg !== undefined ? { rotationDeg: op.rotationDeg } : {}),
          confirmWrite: true,
        },
        reason: op.reason,
      };
    case 'swap_bom_part':
      return {
        stepIndex,
        stepKey: `swap_bom:${op.ref}:${op.newLcsc}`,
        toolName: 'easyeda_library_update_device_metadata',
        args: {
          boardUuid,
          designator: op.ref,
          value: op.newValue,
          lcsc: op.newLcsc,
          ...(op.newMpn ? { mpn: op.newMpn } : {}),
          confirmWrite: true,
        },
        reason: op.reason,
      };
    case 'replace_track':
      return {
        stepIndex,
        stepKey: `track:${op.trackId ?? op.net}:${stepIndex}`,
        toolName: 'easyeda_pcb_add_track',
        args: {
          boardUuid,
          ...(op.trackId ? { replaceTrackId: op.trackId } : {}),
          net: op.net,
          layer: op.layer,
          widthMil: op.widthMil,
          points: op.points,
          confirmWrite: true,
        },
        reason: op.reason,
      };
    case 'add_component':
      return {
        stepIndex,
        stepKey: `add_comp:${op.component.ref}`,
        toolName: 'easyeda_pcb_place_component',
        args: {
          boardUuid,
          designator: op.component.ref,
          value: op.component.value,
          ...(op.component.lcsc ? { lcsc: op.component.lcsc } : {}),
          layer: op.component.layer,
          xMil: op.component.xMil,
          yMil: op.component.yMil,
          rotationDeg: op.component.rotationDeg,
          confirmWrite: true,
        },
        reason: op.reason,
      };
    case 'add_keepout':
      return {
        stepIndex,
        stepKey: `add_keepout:${op.keepout.id ?? stepIndex}`,
        toolName: 'easyeda_pcb_add_region',
        args: {
          boardUuid,
          type: 'keepout',
          xMil: op.keepout.xMil,
          yMil: op.keepout.yMil,
          widthMil: op.keepout.widthMil,
          heightMil: op.keepout.heightMil,
          layers: op.keepout.layers,
          confirmWrite: true,
        },
        reason: op.reason,
      };
    case 'raw_oaslananka_call':
      return {
        stepIndex,
        stepKey: `raw:${op.toolName}:${stepIndex}`,
        toolName: op.toolName,
        args: op.args,
        reason: op.reason,
      };
  }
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

  // Clone snapshot and apply operations in RAM
  const sim = structuredClone(snapshot);
  const compiledCalls: CompiledOaslanankaCall[] = [];
  let stepIndex = 0;

  for (const plan of plans) {
    for (const op of plan.operations) {
      compiledCalls.push(compileOperation(op, stepIndex++, snapshot.boardUuid));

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
