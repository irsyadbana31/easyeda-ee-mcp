import type {
  LayoutResult,
  NetLabel,
  PlacedComponent,
  PlacedPin,
  PowerSymbol,
} from '@easyeda-ee-mcp/shared';

function esc(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderPinStub(pin: PlacedPin): string {
  const { bodyPoint: b, tipPoint: t } = pin;
  return `<line x1="${b.x}" y1="${b.y}" x2="${t.x}" y2="${t.y}" stroke="#8b1a1a" stroke-width="1.5" />`;
}

function renderTwoPinSymbol(comp: PlacedComponent): string {
  const { body, kind, orientation, pins } = comp;
  const cx = body.x + body.width / 2;
  const cy = body.y + body.height / 2;
  const parts: string[] = [];

  for (const p of pins) {
    parts.push(renderPinStub(p));
  }

  if (kind === 'resistor') {
    if (orientation === 'vertical') {
      const y0 = body.y;
      const d = [
        `M ${cx} ${y0}`,
        `L ${cx} ${y0 + 6}`,
        `L ${cx + 5} ${y0 + 10}`,
        `L ${cx - 5} ${y0 + 16}`,
        `L ${cx + 5} ${y0 + 22}`,
        `L ${cx - 5} ${y0 + 28}`,
        `L ${cx + 5} ${y0 + 34}`,
        `L ${cx} ${y0 + 36}`,
        `L ${cx} ${y0 + 40}`,
      ].join(' ');
      parts.push(`<path d="${d}" fill="none" stroke="#8b1a1a" stroke-width="1.8" stroke-linejoin="round" />`);
    } else {
      const x0 = body.x;
      const d = [
        `M ${x0} ${cy}`,
        `L ${x0 + 6} ${cy}`,
        `L ${x0 + 10} ${cy - 5}`,
        `L ${x0 + 16} ${cy + 5}`,
        `L ${x0 + 22} ${cy - 5}`,
        `L ${x0 + 28} ${cy + 5}`,
        `L ${x0 + 34} ${cy - 5}`,
        `L ${x0 + 36} ${cy}`,
        `L ${x0 + 40} ${cy}`,
      ].join(' ');
      parts.push(`<path d="${d}" fill="none" stroke="#8b1a1a" stroke-width="1.8" stroke-linejoin="round" />`);
    }
  } else if (kind === 'capacitor' || kind === 'cap_polarized') {
    if (orientation === 'vertical') {
      const y1 = body.y + 16;
      const y2 = body.y + 24;
      parts.push(`<line x1="${cx}" y1="${body.y}" x2="${cx}" y2="${y1}" stroke="#8b1a1a" stroke-width="1.6" />`);
      parts.push(`<line x1="${cx - 9}" y1="${y1}" x2="${cx + 9}" y2="${y1}" stroke="#8b1a1a" stroke-width="2.2" />`);
      parts.push(`<line x1="${cx - 9}" y1="${y2}" x2="${cx + 9}" y2="${y2}" stroke="#8b1a1a" stroke-width="2.2" />`);
      parts.push(`<line x1="${cx}" y1="${y2}" x2="${cx}" y2="${body.y + body.height}" stroke="#8b1a1a" stroke-width="1.6" />`);
      if (kind === 'cap_polarized') {
        parts.push(`<text x="${cx - 8}" y="${y1 - 4}" font-size="9" fill="#8b1a1a" font-weight="bold">+</text>`);
      }
    } else {
      const x1 = body.x + 16;
      const x2 = body.x + 24;
      parts.push(`<line x1="${body.x}" y1="${cy}" x2="${x1}" y2="${cy}" stroke="#8b1a1a" stroke-width="1.6" />`);
      parts.push(`<line x1="${x1}" y1="${cy - 9}" x2="${x1}" y2="${cy + 9}" stroke="#8b1a1a" stroke-width="2.2" />`);
      parts.push(`<line x1="${x2}" y1="${cy - 9}" x2="${x2}" y2="${cy + 9}" stroke="#8b1a1a" stroke-width="2.2" />`);
      parts.push(`<line x1="${x2}" y1="${cy}" x2="${body.x + body.width}" y2="${cy}" stroke="#8b1a1a" stroke-width="1.6" />`);
    }
  } else if (kind === 'led' || kind === 'diode' || kind === 'tvs') {
    if (orientation === 'vertical') {
      const topY = body.y + 12;
      const botY = body.y + 28;
      parts.push(`<line x1="${cx}" y1="${body.y}" x2="${cx}" y2="${topY}" stroke="#8b1a1a" stroke-width="1.6" />`);
      parts.push(`<polygon points="${cx - 7},${topY} ${cx + 7},${topY} ${cx},${botY}" fill="#fffdf5" stroke="#8b1a1a" stroke-width="1.8" />`);
      parts.push(`<line x1="${cx - 7}" y1="${botY}" x2="${cx + 7}" y2="${botY}" stroke="#8b1a1a" stroke-width="2" />`);
      parts.push(`<line x1="${cx}" y1="${botY}" x2="${cx}" y2="${body.y + body.height}" stroke="#8b1a1a" stroke-width="1.6" />`);
      if (kind === 'led') {
        parts.push(`<path d="M ${cx + 9} ${topY + 4} l 5 -4 m -2 0 l 2 0 l 0 2" stroke="#16a34a" stroke-width="1.2" fill="none" />`);
        parts.push(`<path d="M ${cx + 9} ${topY + 10} l 5 -4 m -2 0 l 2 0 l 0 2" stroke="#16a34a" stroke-width="1.2" fill="none" />`);
      }
    } else {
      const lx = body.x + 12;
      const rx = body.x + 28;
      parts.push(`<line x1="${body.x}" y1="${cy}" x2="${lx}" y2="${cy}" stroke="#8b1a1a" stroke-width="1.6" />`);
      parts.push(`<polygon points="${lx},${cy - 7} ${lx},${cy + 7} ${rx},${cy}" fill="#fffdf5" stroke="#8b1a1a" stroke-width="1.8" />`);
      parts.push(`<line x1="${rx}" y1="${cy - 7}" x2="${rx}" y2="${cy + 7}" stroke="#8b1a1a" stroke-width="2" />`);
      parts.push(`<line x1="${rx}" y1="${cy}" x2="${body.x + body.width}" y2="${cy}" stroke="#8b1a1a" stroke-width="1.6" />`);
    }
  } else {
    // Inductor or generic 2-pin fallback
    parts.push(`<rect x="${body.x + 3}" y="${body.y + 3}" width="${body.width - 6}" height="${body.height - 6}" fill="#fffdf5" stroke="#8b1a1a" stroke-width="1.6" />`);
  }

  return parts.join('\n');
}

function renderBoxComponent(comp: PlacedComponent): string {
  const { body, pins } = comp;
  const parts: string[] = [];

  parts.push(
    `<rect x="${body.x}" y="${body.y}" width="${body.width}" height="${body.height}" rx="2" fill="#fffdf5" stroke="#8b1a1a" stroke-width="1.8" />`,
  );

  for (const pin of pins) {
    parts.push(renderPinStub(pin));
    const bx = pin.bodyPoint.x;
    const by = pin.bodyPoint.y;

    if (pin.side === 'left') {
      parts.push(`<text x="${bx + 4}" y="${by + 3}" font-size="8.5" fill="#1e293b" text-anchor="start">${esc(pin.name)}</text>`);
      parts.push(`<text x="${bx - 5}" y="${by - 3}" font-size="7.5" fill="#64748b" text-anchor="end">${esc(pin.number)}</text>`);
    } else if (pin.side === 'right') {
      parts.push(`<text x="${bx - 4}" y="${by + 3}" font-size="8.5" fill="#1e293b" text-anchor="end">${esc(pin.name)}</text>`);
      parts.push(`<text x="${bx + 5}" y="${by - 3}" font-size="7.5" fill="#64748b" text-anchor="start">${esc(pin.number)}</text>`);
    } else if (pin.side === 'top') {
      parts.push(`<text x="${bx}" y="${by + 11}" font-size="8" fill="#1e293b" text-anchor="middle">${esc(pin.name)}</text>`);
      parts.push(`<text x="${bx + 4}" y="${by - 4}" font-size="7.5" fill="#64748b" text-anchor="start">${esc(pin.number)}</text>`);
    } else {
      parts.push(`<text x="${bx}" y="${by - 4}" font-size="8" fill="#1e293b" text-anchor="middle">${esc(pin.name)}</text>`);
      parts.push(`<text x="${bx + 4}" y="${by + 10}" font-size="7.5" fill="#64748b" text-anchor="start">${esc(pin.number)}</text>`);
    }
  }

  return parts.join('\n');
}

function renderPowerSymbol(sym: PowerSymbol): string {
  if (sym.kind === 'vcc') {
    const barY = sym.y - 8;
    return [
      `<g class="power-vcc">`,
      `  <line x1="${sym.x}" y1="${sym.y}" x2="${sym.x}" y2="${barY}" stroke="#b91c1c" stroke-width="1.6" />`,
      `  <line x1="${sym.x - 8}" y1="${barY}" x2="${sym.x + 8}" y2="${barY}" stroke="#b91c1c" stroke-width="2.2" />`,
      `  <text x="${sym.x}" y="${barY - 4}" font-size="9.5" font-weight="bold" fill="#b91c1c" text-anchor="middle">${esc(sym.net)}</text>`,
      `</g>`,
    ].join('\n');
  }

  const y1 = sym.y + 6;
  return [
    `<g class="power-gnd">`,
    `  <line x1="${sym.x}" y1="${sym.y}" x2="${sym.x}" y2="${y1}" stroke="#0f766e" stroke-width="1.6" />`,
    `  <line x1="${sym.x - 9}" y1="${y1}" x2="${sym.x + 9}" y2="${y1}" stroke="#0f766e" stroke-width="1.8" />`,
    `  <line x1="${sym.x - 6}" y1="${y1 + 4}" x2="${sym.x + 6}" y2="${y1 + 4}" stroke="#0f766e" stroke-width="1.6" />`,
    `  <line x1="${sym.x - 3}" y1="${y1 + 8}" x2="${sym.x + 3}" y2="${y1 + 8}" stroke="#0f766e" stroke-width="1.4" />`,
    `</g>`,
  ].join('\n');
}

function renderNetLabel(lbl: NetLabel): string {
  const w = Math.max(28, lbl.net.length * 6 + 10);
  const h = 14;
  const half = h / 2;

  if (lbl.direction === 'right') {
    const pts = `${lbl.x},${lbl.y} ${lbl.x + 6},${lbl.y - half} ${lbl.x + 6 + w},${lbl.y - half} ${lbl.x + 6 + w},${lbl.y + half} ${lbl.x + 6},${lbl.y + half}`;
    return [
      `<g class="net-label">`,
      `  <polygon points="${pts}" fill="#eff6ff" stroke="#1d4ed8" stroke-width="1.1" />`,
      `  <text x="${lbl.x + 9}" y="${lbl.y + 3}" font-size="8.5" font-weight="600" fill="#1e3a8a" text-anchor="start">${esc(lbl.net)}</text>`,
      `</g>`,
    ].join('\n');
  }

  const pts = `${lbl.x},${lbl.y} ${lbl.x - 6},${lbl.y - half} ${lbl.x - 6 - w},${lbl.y - half} ${lbl.x - 6 - w},${lbl.y + half} ${lbl.x - 6},${lbl.y + half}`;
  return [
    `<g class="net-label">`,
    `  <polygon points="${pts}" fill="#eff6ff" stroke="#1d4ed8" stroke-width="1.1" />`,
    `  <text x="${lbl.x - 9}" y="${lbl.y + 3}" font-size="8.5" font-weight="600" fill="#1e3a8a" text-anchor="end">${esc(lbl.net)}</text>`,
    `</g>`,
  ].join('\n');
}

export function renderSchematicSvg(layout: LayoutResult): string {
  const { width: W, height: H } = layout.sheet;
  const tbW = 300;
  const tbH = 68;
  const tbX = W - 24 - tbW;
  const tbY = H - 24 - tbH;

  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="font-family: 'JetBrains Mono', 'Consolas', monospace; background: #fcfcfa;">`,
    `  <defs>`,
    `    <pattern id="grid-100mil" width="10" height="10" patternUnits="userSpaceOnUse">`,
    `      <circle cx="0" cy="0" r="0.6" fill="#cbd5e1" />`,
    `    </pattern>`,
    `  </defs>`,
    `  <rect x="0" y="0" width="${W}" height="${H}" fill="#fcfcfa" />`,
    `  <rect x="24" y="24" width="${W - 48}" height="${H - 48}" fill="url(#grid-100mil)" stroke="#334155" stroke-width="1.5" />`,
    `  <rect x="18" y="18" width="${W - 36}" height="${H - 36}" fill="none" stroke="#334155" stroke-width="0.8" />`,
  ];

  // Functional block frames
  for (const b of layout.blocks) {
    lines.push(
      `  <g class="block-frame" data-block="${esc(b.id)}">`,
      `    <rect x="${b.rect.x}" y="${b.rect.y}" width="${b.rect.width}" height="${b.rect.height}" rx="6" fill="#f8fafc" fill-opacity="0.7" stroke="#94a3b8" stroke-width="1.2" stroke-dasharray="6,4" />`,
      `    <rect x="${b.rect.x}" y="${b.rect.y}" width="${b.rect.width}" height="24" rx="4" fill="#e2e8f0" stroke="#94a3b8" stroke-width="1" />`,
      `    <text x="${b.rect.x + 12}" y="${b.rect.y + 16}" font-size="11" font-weight="bold" fill="#0f172a" letter-spacing="0.5">${esc(b.title.toUpperCase())}</text>`,
      `  </g>`,
    );
  }

  // Orthogonal wires
  lines.push(`  <g class="wires">`);
  for (const w of layout.wires) {
    lines.push(
      `    <line x1="${w.x1}" y1="${w.y1}" x2="${w.x2}" y2="${w.y2}" stroke="#0f766e" stroke-width="1.6" stroke-linecap="round" />`,
    );
  }
  for (const j of layout.junctions) {
    lines.push(
      `    <circle cx="${j.x}" cy="${j.y}" r="3" fill="#0f766e" />`,
    );
  }
  lines.push(`  </g>`);

  // Components
  lines.push(`  <g class="components">`);
  for (const c of layout.components) {
    lines.push(`    <g class="component" data-ref="${esc(c.ref)}">`);
    if (c.pins.length === 2 && c.kind !== 'connector' && c.kind !== 'ic') {
      lines.push(renderTwoPinSymbol(c));
    } else {
      lines.push(renderBoxComponent(c));
    }
    lines.push(
      `      <text x="${c.refLabel.x}" y="${c.refLabel.y}" font-size="10" font-weight="bold" fill="#1e293b" text-anchor="${c.refLabel.anchor}">${esc(c.refLabel.text)}</text>`,
      `      <text x="${c.valueLabel.x}" y="${c.valueLabel.y}" font-size="9" fill="#475569" text-anchor="${c.valueLabel.anchor}">${esc(c.valueLabel.text)}</text>`,
      `    </g>`,
    );
  }
  lines.push(`  </g>`);

  // Power symbols & Net labels
  lines.push(`  <g class="power-symbols">`);
  for (const ps of layout.powerSymbols) {
    lines.push(renderPowerSymbol(ps));
  }
  lines.push(`  </g>`);

  lines.push(`  <g class="net-labels">`);
  for (const nl of layout.netLabels) {
    lines.push(renderNetLabel(nl));
  }
  lines.push(`  </g>`);

  // Engineering Title Block
  lines.push(
    `  <g class="title-block">`,
    `    <rect x="${tbX}" y="${tbY}" width="${tbW}" height="${tbH}" fill="#ffffff" stroke="#334155" stroke-width="1.4" />`,
    `    <line x1="${tbX}" y1="${tbY + 26}" x2="${tbX + tbW}" y2="${tbY + 26}" stroke="#334155" stroke-width="1" />`,
    `    <line x1="${tbX}" y1="${tbY + 48}" x2="${tbX + tbW}" y2="${tbY + 48}" stroke="#334155" stroke-width="1" />`,
    `    <text x="${tbX + 10}" y="${tbY + 17}" font-size="11" font-weight="bold" fill="#0f172a">${esc(layout.title)}</text>`,
    `    <text x="${tbX + 10}" y="${tbY + 40}" font-size="9.5" fill="#334155">REV: ${esc(layout.revision)}   AUTHOR: ${esc(layout.author)}</text>`,
    `    <text x="${tbX + 10}" y="${tbY + 61}" font-size="8.5" fill="#64748b">SHEET 1/1  |  EE-GRADE LAYOUT BY EASYEDA-EE-MCP</text>`,
    `  </g>`,
    `</svg>`,
  );

  return lines.join('\n');
}
