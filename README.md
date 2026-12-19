# easyeda-ee-mcp

EE-grade schematic layout engine, live EE quality auditor, transactional batch schematic & PCB engines, circuit verifier, 0-lock PCB/BOM multi-agent sidecar for `oaslananka/easyeda-mcp-pro` (`v1.30.2`), **17-tool MCP server** (`stdio`), and EasyEDA Pro V4 connector (`.eext`) — **MIT licensed**.

Instead of letting an LLM guess raw `(x, y)` coordinates (which produces overlapping wires and "AI-looking" pin-stub soup), this project provides two complementary capabilities:

1. **Semantic EE Schematic Engine v2 + Live Quality Auditor (11 tools):** The AI emits a semantic **Schematic Blueprint** (functional blocks, verified parts, subcircuit `roleHint`s, and nets — zero raw `(x, y)` coordinates). A deterministic 100-mil Electrical Engineering layout engine handles multi-stage Left→Right signal flow, vertical voltage dividers, feedback bridges, ganged decoupling banks & IC GND collector buses, obstacle-aware orthogonal A* routing, `NoConnect` (`X`) flags, A4/A3/A2 sheet + title-block keepout, and 2-pass true-symbol `Y-up` placement in EasyEDA Pro 4.1.128. `ee_audit_live_schematic` scores any live or offline schematic (`0–100`, Grade `A–F`) against 11 EE drafting rules.
2. **0-Lock Multi-Agent PCB/BOM Sidecar (6 tools):** Runs 100% offline/parallel alongside `oaslananka/easyeda-mcp-pro v1.30.2` (port `49620`) without touching the serial EasyEDA bridge. Closes live LCSC stock & schematic-value-vs-MPN mismatch checks, PCB DFM/EMC geometry lint, RAM patch simulation + conflict detection + `oaslananka` call compilation, crash-safe JSONL idempotency journaling, and on-disk `.epro` / 4-layer Gerber ZIP verification.

## Architecture

```text
AI Agent (Blueprint JSON or BoardSnapshot — NO raw X,Y guessing)
   │
   ▼
@easyeda-ee-mcp/mcp-server  → 17 focused MCP tools (stdio) + WS Bridge (127.0.0.1:8765)
   │
   ├──▶ @easyeda-ee-mcp/shared       → Zod SchematicBlueprint DSL, LayoutIR, Bridge & Snapshot schemas
   ├──▶ @easyeda-ee-mcp/ee-layout    → Deterministic 100-mil EE Layout Engine + SVG Renderer
   ├──▶ @easyeda-ee-mcp/ee-verifier  → ERC rules, EE assertions (USB-C 5.1k, I2C, decoupling, LED) & Layout Lint
   ├──▶ @easyeda-ee-mcp/sidecar      → PCB DFM/EMC lint, LCSC live stock & MPN audit, RAM PatchSimulator, JSONL Journal, Disk Verifier
   └──▶ @easyeda-ee-mcp/extension    → EasyEDA Pro V4 Connector (.eext) with pin-exact readback
```

See also:
- [docs/agy-parallel-oaslananka-playbook.md](./docs/agy-parallel-oaslananka-playbook.md) — Parallel multi-agent workflow alongside `oaslananka v1.30.2`.
- [workflows/parallel_pcb_audit_patch.py](./workflows/parallel_pcb_audit_patch.py) — `run_workflow` script orchestrating 3 parallel specialist agents (`BOM_Protection_Agent`, `RF_EMC_Placement_Agent`, `Routing_DFM_Agent`).

## MCP Tool Reference (17 Tools)

### Core EE Schematic & Batch PCB/Schematic Tools (11)

