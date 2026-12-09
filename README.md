# easyeda-ee-mcp

EE-grade schematic layout engine, circuit verifier, and MCP bridge for **EasyEDA Pro**.

Instead of letting an LLM guess raw `(x, y)` coordinates (which produces overlapping wires and "AI-looking" spaghetti schematics), the AI only emits a semantic **Schematic Blueprint** (functional blocks, verified parts, and nets). A deterministic Electrical Engineering layout engine then handles grid snapping, left-to-right signal flow, VCC-up / GND-down conventions, orthogonal routing, net labels, and anti-collision text placement.

## Architecture (Phase 1)

```text
AI Agent (Blueprint JSON: blocks, components, nets — NO X,Y coordinates)
   │
   ▼
@easyeda-ee-mcp/shared     → Zod-validated Schematic Blueprint DSL & Layout IR
   │
   ▼
@easyeda-ee-mcp/ee-layout  → Deterministic EE Layout Engine (100-mil grid)
                             + Publication-Grade EE SVG Renderer
```

## Commands

```bash
npm install
npm run build
npm run typecheck
npm test
npm run demo:svg
```
