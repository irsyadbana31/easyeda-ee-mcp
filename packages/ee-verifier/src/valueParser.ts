/**
 * Parse resistor values such as "5.1k", "4.7kΩ", "10k", "470R", "470", "1M", "0R", "2k2", "4R7",
 * as well as compound BOM strings like "3.3Ω 10W", "10k 1%", "4.7kΩ ±1% 0603".
 * Returns resistance in Ohms or null if unparseable.
 */
export function parseOhms(value: string): number | null {
  const normalized = value.trim().replace(/,/g, '.');
  if (!normalized) return null;

  const parseSingleToken = (raw: string, requireExplicitUnit: boolean): number | null => {
    const cleaned = raw.trim().replace(/(?:Ω|ohms?)+$/gi, '');
    if (!cleaned) return null;

    // European notation like 2k2, 4R7, 1M5
    const euroMatch = /^(\d+)([kKmMrR])(\d+)$/.exec(cleaned);
    if (euroMatch) {
      const num = Number.parseFloat(`${euroMatch[1]}.${euroMatch[3]}`);
      const unit = euroMatch[2];
      if (unit === 'k' || unit === 'K') return num * 1e3;
      if (unit === 'M') return num * 1e6;
      if (unit === 'm') return num * 1e-3;
      return num;
    }

    const stdMatch = /^(\d+(?:\.\d+)?)([kKmMrR]?)$/.exec(cleaned);
    if (!stdMatch) return null;

    const num = Number.parseFloat(stdMatch[1]);
    const unit = stdMatch[2];
    if (requireExplicitUnit && !unit && !/(?:Ω|ohms?)$/i.test(raw.trim())) {
      return null;
    }
    if (unit === 'k' || unit === 'K') return num * 1e3;
    if (unit === 'M') return num * 1e6;
    if (unit === 'm') return num * 1e-3;
    return num;
  };

  // Try whole string first (preserves single-token bare numbers like "470")
  const whole = parseSingleToken(normalized.replace(/\s+(?=Ω|ohms?$)/i, ''), false);
  if (whole !== null) return whole;

  // Compound BOM string: extract leading token and require explicit Ω/ohm/R/k/M unit
  const tokens = normalized.split(/[\s,/]+/).filter(Boolean);
  if (tokens.length > 1) {
    // Handle "3.3 Ω 10W" where Ω is separated by space
    const lead =
      /^(?:Ω|ohms?)$/i.test(tokens[1] ?? '') ? `${tokens[0]}${tokens[1]}` : tokens[0];
    return parseSingleToken(lead, true);
  }

  return null;
}

/**
 * Parse capacitor values such as "100nF", "0.1uF", "10µF", "22pF", "1mF",
 * as well as compound BOM strings like "47nF ±5% 100V NP0" or "4.7uF 50V X7R C1206".
 * Returns capacitance in Farads or null if unparseable.
 */
export function parseFarads(value: string): number | null {
  const normalized = value.trim().replace(/µ/g, 'u').replace(/,/g, '.');
  if (!normalized) return null;

  const scale = (num: number, unit: string): number => {
    const u = unit.toLowerCase();
    if (u === 'p') return num * 1e-12;
    if (u === 'n') return num * 1e-9;
    if (u === 'u' || u === 'μ') return num * 1e-6;
    if (u === 'm') return num * 1e-3;
    return num;
  };

  const cleaned = normalized.replace(/[fF\s]+$/g, '');
  const singleMatch = /^(\d+(?:\.\d+)?)([pnuμm]?)$/i.exec(cleaned);
  if (singleMatch) {
    return scale(Number.parseFloat(singleMatch[1]), singleMatch[2]);
  }

  const compoundMatch = /(?:^|\s)(\d+(?:\.\d+)?)\s*([pnuμm])[fF](?:\b|$)/i.exec(normalized);
  if (compoundMatch) {
    return scale(Number.parseFloat(compoundMatch[1]), compoundMatch[2]);
  }

  return null;
}
