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
      parts.push(`<path d="${d}" fill="none" stroke="#8b1a1a" stroke-width="1.7" stroke-linejoin="round" />`);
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
      parts.push(`<path d="${d}" fill="none" stroke="#8b1a1a" stroke-width="1.7" stroke-linejoin="round" />`);
    }
  } else if (kind === 'capacitor' || kind === 'cap_polarized') {
    if (orientation === 'vertical') {
      const y1 = body.y + 16;
      const y2 = body.y + 24;
      parts.push(`<line x1="${cx}" y1="${body.y}" x2="${cx}" y2="${y1}" stroke="#8b1a1a" stroke-width="1.5" />`);
      parts.push(`<line x1="${cx - 9}" y1="${y1}" x2="${cx + 9}" y2="${y1}" stroke="#8b1a1a" stroke-width="2" />`);
      parts.push(`<line x1="${cx - 9}" y1="${y2}" x2="${cx + 9}" y2="${y2}" stroke="#8b1a1a" stroke-width="2" />`);
      parts.push(`<line x1="${cx}" y1="${y2}" x2="${cx}" y2="${body.y + body.height}" stroke="#8b1a1a" stroke-width="1.5" />`);
      if (kind === 'cap_polarized') {
        parts.push(`<text x="${cx - 8}" y="${y1 - 4}" font-size="9" fill="#8b1a1a" font-weight="bold">+</text>`);
      }
    } else {
      const x1 = body.x + 16;
      const x2 = body.x + 24;
      parts.push(`<line x1="${body.x}" y1="${cy}" x2="${x1}" y2="${cy}" stroke="#8b1a1a" stroke-width="1.5" />`);
      parts.push(`<line x1="${x1}" y1="${cy - 9}" x2="${x1}" y2="${cy + 9}" stroke="#8b1a1a" stroke-width="2" />`);
      parts.push(`<line x1="${x2}" y1="${cy - 9}" x2="${x2}" y2="${cy + 9}" stroke="#8b1a1a" stroke-width="2" />`);
      parts.push(`<line x1="${x2}" y1="${cy}" x2="${body.x + body.width}" y2="${cy}" stroke="#8b1a1a" stroke-width="1.5" />`);
    }
  } else if (kind === 'led' || kind === 'diode' || kind === 'tvs') {
    if (orientation === 'vertical') {
      const topY = body.y + 12;
      const botY = body.y + 28;
      parts.push(`<line x1="${cx}" y1="${body.y}" x2="${cx}" y2="${topY}" stroke="#8b1a1a" stroke-width="1.5" />`);
      parts.push(`<polygon points="${cx - 7},${topY} ${cx + 7},${topY} ${cx},${botY}" fill="#ffffff" stroke="#8b1a1a" stroke-width="1.7" />`);
      parts.push(`<line x1="${cx - 7}" y1="${botY}" x2="${cx + 7}" y2="${botY}" stroke="#8b1a1a" stroke-width="2" />`);
      parts.push(`<line x1="${cx}" y1="${botY}" x2="${cx}" y2="${body.y + body.height}" stroke="#8b1a1a" stroke-width="1.5" />`);
      if (kind === 'led') {
        parts.push(`<path d="M ${cx + 9} ${topY + 4} l 5 -4 m -2 0 l 2 0 l 0 2" stroke="#16a34a" stroke-width="1.2" fill="none" />`);
        parts.push(`<path d="M ${cx + 9} ${topY + 10} l 5 -4 m -2 0 l 2 0 l 0 2" stroke="#16a34a" stroke-width="1.2" fill="none" />`);
      }
    } else {
      const lx = body.x + 12;
      const rx = body.x + 28;
      parts.push(`<line x1="${body.x}" y1="${cy}" x2="${lx}" y2="${cy}" stroke="#8b1a1a" stroke-width="1.5" />`);
      parts.push(`<polygon points="${lx},${cy - 7} ${lx},${cy + 7} ${rx},${cy}" fill="#ffffff" stroke="#8b1a1a" stroke-width="1.7" />`);
      parts.push(`<line x1="${rx}" y1="${cy - 7}" x2="${rx}" y2="${cy + 7}" stroke="#8b1a1a" stroke-width="2" />`);
      parts.push(`<line x1="${rx}" y1="${cy}" x2="${body.x + body.width}" y2="${cy}" stroke="#8b1a1a" stroke-width="1.5" />`);
    }
  } else {
    parts.push(`<rect x="${body.x + 3}" y="${body.y + 3}" width="${body.width - 6}" height="${body.height - 6}" fill="#ffffff" stroke="#8b1a1a" stroke-width="1.6" />`);
  }

  return parts.join('\n');
}

