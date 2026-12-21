# Spec: Phase 13.2 + 13.3 + 13.4 — Batch Swap/Silk Ops, Save/Disk Probes, Compound Pad Parity, & `ee_export_bundle`

**Date:** 2026-12-21  
**Base Commit:** `1f7b90f` (live-verified on AGY Box v6.0–v6.5: 121/121 tests, Board B parity `40/40`, Board A parity `38/40 -> 44/44`, `ee_doctor` `4.1.128` ok)  
**Tool Count:** `18 -> 19` (only `ee_export_bundle` is a new MCP tool)  
**`.eext` Constraint:** Zero `zod`, `node:crypto`, or `node:fs` imports in any module bundled by `packages/extension/scripts/pack-eext.mjs`.

## 1. Compound Pad Name Parity Normalization (`USBC1` v6.3/v6.4 Gap)

- **Problem:** In v6.3/v6.4, Board A parity stalled at `42/44` because a connector (e.g. `USBC1`) exposed a compound pad token (`A1_B12`, `A4/B9`, `A1+B12`, `A1,B12`) while the counterpart netlist listed the split pins (`A1`, `B12`).
- **Fix:** In `diffPadsNetlistAgainstPcbPads`, build per-ref pin sets for both schematic `.asc` (`schPinsByRef`) and PCB pads (`pcbPinsByRef`).
- **Fail-Closed Rule:** Expand a compound pin token ONLY when:
  1. It contains `_`, `/`, `+`, or `,`,
  2. The raw compound token does NOT exist in the counterpart ref's pin set, AND
  3. **Every** non-empty split sub-token DOES exist in the counterpart ref's pin set.
- Otherwise keep the original token unchanged so genuine mismatches are never masked.
- Report expanded tokens explicitly in `schematicPcbParity.compoundPadsExpanded`.

## 2. P13.2 — `ee_batch_pcb_ops` Extensions & `dryRun`

No new MCP tool. Extends `PcbBatchOp` (zero-Zod in `packages/shared/src/pcbBatchTypes.ts`, Zod in `packages/shared/src/pcbBatchSchema.ts`) and `handlePcbBatchApply`:

1. **`dryRun: true`**: Validates all ops (component resolution, `expectedPadCount`, `pinRemap` completeness, silk-to-pad clearance) without calling mutating APIs (`modify`/`create`/`delete`). Returns `status: 'dry_run'`, `applied: false`, `ok: failedCount === 0`.
2. **`swap_bom_code`**:
   - Fields: `id?`, `ref?`, `lcsc`, `mpn?`, `manufacturer?`, `value?`, `expectedPadCount?`.
   - Verifies live pad count when `expectedPadCount` is supplied.
   - Snapshots previous `supplierId`, `manufacturerId`, `manufacturer`, `name`, `value` for LIFO rollback.
3. **`replace_footprint`**:
   - Fields: `id?`, `ref?`, `device: { libraryUuid, uuid }`, `x?`, `y?`, `rotation?`, `layer?`, `pinRemap: Record<string, string>`, `allowUnmappedOldPins?`.
   - Fails closed with `UNMAPPED_CONNECTED_PINS` if any connected old pad is missing from `pinRemap` (unless `allowUnmappedOldPins: true`).
   - Live flow: create new component first, set designator, remap pad nets via `pcb_PrimitivePad.modify` (honestly recording `remappedPads` and `unremappedPads`), then delete old component. LIFO rollback deletes the newly created component on failure (and warns honestly if old component was already deleted).
4. **`cleanup_silk`**:
   - Fields: `moves: Array<{ id?, ref?, x, y, rotation?, layer?, fontSize?, lineWidth?, visible? }>`, `minPadClearanceMil?` (default `6`), `abortOnClearanceViolation?` (default `true`).
   - Checks same-layer pad clearance bboxes `(x ± w/2 + clearance, y ± h/2 + clearance)` (`top=1`, `bottom=2`, `multi=11` checked against both).
   - Fails closed with `SILK_PAD_CLEARANCE_VIOLATION` on violation when `abortOnClearanceViolation !== false`.
   - Per-item LIFO rollback restores prior string properties.

