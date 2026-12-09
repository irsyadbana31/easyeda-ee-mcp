/**
 * Parse resistor values such as "5.1k", "4.7kΩ", "10k", "470R", "470", "1M", "0R", "2k2", "4R7".
 * Returns resistance in Ohms or null if unparseable.
 */
export function parseOhms(value: string): number | null {
  const cleaned = value
    .trim()
    .replace(/(?:Ω|ohms?|[\s])+$/gi, '')
    .replace(/,/g, '.');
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
  if (unit === 'k' || unit === 'K') return num * 1e3;
  if (unit === 'M') return num * 1e6;
  if (unit === 'm') return num * 1e-3;
  return num;
}

/**
 * Parse capacitor values such as "100nF", "0.1uF", "10µF", "22pF", "1mF".
 * Returns capacitance in Farads or null if unparseable.
 */
export function parseFarads(value: string): number | null {
  const cleaned = value.trim().replace(/[fF\s]+$/g, '').replace(/µ/g, 'u').replace(/,/g, '.');
  if (!cleaned) return null;

  const match = /^(\d+(?:\.\d+)?)([pnuμm]?)$/i.exec(cleaned);
  if (!match) return null;

  const num = Number.parseFloat(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === 'p') return num * 1e-12;
  if (unit === 'n') return num * 1e-9;
  if (unit === 'u' || unit === 'μ') return num * 1e-6;
  if (unit === 'm') return num * 1e-3;
  return num;
}
