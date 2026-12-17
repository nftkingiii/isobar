// Claimed values for forecast verification: "75F", "24 °C", "0.5 in", "12mm". A temperature given in a rain unit
// (or the reverse) is refused as a unit mismatch rather than coerced.
import { HttpError, round } from "./core.ts";

export type Quantity = "temperature" | "precipitation";

const TEMP: Record<string, (v: number) => number> = {
  c: (v) => v,
  "°c": (v) => v,
  celsius: (v) => v,
  degc: (v) => v,
  f: (v) => ((v - 32) * 5) / 9,
  "°f": (v) => ((v - 32) * 5) / 9,
  fahrenheit: (v) => ((v - 32) * 5) / 9,
  degf: (v) => ((v - 32) * 5) / 9,
  k: (v) => v - 273.15,
  kelvin: (v) => v - 273.15,
};
const PRECIP: Record<string, (v: number) => number> = {
  mm: (v) => v,
  millimetres: (v) => v,
  millimeters: (v) => v,
  cm: (v) => v * 10,
  in: (v) => v * 25.4,
  inch: (v) => v * 25.4,
  inches: (v) => v * 25.4,
  '"': (v) => v * 25.4,
};

export interface Claim {
  raw: string;
  value: number;
  unit: string;
  /** the claim in the response unit (°C or mm) */
  canonical: number;
}

/**
 * Parse a claimed value. A bare number takes `defaultUnit` (from the `unit` parameter, else °C / mm).
 * Throws unit_mismatch when the unit belongs to the other quantity, unknown_unit when it is not recognised.
 */
export function parseClaim(raw: string, quantity: Quantity, defaultUnit = ""): Claim | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  const m = /^(-?\d+(?:\.\d+)?)\s*(.*)$/.exec(s.replace(",", "."));
  if (!m) throw new HttpError(400, "invalid_claim", { claim: raw });
  const value = Number(m[1]);
  let unit = (m[2] || defaultUnit || (quantity === "temperature" ? "c" : "mm")).trim().toLowerCase().replace(/^degrees?\s*/, "deg");
  unit = unit.replace(/\s+/g, "");
  if (unit === "deg") unit = "c";
  if (unit.startsWith("deg") && unit.length > 3 && !TEMP[unit]) unit = unit.slice(3).trim();
  const own = quantity === "temperature" ? TEMP : PRECIP;
  const other = quantity === "temperature" ? PRECIP : TEMP;
  const conv = own[unit];
  if (!conv) {
    if (other[unit]) {
      throw new HttpError(400, "unit_mismatch", {
        claim: raw,
        expected: quantity === "temperature" ? "a temperature unit (C, F or K)" : "a precipitation unit (mm, cm or in)",
        got: unit,
      });
    }
    throw new HttpError(400, "unknown_unit", { claim: raw, unit });
  }
  return { raw, value, unit, canonical: round(conv(value), 2) };
}