| # | Tool | Mode | Description |
| :--- | :--- | :--- | :--- |
| 1 | `ee_doctor` | Offline | Check EasyEDA Pro WS bridge status (`ws://127.0.0.1:8765`), active project, and document info. |
| 2 | `ee_verify_schematic` | Offline | Run ERC rules + EE circuit assertions (USB-C 5.1k CC, I2C pull-ups, IC decoupling, LED resistor, EN/RST pull-up) + layout lint on a `SchematicBlueprint`. |
| 3 | `ee_layout_schematic` | Offline | Compute deterministic 100-mil grid EE layout (frames, L-to-R signal flow, VCC-up/GND-down, orthogonal wires, anti-collision labels). |
| 4 | `ee_render_svg` | Offline | Render EasyEDA-style schematic SVG preview (inline or saved to disk). |
| 5 | `ee_read_live_schematic` | `.eext` Bridge | Read structured pin-exact snapshot from open EasyEDA Pro schematic. |
| 6 | `ee_apply_schematic` | `.eext` Bridge | Verify + layout + write `SchematicBlueprint` to live EasyEDA Pro (`confirmWrite=true`, 0 errors required). |
| 7 | `ee_search_library` | `.eext` Bridge | Search components/devices in connected EasyEDA Pro / LCSC library. |
| 8 | `ee_run_checks_and_export` | `.eext` Bridge | Run native EasyEDA ERC/DRC, save, or export BOM/Gerber/Netlist/PDF (`confirmAction=true` for save/export). |
| 9 | `ee_audit_live_schematic` | Offline / `.eext` | Score a live EasyEDA schematic (or offline snapshot) `0–100` (Grade `A–F`) against 11 EE drafting rules, plus optional PADS (`.asc`) netlist topological parity diff (`baselineNetlist` vs `candidateNetlist`). |
| 10 | `ee_batch_pcb_ops` | `.eext` Bridge | Execute up to 1,000 PCB operations (`move_component`, `delete_primitives`, `add_track`, `add_via`, `add_text`, `modify_text`, `list_teardrops`, `delete_teardrops`, `drc`) in 1 transactional batch inside EasyEDA Pro (`120s` timeout) with LIFO rollback on failure, post-batch `onSuccess` hooks (`rebuild_pours`, `save` — automatically lifted outside rollback scope), and optional JSONL `IdempotencyJournal` resume. |
| 11 | `ee_batch_sch_ops` | `.eext` Bridge | Execute up to 1,000 schematic operations (`delete_primitives`, `move_component` with rotation/mirror, `add_wire` without false-positive crossing blocks, `add_netflag`, `add_netport`, `add_rectangle`, `add_text`, `add_junction`, `add_noconnect`, `erc`) in 1 transactional batch inside EasyEDA Pro (`120s` timeout) with LIFO rollback, post-batch `onSuccess` hooks (`erc`, `audit`, `save`), `sch_PrimitiveText.delete` readback probe, and optional JSONL `IdempotencyJournal` resume. |

### Multi-Agent PCB & BOM Sidecar Tools (6)

All 6 sidecar tools run **without touching the EasyEDA bridge**:

| # | Tool | Mode | Description |
| :--- | :--- | :--- | :--- |
| 12 | `sidecar_import_placement_context` | Offline | Convert raw `easyeda_pcb_placement_context` JSON (`oaslananka v1.30.2`) into a normalized `BoardSnapshot` (optionally merging `bomCsvPath` / `pickPlaceCsvPath`). |
| 13 | `sidecar_parse_jlcpcb_csvs` | Offline | Parse exported EasyEDA BOM CSV + Pick-and-Place CSV on disk into a `BoardSnapshot`. |
| 14 | `sidecar_audit_snapshot` | Offline / `.eext` / LCSC | Offline PCB DFM/EMC lint (pad-pair overlap & paste aperture including same-net, mirror-aware GTO/GBO silk bounds with allowlist, courtyard overlap, `90°` trace bends, `0.5 oz` inner-layer trace width, `>160 mil` decoupling cap distance, via-in-pad, `250 mil` lateral antenna keepout) + optional live `.eext` pad/silk enrichment (`enrichFromLiveBridge=true`) + header-tolerant fail-closed BOM/LCSC MPN audit & live LCSC stock check. |
| 15 | `sidecar_merge_and_simulate_patches` | Offline | Merge parallel `PatchPlan`s from specialist agents, detect inter-agent conflicts, simulate result in RAM, re-run linter, and compile ordered `oaslananka v1.30.2` tool calls. |
| 16 | `sidecar_journal_manage` | Offline | Crash-safe JSONL idempotency journal (`status`, `is_committed`, `record_commit`, `record_fail`) for resumable serial replay. |
| 17 | `sidecar_verify_disk_artifacts` | Offline | Verify physical `.epro` saves (ZIP magic, size, mtime, SHA-256 delta) or 2L/4L JLCPCB export directories (`GTL/G1/G2/GBL/GTS/GBS/GKO/DRL` + non-empty BOM/CPL CSVs). |

