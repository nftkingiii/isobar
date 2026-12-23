// WEATHER_FORECAST_VERIFY_GENERAL: the recorded weather for a place on a past date, and optionally whether a
// forecast claim (high, low, precipitation) holds within a tolerance.
// Primary: Open-Meteo historical archive, ERA5 reanalysis; for the last few days, before ERA5 is published, the
// archive's best-match series (ECMWF IFS analysis) is used and named. Cross-check: the nearest NOAA GHCN-Daily
// station from NCEI, when one reported that day within about 35 km.
import { fetchJson, HttpError, localParts, round, TtlCache, type Ctx } from "./core.ts";
import { createGeo, type Place } from "./geo.ts";
import { parseClaim, type Claim } from "./units.ts";
import { conditionOf } from "./wmo.ts";

export interface VerifyInput {
  location: string;
  date: string;
  claim_temp_max?: string;
  claim_temp_min?: string;
  claim_precipitation?: string;
  unit?: string;
  tolerance_c?: string;
  tolerance_mm?: string;
}

const DAILY = "temperature_2m_max,temperature_2m_min,precipitation_sum,weather_code";

export function parseDate(raw: string): string {
  const s = raw.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new HttpError(400, "invalid_date", { expected: "YYYY-MM-DD" });
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw new HttpError(400, "invalid_date", { expected: "YYYY-MM-DD" });
  return s;
}

function pick(daily: any, field: string): { value: number | null; model: string | null } {
  const era5 = daily?.[`${field}_era5`]?.[0];
  if (typeof era5 === "number") return { value: era5, model: "era5" };
  const best = Object.keys(daily ?? {}).find((k) => k.startsWith(`${field}_`) && k !== `${field}_era5`);
  const v = best ? daily[best]?.[0] : null;
  return typeof v === "number" ? { value: v, model: "best_match" } : { value: null, model: null };
}

const km = (lat1: number, lon1: number, lat2: number, lon2: number): number => {
  const r = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
};

interface Station {
  id: string;
  name: string;
  distance_km: number;
  temp_max_c?: number;
  temp_min_c?: number;
  precipitation_mm?: number;
}