## 3. P13.3 — Unified `document.save`, `saveCapabilities`, & `.epro` Disk Verification

No new MCP tool.

- **`probeSaveCapabilities(eda)`** in `edaHelpers.ts` checks `dmt_Pcb.save`, `dmt_Schematic.save`, `dmt_EditorControl.saveDocument`, `dmt_Project.save`, `pcb_PrimitivePour.rebuildAll`, and dirty-state getters (`isModified`, `hasUnsavedChanges`). When no dirty getter exists, returns `{ dirtyStateApiAvailable: false, dirty: null }` honestly.
- **`getEditorStatus(eda)`** attaches `saveCapabilities`, surfaced automatically by `ee_doctor`.
- **`trySaveDocument(eda)`** unifies `handlers.ts` (`case 'document.save'`) and `pcbBatchHandler.ts` (`runPostBatchHook('save')`). Tries document-specific save first, then `dmt_EditorControl.saveDocument`, then `dmt_Project.save`. Returns `{ saved, status: 'ok' | 'gui-required', documentType, attemptedCandidates, succeededCandidate?, detail }`.
- **`ee_doctor(eproPath?)`** optionally returns `eproDiskState` via `verifyEproSaveOnDisk(eproPath)`.
- **`ee_batch_pcb_ops(eproPath?, dryRun?)`** allows `dryRun=true` without `confirmWrite=true` (skipping journal), and when `eproPath` is passed in live mode records `eproVerification: { before, after, changed }`.

## 4. P13.4 — `ee_export_bundle` (19th MCP Tool)

Single-call fabrication export, JLC CSV normalization, SHA-256 manifest, baseline diff, `.epro`/companion-board hash guard, and structured PDF failure diagnosis.

- **Extension `export.fab`:**
  - Adds `format: 'pnp'` (tries `getPickAndPlaceFile` / `getCoordinateFile`, falls back to `pcb_PrimitiveComponent.getAll()` producing `Designator,Mid X,Mid Y,Layer,Rotation` in mm).
  - Wraps `format: 'pdf'` so missing/empty/throwing `sch_ManufactureData.getPdfFile` returns structured diagnosis `{ format: 'pdf', exported: false, apiPresent, error, hint }` instead of an opaque throw.
- **Node sidecar (`packages/sidecar/src/exportBundle.ts`):**
  - `generateJlcBomCsv`: groups rows by `(value, footprint, lcsc)` into `Comment,Designator,Footprint,LCSC Part #`.
  - `generateJlcCplCsv`: normalizes headers (`Designator,Mid X,Mid Y,Layer,Rotation`) and layer tokens (`T`/`TopLayer` -> `Top`, `B`/`BottomLayer` -> `Bottom`).
  - `diffExportBaselines`: compares file SHA-256s, BOM changes by designator, and PnP additions/removals/moves (`>0.01 mm` or `>0.1 deg`).
  - `buildExportBundle`: supports `source: 'live' | 'existing_dir'`, writes files into `outputDir`, generates `bom_jlc.csv` & `cpl_jlc.csv`, runs `verifyJlcpcbExportDir`, writes `bundle-manifest.json` with SHA-256 of every file, and validates optional `eproPath` / `expectedEproSha256` and `boardBHashCheck`.
- **MCP Tool `ee_export_bundle`:** Accepts `outputDir`, `source`, `sourceDir`, `formats`, `layerCount`, `generateJlcCsv`, `baselineDir`, `eproPath`, `expectedEproSha256`, `boardBHashCheck`.

## 5. Verification Gate

- `npm run build` (0 errors)
- `npm run typecheck` (0 errors)
- `npm test` (all suites & tests PASS, tool count assertion updated `18 -> 19`)
- `npm run demo:verify` (`[PASS] Errors: 0, Warnings: 0, Info: 0`)
- `npm run pack:eext` (clean standalone CJS + Node VM smoke check)
- Local commit on `main`; **push awaits explicit user ACC on diff**.
