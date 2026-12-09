# easyeda-ee-mcp

EE-grade schematic layout engine, circuit verifier, 10-tool MCP server, and EasyEDA Pro V4 connector (`.eext`) — **MIT licensed**.

Instead of letting an LLM guess raw `(x, y)` coordinates (which produces overlapping wires and "AI-looking" spaghetti schematics), the AI only emits a semantic **Schematic Blueprint** (functional blocks, verified parts, and nets). A deterministic Electrical Engineering layout engine then handles grid snapping, left-to-right signal flow, VCC-up / GND-down conventions, orthogonal routing, net labels, and anti-collision text placement before writing pin-exact to EasyEDA Pro V4.

## Architecture

```text
AI Agent (Blueprint JSON: blocks, components, nets — NO X,Y coordinates)
   │
   ▼
@easyeda-ee-mcp/mcp-server  → 10 focused MCP tools (stdio) + WS Bridge (127.0.0.1:8765)
   │
   ├──▶ @easyeda-ee-mcp/ee-layout    → Deterministic 100-mil EE Layout Engine + SVG Renderer
   ├──▶ @easyeda-ee-mcp/ee-verifier  → ERC rules, EE assertions (USB-C 5.1k, I2C, decoupling, LED) & Layout Lint
   └──▶ @easyeda-ee-mcp/extension    → EasyEDA Pro V4 Connector (.eext) with pin-exact readback
```

## Quick Start

```bash
npm install
npm run build
npm run typecheck
npm test
npm run demo:svg      # Generates EE-style SVG preview
npm run demo:verify   # Runs ERC + EE assertions on ESP32-S3 demo
npm run pack:eext     # Builds packages/extension/dist/easyeda-ee-mcp-bridge.eext
```

### 1. Install the EasyEDA Pro Extension
1. Open EasyEDA Pro V4 -> **Extensions Manager** -> **Import Extension**.
2. Select `packages/extension/dist/easyeda-ee-mcp-bridge.eext`.
3. Enable **Allow interactive with external** for **EasyEDA EE MCP Bridge**.

### 2. Connect Your MCP Client
Add to your MCP client config (Claude Desktop, Cursor, VS Code, Codex, Antigravity):

```json
{
  "mcpServers": {
    "easyeda-ee": {
      "command": "node",
      "args": ["/absolute/path/to/easyeda-ee-mcp/packages/mcp-server/dist/cli.js"]
    }
  }
}
```
