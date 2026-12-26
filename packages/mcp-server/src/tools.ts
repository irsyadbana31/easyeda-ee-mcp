import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  LiveSchematicSnapshotSchema,
  PcbBatchOpSchema,
  PcbClearancePairInputSchema,
  PcbDiffPairInputSchema,
  PcbKeepoutZoneInputSchema,
  PcbLiveGeometrySnapshotSchema,
  PinContractSchema,
  SchBatchOpSchema,
  SchPostBatchHookSchema,
  SchematicBlueprintSchema,
  type IndexedPcbBatchOp,
  type IndexedSchBatchOp,
  type LiveSchematicSnapshot,
  type PcbBatchApplyResult,
  type PcbBatchOpResult,
  type PcbLiveGeometrySnapshot,
  type PinContract,
  type SchBatchApplyResult,
  type SchBatchOpResult,
} from '@easyeda-ee-mcp/shared';
import {
  IdempotencyJournal,
  auditLivePcb,
  buildExportBundle,
  computeStepHash,
  verifyEproSaveOnDisk,
  type ExportBundleFormat,
  type LiveExportPayload,
} from '@easyeda-ee-mcp/sidecar';
import { layoutSchematic, renderSchematicSvg } from '@easyeda-ee-mcp/ee-layout';
import {
  auditLiveSchematic,
  diffPadsNetlistAgainstPcbPads,
  diffPadsNetlists,
  formatVerificationReport,
  runLivePinContractChecks,
  verifySchematic,
} from '@easyeda-ee-mcp/ee-verifier';

const VERIFIED_EASYEDA_VERSIONS = ['4.1.128', '4.1.140'] as const;
const VERIFIED_EASYEDA_VERSION_LABEL = VERIFIED_EASYEDA_VERSIONS.join(', ');
import { BridgeError, type EasyEdaBridgeServer } from './bridgeServer.js';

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

