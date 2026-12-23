// WEATHER_FORECAST_GENERAL: the forecast for the next `window_hours` hours at a place, from Open-Meteo's
// forecast API (best-match blend of national models). For US points, the NWS hourly gridpoint forecast is read
// as an independent cross-check of the high and low.
import { fetchJson, HttpError, iso, round, TtlCache, USER_AGENT, type Ctx } from "./core.ts";
import type { Place } from "./geo.ts";
import { conditionOf, isThunder } from "./wmo.ts";

export interface Hourly {
  time: string[];
  temperature_2m: number[];
  precipitation_probability: (number | null)[];
  precipitation: number[];
  weather_code: number[];
  wind_gusts_10m: number[];
  wind_speed_10m: (number | null)[];
  timezone: string;
  utc_offset_seconds: number;
}

export function createHourly(ctx: Ctx) {
  const cache = new TtlCache<Hourly>(10 * 60_000, ctx.now);
  return async function hourly(place: Place, hours: number): Promise<Hourly> {
    const key = `${place.latitude},${place.longitude},${hours}`;
    const hit = cache.get(key);
    if (hit) return hit;
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&hourly=temperature_2m,precipitation_probability,precipitation,weather_code,wind_gusts_10m,wind_speed_10m&forecast_hours=${hours}&timezone=${encodeURIComponent(place.timezone)}&wind_speed_unit=kmh`;
    const { status, json } = await fetchJson(ctx, url);
    const h = json?.hourly;
    if (status !== 200 || !h || !Array.isArray(h.time) || !h.time.length) throw new HttpError(502, "forecast_unavailable");
    const out: Hourly = { ...h, wind_speed_10m: h.wind_speed_10m ?? [], timezone: json.timezone ?? place.timezone, utc_offset_seconds: Number(json.utc_offset_seconds ?? 0) };
    if (out.temperature_2m.some((v) => typeof v !== "number")) throw new HttpError(502, "forecast_incomplete");
    cache.set(key, out);
    return out;
  };
}

/** The condition that best describes a window: thunder if any hour has it, a precipitation type lasting two hours or more, else the commonest sky. */
export function windowCondition(codes: number[]): { code: number; condition: string } {
  const thunder = codes.filter(isThunder);
  if (thunder.length) {
    const c = Math.max(...thunder);
    return { code: c, condition: conditionOf(c)! };
  }
  const counts = new Map<number, number>();
  for (const c of codes) counts.set(c, (counts.get(c) ?? 0) + 1);
  const wet = [...counts].filter(([c, n]) => c >= 51 && n >= 2).sort((a, b) => b[0] - a[0]);
  if (wet.length) return { code: wet[0]![0], condition: conditionOf(wet[0]![0]) ?? "precipitation" };
  const common = [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]![0];
  return { code: common, condition: conditionOf(common) ?? "unknown" };
}

export function utcOffset(sec: number): string {
  const a = Math.abs(sec);
  return `UTC${sec < 0 ? "-" : "+"}${String(Math.floor(a / 3600)).padStart(2, "0")}:${String(Math.floor((a % 3600) / 60)).padStart(2, "0")}`;
}

const fToC = (f: number) => ((f - 32) * 5) / 9;

/** NWS hourly forecast high/low within the window for a US point; null outside NWS coverage or on any failure. */
export function createNws(ctx: Ctx) {
  const pointCache = new TtlCache<string | null>(24 * 3600_000, ctx.now);
  const headers = { "User-Agent": USER_AGENT, Accept: "application/geo+json" };

  async function hourlyUrl(place: Place): Promise<string | null> {
    const key = `${round(place.latitude, 4)},${round(place.longitude, 4)}`;
    const hit = pointCache.get(key);
    if (hit !== undefined) return hit;
    const { status, json } = await fetchJson(ctx, `https://api.weather.gov/points/${key}`, { headers });
    const url = status === 200 && typeof json?.properties?.forecastHourly === "string" ? json.properties.forecastHourly : null;
    if (status === 200 || status === 404) pointCache.set(key, url);
    return url;
  }

  return async function nwsWindow(place: Place, hours: number): Promise<{ max_c: number; min_c: number; periods: number } | null> {
    if (place.country_code && place.country_code !== "US") return null;
    try {
      const url = await hourlyUrl(place);
      if (!url) return null;
      const { status, json } = await fetchJson(ctx, url, { headers });
      if (status !== 200) return null;
      const start = Math.floor(ctx.now() / 3600_000) * 3600_000;
      const end = start + hours * 3600_000;
      const temps: number[] = [];
      for (const p of json?.properties?.periods ?? []) {
        const t = Date.parse(p.startTime);
        if (!(t >= start && t < end) || typeof p.temperature !== "number") continue;
        temps.push(p.temperatureUnit === "F" ? fToC(p.temperature) : p.temperature);
      }
      if (temps.length < Math.min(hours, 3)) return null;
      return { max_c: round(Math.max(...temps), 1), min_c: round(Math.min(...temps), 1), periods: temps.length };
    } catch {
      return null;
    }
  };
}

export function createForecast(ctx: Ctx, deps: { geo: (s: string) => Promise<Place>; hourly: ReturnType<typeof createHourly>; nws: ReturnType<typeof createNws> }) {
  return async function forecast(location: string, hours: number): Promise<Record<string, unknown>> {
    const place = await deps.geo(location);
    const [h, nws] = await Promise.all([deps.hourly(place, hours), deps.nws(place, hours)]);
    const n = Math.min(hours, h.time.length);
    const temps = h.temperature_2m.slice(0, n);
    const probs = h.precipitation_probability.slice(0, n).filter((v): v is number => typeof v === "number");
    const codes = h.weather_code.slice(0, n);
    const precip = h.precipitation.slice(0, n).reduce((a, b) => a + (b ?? 0), 0);
    const tmax = round(Math.max(...temps), 1);
    const tmin = round(Math.min(...temps), 1);
    const cond = windowCondition(codes);
    const winds = h.wind_speed_10m.slice(0, n).filter((v): v is number => typeof v === "number");
    const gusts = h.wind_gusts_10m.slice(0, n).filter((v): v is number => typeof v === "number");
    const diff = nws ? round(Math.max(Math.abs(nws.max_c - tmax), Math.abs(nws.min_c - tmin)), 1) : null;
    return {
      location: place.label,
      when: `${h.time[0]} to ${h.time[n - 1]} local time (${h.timezone}), next ${hours} h`,
      temp_max_c: tmax,
      temp_min_c: tmin,
      precipitation_probability_pct: probs.length ? Math.max(...probs) : null,
      condition: cond.condition,
      precipitation_mm: round(precip, 1),
      weather_code: cond.code,
      window_hours: hours,
      hours_covered: n,
      ...(winds.length ? { wind_max_kmh: round(Math.max(...winds), 1) } : {}),
      ...(gusts.length ? { wind_gust_kmh: round(Math.max(...gusts), 1) } : {}),
      issued_at: iso(ctx.now()),
      utc_offset: utcOffset(h.utc_offset_seconds),
      ...(place.assumption ? { assumption: place.assumption } : {}),
      latitude: place.latitude,
      longitude: place.longitude,
      timezone: h.timezone,
      source: "open-meteo forecast (best-match national models)",
      ...(nws ? { nws_temp_max_c: nws.max_c, nws_temp_min_c: nws.min_c, nws_max_diff_c: diff } : {}),
      cross_check: nws == null ? (place.country_code === "US" || place.resolved_by === "coordinates" ? "unavailable" : "not_applicable") : diff! <= 3 ? "agrees" : "differs",
    };
  };
}