function renderBoxComponent(comp: PlacedComponent): string {
  const { body, pins } = comp;
  const parts: string[] = [];

  parts.push(
    `<rect x="${body.x}" y="${body.y}" width="${body.width}" height="${body.height}" fill="#fffef7" stroke="#8b1a1a" stroke-width="1.7" />`,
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
      `  <line x1="${sym.x}" y1="${sym.y}" x2="${sym.x}" y2="${barY}" stroke="#16a34a" stroke-width="1.5" />`,
      `  <line x1="${sym.x - 8}" y1="${barY}" x2="${sym.x + 8}" y2="${barY}" stroke="#8b1a1a" stroke-width="2" />`,
      `  <text x="${sym.x}" y="${barY - 4}" font-size="9.5" font-weight="bold" fill="#1e293b" text-anchor="middle">${esc(sym.net)}</text>`,
      `</g>`,
    ].join('\n');
  }

  const y1 = sym.y + 6;
  return [
    `<g class="power-gnd">`,
    `  <line x1="${sym.x}" y1="${sym.y}" x2="${sym.x}" y2="${y1}" stroke="#16a34a" stroke-width="1.5" />`,
    `  <line x1="${sym.x - 9}" y1="${y1}" x2="${sym.x + 9}" y2="${y1}" stroke="#8b1a1a" stroke-width="1.7" />`,
    `  <line x1="${sym.x - 6}" y1="${y1 + 4}" x2="${sym.x + 6}" y2="${y1 + 4}" stroke="#8b1a1a" stroke-width="1.5" />`,
    `  <line x1="${sym.x - 3}" y1="${y1 + 8}" x2="${sym.x + 3}" y2="${y1 + 8}" stroke="#8b1a1a" stroke-width="1.4" />`,
    `  <text x="${sym.x}" y="${y1 + 19}" font-size="8.5" font-weight="600" fill="#1e293b" text-anchor="middle">GND</text>`,
    `</g>`,
  ].join('\n');
}

function renderNetLabel(lbl: NetLabel): string {
  const w = Math.max(46, Math.round(lbl.net.length * 6.5) + 12);
  if (lbl.direction === 'right') {
    const x0 = lbl.x;
    const pts = `${x0},${lbl.y} ${x0 + 7},${lbl.y - 8} ${x0 + w + 7},${lbl.y - 8} ${x0 + w + 7},${lbl.y + 8} ${x0 + 7},${lbl.y + 8}`;
    return [
      `<g class="net-label">`,
      `  <polygon points="${pts}" fill="#f0fdf4" stroke="#15803d" stroke-width="1.1" />`,
      `  <text x="${x0 + 10}" y="${lbl.y + 3}" font-size="9" font-weight="600" fill="#15803d" text-anchor="start">${esc(lbl.net)}</text>`,
      `</g>`,
    ].join('\n');
  }

  const x0 = lbl.x;
  const pts = `${x0},${lbl.y} ${x0 - 7},${lbl.y - 8} ${x0 - w - 7},${lbl.y - 8} ${x0 - w - 7},${lbl.y + 8} ${x0 - 7},${lbl.y + 8}`;
  return [
    `<g class="net-label">`,
    `  <polygon points="${pts}" fill="#f0fdf4" stroke="#15803d" stroke-width="1.1" />`,
    `  <text x="${x0 - 10}" y="${lbl.y + 3}" font-size="9" font-weight="600" fill="#15803d" text-anchor="end">${esc(lbl.net)}</text>`,
    `</g>`,
  ].join('\n');
}