function formatErrorResult(err: unknown) {
  if (err instanceof BridgeError) {
    return jsonResult({ ok: false, code: err.code, message: err.message }, true);
  }
  if (err instanceof z.ZodError) {
    return jsonResult(
      {
        ok: false,
        code: 'BLUEPRINT_VALIDATION_ERROR',
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
      true,
    );
  }
  const message = err instanceof Error ? err.message : String(err);
  return jsonResult({ ok: false, code: 'INTERNAL_ERROR', message }, true);
}

export function registerTools(server: McpServer, bridge: EasyEdaBridgeServer): void {
  // 1. ee_doctor
  server.registerTool(
    'ee_doctor',
    {
      description:
        'Check EasyEDA Pro WebSocket bridge connection status, active project, document type, and setup instructions.',
      inputSchema: {
        eproPath: z.string().min(1).optional(),
      },
    },
    async ({ eproPath }) => {
      let status = bridge.getStatus();
      if (status.connected) {
        try {
          const live = (await bridge.request('status.get', undefined, 250)) as Record<string, unknown>;
          status = { ...status, ...live };
        } catch {
          // Fall back to cached hello sessionInfo if extension/mock does not reply to status.get
        }
      }
      const detectedVersion =
        status.connected && typeof status.easyedaVersion === 'string' && status.easyedaVersion.trim()
          ? status.easyedaVersion.trim()
          : null;
      const versionStatus: 'ok' | 'mismatch' | 'unknown' =
        detectedVersion === null
          ? 'unknown'
          : (VERIFIED_EASYEDA_VERSIONS as readonly string[]).includes(detectedVersion)
            ? 'ok'
            : 'mismatch';
      const versionWarning =
        versionStatus === 'mismatch'
          ? ` WARNING: detected EasyEDA Pro ${detectedVersion}, verified versions are ${VERIFIED_EASYEDA_VERSION_LABEL}; re-run dummy audit before touching production boards.`
          : '';
      const eproDiskState = eproPath ? verifyEproSaveOnDisk(eproPath) : undefined;
      return jsonResult({
        ...status,
        versionCheck: {
          verified: VERIFIED_EASYEDA_VERSION_LABEL,
          detected: detectedVersion,
          status: versionStatus,
        },
        ...(eproDiskState ? { eproDiskState } : {}),
        hint: (status.connected
          ? 'Bridge is connected and ready.'
          : status.portConflictPort !== undefined
            ? `Port ${status.portConflictPort} is already owned by another easyeda-ee-mcp session; bound fallback ws://${status.host}:${status.port}. Offline EE & sidecar_* tools work normally in this session.`
            : `Waiting for EasyEDA Pro extension on ws://${status.host}:${status.port}. Open EasyEDA Pro -> EE MCP Bridge -> Connect.`) + versionWarning,
      });
    },
  );

  // 2. ee_verify_schematic
  server.registerTool(
    'ee_verify_schematic',
    {
      description:
        'Run Electrical Engineering verification (ERC rules, USB-C 5.1k CC, I2C pull-ups, IC decoupling, LED resistor, and layout lint) on a SchematicBlueprint.',
      inputSchema: {
        blueprint: SchematicBlueprintSchema,
        includeLayoutLint: z.boolean().optional(),
        pinContracts: z.array(PinContractSchema).optional(),
      },
    },
    async ({ blueprint, includeLayoutLint, pinContracts }) => {
      try {
        const report = verifySchematic(blueprint, {
          includeLayoutLint,
          pinContracts: pinContracts as PinContract[] | undefined,
        });
        return jsonResult({
          ...report,
          formatted: formatVerificationReport(report),
        });
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );

  // 4. ee_layout_schematic
  server.registerTool(
    'ee_layout_schematic',
    {
      description:
        'Compute deterministic 100-mil grid EE schematic layout (block frames, left-to-right signal flow, VCC-up/GND-down, orthogonal routing, net labels) from a SchematicBlueprint.',
      inputSchema: {
        blueprint: SchematicBlueprintSchema,
        includeFullLayout: z.boolean().optional(),
      },
    },
    async ({ blueprint, includeFullLayout }) => {
      try {
        const layout = layoutSchematic(blueprint);
        return jsonResult(
          includeFullLayout
            ? layout
            : {
                title: layout.title,
                sheet: layout.sheet,
                metrics: layout.metrics,
                blocks: layout.blocks,
              },
        );
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );

  // 5. ee_render_svg
  server.registerTool(
    'ee_render_svg',
    {
      description:
        'Render an EasyEDA-style EE schematic SVG preview from a SchematicBlueprint, optionally saving it to disk.',
      inputSchema: {
        blueprint: SchematicBlueprintSchema,
        outputPath: z.string().min(1).optional(),
      },
    },
    async ({ blueprint, outputPath }) => {
      try {
        const layout = layoutSchematic(blueprint);
        const svg = renderSchematicSvg(layout);
        if (outputPath) {
          const abs = resolve(outputPath);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, svg, 'utf8');
          return jsonResult({
            saved: true,
            outputPath: abs,
            svgLength: svg.length,
            metrics: layout.metrics,
          });
        }
        return jsonResult({
          saved: false,
          svgLength: svg.length,
          metrics: layout.metrics,
          svg,
        });
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );

  // 5. ee_read_live_schematic
  server.registerTool(
    'ee_read_live_schematic',
    {
      description:
        'Read a typed snapshot of the currently open schematic in EasyEDA Pro (parts, sheets, wires, netFlags, netPorts, rectangles, texts, counts, missingKinds, and canonical connectivityFingerprint). Pass expectedProjectUuid to fail closed if another project is active.',
      inputSchema: {
        expectedProjectUuid: z.string().min(1).optional(),
      },
    },
    async ({ expectedProjectUuid }) => {
      try {
        const result = await bridge.request(
          'schematic.read_snapshot',
          expectedProjectUuid ? { expectedProjectUuid } : undefined,
          30_000,
        );
        return jsonResult(result);
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );

  // 8. ee_apply_schematic
  server.registerTool(
    'ee_apply_schematic',
    {
      description:
        'Verify a SchematicBlueprint, compute its EE layout, and apply it to the live open EasyEDA Pro schematic using 2-pass true-symbol geometry probing. Requires confirmWrite=true and 0 verification errors.',
      inputSchema: {
        blueprint: SchematicBlueprintSchema,
        confirmWrite: z.boolean(),
        clearExisting: z.boolean().optional(),
      },
    },
    async ({ blueprint, confirmWrite, clearExisting }) => {
      try {
        if (!confirmWrite) {
          return jsonResult(
            {
              applied: false,
              reason: 'CONFIRM_WRITE_REQUIRED',
              message: 'Set confirmWrite=true after reviewing the blueprint and verification report.',
            },
            true,
          );
        }

        const layout = layoutSchematic(blueprint);
        const report = verifySchematic(blueprint, { layout });
        if (!report.summary.passed) {
          return jsonResult(
            {
              applied: false,
              reason: 'VERIFICATION_FAILED',
              report,
            },
            true,
          );
        }

        const remoteResult = (await bridge.request(
          'schematic.apply_layout',
          {
            blueprint,
            layout,
            clearExisting: clearExisting ?? false,
          },
          60_000,
        )) as { unresolvedComponents?: string[]; [key: string]: unknown };

        const unresolved = remoteResult?.unresolvedComponents ?? [];
        if (unresolved.length > 0) {
          return jsonResult(
            {
              applied: false,
              reason: 'UNRESOLVED_COMPONENTS',
              unresolvedComponents: unresolved,
              metrics: layout.metrics,
              verification: report.summary,
              remoteResult,
            },
            true,
          );
        }

        return jsonResult({
          applied: true,
          metrics: layout.metrics,
          verification: report.summary,
          remoteResult,
        });
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );

  // 9. ee_search_library
  server.registerTool(
    'ee_search_library',
    {
      description:
        'Search components/devices in the connected EasyEDA Pro / LCSC library.',
      inputSchema: {
        query: z.string().min(1),
        limit: z.number().int().positive().max(50).optional(),
      },
    },
    async ({ query, limit }) => {
      try {
        const result = await bridge.request('library.search', {
          query,
          limit: limit ?? 10,
        });
        return jsonResult(result);
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );

  // 10. ee_run_checks_and_export
  server.registerTool(
    'ee_run_checks_and_export',
    {
      description:
        'Run native EasyEDA Pro ERC/DRC checks, save document, or export fabrication files (BOM, Gerber, Netlist, PDF). Save and export require confirmAction=true.',
      inputSchema: {
        action: z.enum(['erc', 'drc', 'save', 'export_fab']),
        format: z.enum(['bom', 'gerber', 'netlist', 'pdf']).optional(),
        confirmAction: z.boolean().optional(),
      },
    },
    async ({ action, format, confirmAction }) => {
      try {
        if ((action === 'save' || action === 'export_fab') && !confirmAction) {
          return jsonResult(
            {
              ok: false,
              reason: 'CONFIRM_ACTION_REQUIRED',
              message: `Action "${action}" requires confirmAction=true.`,
            },
            true,
          );
        }

        const methodMap = {
          erc: 'erc.run',
          drc: 'drc.run',
          save: 'document.save',
          export_fab: 'export.fab',
        } as const;

        const result = await bridge.request(
          methodMap[action],
          action === 'export_fab' ? { format: format ?? 'gerber' } : undefined,
          action === 'export_fab' ? 60_000 : 30_000,
        );
        return jsonResult(result);
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );

  // 17. ee_audit_live_schematic
  server.registerTool(
    'ee_audit_live_schematic',
    {
      description:
        'Audit a live EasyEDA Pro schematic (or an offline LiveSchematicSnapshot) for EE drafting quality: pin-stub soup, horizontal power passives, IC GND label walls, NC net shorts, component/label/wire collisions, 4-way junctions, sheet/title-block overflow, and optional PADS (.asc) netlist parity diff.',
      inputSchema: {
        snapshot: LiveSchematicSnapshotSchema.optional(),
        paper: z.enum(['A4', 'A3', 'A2']).optional(),
        maxStubSoupRatio: z.number().min(0).max(1).optional(),
        baselineNetlist: z.string().optional(),
        candidateNetlist: z.string().optional(),
        pinContracts: z.array(PinContractSchema).optional(),
      },
    },
    async ({ snapshot, paper, maxStubSoupRatio, baselineNetlist, candidateNetlist, pinContracts }) => {
      try {
        const targetSnapshot = snapshot
          ? (snapshot as LiveSchematicSnapshot)
          : ((await bridge.request('schematic.read_snapshot', undefined, 30_000)) as LiveSchematicSnapshot);
        const report = auditLiveSchematic(targetSnapshot, {
          paper,
          maxStubSoupRatio,
        });
        const pinContractDiagnostics =
          pinContracts && pinContracts.length > 0
            ? runLivePinContractChecks(targetSnapshot.components, pinContracts as PinContract[])
            : [];
        const netlistParity =
          baselineNetlist && candidateNetlist
            ? diffPadsNetlists(baselineNetlist, candidateNetlist)
            : undefined;
        const mergedDiagnostics =
          pinContractDiagnostics.length > 0
            ? [...report.diagnostics, ...pinContractDiagnostics]
            : report.diagnostics;
        const errorCount = mergedDiagnostics.filter((d) => d.severity === 'error').length;
        const warningCount = mergedDiagnostics.filter((d) => d.severity === 'warning').length;
        const infoCount = mergedDiagnostics.filter((d) => d.severity === 'info').length;
        const pinContractHasError = pinContractDiagnostics.some((d) => d.severity === 'error');
        return jsonResult({
          ...report,
          passed: report.passed && !pinContractHasError,
          errorCount,
          warningCount,
          infoCount,
          diagnostics: mergedDiagnostics,
          ...(pinContractDiagnostics.length > 0 ? { pinContractDiagnostics } : {}),
          ...(netlistParity ? { netlistParity } : {}),
        });
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );

  // 18. ee_batch_pcb_ops
  server.registerTool(
    'ee_batch_pcb_ops',
    {
      description:
        'Execute up to 1000 PCB operations (move_component, swap_bom_code, replace_footprint with pinRemap, cleanup_silk on standalone PCB strings or NameX/NameY designators — fails closed with FOOTPRINT_DESIGNATOR_UNSUPPORTED_RUNTIME when EasyEDA 4.1.128 locks footprint-bound designators, delete_primitives, add_track, add_via, add_text, modify_text, list_teardrops, delete_teardrops, drc, plus dryRun, optional .epro disk SHA-256 verification, and post-batch hooks rebuild_pours/save) in a single transactional batch inside EasyEDA Pro with optional JSONL IdempotencyJournal resume, post-batch hooks outside rollback scope, and automatic rollback on failure.',
      inputSchema: {
        ops: z.array(PcbBatchOpSchema).min(1).max(1000),
        confirmWrite: z.boolean(),
        dryRun: z.boolean().optional(),
        stopOnError: z.boolean().optional(),
        rollbackOnError: z.boolean().optional(),
        onSuccess: z.array(z.enum(['rebuild_pours', 'save'])).optional(),
        journalPath: z.string().min(1).optional(),
        boardUuid: z.string().min(1).optional(),
        batchId: z.string().min(1).optional(),
        eproPath: z.string().min(1).optional(),
      },
    },
    async ({
      ops,
      confirmWrite,
      dryRun,
      stopOnError,
      rollbackOnError,
      onSuccess,
      journalPath,
      boardUuid,
      batchId,
      eproPath,
    }) => {
      try {
        if (!dryRun && !confirmWrite) {
          return jsonResult(
            {
              ok: false,
              applied: false,
              reason: 'CONFIRM_WRITE_REQUIRED',
              message: 'Set confirmWrite=true to execute ee_batch_pcb_ops (or dryRun=true to validate without writing).',
            },
            true,
          );
        }

        const useJournal = Boolean(!dryRun && journalPath && boardUuid);
        const journal = useJournal ? new IdempotencyJournal(journalPath!) : null;
        const prefix = batchId ?? 'pcb-batch';

        const skippedResults: PcbBatchOpResult[] = [];
        const pendingOps: IndexedPcbBatchOp[] = [];
        const opHashByIndex = new Map<number, string>();

        for (let i = 0; i < ops.length; i++) {
          const op = ops[i];
          if (journal && boardUuid) {
            const opHash = computeStepHash(boardUuid, `${prefix}:${i}`, op as Record<string, unknown>);
            opHashByIndex.set(i, opHash);
            if (journal.isCommitted(opHash)) {
              skippedResults.push({
                index: i,
                op: op.op,
                status: 'skipped_committed',
                detail: 'already committed in journal',
                durationMs: 0,
              });
              continue;
            }
          }
          pendingOps.push({ index: i, op });
        }

        if (pendingOps.length === 0) {
          const allSkipped: PcbBatchApplyResult = {
            ok: true,
            applied: true,
            totalOps: ops.length,
            executedCount: 0,
            okCount: 0,
            skippedCount: skippedResults.length,
            failedCount: 0,
            rolledBackCount: 0,
            rollbackErrors: [],
            totalDurationMs: 0,
            results: skippedResults,
          };
          return jsonResult(allSkipped);
        }

        const eproBefore = !dryRun && eproPath ? verifyEproSaveOnDisk(eproPath) : undefined;
        const remote = (await bridge.request(
          'pcb.batch_apply',
          {
            ops: pendingOps,
            ...(dryRun ? { dryRun: true } : {}),
            stopOnError: stopOnError ?? true,
            rollbackOnError: rollbackOnError ?? true,
            ...(onSuccess && onSuccess.length > 0 ? { onSuccess } : {}),
          },
          120_000,
        )) as PcbBatchApplyResult;
        const eproAfter = !dryRun && eproPath ? verifyEproSaveOnDisk(eproPath) : undefined;
        const eproVerification =
          eproBefore && eproAfter
            ? {
                before: eproBefore,
                after: eproAfter,
                changed:
                  Boolean(eproBefore.sha256 && eproAfter.sha256) &&
                  eproBefore.sha256 !== eproAfter.sha256,
              }
            : undefined;

        if (journal && boardUuid) {
          const shouldCommitOk = remote.ok || (rollbackOnError === false && remote.rolledBackCount === 0);
          for (const r of remote.results) {
            const opHash = opHashByIndex.get(r.index);
            if (!opHash) continue;
            if (r.status === 'ok' && shouldCommitOk) {
              journal.record(boardUuid, `${prefix}:${r.index}`, opHash, 'committed', r.detail);
            } else if (r.status === 'failed') {
              journal.record(boardUuid, `${prefix}:${r.index}`, opHash, 'failed', r.error);
            }
          }
        }

        const mergedResults = [...skippedResults, ...remote.results].sort(
          (a, b) => a.index - b.index,
        );
        const finalReport: PcbBatchApplyResult = {
          ...remote,
          ...(eproVerification ? { eproVerification } : {}),
          totalOps: ops.length,
          skippedCount: skippedResults.length,
          results: mergedResults,
        };

        return jsonResult(finalReport, !finalReport.ok);
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );

  // 19. ee_batch_sch_ops
  server.registerTool(
    'ee_batch_sch_ops',
    {
      description:
        'Execute up to 1000 schematic operations (delete_primitives, move_component with rotation/mirror, add_wire without false-positive crossing blocks, add_netflag, add_netport, add_rectangle, add_text, modify_text, add_junction, add_noconnect, erc, plus dryRun, readback delta verification, text neutralization fallback, revertToSnapshot, and post-batch hooks erc/audit/save) in a single transactional batch inside EasyEDA Pro with LIFO rollback and optional JSONL IdempotencyJournal resume.',
      inputSchema: {
        ops: z.array(SchBatchOpSchema).min(1).max(1000).optional(),
        revertToSnapshot: LiveSchematicSnapshotSchema.optional(),
        confirmWrite: z.boolean(),
        dryRun: z.boolean().optional(),
        verifyReadbackDelta: z.boolean().optional(),
        settleMs: z.number().int().min(0).max(10000).optional(),
        neutralizeTextOnFailure: z.boolean().optional(),
        stopOnError: z.boolean().optional(),
        rollbackOnError: z.boolean().optional(),
        onSuccess: z.array(SchPostBatchHookSchema).optional(),
        journalPath: z.string().min(1).optional(),
        sheetUuid: z.string().min(1).optional(),
        batchId: z.string().min(1).optional(),
      },
    },
    async ({
      ops,
      revertToSnapshot,
      confirmWrite,
      dryRun,
      verifyReadbackDelta,
      settleMs,
      neutralizeTextOnFailure,
      stopOnError,
      rollbackOnError,
      onSuccess,
      journalPath,
      sheetUuid,
      batchId,
    }) => {
      try {
        if (!dryRun && !confirmWrite) {
          return jsonResult(
            {
              ok: false,
              applied: false,
              reason: 'CONFIRM_WRITE_REQUIRED',
              message: 'Set confirmWrite=true to execute ee_batch_sch_ops (or dryRun=true to validate without writing).',
            },
            true,
          );
        }

        if (!revertToSnapshot && (!ops || ops.length === 0)) {
          return jsonResult(
            {
              ok: false,
              applied: false,
              reason: 'OPS_OR_REVERT_REQUIRED',
              message: 'Provide either ops[] or revertToSnapshot.',
            },
            true,
          );
        }

        const safeOps = ops ?? [];
        const useJournal = Boolean(!dryRun && !revertToSnapshot && journalPath && sheetUuid);
        const journal = useJournal ? new IdempotencyJournal(journalPath!) : null;
        const prefix = batchId ?? 'sch-batch';

        const skippedResults: SchBatchOpResult[] = [];
        const pendingOps: IndexedSchBatchOp[] = [];
        const opHashByIndex = new Map<number, string>();

        for (let i = 0; i < safeOps.length; i++) {
          const op = safeOps[i];
          if (journal && sheetUuid) {
            const opHash = computeStepHash(sheetUuid, `${prefix}:${i}`, op as Record<string, unknown>);
            opHashByIndex.set(i, opHash);
            if (journal.isCommitted(opHash)) {
              skippedResults.push({
                index: i,
                op: op.op,
                status: 'skipped_committed',
                detail: 'already committed in journal',
                durationMs: 0,
              });
              continue;
            }
          }
          pendingOps.push({ index: i, op });
        }

        if (!revertToSnapshot && pendingOps.length === 0) {
          const allSkipped: SchBatchApplyResult = {
            ok: true,
            applied: true,
            totalOps: safeOps.length,
            executedCount: 0,
            okCount: 0,
            skippedCount: skippedResults.length,
            failedCount: 0,
            rolledBackCount: 0,
            rollbackErrors: [],
            totalDurationMs: 0,
            results: skippedResults,
          };
          return jsonResult(allSkipped);
        }

        const remote = (await bridge.request(
          'schematic.batch_apply',
          {
            ...(pendingOps.length > 0 ? { ops: pendingOps } : {}),
            ...(revertToSnapshot ? { revertToSnapshot } : {}),
            ...(dryRun ? { dryRun: true } : {}),
            ...(verifyReadbackDelta !== undefined ? { verifyReadbackDelta } : {}),
            ...(settleMs !== undefined ? { settleMs } : {}),
            ...(neutralizeTextOnFailure ? { neutralizeTextOnFailure: true } : {}),
            stopOnError: stopOnError ?? true,
            rollbackOnError: rollbackOnError ?? true,
            ...(onSuccess && onSuccess.length > 0 ? { onSuccess } : {}),
          },
          120_000,
        )) as SchBatchApplyResult;

        // If onSuccess included 'audit', evaluate the captured snapshot via auditLiveSchematic
        if (remote.hookResults) {
          for (const hr of remote.hookResults) {
            if (
              hr.hook === 'audit' &&
              hr.ok &&
              hr.data &&
              typeof hr.data === 'object' &&
              'snapshot' in (hr.data as Record<string, unknown>)
            ) {
              const snap = (hr.data as { snapshot: LiveSchematicSnapshot }).snapshot;
              const auditReport = auditLiveSchematic(snap);
              hr.detail = `grade=${auditReport.grade} score=${auditReport.score} errors=${auditReport.errorCount} warnings=${auditReport.warningCount}`;
              hr.data = {
                grade: auditReport.grade,
                score: auditReport.score,
                passed: auditReport.passed,
                errorCount: auditReport.errorCount,
                warningCount: auditReport.warningCount,
                metrics: auditReport.metrics,
              };
            }
          }
        }

        if (journal && sheetUuid) {
          const shouldCommitOk = remote.ok || (rollbackOnError === false && remote.rolledBackCount === 0);
          for (const r of remote.results) {
            const opHash = opHashByIndex.get(r.index);
            if (!opHash) continue;
            if (r.status === 'ok' && shouldCommitOk) {
              journal.record(sheetUuid, `${prefix}:${r.index}`, opHash, 'committed', r.detail);
            } else if (r.status === 'failed') {
              journal.record(sheetUuid, `${prefix}:${r.index}`, opHash, 'failed', r.error);
            }
          }
        }

        const mergedResults = [...skippedResults, ...remote.results].sort(
          (a, b) => a.index - b.index,
        );
        const finalReport: SchBatchApplyResult = {
          ...remote,
          totalOps: revertToSnapshot ? remote.totalOps : safeOps.length,
          skippedCount: skippedResults.length,
          results: mergedResults,
        };

        return jsonResult(finalReport, !finalReport.ok);
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );

  // 18. ee_audit_live_pcb
  server.registerTool(
    'ee_audit_live_pcb',
    {
      description:
        'Read-only deterministic arc-aware PCB audit: silk-to-pad overlap & clearance, copper % in keepout zones across layers (honestly reporting pour_island_unavailable when live pour islands are absent), named net-pair clearance, exact arc-aware diff-pair length/skew, board outline bbox + concave notches/cutouts, pads outside outline, via counts & via-in-pad, plus raw-vs-clean diagnostics.',
      inputSchema: {
        snapshot: PcbLiveGeometrySnapshotSchema.optional(),
        expectedProjectUuid: z.string().min(1).optional(),
        silkPadMinClearanceMm: z.number().nonnegative().optional(),
        silkOverhangAllow: z.array(z.string()).optional(),
        keepoutZones: z.array(PcbKeepoutZoneInputSchema).optional(),
        clearancePairs: z.array(PcbClearancePairInputSchema).optional(),
        diffPairs: z.array(PcbDiffPairInputSchema).optional(),
        schematicNetlist: z.string().optional(),
        ignoreParityRefs: z.array(z.string()).optional(),
      },
    },
    async ({
      snapshot,
      expectedProjectUuid,
      silkPadMinClearanceMm,
      silkOverhangAllow,
      keepoutZones,
      clearancePairs,
      diffPairs,
      schematicNetlist,
      ignoreParityRefs,
    }) => {
      try {
        const targetSnapshot = snapshot
          ? (snapshot as PcbLiveGeometrySnapshot)
          : ((await bridge.request(
              'pcb.read_geometry',
              expectedProjectUuid ? { expectedProjectUuid } : undefined,
              30_000,
            )) as PcbLiveGeometrySnapshot);

        if (
          expectedProjectUuid &&
          snapshot &&
          targetSnapshot.projectUuid &&
          targetSnapshot.projectUuid !== expectedProjectUuid
        ) {
          return jsonResult(
            {
              ok: false,
              code: 'PROJECT_IDENTITY_MISMATCH',
              message: `Expected project ${expectedProjectUuid}, got ${targetSnapshot.projectUuid}`,
            },
            true,
          );
        }

        const report = auditLivePcb(targetSnapshot, {
          expectedProjectUuid,
          silkPadMinClearanceMm,
          silkOverhangAllow,
          keepoutZones,
          clearancePairs,
          diffPairs,
        });
        if (schematicNetlist) {
          const parityRes = diffPadsNetlistAgainstPcbPads(
            schematicNetlist,
            targetSnapshot.pads,
            ignoreParityRefs,
          );
          const mergedDiags = [...report.diagnostics, ...parityRes.diagnostics];
          return jsonResult({
            ...report,
            ok: !mergedDiags.some((d) => d.severity === 'error'),
            schematicPcbParity: parityRes.parity,
            diagnostics: mergedDiags,
          });
        }
        return jsonResult(report);
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );

  // 19. ee_export_bundle
  server.registerTool(
    'ee_export_bundle',
    {
      description:
        'Export and verify a JLCPCB fabrication bundle in one call (Gerber, BOM, PnP, netlist, PDF diagnosis), generate JLC-ready bom_jlc.csv & cpl_jlc.csv, compute SHA-256 manifest, diff against an optional baseline directory, and verify .epro / companion board hashes.',
      inputSchema: {
        outputDir: z.string().min(1),
        source: z.enum(['live', 'existing_dir']).optional(),
        sourceDir: z.string().min(1).optional(),
        formats: z.array(z.enum(['gerber', 'bom', 'pnp', 'netlist', 'pdf'])).optional(),
        layerCount: z.union([z.literal(2), z.literal(4)]).optional(),
        generateJlcCsv: z.boolean().optional(),
        baselineDir: z.string().min(1).optional(),
        eproPath: z.string().min(1).optional(),
        expectedEproSha256: z.string().min(1).optional(),
        boardBHashCheck: z
          .object({
            filePath: z.string().min(1),
            expectedSha256: z.string().min(1),
          })
          .optional(),
      },
    },
    async ({
      outputDir,
      source,
      sourceDir,
      formats,
      layerCount,
      generateJlcCsv,
      baselineDir,
      eproPath,
      expectedEproSha256,
      boardBHashCheck,
    }) => {
      try {
        const mode = source ?? (sourceDir ? 'existing_dir' : 'live');
        const payloads: LiveExportPayload[] = [];

        let requestedFormats: ExportBundleFormat[] | undefined;

        if (mode === 'live') {
          requestedFormats =
            formats && formats.length > 0 ? formats : ['gerber', 'bom', 'pnp', 'netlist', 'pdf'];
          for (const fmt of requestedFormats) {
            try {
              const res = (await bridge.request('export.fab', { format: fmt }, 60_000)) as Record<
                string,
                unknown
              >;
              payloads.push({
                format: fmt,
                fileName: typeof res.fileName === 'string' ? res.fileName : undefined,
                base64: typeof res.base64 === 'string' ? res.base64 : undefined,
                text: typeof res.text === 'string' ? res.text : undefined,
                csv: typeof res.csv === 'string' ? res.csv : undefined,
                exported: typeof res.exported === 'boolean' ? res.exported : undefined,
                apiPresent:
                  res.apiPresent && typeof res.apiPresent === 'object'
                    ? (res.apiPresent as Record<string, boolean>)
                    : undefined,
                error: typeof res.error === 'string' ? res.error : undefined,
                hint: typeof res.hint === 'string' ? res.hint : undefined,
              });
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (fmt === 'pdf') {
                payloads.push({
                  format: 'pdf',
                  exported: false,
                  error: msg,
                  hint: 'Export PDF manually via EasyEDA Pro GUI (File -> Export -> PDF) if native getPdfFile fails on 4.1.128.',
                });
              } else {
                payloads.push({ format: fmt, error: msg });
              }
            }
          }
        }

        const report = buildExportBundle({
          outputDir,
          source: mode,
          sourceDir,
          payloads,
          ...(requestedFormats ? { requestedFormats } : {}),
          layerCount,
          generateJlcCsv,
          baselineDir,
          eproPath,
          expectedEproSha256,
          boardBHashCheck,
        });

        return jsonResult(report, !report.ok);
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );
}
