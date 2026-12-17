// STORM_ALERT_GENERAL: storm or weather-disruption risk at a place over the next `window_hours`.
// Official warnings first: the NWS alerts API for US points, MeteoAlarm feeds for European countries (matched to
// the place by warning-area name). Then the Open-Meteo hourly forecast for peak gust, total precipitation and
// thunder. The risk score is the larger of the warning grade and the forecast grade; no warnings is an answer.
import { fetchJson, round, TtlCache, USER_AGENT, type Ctx } from "./core.ts";
import { createHourly } from "./forecast.ts";
import { norm, type Place } from "./geo.ts";
import { isThunder } from "./wmo.ts";

export const METEOALARM: Record<string, string> = {
  AT: "austria", BE: "belgium", BA: "bosnia-herzegovina", BG: "bulgaria", HR: "croatia", CY: "cyprus", CZ: "czechia",
  DK: "denmark", EE: "estonia", FI: "finland", FR: "france", DE: "germany", GR: "greece", HU: "hungary", IS: "iceland",
  IE: "ireland", IL: "israel", IT: "italy", LV: "latvia", LT: "lithuania", LU: "luxembourg", MT: "malta", MD: "moldova",
  ME: "montenegro", NL: "netherlands", MK: "republic-of-north-macedonia", NO: "norway", PL: "poland", PT: "portugal",
  RO: "romania", RS: "serbia", SK: "slovakia", SI: "slovenia", ES: "spain", SE: "sweden", CH: "switzerland",
  GB: "united-kingdom", UA: "ukraine",
};

export interface Alert {
  event: string;
  severity: string;
  headline: string;
  onset: string;
  ends: string;
  area: string;
  source: "nws" | "meteoalarm";
}

const SEVERITY_SCORE: Record<string, number> = { extreme: 0.9, severe: 0.7, moderate: 0.45, minor: 0.25 };
const SEVERITY_RANK = ["unknown", "minor", "moderate", "severe", "extreme"];

/** Piecewise-linear interpolation through (x, y) points, flat outside them. */
function ramp(x: number, pts: [number, number][]): number {
  if (x <= pts[0]![0]) return x < pts[0]![0] ? 0 : pts[0]![1];
  for (let i = 1; i < pts.length; i++) {
    const [x1, y1] = pts[i]!;
    const [x0, y0] = pts[i - 1]!;
    if (x <= x1) return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
  }
  return pts[pts.length - 1]![1];
}

export const gustScore = (g: number) => ramp(g, [[40, 0.05], [60, 0.25], [75, 0.4], [90, 0.6], [118, 0.85], [150, 0.95]]);
export const rainScore = (mm: number) => ramp(mm, [[5, 0.05], [20, 0.25], [50, 0.5], [100, 0.75], [200, 0.9]]);

export function levelOf(score: number): "LOW" | "MODERATE" | "HIGH" | "SEVERE" {
  return score < 0.25 ? "LOW" : score < 0.5 ? "MODERATE" : score < 0.75 ? "HIGH" : "SEVERE";
}

/** Does a MeteoAlarm warning area name refer to this place? Town, county and district names; the region only on an exact match. */
export function areaMatches(area: string, place: Place): boolean {
  const a = ` ${norm(area)} `;
  const tokens = [place.name, place.admin2, place.admin3].filter((t): t is string => !!t && norm(t).length >= 4).map(norm);
  if (tokens.some((t) => a.includes(` ${t} `))) return true;
  return !!place.admin1 && norm(place.admin1) === norm(area);
}

