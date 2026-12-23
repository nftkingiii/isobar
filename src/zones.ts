// NWS public forecast zones ("Santa Barbara County Southwestern Coast", "Northwest Randolph, West Virginia").
// Warning text names these zones, not towns, so a place the geocoder does not know can still be a zone. The list
// comes from api.weather.gov (about 7 MB nationwide, 1 to 400 KB per state) and is cached for a day; a zone's centre
// is the mean of the vertices of its outline.
import { fetchJson, HttpError, TtlCache, USER_AGENT, type Ctx } from "./core.ts";
import { norm, US_STATES } from "./geo.ts";

export interface Zone {
  id: string;
  name: string;
  state: string;
}

const headers = { "User-Agent": USER_AGENT, Accept: "application/geo+json" };
const STATE_CODE: Record<string, string> = Object.fromEntries(Object.entries(US_STATES).map(([code, name]) => [name, code.toUpperCase()]));

/** "WV", "West Virginia" or "W. Va" to a two-letter code; undefined when it is not a US state. */
export function stateCode(s: string): string | undefined {
  const n = norm(s).replace(/\./g, "");
  if (US_STATES[n]) return n.toUpperCase();
  return STATE_CODE[n];
}

export function createZones(ctx: Ctx) {
  const lists = new TtlCache<Zone[]>(24 * 3600_000, ctx.now, 100);
  const centres = new TtlCache<{ latitude: number; longitude: number }>(24 * 3600_000, ctx.now, 5000);
  const inflight = new Map<string, Promise<Zone[]>>();

  function list(state?: string): Promise<Zone[]> {
    const key = state ?? "ALL";
    const hit = lists.get(key);
    if (hit) return Promise.resolve(hit);
    let p = inflight.get(key);
    if (!p) {
      const url = `https://api.weather.gov/zones?type=forecast&include_geometry=false${state ? `&area=${state}` : ""}`;
      p = fetchJson(ctx, url, { headers }, 30_000)
        .then(({ status, json }) => {
          if (status !== 200 || !Array.isArray(json?.features)) throw new HttpError(502, "zone_list_unavailable");
          const zones: Zone[] = json.features
            .map((f: any) => f?.properties)
            .filter((x: any) => x?.id && x?.name)
            .map((x: any) => ({ id: String(x.id), name: String(x.name), state: String(x.state ?? "") }));
          lists.set(key, zones);
          return zones;
        })
        .finally(() => inflight.delete(key));
      inflight.set(key, p);
    }
    return p;
  }

  /** Zones whose name equals `name` (accent- and case-insensitive), within `state` when one is given. */
  async function find(name: string, state?: string): Promise<Zone[]> {
    const code = state ? stateCode(state) : undefined;
    if (state && !code) return [];
    const zones = await list(code);
    const n = norm(name);
    return zones.filter((z) => norm(z.name) === n && (!code || z.state === code));
  }

  async function centre(zone: Zone): Promise<{ latitude: number; longitude: number }> {
    const hit = centres.get(zone.id);
    if (hit) return hit;
    const { status, json } = await fetchJson(ctx, `https://api.weather.gov/zones/forecast/${zone.id}`, { headers });
    const g = json?.geometry;
    const rings: number[][][] = g?.type === "Polygon" ? [g.coordinates?.[0]] : g?.type === "MultiPolygon" ? g.coordinates.map((p: number[][][]) => p[0]) : [];
    const ring = rings.filter(Boolean).sort((a, b) => b.length - a.length)[0];
    if (status !== 200 || !ring?.length) throw new HttpError(502, "zone_geometry_unavailable", { zone: zone.id });
    const c = {
      latitude: Math.round((ring.reduce((a, p) => a + p[1]!, 0) / ring.length) * 1e4) / 1e4,
      longitude: Math.round((ring.reduce((a, p) => a + p[0]!, 0) / ring.length) * 1e4) / 1e4,
    };
    centres.set(zone.id, c);
    return c;
  }

  return { find, centre, list };
}
