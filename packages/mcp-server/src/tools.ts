import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  LiveSchematicSnapshotSchema,
  PcbBatchOpSchema,
  SchematicBlueprintSchema,
  parseBlueprint,
  type IndexedPcbBatchOp,
  type LiveSchematicSnapshot,
  type PcbBatchApplyResult,
  type PcbBatchOpResult,
  type SchematicBlueprint,
} from '@easyeda-ee-mcp/shared';
import { IdempotencyJournal, computeStepHash } from '@easyeda-ee-mcp/sidecar';
import { layoutSchematic, renderSchematicSvg } from '@easyeda-ee-mcp/ee-layout';
import {
  auditLiveSchematic,
  formatVerificationReport,
  verifySchematic,
} from '@easyeda-ee-mcp/ee-verifier';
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

const REFERENCE_BLUEPRINT: SchematicBlueprint = {
  title: 'ESP32-S3 Minimal Reference',
  revision: '1.0',
  author: 'easyeda-ee-mcp',
  blocks: [
    {
      id: 'power',
      title: 'Power Supply (5V to 3V3)',
      role: 'power',
      components: [
        {
          ref: 'U1',
          kind: 'ic',
          value: 'AP2112K-3.3',
          lcsc: 'C51118',
          roleHint: 'main',
          pins: [
            { number: '1', name: 'VIN', side: 'left', electricalType: 'power_in' },
            { number: '3', name: 'EN', side: 'left', electricalType: 'input' },
            { number: '5', name: 'VOUT', side: 'right', electricalType: 'power_out' },
            { number: '2', name: 'GND', side: 'bottom', electricalType: 'gnd' },
          ],
        },
        {
          ref: 'C1',
          kind: 'capacitor',
          value: '10uF',
          lcsc: 'C15850',
          roleHint: 'decoupling',
          pins: [
            { number: '1', name: '1', side: 'top', electricalType: 'passive' },
            { number: '2', name: '2', side: 'bottom', electricalType: 'passive' },
          ],
        },
        {
          ref: 'C2',
          kind: 'capacitor',
          value: '100nF',
          lcsc: 'C14663',
          roleHint: 'decoupling',
          pins: [
            { number: '1', name: '1', side: 'top', electricalType: 'passive' },
            { number: '2', name: '2', side: 'bottom', electricalType: 'passive' },
          ],
        },
      ],
    },
  ],
  nets: [
    {
      name: '+5V',
      kind: 'power',
      connections: [
        { ref: 'U1', pin: 'VIN' },
        { ref: 'U1', pin: 'EN' },
        { ref: 'C1', pin: '1' },
      ],
    },
    {
      name: '+3V3',
      kind: 'power',
      connections: [
        { ref: 'U1', pin: 'VOUT' },
        { ref: 'C2', pin: '1' },
      ],
    },
    {
      name: 'GND',
      kind: 'gnd',
      connections: [
        { ref: 'U1', pin: 'GND' },
        { ref: 'C1', pin: '2' },
        { ref: 'C2', pin: '2' },
      ],
    },
  ],
};

