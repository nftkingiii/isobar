// Place names resolved with Open-Meteo's geocoding API (GeoNames data, no key).
// A qualifier after a comma ("Paris, Texas", "Springfield, IL", "Cambridge, UK") must match the place's region,
// county or country; it is never dropped. A bare name shared by places of similar size is refused with the
// candidates instead of guessed.
import { fetchJson, HttpError, TtlCache, type Ctx } from "./core.ts";

export interface Place {
  name: string;
  admin1?: string;
  admin2?: string;
  admin3?: string;
  country?: string;
  country_code?: string;
  latitude: number;
  longitude: number;
  timezone: string;
  population?: number;
  label: string;
  /** "geocoded" for a name, "coordinates" for a lat,lon pair given directly */
  resolved_by: "geocoded" | "coordinates";
  /** a whole country was named: it is assessed at the country's reference point */
  scope?: "country";
  /** plain-language note on a choice made for the caller (most populous match, country reference point); stated in the answer */
  assumption?: string;
}

export const US_STATES: Record<string, string> = {
  al: "alabama", ak: "alaska", az: "arizona", ar: "arkansas", ca: "california", co: "colorado", ct: "connecticut",
  de: "delaware", fl: "florida", ga: "georgia", hi: "hawaii", id: "idaho", il: "illinois", in: "indiana", ia: "iowa",
  ks: "kansas", ky: "kentucky", la: "louisiana", me: "maine", md: "maryland", ma: "massachusetts", mi: "michigan",
  mn: "minnesota", ms: "mississippi", mo: "missouri", mt: "montana", ne: "nebraska", nv: "nevada", nh: "new hampshire",
  nj: "new jersey", nm: "new mexico", ny: "new york", nc: "north carolina", nd: "north dakota", oh: "ohio",
  ok: "oklahoma", or: "oregon", pa: "pennsylvania", ri: "rhode island", sc: "south carolina", sd: "south dakota",
  tn: "tennessee", tx: "texas", ut: "utah", vt: "vermont", va: "virginia", wa: "washington", wv: "west virginia",
  wi: "wisconsin", wy: "wyoming", dc: "district of columbia",
};

const COUNTRY_ALIASES: Record<string, string> = {
  usa: "US", us: "US", "u.s.": "US", "u.s.a.": "US", "united states of america": "US", america: "US",
  uk: "GB", "u.k.": "GB", britain: "GB", "great britain": "GB", "united kingdom": "GB",
  turkiye: "TR", turkey: "TR", "t\u00fcrkiye": "TR", uae: "AE", holland: "NL", "south korea": "KR", korea: "KR", russia: "RU", czech: "CZ", "czech republic": "CZ",
};

export const norm = (s: string): string =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9.]+/g, " ").trim();

function labelOf(r: { name: string; admin1?: string; country?: string }): string {
  return [r.name, r.admin1 && r.admin1 !== r.name ? r.admin1 : undefined, r.country].filter(Boolean).join(", ");
}

function matchesQualifier(r: any, q: string): boolean {
  const n = norm(q);
  if (!n) return true;
  const fields = [r.admin1, r.admin2, r.admin3, r.admin4, r.country].filter(Boolean).map((x: string) => norm(x));
  if (fields.includes(n)) return true;
  const cc = String(r.country_code ?? "").toUpperCase();
  if (n.length === 2 && cc === n.toUpperCase()) return true;
  if (COUNTRY_ALIASES[n] && COUNTRY_ALIASES[n] === cc) return true;
  const c = norm(r.country ?? "");
  if (c && (c.endsWith(` ${n}`) || c.startsWith(`${n} `))) return true;
  if (cc === "US" && US_STATES[n] && norm(r.admin1 ?? "") === US_STATES[n]) return true;
  return false;
}

const COORDS = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;

/** Capital used as the reference point when a bare US state name is given. New York and Washington stay the cities, Georgia stays ambiguous with the country. */
const STATE_CAPITALS: Record<string, string> = {
  alabama: "Montgomery", alaska: "Juneau", arizona: "Phoenix", arkansas: "Little Rock", california: "Sacramento", colorado: "Denver",
  connecticut: "Hartford", delaware: "Dover", florida: "Tallahassee", hawaii: "Honolulu", idaho: "Boise", illinois: "Springfield",
  indiana: "Indianapolis", iowa: "Des Moines", kansas: "Topeka", kentucky: "Frankfort", louisiana: "Baton Rouge", maine: "Augusta",
  maryland: "Annapolis", massachusetts: "Boston", michigan: "Lansing", minnesota: "Saint Paul", mississippi: "Jackson", missouri: "Jefferson City",
  montana: "Helena", nebraska: "Lincoln", nevada: "Carson City", "new hampshire": "Concord", "new jersey": "Trenton", "new mexico": "Santa Fe",
  "north carolina": "Raleigh", "north dakota": "Bismarck", ohio: "Columbus", oklahoma: "Oklahoma City", oregon: "Salem", pennsylvania: "Harrisburg",
  "rhode island": "Providence", "south carolina": "Columbia", "south dakota": "Pierre", tennessee: "Nashville", texas: "Austin", utah: "Salt Lake City",
  vermont: "Montpelier", virginia: "Richmond", "west virginia": "Charleston", wisconsin: "Madison", wyoming: "Cheyenne",
};