## Build & Verification

```bash
npm install
npm run build
npm run typecheck
npm test              # Runs 12 test suites / 72 Vitest tests
npm run demo:svg      # Generates EE-style SVG preview
npm run demo:verify   # Runs ERC + EE assertions on ESP32-S3 demo
npm run pack:eext     # Builds packages/extension/dist/easyeda-ee-mcp-bridge.eext
```

## Deployment & Quick Test on AGY Box

### 1. Clone / Pull & Build on AGY Box

```bash
git clone https://github.com/irsyadbana31/easyeda-ee-mcp.git ~/repos/easyeda-ee-mcp
# or if already cloned:
cd ~/repos/easyeda-ee-mcp && git pull origin main

npm install
npm run build
npm test
```

### 2. Register in AGY CLI (`agy mcp add`)

Choose the mode matching your workflow:

- **Mode A — Sidecar / Parallel Multi-Session Mode (alongside `oaslananka` on port `49620`):**
  Set `EASYEDA_EE_WS_PORT=0` so every parallel AGY session binds an ephemeral WebSocket port with zero `EADDRINUSE` collisions:

  ```bash
  agy mcp add easyeda-ee -e EASYEDA_EE_WS_PORT=0 -- node /path/to/easyeda-ee-mcp/packages/mcp-server/dist/cli.js
  ```

- **Mode B — Full `.eext` Schematic Bridge Mode (`127.0.0.1:8765`):**
  Uses the default port `8765` (does not conflict with `oaslananka`'s port `49620`; parallel AGY sessions automatically fall back to an ephemeral port on `EADDRINUSE` so offline/sidecar tools keep working):

  ```bash
  agy mcp add easyeda-ee -- node /path/to/easyeda-ee-mcp/packages/mcp-server/dist/cli.js
  ```

  Then in EasyEDA Pro V4:
  1. Open **Extensions Manager** -> **Import Extension**.
  2. Select `packages/extension/dist/easyeda-ee-mcp-bridge.eext`.
  3. Enable **Allow interactive with external** for **EasyEDA EE MCP Bridge**.
  4. Click **EE MCP Bridge -> Connect** in the Home, Schematic, or PCB header menu.

> **AGY Box Operational Notes:**
> - For headless AGY CLI runs, make sure `mcp(*)` is allowed in `~/.gemini/antigravity-cli/settings.json`.
> - Never `pkill` EasyEDA Pro Desktop — always close it gracefully so the extension/bridge state stays healthy.

### 3. Standard MCP Client JSON Config

For generic MCP clients (Claude Desktop, Cursor, VS Code, Codex, or manual `mcp_config.json`):

```json
{
  "mcpServers": {
    "easyeda-ee": {
      "command": "node",
      "args": ["/absolute/path/to/easyeda-ee-mcp/packages/mcp-server/dist/cli.js"],
      "env": {
        "EASYEDA_EE_WS_HOST": "127.0.0.1",
        "EASYEDA_EE_WS_PORT": "0",
        "EASYEDA_EE_WS_TOKEN": "optional-shared-secret"
      }
    }
  }
}
```

*(Set `"EASYEDA_EE_WS_PORT": "8765"` if connecting the `.eext` extension on the fixed default port.)*

### 4. 3-Step Smoke Test Checklist on AGY Box

1. **MCP Transport, EE Verifier & SVG Layout Engine (Offline):**
   - Call `ee_doctor` (confirms server & WS port bound)
   - Call `ee_verify_schematic` -> `ee_render_svg` on your `SchematicBlueprint`
2. **Sidecar Audit & Disk Artifact Verification (Offline + LCSC Stock):**
   - Call `sidecar_import_placement_context` (from `oaslananka v1.30.2`) or `sidecar_parse_jlcpcb_csvs`
   - Call `sidecar_audit_snapshot` with `checkLiveStock: true`
   - Call `sidecar_verify_disk_artifacts` on an existing `.epro` file or JLCPCB export directory
3. **Live `.eext` Schematic Bridge *(Optional, Mode B only)*:**
   - Call `ee_doctor` (verify `connected: true`) -> `ee_read_live_schematic`