function renderSheetFrame(W: number, H: number): string {
  const mOuter = 14;
  const mInner = 28;
  const parts: string[] = [
    `<rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff" />`,
    `<rect x="${mOuter}" y="${mOuter}" width="${W - 2 * mOuter}" height="${H - 2 * mOuter}" fill="none" stroke="#8b1a1a" stroke-width="1.2" />`,
    `<rect x="${mInner}" y="${mInner}" width="${W - 2 * mInner}" height="${H - 2 * mInner}" fill="none" stroke="#8b1a1a" stroke-width="1.4" />`,
  ];

  // Top & Bottom zone markers (1..6)
  const cols = 6;
  const innerW = W - 2 * mInner;
  for (let i = 0; i < cols; i++) {
    const x1 = mInner + (i * innerW) / cols;
    const midX = mInner + ((i + 0.5) * innerW) / cols;
    if (i > 0) {
      parts.push(`<line x1="${x1}" y1="${mOuter}" x2="${x1}" y2="${mInner}" stroke="#8b1a1a" stroke-width="0.9" />`);
      parts.push(`<line x1="${x1}" y1="${H - mInner}" x2="${x1}" y2="${H - mOuter}" stroke="#8b1a1a" stroke-width="0.9" />`);
    }
    parts.push(`<text x="${midX}" y="${mOuter + 10}" font-size="8.5" fill="#8b1a1a" text-anchor="middle">${i + 1}</text>`);
    parts.push(`<text x="${midX}" y="${H - mOuter - 4}" font-size="8.5" fill="#8b1a1a" text-anchor="middle">${i + 1}</text>`);
  }

  // Left & Right zone markers (A..D)
  const rows = 4;
  const innerH = H - 2 * mInner;
  const letters = ['A', 'B', 'C', 'D'];
  for (let i = 0; i < rows; i++) {
    const y1 = mInner + (i * innerH) / rows;
    const midY = mInner + ((i + 0.5) * innerH) / rows + 3;
    if (i > 0) {
      parts.push(`<line x1="${mOuter}" y1="${y1}" x2="${mInner}" y2="${y1}" stroke="#8b1a1a" stroke-width="0.9" />`);
      parts.push(`<line x1="${W - mInner}" y1="${y1}" x2="${W - mOuter}" y2="${y1}" stroke="#8b1a1a" stroke-width="0.9" />`);
    }
    parts.push(`<text x="${mOuter + 7}" y="${midY}" font-size="8.5" fill="#8b1a1a" text-anchor="middle">${letters[i]}</text>`);
    parts.push(`<text x="${W - mOuter - 7}" y="${midY}" font-size="8.5" fill="#8b1a1a" text-anchor="middle">${letters[i]}</text>`);
  }

  return parts.join('\n');
}