export function createGeo(ctx: Ctx) {
  const cache = new TtlCache<any[]>(24 * 3600_000, ctx.now);
  const tzCache = new TtlCache<string>(24 * 3600_000, ctx.now);

  async function search(name: string): Promise<any[]> {
    const key = norm(name);
    const hit = cache.get(key);
    if (hit) return hit;
    const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=20&language=en&format=json`;
    const { status, json } = await fetchJson(ctx, url);
    if (status !== 200 || !json) throw new HttpError(502, "geocoder_unavailable");
    const rows = Array.isArray(json.results) ? json.results : [];
    cache.set(key, rows);
    return rows;
  }

  async function timezoneAt(lat: number, lon: number): Promise<string> {
    const key = `${lat},${lon}`;
    const hit = tzCache.get(key);
    if (hit) return hit;
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&timezone=auto&forecast_days=1&daily=weather_code`;
    const { status, json } = await fetchJson(ctx, url);
    if (status !== 200 || typeof json?.timezone !== "string") throw new HttpError(502, "timezone_unavailable");
    tzCache.set(key, json.timezone);
    return json.timezone;
  }

  return async function resolve(raw: string): Promise<Place> {
    const text = raw.trim().replace(/\s+/g, " ");
    if (!text) throw new HttpError(400, "missing_location");

    const c = COORDS.exec(text);
    if (c) {
      const lat = Number(c[1]);
      const lon = Number(c[2]);
      if (Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new HttpError(400, "invalid_coordinates");
      const timezone = await timezoneAt(lat, lon);
      return { name: `${lat},${lon}`, latitude: lat, longitude: lon, timezone, label: `${lat}, ${lon}`, resolved_by: "coordinates" };
    }

    // "Florida" is the US state, not the town of that name in Cuba: use the state capital and say so
    const capital = STATE_CAPITALS[norm(text)];
    if (capital) {
      const place = await resolve(`${capital}, ${text}`);
      return { ...place, assumption: `"${text}" was read as the US state: conditions are taken at its capital, ${place.label}, and are not a state-wide average.` };
    }

    // "Baltimore MD" and "Washington D.C." name a US state or district without a comma
    const tail = /^(.+?)\s+(d\.?c\.?|[A-Za-z]{2})$/i.exec(text);
    const code = tail ? norm(tail[2]!).replace(/\./g, "") : "";
    const useLoose = !!tail && !text.includes(",") && !!US_STATES[code] && (await search(text)).length === 0;
    const loose = useLoose ? `${tail![1]}, ${code}` : text;
    const [head, ...quals] = loose.split(",").map((s) => s.trim()).filter(Boolean);
    if (!head || head.length < 2) throw new HttpError(400, "unknown_location", { location: raw });
    const rows = await search(head);
    let pool = rows.filter((r) => quals.every((q) => matchesQualifier(r, q)));
    if (!pool.length) {
      throw new HttpError(404, "unknown_location", {
        location: raw,
        ...(rows.length && quals.length ? { note: `no place called ${head} in ${quals.join(", ")}` } : {}),
      });
    }
    // exact-name matches first; alternate-name hits only when nothing matches the name itself
    const exact = pool.filter((r) => norm(r.name) === norm(head));
    if (exact.length) pool = exact;
    pool = [...pool].sort((a, b) => (b.population ?? 0) - (a.population ?? 0));

    // a bare country name means the country itself
    const country = quals.length === 0 ? pool.find((r) => r.feature_code === "PCLI") : undefined;
    const top = country ?? pool[0]!;
    const second = pool.find((r) => r !== top);
    const p1 = top.population ?? 0;
    const p2 = second?.population ?? 0;
    const clear = !second || top.feature_code === "PPLC" || (p1 >= 50_000 && p1 >= 4 * p2);
    let assumption: string | undefined;
    if (!clear && !country) {
      if (!p1) {
        throw new HttpError(400, "ambiguous_location", {
          location: raw,
          candidates: pool.slice(0, 5).map((r) => labelOf(r)),
          hint: "add the region or country, for example 'Springfield, Illinois'",
        });
      }
      const others = pool.filter((r) => r !== top).slice(0, 3).map((r) => labelOf(r));
      assumption = `"${raw.trim()}" matches ${pool.length} places; the most populous, ${labelOf(top)} (population ${p1.toLocaleString("en-US")}), was used. Others include ${others.join("; ")}.`;
    }
    if (country) {
      const timezone = typeof top.timezone === "string" ? top.timezone : await timezoneAt(top.latitude, top.longitude);
      return {
        name: top.name,
        country: top.country ?? top.name,
        country_code: top.country_code,
        latitude: top.latitude,
        longitude: top.longitude,
        timezone,
        population: top.population,
        label: top.country ?? top.name,
        resolved_by: "geocoded",
        scope: "country",
        assumption: `"${raw.trim()}" is a country, not a point: conditions are taken at its reference point (${top.latitude}, ${top.longitude}) and are not a country-wide average.`,
      };
    }
    if (typeof top.timezone !== "string") throw new HttpError(404, "unknown_location", { location: raw });
    return {
      name: top.name,
      admin1: top.admin1,
      admin2: top.admin2,
      admin3: top.admin3,
      country: top.country,
      country_code: top.country_code,
      latitude: top.latitude,
      longitude: top.longitude,
      timezone: top.timezone,
      population: top.population,
      label: labelOf(top),
      resolved_by: "geocoded",
      ...(assumption ? { assumption } : {}),
    };
  };
}