export function createVerify(ctx: Ctx) {
  const geo = createGeo(ctx);
  const cache = new TtlCache<Record<string, unknown>>(6 * 3600_000, ctx.now);

  /** Nearest GHCN-Daily station with a TMAX for the date, or null. Never throws: a missing cross-check is reported, not fatal. */
  async function noaa(place: Place, date: string): Promise<Station | null> {
    try {
      const d = 0.3;
      const bbox = [place.latitude + d, place.longitude - d, place.latitude - d, place.longitude + d].map((x) => round(x, 4)).join(",");
      const search = `https://www.ncei.noaa.gov/access/services/search/v1/data?dataset=daily-summaries&bbox=${bbox}&startDate=${date}T00:00:00&endDate=${date}T23:59:59&dataTypes=TMAX&limit=10`;
      const s = await fetchJson(ctx, search, undefined, 15_000);
      const found: { id: string; name: string; distance_km: number }[] = [];
      for (const r of s.json?.results ?? []) {
        const st = r?.stations?.[0];
        const c = r?.boundingPoints?.[0]?.coordinates;
        if (!st?.id || !Array.isArray(c)) continue;
        found.push({ id: st.id, name: st.name ?? st.id, distance_km: round(km(place.latitude, place.longitude, c[1], c[0]), 1) });
      }
      found.sort((a, b) => a.distance_km - b.distance_km);
      const near = found.filter((f) => f.distance_km <= 35).slice(0, 5);
      if (!near.length) return null;
      const url = `https://www.ncei.noaa.gov/access/services/data/v1?dataset=daily-summaries&stations=${near.map((n) => n.id).join(",")}&startDate=${date}&endDate=${date}&dataTypes=TMAX,TMIN,PRCP&units=metric&format=json`;
      const r = await fetchJson(ctx, url, undefined, 15_000);
      if (r.status !== 200 || !Array.isArray(r.json)) return null;
      for (const n of near) {
        const row = r.json.find((x: any) => x.STATION === n.id && x.DATE === date && x.TMAX != null && String(x.TMAX).trim() !== "");
        if (!row) continue;
        const num = (v: unknown) => (v == null || String(v).trim() === "" ? undefined : Number(v));
        return { ...n, temp_max_c: num(row.TMAX), temp_min_c: num(row.TMIN), precipitation_mm: num(row.PRCP) };
      }
      return null;
    } catch {
      return null;
    }
  }

  return async function verify(input: VerifyInput): Promise<Record<string, unknown>> {
    if (!input.date.trim()) throw new HttpError(400, "missing_date");
    const date = parseDate(input.date);
    if (date < "1940-01-01") throw new HttpError(400, "date_before_archive", { earliest: "1940-01-01" });

    // claims are parsed before any network call so a unit mismatch is refused immediately
    const unit = (input.unit ?? "").trim();
    const tempUnit = /^(mm|cm|in|inch|inches)$/i.test(unit) ? "" : unit;
    const rainUnit = /^(mm|cm|in|inch|inches)$/i.test(unit) ? unit : "";
    const claims: { field: "temp_max_c" | "temp_min_c" | "precipitation_mm"; claim: Claim }[] = [];
    const c1 = parseClaim(input.claim_temp_max ?? "", "temperature", tempUnit);
    const c2 = parseClaim(input.claim_temp_min ?? "", "temperature", tempUnit);
    const c3 = parseClaim(input.claim_precipitation ?? "", "precipitation", rainUnit);
    if (c1) claims.push({ field: "temp_max_c", claim: c1 });
    if (c2) claims.push({ field: "temp_min_c", claim: c2 });
    if (c3) claims.push({ field: "precipitation_mm", claim: c3 });
    const tolC = input.tolerance_c?.trim() ? Number(input.tolerance_c) : 2;
    const tolMm = input.tolerance_mm?.trim() ? Number(input.tolerance_mm) : 2;
    if (!(tolC >= 0 && tolC <= 20) || !(tolMm >= 0 && tolMm <= 500)) throw new HttpError(400, "invalid_tolerance");

    const place = await geo(input.location);
    // "past" is judged on the calendar at the place itself: 17 Dec is already over in Auckland while it is still
    // under way in Honolulu
    const today = localParts(ctx.now(), place.timezone).date;
    if (date >= today) {
      throw new HttpError(400, "date_not_past", { date, local_today: today, timezone: place.timezone, location: place.label });
    }

    const key = `${place.latitude},${place.longitude},${date}`;
    let rec = cache.get(key);
    if (!rec) {
      const url = `https://archive-api.open-meteo.com/v1/archive?latitude=${place.latitude}&longitude=${place.longitude}&start_date=${date}&end_date=${date}&daily=${DAILY}&timezone=${encodeURIComponent(place.timezone)}&models=era5,best_match`;
      const [arch, station] = await Promise.all([fetchJson(ctx, url), noaa(place, date)]);
      if (arch.status !== 200 || !arch.json?.daily) throw new HttpError(502, "archive_unavailable");
      const tmax = pick(arch.json.daily, "temperature_2m_max");
      const tmin = pick(arch.json.daily, "temperature_2m_min");
      const prcp = pick(arch.json.daily, "precipitation_sum");
      const code = pick(arch.json.daily, "weather_code");
      if (tmax.value == null || tmin.value == null) {
        throw new HttpError(404, "not_yet_recorded", { date, note: "the archive has no values for this date yet; recent days appear within about two days" });
      }
      const agree =
        station?.temp_max_c == null ? null : Math.abs(station.temp_max_c - tmax.value) <= 3 && (station.temp_min_c == null || Math.abs(station.temp_min_c - tmin.value) <= 3);
      rec = {
        temp_max_c: round(tmax.value, 1),
        temp_min_c: round(tmin.value, 1),
        precipitation_mm: round(prcp.value ?? 0, 1),
        precipitation_class: rainClass(round(prcp.value ?? 0, 1)),
        condition: conditionOf(code.value) ?? "unknown",
        weather_code: code.value,
        source: tmax.model === "era5" ? "open-meteo archive, ERA5 reanalysis" : "open-meteo archive, ECMWF IFS analysis (ERA5 not yet published for this date)",
        source_model: tmax.model,
        grid_latitude: arch.json.latitude,
        grid_longitude: arch.json.longitude,
        ...(station
          ? {
              noaa_station: station.id,
              noaa_station_name: station.name,
              noaa_distance_km: station.distance_km,
              noaa_temp_max_c: station.temp_max_c,
              noaa_temp_min_c: station.temp_min_c,
              noaa_precipitation_mm: station.precipitation_mm,
            }
          : {}),
        cross_check: station == null ? "unavailable" : agree ? "agrees" : "differs",
      };
      cache.set(key, rec);
    }

    const out: Record<string, unknown> = {
      location: place.label,
      ...(place.assumption ? { assumption: place.assumption } : {}),
      date,
      ...rec,
      latitude: place.latitude,
      longitude: place.longitude,
      timezone: place.timezone,
      local_today: today,
    };

    if (claims.length) {
      let allOk = true;
      for (const { field, claim } of claims) {
        const observed = rec[field] as number;
        const tol = field === "precipitation_mm" ? Math.max(tolMm, observed * 0.25) : tolC;
        const diff = round(claim.canonical - observed, 2);
        const ok = Math.abs(diff) <= tol + 1e-9;
        allOk &&= ok;
        const short = field.replace(/_(c|mm)$/, "");
        out[`claimed_${field}`] = claim.canonical;
        out[`${short}_diff`] = diff;
        out[`${short}_verdict`] = ok ? "verified" : "not_verified";
        if (claim.unit !== "c" && claim.unit !== "mm") out[`claimed_${short}_original`] = claim.raw;
      }
      out.tolerance_c = tolC;
      out.tolerance_mm = tolMm;
      out.verdict = allOk ? "verified" : "not_verified";
      out.verified = allOk;
    }
    return out;
  };
}

/** Daily-total precipitation in plain words, so a claim such as "heavy rain" can be judged against the record. */
export function rainClass(mm: number): string {
  return mm < 0.1 ? "none recorded" : mm <= 2.5 ? "light" : mm <= 10 ? "moderate" : mm <= 50 ? "heavy" : "very heavy";
}
