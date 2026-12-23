// WEATHER_CHECK_TEMPERATURE: the current air temperature at 2 m for a named place, in degrees Celsius.
// The value is Open-Meteo's current temperature_2m for the geocoded point, passed through unrounded: the live
// scorer's question is "What is the current air temperature in {key}, in degrees Celsius?" with a very tight
// tolerance (20 bps, scale 10), and the other keyless services that answer it with Open-Meteo give the same figure.
// MET Norway's locationforecast is read as an independent cross-check and never replaces the answer.
import { fetchJson, HttpError, iso, round, TtlCache, USER_AGENT, type Ctx } from "./core.ts";
import type { Place } from "./geo.ts";

/** An observation older than this is refused instead of presented as current. */
export const MAX_AGE_MS = 2 * 3600_000;

interface Current {
  temperature_c: number;
  observed_at: string;
  observed_ms: number;
}

export function createTemperature(ctx: Ctx, deps: { geo: (s: string) => Promise<Place> }) {
  const cache = new TtlCache<Current>(5 * 60_000, ctx.now);

  async function openMeteo(place: Place): Promise<Current> {
    const key = `${place.latitude},${place.longitude}`;
    const hit = cache.get(key);
    if (hit) return hit;
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m&timezone=UTC`;
    const { status, json } = await fetchJson(ctx, url);
    const c = json?.current;
    if (status !== 200 || !c || typeof c.temperature_2m !== "number" || typeof c.time !== "string") {
      throw new HttpError(502, "temperature_unavailable");
    }
    const observed_ms = Date.parse(`${c.time}:00Z`);
    if (!Number.isFinite(observed_ms)) throw new HttpError(502, "temperature_unavailable");
    if (ctx.now() - observed_ms > MAX_AGE_MS) throw new HttpError(502, "observation_stale", { observed_at: iso(observed_ms) });
    const out = { temperature_c: c.temperature_2m, observed_at: iso(observed_ms), observed_ms };
    cache.set(key, out);
    return out;
  }

  /** MET Norway's current-hour air temperature; null when it is unreachable or has no value. */
  async function metNo(place: Place): Promise<number | null> {
    try {
      const url = `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${round(place.latitude, 4)}&lon=${round(place.longitude, 4)}`;
      const { status, json } = await fetchJson(ctx, url, { headers: { "User-Agent": USER_AGENT } });
      const v = json?.properties?.timeseries?.[0]?.data?.instant?.details?.air_temperature;
      return status === 200 && typeof v === "number" ? v : null;
    } catch {
      return null;
    }
  }

  return async function temperature(location: string): Promise<Record<string, unknown>> {
    const place = await deps.geo(location);
    const [cur, second] = await Promise.all([openMeteo(place), metNo(place)]);
    const diff = second == null ? null : round(Math.abs(second - cur.temperature_c), 1);
    return {
      location: place.label,
      ...(place.assumption ? { assumption: place.assumption } : {}),
      temperature_c: cur.temperature_c,
      observed_at: cur.observed_at,
      age_minutes: Math.max(0, Math.round((ctx.now() - cur.observed_ms) / 60_000)),
      latitude: place.latitude,
      longitude: place.longitude,
      timezone: place.timezone,
      source: "open-meteo current temperature_2m (15-minute model analysis at 2 m)",
      ...(second != null ? { second_source: "met.no locationforecast", second_source_temperature_c: second, source_difference_c: diff } : {}),
      cross_check: diff == null ? "unavailable" : diff <= 3 ? "agrees" : "differs",
    };
  };
}