export function createStorm(ctx: Ctx, deps: { geo: (s: string) => Promise<Place>; hourly: ReturnType<typeof createHourly> }) {
  const feedCache = new TtlCache<any[]>(10 * 60_000, ctx.now);
  const inflight = new Map<string, Promise<any[] | null>>();
  /** How long a request waits for a large country feed before answering from the forecast alone. */
  const feedWaitMs = Number(process.env.ISOBAR_FEED_WAIT_MS ?? 12_000);

  /** One download per country at a time; the German feed is 5 MB and can take 20 s, so it keeps loading after a slow request gives up. */
  function loadFeed(slug: string): Promise<any[] | null> {
    let p = inflight.get(slug);
    if (!p) {
      p = fetchJson(ctx, `https://feeds.meteoalarm.org/api/v1/warnings/feeds-${slug}`, undefined, 60_000)
        .then((r) => {
          if (r.status !== 200 || !Array.isArray(r.json?.warnings)) return null;
          feedCache.set(slug, r.json.warnings);
          return r.json.warnings as any[];
        })
        .catch(() => null)
        .finally(() => inflight.delete(slug));
      inflight.set(slug, p);
    }
    return p;
  }
  async function feedFor(slug: string): Promise<{ warnings: any[] | null; slow: boolean }> {
    const fresh = feedCache.get(slug);
    if (fresh) return { warnings: fresh, slow: false };
    const loading = loadFeed(slug);
    let timer: NodeJS.Timeout | undefined;
    const slow = new Promise<"slow">((r) => {
      timer = setTimeout(() => r("slow"), feedWaitMs);
      timer.unref();
    });
    const got = await Promise.race([loading, slow]);
    clearTimeout(timer);
    if (got === "slow") return { warnings: null, slow: true };
    return { warnings: got, slow: false };
  }
  const headers = { "User-Agent": USER_AGENT, Accept: "application/geo+json" };

  async function nwsAlerts(place: Place, until: number): Promise<{ alerts: Alert[]; checked: string }> {
    const url = `https://api.weather.gov/alerts/active?point=${round(place.latitude, 4)},${round(place.longitude, 4)}`;
    const { status, json } = await fetchJson(ctx, url, { headers }).catch(() => ({ status: 0, json: null }));
    if (status === 400 || status === 404) return { alerts: [], checked: "outside_nws" };
    if (status !== 200 || !Array.isArray(json?.features)) return { alerts: [], checked: "nws_unavailable" };
    const now = ctx.now();
    const alerts: Alert[] = [];
    for (const f of json.features) {
      const p = f?.properties ?? {};
      if (p.status && p.status !== "Actual") continue;
      const end = Date.parse(p.ends ?? p.expires ?? "");
      const start = Date.parse(p.onset ?? p.effective ?? "");
      if (Number.isFinite(end) && end <= now) continue;
      if (Number.isFinite(start) && start > until) continue;
      alerts.push({
        event: p.event ?? "alert",
        severity: String(p.severity ?? "Unknown"),
        headline: p.headline ?? p.event ?? "",
        onset: p.onset ?? p.effective ?? "",
        ends: p.ends ?? p.expires ?? "",
        area: p.areaDesc ?? "",
        source: "nws",
      });
    }
    return { alerts, checked: "nws" };
  }

  async function meteoAlarm(place: Place, until: number): Promise<{ alerts: Alert[]; checked: string; unmatched: number }> {
    const slug = place.country_code ? METEOALARM[place.country_code] : undefined;
    if (!slug) return { alerts: [], checked: "no_official_feed", unmatched: 0 };
    const { warnings, slow } = await feedFor(slug);
    if (!warnings) return { alerts: [], checked: slow ? "meteoalarm_slow" : "meteoalarm_unavailable", unmatched: 0 };
    const now = ctx.now();
    const seen = new Set<string>();
    const alerts: Alert[] = [];
    let unmatched = 0;
    for (const w of warnings) {
      const a = w?.alert;
      if (!a || a.status === "Test" || a.msgType === "Cancel" || seen.has(a.identifier)) continue;
      const infos: any[] = Array.isArray(a.info) ? a.info : [];
      const info = infos.find((i) => String(i.language ?? "").toLowerCase().startsWith("en")) ?? infos[0];
      if (!info) continue;
      const end = Date.parse(info.expires ?? "");
      const start = Date.parse(info.onset ?? info.effective ?? "");
      if (Number.isFinite(end) && end <= now) continue;
      if (Number.isFinite(start) && start > until) continue;
      seen.add(a.identifier);
      const areas: string[] = (info.area ?? []).map((x: any) => String(x.areaDesc ?? ""));
      const hit = areas.find((x) => areaMatches(x, place));
      if (!hit) {
        unmatched++;
        continue;
      }
      alerts.push({
        event: info.event ?? "warning",
        severity: String(info.severity ?? "Unknown"),
        headline: info.headline ?? info.event ?? "",
        onset: info.onset ?? info.effective ?? "",
        ends: info.expires ?? "",
        area: hit,
        source: "meteoalarm",
      });
    }
    return { alerts, checked: "meteoalarm", unmatched };
  }

  return async function storm(location: string, hours: number): Promise<Record<string, unknown>> {
    const place = await deps.geo(location);
    const until = ctx.now() + hours * 3600_000;
    const official =
      place.country_code === "US" || (place.resolved_by === "coordinates" && !place.country_code)
        ? nwsAlerts(place, until).then((r) => ({ ...r, unmatched: 0 }))
        : meteoAlarm(place, until);
    const [h, off] = await Promise.all([deps.hourly(place, hours), official]);

    const n = Math.min(hours, h.time.length);
    const gusts = h.wind_gusts_10m.slice(0, n).filter((v): v is number => typeof v === "number");
    const codes = h.weather_code.slice(0, n);
    const peakGust = gusts.length ? round(Math.max(...gusts), 1) : 0;
    const precip = round(h.precipitation.slice(0, n).reduce((a, b) => a + (b ?? 0), 0), 1);
    const thunder = codes.some(isThunder);
    const hail = codes.some((c) => c >= 96);
    const heavySnow = codes.filter((c) => c === 75 || c === 86).length >= 2;

    const parts: Record<string, number> = {
      gust: gustScore(peakGust),
      precipitation: rainScore(precip),
      thunder: hail ? 0.6 : thunder ? 0.45 : 0,
      snow: heavySnow ? 0.45 : 0,
    };
    const forecastScore = Math.max(...Object.values(parts));
    const driver = Object.entries(parts).sort((a, b) => b[1] - a[1])[0]![0];

    const alerts = [...off.alerts].sort(
      (a, b) => SEVERITY_RANK.indexOf(b.severity.toLowerCase()) - SEVERITY_RANK.indexOf(a.severity.toLowerCase()),
    );
    const top = alerts[0];
    const alertScore = top ? SEVERITY_SCORE[top.severity.toLowerCase()] ?? 0.2 : 0;
    const score = round(Math.max(alertScore, forecastScore), 3);

    const start = h.time[0];
    const end = h.time[n - 1];
    return {
      location: place.label,
      risk_score: score,
      risk_level: levelOf(score),
      peak_gust_kmh: peakGust,
      precipitation_mm: precip,
      window: `${start} to ${end} local time (${h.timezone}), next ${hours} h`,
      window_hours: hours,
      alerts_count: alerts.length,
      alerts_checked: off.checked,
      ...(top
        ? {
            top_alert: top.event,
            top_alert_severity: top.severity,
            top_alert_headline: top.headline,
            top_alert_area: top.area,
            top_alert_ends: top.ends,
            alert_events: [...new Set(alerts.map((a) => a.event))].join("; "),
          }
        : {}),
      ...(off.unmatched ? { country_warnings_elsewhere: off.unmatched } : {}),
      thunder_forecast: thunder,
      risk_driver: alertScore >= forecastScore && top ? "official_warning" : driver,
      forecast_risk: round(forecastScore, 3),
      latitude: place.latitude,
      longitude: place.longitude,
      timezone: h.timezone,
    };
  };
}