export function renderSchematicSvg(layout: LayoutResult): string {
  const { width: W, height: H } = layout.sheet;
  const tbW = 380;
  const tbH = 90;
  const tbX = W - 28 - tbW;
  const tbY = H - 28 - tbH;

  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="font-family: 'Segoe UI', 'Helvetica Neue', Arial, sans-serif; background: #ffffff;">`,
    renderSheetFrame(W, H),
  ];

  // Bold dashed black functional block frames + centered underlined blue titles
  for (const b of layout.blocks) {
    const titleX = b.rect.x + b.rect.width / 2;
    const titleY = b.rect.y + 26;
    lines.push(
      `  <g class="block-frame" data-block="${esc(b.id)}">`,
      `    <rect x="${b.rect.x}" y="${b.rect.y}" width="${b.rect.width}" height="${b.rect.height}" fill="none" stroke="#111827" stroke-width="2" stroke-dasharray="8,5" />`,
      `    <text x="${titleX}" y="${titleY}" font-size="16" font-weight="bold" fill="#1d4ed8" text-anchor="middle" text-decoration="underline">${esc(b.title.toUpperCase())}</text>`,
      `  </g>`,
    );
  }

  // Green orthogonal wires
  lines.push(`  <g class="wires">`);
  for (const w of layout.wires) {
    lines.push(
      `    <line x1="${w.x1}" y1="${w.y1}" x2="${w.x2}" y2="${w.y2}" stroke="#16a34a" stroke-width="1.6" stroke-linecap="round" />`,
    );
  }
  for (const j of layout.junctions) {
    lines.push(
      `    <circle cx="${j.x}" cy="${j.y}" r="3" fill="#16a34a" />`,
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
      `      <text x="${c.refLabel.x}" y="${c.refLabel.y}" font-size="9.5" font-weight="600" fill="#1d4ed8" text-anchor="${c.refLabel.anchor}">${esc(c.refLabel.text)}</text>`,
      `      <text x="${c.valueLabel.x}" y="${c.valueLabel.y}" font-size="9" fill="#1e293b" text-anchor="${c.valueLabel.anchor}">${esc(c.valueLabel.text)}</text>`,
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

  // No-Connect 'X' markers
  if (layout.noConnects.length > 0) {
    lines.push(`  <g class="no-connects">`);
    for (const nc of layout.noConnects) {
      lines.push(
        `    <path d="M ${nc.x - 4} ${nc.y - 4} L ${nc.x + 4} ${nc.y + 4} M ${nc.x - 4} ${nc.y + 4} L ${nc.x + 4} ${nc.y - 4}" stroke="#b91c1c" stroke-width="1.4" />`,
      );
    }
    lines.push(`  </g>`);
  }

  // Classic EasyEDA Pro Title Block
  lines.push(
    `  <g class="title-block">`,
    `    <rect x="${tbX}" y="${tbY}" width="${tbW}" height="${tbH}" fill="#ffffff" stroke="#8b1a1a" stroke-width="1.3" />`,
    `    <line x1="${tbX}" y1="${tbY + 22}" x2="${tbX + tbW}" y2="${tbY + 22}" stroke="#8b1a1a" stroke-width="0.9" />`,
    `    <line x1="${tbX}" y1="${tbY + 44}" x2="${tbX + tbW}" y2="${tbY + 44}" stroke="#8b1a1a" stroke-width="0.9" />`,
    `    <line x1="${tbX}" y1="${tbY + 67}" x2="${tbX + tbW}" y2="${tbY + 67}" stroke="#8b1a1a" stroke-width="0.9" />`,
    `    <line x1="${tbX + 190}" y1="${tbY}" x2="${tbX + 190}" y2="${tbY + tbH}" stroke="#8b1a1a" stroke-width="0.9" />`,
    `    <text x="${tbX + 8}" y="${tbY + 15}" font-size="9.5" fill="#8b1a1a">Schematic:</text>`,
    `    <text x="${tbX + 75}" y="${tbY + 15}" font-size="10" font-weight="bold" fill="#0f172a">${esc(layout.title)}</text>`,
    `    <text x="${tbX + 8}" y="${tbY + 37}" font-size="9.5" fill="#8b1a1a">Page:</text>`,
    `    <text x="${tbX + 75}" y="${tbY + 37}" font-size="9.5" fill="#0f172a">P1</text>`,
    `    <text x="${tbX + 8}" y="${tbY + 59}" font-size="9.5" fill="#8b1a1a">Author:</text>`,
    `    <text x="${tbX + 75}" y="${tbY + 59}" font-size="9.5" fill="#0f172a">${esc(layout.author)}</text>`,
    `    <text x="${tbX + 8}" y="${tbY + 82}" font-size="10" font-weight="bold" fill="#2563eb">easyeda-ee-mcp</text>`,
    `    <text x="${tbX + 198}" y="${tbY + 15}" font-size="9" fill="#8b1a1a">REV:</text>`,
    `    <text x="${tbX + 235}" y="${tbY + 15}" font-size="9.5" font-weight="bold" fill="#0f172a">${esc(layout.revision)}</text>`,
    `    <text x="${tbX + 198}" y="${tbY + 37}" font-size="9" fill="#8b1a1a">GRID:</text>`,
    `    <text x="${tbX + 235}" y="${tbY + 37}" font-size="9.5" fill="#0f172a">100 mil</text>`,
    `    <text x="${tbX + 198}" y="${tbY + 59}" font-size="9" fill="#8b1a1a">PAGE:</text>`,
    `    <text x="${tbX + 235}" y="${tbY + 59}" font-size="9.5" fill="#0f172a">1 OF 1</text>`,
    `    <text x="${tbX + 198}" y="${tbY + 82}" font-size="8.5" fill="#64748b">EE-GRADE DETERMINISTIC LAYOUT</text>`,
    `  </g>`,
    `</svg>`,
  );

  return lines.join('\n');
}