export function registerTools(server: McpServer, bridge: EasyEdaBridgeServer): void {
  // 1. ee_doctor
  server.registerTool(
    'ee_doctor',
    {
      description:
        'Check EasyEDA Pro WebSocket bridge connection status, active project, document type, and setup instructions.',
      inputSchema: {},
    },
    async () => {
      let status = bridge.getStatus();
      if (status.connected) {
        try {
          const live = (await bridge.request('status.get', undefined, 250)) as Record<string, unknown>;
          status = { ...status, ...live };
        } catch {
          // Fall back to cached hello sessionInfo if extension/mock does not reply to status.get
        }
      }
      return jsonResult({
        ...status,
        hint: status.connected
          ? 'Bridge is connected and ready.'
          : status.portConflictPort !== undefined
            ? `Port ${status.portConflictPort} is already owned by another easyeda-ee-mcp session; bound fallback ws://${status.host}:${status.port}. Offline EE & sidecar_* tools work normally in this session.`
            : `Waiting for EasyEDA Pro extension on ws://${status.host}:${status.port}. Open EasyEDA Pro -> EE MCP Bridge -> Connect.`,
      });
    },
  );

  // 2. ee_validate_blueprint
  server.registerTool(
    'ee_validate_blueprint',
    {
      description:
        'Validate a SchematicBlueprint JSON object against the schema (blocks, components, pins, nets) without requiring EasyEDA.',
      inputSchema: {
        blueprint: SchematicBlueprintSchema,
      },
    },
    async ({ blueprint }) => {
      try {
        const bp = parseBlueprint(blueprint);
        const componentCount = bp.blocks.reduce((sum, b) => sum + b.components.length, 0);
        return jsonResult({
          valid: true,
          title: bp.title,
          blockCount: bp.blocks.length,
          componentCount,
          netCount: bp.nets.length,
        });
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  );

  // 3. ee_verify_schematic
  server.registerTool(
    'ee_verify_schematic',
    {
      description:
        'Run Electrical Engineering verification (ERC rules, USB-C 5.1k CC, I2C pull-ups, IC decoupling, LED resistor, and layout lint) on a SchematicBlueprint.',
      inputSchema: {
        blueprint: SchematicBlueprintSchema,
        includeLayoutLint: z.boolean().optional(),
      },
    },
    async ({ blueprint, includeLayoutLint }) => {
      try {
        const report = verifySchematic(blueprint, { includeLayoutLint });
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

  // 6. ee_get_example_blueprint
  server.registerTool(
    'ee_get_example_blueprint',
    {
      description:
        'Return a minimal valid SchematicBlueprint example showing the exact JSON structure expected by ee_layout_schematic, ee_verify_schematic, and ee_apply_schematic.',
      inputSchema: {},
    },
    async () => jsonResult(REFERENCE_BLUEPRINT),
  );

  // 7. ee_read_live_schematic
  server.registerTool(
    'ee_read_live_schematic',
    {
      description:
        'Read a structured snapshot of the currently open schematic in EasyEDA Pro (components, pins, nets, active document).',
      inputSchema: {},
    },
    async () => {
      try {
        const result = await bridge.request('schematic.read_snapshot', undefined, 30_000);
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
        'Audit a live EasyEDA Pro schematic (or an offline LiveSchematicSnapshot) for EE drafting quality: pin-stub soup, horizontal power passives, IC GND label walls, NC net shorts, component/label/wire collisions, 4-way junctions, and sheet/title-block overflow.',
      inputSchema: {
        snapshot: LiveSchematicSnapshotSchema.optional(),
        paper: z.enum(['A4', 'A3', 'A2']).optional(),
        maxStubSoupRatio: z.number().min(0).max(1).optional(),
      },
    },
    async ({ snapshot, paper, maxStubSoupRatio }) => {
      try {
        const targetSnapshot = snapshot
          ? (snapshot as LiveSchematicSnapshot)
          : ((await bridge.request('schematic.read_snapshot', undefined, 30_000)) as LiveSchematicSnapshot);
        const report = auditLiveSchematic(targetSnapshot, {
          paper,
          maxStubSoupRatio,
        });
        return jsonResult(report);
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
        'Execute up to 1000 PCB operations (move_component, delete_primitives, add_track, add_via, add_text, modify_text, rebuild_pours, drc, save) in a single transactional batch inside EasyEDA Pro with optional JSONL IdempotencyJournal resume and automatic rollback on failure.',
      inputSchema: {
        ops: z.array(PcbBatchOpSchema).min(1).max(1000),
        confirmWrite: z.boolean(),
        stopOnError: z.boolean().optional(),
        rollbackOnError: z.boolean().optional(),
        journalPath: z.string().min(1).optional(),
        boardUuid: z.string().min(1).optional(),
        batchId: z.string().min(1).optional(),
      },
    },
    async ({
      ops,
      confirmWrite,
      stopOnError,
      rollbackOnError,
      journalPath,
      boardUuid,
      batchId,
    }) => {
      try {
        if (!confirmWrite) {
          return jsonResult(
            {
              ok: false,
              applied: false,
              reason: 'CONFIRM_WRITE_REQUIRED',
              message: 'Set confirmWrite=true to execute ee_batch_pcb_ops.',
            },
            true,
          );
        }

        const useJournal = Boolean(journalPath && boardUuid);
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

        const remote = (await bridge.request(
          'pcb.batch_apply',
          {
            ops: pendingOps,
            stopOnError: stopOnError ?? true,
            rollbackOnError: rollbackOnError ?? true,
          },
          120_000,
        )) as PcbBatchApplyResult;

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
}
