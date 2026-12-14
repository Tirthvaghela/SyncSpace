const UNITS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

// "15m" → 900000. Accepts whole numbers with s, m, h or d.
export function parseDuration(value, name) {
  const match = /^(\d+)([smhd])$/.exec(String(value).trim());
  if (!match || Number(match[1]) === 0) throw new Error(`${name} must look like 15m, 12h or 7d.`);
  return Number(match[1]) * UNITS[match[2]];
}
