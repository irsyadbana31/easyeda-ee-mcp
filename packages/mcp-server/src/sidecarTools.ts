import { readFileSync } from 'node:fs';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { PcbLiveGeometrySnapshot } from '@easyeda-ee-mcp/shared';
import type { EasyEdaBridgeServer } from './bridgeServer.js';
import {
  BoardSnapshotSchema,
  IdempotencyJournal,
  PatchPlanSchema,
  auditBomAndStock,
  auditPadPairs,
  auditSilkBounds,
  computeCompiledCallHash,
  computeStepHash,
  mergeAndSimulatePatches,
  parseEasyEdaCsvToSnapshot,
  parsePlacementContextToSnapshot,
  runPcbDfmLint,
  verifyEproSaveOnDisk,
  verifyJlcpcbExportDir,
} from '@easyeda-ee-mcp/sidecar';

function jsonResult(data: unknown, isError: boolean = false) {
  return {
    isError,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

export function registerSidecarTools(
  server: McpServer,
  bridge?: EasyEdaBridgeServer,
): void {
  // 11. sidecar_audit_snapshot
  server.registerTool(
    'sidecar_audit_snapshot',
    {
      description:
        'Audit a BoardSnapshot offline (or live-enriched via enrichFromLiveBridge=true using .eext pcb.read_geometry) for PCB DFM/geometry issues (pad-pair overlap & paste aperture, silkscreen GTO/GBO bounds, courtyard overlap, 90° bends, 0.5oz inner trace width, decoupling distance, via-in-pad, antenna keepout) and BOM/LCSC MPN mismatch + optional live LCSC stock check.',
      inputSchema: {
        snapshot: BoardSnapshotSchema,
        checkLiveStock: z.boolean().optional(),
        strictLiveStock: z.boolean().optional(),
        minStock: z.number().int().positive().optional(),
        padGapWarnMil: z.number().positive().optional(),
        silkOverhangAllow: z.array(z.string().min(1)).optional(),
        enrichFromLiveBridge: z.boolean().optional(),
      },
    },
    async ({
      snapshot,
      checkLiveStock,
      strictLiveStock,
      minStock,
      padGapWarnMil,
      silkOverhangAllow,
      enrichFromLiveBridge,
    }) => {
      try {
        let effectiveSnapshot = snapshot;
        let liveEnrichment:
          | {
              applied: boolean;
              pcbUuid?: string;
              counts: PcbLiveGeometrySnapshot['counts'];
              outlineBoundsMil?: PcbLiveGeometrySnapshot['outlineBoundsMil'];
              warnings: string[];
            }
          | undefined;

        if (enrichFromLiveBridge) {
          if (!bridge || !bridge.getStatus().connected) {
            return jsonResult(
              {
                ok: false,
                code: 'BRIDGE_NOT_CONNECTED',
                message:
                  'enrichFromLiveBridge=true requires an active EasyEDA Pro .eext WebSocket connection (check ee_doctor).',
              },
              true,
            );
          }
          const liveGeom = (await bridge.request(
            'pcb.read_geometry',
            undefined,
            30_000,
          )) as PcbLiveGeometrySnapshot;

          effectiveSnapshot = {
            ...snapshot,
            ...(liveGeom.pads.length > 0 ? { pads: liveGeom.pads } : {}),
            ...(liveGeom.silkTexts.length > 0 ? { silkTexts: liveGeom.silkTexts } : {}),
            ...(snapshot.originXMil === undefined && liveGeom.outlineBoundsMil
              ? {
                  originXMil: liveGeom.outlineBoundsMil.minX,
                  originYMil: liveGeom.outlineBoundsMil.minY,
                }
              : {}),
          };
          liveEnrichment = {
            applied: true,
            pcbUuid: liveGeom.pcbUuid,
            counts: liveGeom.counts,
            outlineBoundsMil: liveGeom.outlineBoundsMil,
            warnings: liveGeom.warnings,
          };
        }

        const pcbDiagnostics = runPcbDfmLint(effectiveSnapshot, {
          padGapWarnMil,
          silkOverhangAllow,
        });
        const padAudit = auditPadPairs(effectiveSnapshot, { padGapWarnMil });
        const silkAudit = auditSilkBounds(effectiveSnapshot, { silkOverhangAllow });
        const bomResult = await auditBomAndStock(effectiveSnapshot, {
          checkLiveStock: checkLiveStock ?? false,
          strictLiveStock: strictLiveStock ?? true,
          minStock: minStock ?? 20,
        });
        const diagnostics = [...pcbDiagnostics, ...bomResult.diagnostics];
        const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
        const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;

        return jsonResult({
          passed: errorCount === 0,
          errorCount,
          warningCount,
          basicCount: bomResult.basicCount,
          extendedCount: bomResult.extendedCount,
          padOverlapCount: padAudit.padOverlapCount,
          padGapTightCount: padAudit.padGapTightCount,
          minPadGapMil: padAudit.minPadGapMil,
          tightestPadPair: padAudit.tightestPadPair,
          silkOffBoardCount: silkAudit.silkOffBoardCount,
          gtoBoundsMil: silkAudit.gtoBoundsMil,
          gboBoundsMil: silkAudit.gboBoundsMil,
          allowedOverhang: silkAudit.allowedOverhang,
          ...(liveEnrichment ? { liveEnrichment } : {}),
          ...(effectiveSnapshot.bomParseMeta
            ? { bomParseMeta: effectiveSnapshot.bomParseMeta }
            : {}),
          diagnostics,
        });
      } catch (err) {
        return jsonResult(
          { ok: false, message: err instanceof Error ? err.message : String(err) },
          true,
        );
      }
    },
  );

  // 12. sidecar_merge_and_simulate_patches
  server.registerTool(
    'sidecar_merge_and_simulate_patches',
    {
      description:
        'Merge parallel PatchPlans from multiple specialist agents, detect inter-agent conflicts, simulate all changes in RAM, run PCB/BOM linter, and compile ordered oaslananka v1.30.2 MCP calls ready for batch replay.',
      inputSchema: {
        snapshot: BoardSnapshotSchema,
        plans: z.array(PatchPlanSchema).min(1),
        checkLiveStock: z.boolean().optional(),
      },
    },
    async ({ snapshot, plans, checkLiveStock }) => {
      try {
        const result = await mergeAndSimulatePatches(snapshot, plans, {
          checkLiveStock: checkLiveStock ?? false,
        });
        return jsonResult(result);
      } catch (err) {
        return jsonResult(
          { ok: false, message: err instanceof Error ? err.message : String(err) },
          true,
        );
      }
    },
  );

  // 13. sidecar_journal_manage
  server.registerTool(
    'sidecar_journal_manage',
    {
      description:
        'Manage a crash-safe JSONL idempotency journal for serial oaslananka batch replay (check status, compute step hash, record commit or failure).',
      inputSchema: {
        action: z.enum(['status', 'is_committed', 'record_commit', 'record_fail']),
        journalPath: z.string().min(1),
        boardUuid: z.string().min(1),
        stepKey: z.string().optional(),
        toolName: z.string().optional(),
        args: z.record(z.unknown()).optional(),
        payload: z.record(z.unknown()).optional(),
        detail: z.string().optional(),
      },
    },
    async ({ action, journalPath, boardUuid, stepKey, toolName, args, payload, detail }) => {
      try {
        const journal = new IdempotencyJournal(journalPath);
        if (action === 'status') {
          return jsonResult(journal.getSummary(boardUuid));
        }

        if (!stepKey) {
          return jsonResult(
            { ok: false, message: 'stepKey is required for this journal action' },
            true,
          );
        }

        const opHash = toolName
          ? computeCompiledCallHash(boardUuid, stepKey, toolName, args ?? {})
          : computeStepHash(boardUuid, stepKey, payload ?? {});
        if (action === 'is_committed') {
          return jsonResult({
            stepKey,
            opHash,
            committed: journal.isCommitted(opHash),
          });
        }

        const entry = journal.record(
          boardUuid,
          stepKey,
          opHash,
          action === 'record_commit' ? 'committed' : 'failed',
          detail,
        );
        return jsonResult({ ok: true, entry });
      } catch (err) {
        return jsonResult(
          { ok: false, message: err instanceof Error ? err.message : String(err) },
          true,
        );
      }
    },
  );

  // 14. sidecar_verify_disk_artifacts
  server.registerTool(
    'sidecar_verify_disk_artifacts',
    {
      description:
        'Verify on-disk persistence of EasyEDA .epro saves (size, ZIP magic bytes, mtime, SHA-256 change) or JLCPCB fabrication export folders (4-layer Gerber ZIP entries, BOM CSV, Pick-and-Place CSV).',
      inputSchema: {
        mode: z.enum(['epro_file', 'jlcpcb_dir']),
        targetPath: z.string().min(1),
        layerCount: z.union([z.literal(2), z.literal(4)]).optional(),
        previousSha256: z.string().optional(),
        minMtimeMs: z.number().optional(),
      },
    },
    async ({ mode, targetPath, layerCount, previousSha256, minMtimeMs }) => {
      try {
        if (mode === 'epro_file') {
          return jsonResult(
            verifyEproSaveOnDisk(targetPath, { previousSha256, minMtimeMs }),
          );
        }
        return jsonResult(
          verifyJlcpcbExportDir(targetPath, { layerCount: layerCount ?? 4 }),
        );
      } catch (err) {
        return jsonResult(
          { ok: false, message: err instanceof Error ? err.message : String(err) },
          true,
        );
      }
    },
  );

  // 15. sidecar_parse_jlcpcb_csvs
  server.registerTool(
    'sidecar_parse_jlcpcb_csvs',
    {
      description:
        'Parse EasyEDA Pro exported BOM CSV and Pick-and-Place CSV files on disk into a normalized BoardSnapshot for parallel multi-agent auditing.',
      inputSchema: {
        boardUuid: z.string().min(1),
        boardName: z.string().min(1),
        widthMil: z.number().positive(),
        heightMil: z.number().positive(),
        layerCount: z.union([z.literal(2), z.literal(4)]).optional(),
        bomCsvPath: z.string().min(1),
        pickPlaceCsvPath: z.string().min(1),
      },
    },
    async ({
      boardUuid,
      boardName,
      widthMil,
      heightMil,
      layerCount,
      bomCsvPath,
      pickPlaceCsvPath,
    }) => {
      try {
        const bomCsv = readFileSync(bomCsvPath, 'utf8');
        const pickPlaceCsv = readFileSync(pickPlaceCsvPath, 'utf8');
        const snapshot = parseEasyEdaCsvToSnapshot({
          boardUuid,
          boardName,
          widthMil,
          heightMil,
          layerCount,
          bomCsv,
          pickPlaceCsv,
        });
        return jsonResult(snapshot);
      } catch (err) {
        return jsonResult(
          { ok: false, message: err instanceof Error ? err.message : String(err) },
          true,
        );
      }
    },
  );

  // 16. sidecar_import_placement_context
  server.registerTool(
    'sidecar_import_placement_context',
    {
      description:
        'Convert a raw easyeda_pcb_placement_context JSON output from oaslananka v1.30.2 into a normalized BoardSnapshot with exact primitiveId and bounds.',
      inputSchema: {
        placementContext: z.record(z.unknown()),
        boardName: z.string().optional(),
        layerCount: z.union([z.literal(2), z.literal(4)]).optional(),
        bomCsvPath: z.string().min(1).optional(),
        pickPlaceCsvPath: z.string().min(1).optional(),
      },
    },
    async ({ placementContext, boardName, layerCount, bomCsvPath, pickPlaceCsvPath }) => {
      try {
        const bomCsv = bomCsvPath ? readFileSync(bomCsvPath, 'utf8') : undefined;
        const pickPlaceCsv = pickPlaceCsvPath
          ? readFileSync(pickPlaceCsvPath, 'utf8')
          : undefined;
        const snapshot = parsePlacementContextToSnapshot(placementContext, {
          boardName,
          layerCount,
          bomCsv,
          pickPlaceCsv,
        });
        return jsonResult(snapshot);
      } catch (err) {
        return jsonResult(
          { ok: false, message: err instanceof Error ? err.message : String(err) },
          true,
        );
      }
    },
  );
}
