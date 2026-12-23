// Records live upstream responses for each scenario into test/fixtures/recorded.json: npm run record
// The tests then replay them with the same clock, so every recorded answer is reproduced without a network.
import { readFileSync, writeFileSync } from "node:fs";
import { createApp, defaultCtx } from "../src/app.ts";
import { ctxFor, recordingFetch, replayFetch, type Entry, type Scenario } from "../test/replay.ts";

// wait for the large country feeds in full so the recording is complete
process.env.ISOBAR_FEED_WAIT_MS = "90000";
const real = defaultCtx();
const scenarios: { name: string; path: string; query: Record<string, string> }[] = [];
const add = (name: string, path: string, query: Record<string, string>) => scenarios.push({ name, path, query });

const day = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

// verify
add("verify london era5", "/verify", { location: "London", date: "2026-11-20" });
add("verify new york with noaa", "/verify", { location: "New York", date: "2026-12-01" });
add("verify chicago claim fahrenheit verified", "/verify", { location: "Chicago, IL", date: "2026-12-02", claim_temp_max: "54", claim_temp_min: "34", unit: "F" });
add("verify recent best match", "/verify", { location: "Berlin", date: day(-2) });
add("verify claim not verified", "/verify", { location: "Paris, France", date: "2026-11-25", claim_temp_max: "30", claim_precipitation: "0" });
add("verify future refused", "/verify", { location: "London", date: day(3) });
add("verify today refused", "/verify", { location: "London", date: day(0) });
add("verify ambiguous springfield", "/verify", { location: "Springfield", date: "2026-12-01" });
add("verify qualified springfield", "/verify", { location: "Springfield, Illinois", date: "2026-12-01" });
add("verify unknown place", "/verify", { location: "Qwzxplatz", date: "2026-12-01" });
add("verify paris texas", "/verify", { location: "Paris, Texas", date: "2026-12-01" });
add("verify paris in nowhere", "/verify", { location: "Paris, Narnia", date: "2026-12-01" });
add("verify unit mismatch", "/verify", { location: "London", date: "2026-11-20", claim_temp_max: "12 mm" });
add("verify bad date", "/verify", { location: "London", date: "2026-02-30" });
add("verify coordinates", "/verify", { location: "35.68,139.69", date: "2026-11-30" });

// forecast
add("forecast london 24h", "/forecast", { location: "London", window_hours: "24" });
add("forecast denver with nws", "/forecast", { location: "Denver, CO", window_hours: "24" });
add("forecast tokyo default window", "/forecast", { location: "Tokyo" });
add("forecast sydney 72h", "/forecast", { location: "Sydney, Australia", window_hours: "72" });
add("forecast window out of range", "/forecast", { location: "London", window_hours: "500" });
add("forecast ambiguous", "/forecast", { location: "Springfield" });
add("forecast unknown", "/forecast", { location: "Xyzzyville Qq" });

// storm
add("storm kansas nws", "/storm", { location: "Topeka, Kansas", window_hours: "24" });
add("storm seattle nws", "/storm", { location: "Seattle", window_hours: "48" });
add("storm anchorage nws", "/storm", { location: "Anchorage", window_hours: "24" });
add("storm berlin meteoalarm", "/storm", { location: "Berlin", window_hours: "24" });
add("storm reykjavik meteoalarm", "/storm", { location: "Reykjavik", window_hours: "48" });
add("storm madrid meteoalarm", "/storm", { location: "Madrid", window_hours: "24" });
add("storm lagos no feed", "/storm", { location: "Lagos, Nigeria", window_hours: "24" });
add("storm unknown", "/storm", { location: "Qwzxplatz" });
add("storm ambiguous", "/storm", { location: "Springfield" });

// forecast: places the leaderboard asked about that used to be refused
add("forecast salinas most populous", "/forecast", { location: "Salinas", window_hours: "24" });
add("forecast istanbul turkiye", "/forecast", { location: "Istanbul, T\u00fcrkiye", window_hours: "24" });
add("forecast kashan full detail", "/forecast", { location: "Kashan, Iran", window_hours: "24" });
add("forecast springfield most populous", "/forecast", { location: "Springfield" });
add("forecast portugal country", "/forecast", { location: "Portugal", window_hours: "24" });

// storm: NWS zone names, several areas, countries
add("storm sb coast zones", "/storm", { location: "Santa Barbara County Southwestern Coast; Santa Barbara County Southeastern Coast", window_hours: "24" });
add("storm slo beaches zones", "/storm", { location: "San Luis Obispo County Beaches; Santa Barbara County Central Coast Beaches", window_hours: "24" });
add("storm randolph wv zone", "/storm", { location: "Northwest Randolph, West Virginia", window_hours: "24" });
add("storm pocahontas wv zone", "/storm", { location: "Northwest Pocahontas, West Virginia", window_hours: "24" });
add("storm new mexico zone", "/storm", { location: "Far Northeast Highlands, New Mexico", window_hours: "24" });
add("storm baltimore washington", "/storm", { location: "Baltimore MD/Washington DC", window_hours: "24" });
add("storm portugal country", "/storm", { location: "Portugal", window_hours: "24" });
add("storm madagascar country", "/storm", { location: "Madagascar", window_hours: "24" });
add("storm australia country", "/storm", { location: "Australia", window_hours: "24" });

// verify: the day described in words so a claim such as "heavy rain" can be judged
add("verify rotterdam rain class", "/verify", { location: "Rotterdam", date: "2026-12-20" });
add("verify antwerp", "/verify", { location: "Antwerp", date: "2026-12-21" });

/** Keep the recorded NWS zone lists small: the zones that name the query, plus a few others (a zone outline is only about 30 KB and is kept whole, since its centre decides the forecast URL). */
function trimZones(entries: Record<string, Entry>, location: string): void {
  const names = location.split(/[;/]/).map((x) => x.split(",")[0]!.trim().toLowerCase()).filter(Boolean);
  for (const [k, e] of Object.entries(entries)) {
    if (k.includes("api.weather.gov/zones?")) {
      const j = JSON.parse(e.body);
      const f: any[] = j.features ?? [];
      const mine = f.filter((x) => names.includes(String(x.properties?.name ?? "").toLowerCase()));
      const rest = f.filter((x) => !mine.includes(x)).slice(0, 8);
      entries[k] = { status: e.status, body: JSON.stringify({ ...j, features: [...mine, ...rest] }) };
    }
  }
}

/** Keep recorded MeteoAlarm country feeds small: every warning that names the place, plus a few others. */
function trimFeeds(entries: Record<string, Entry>, location: string): void {
  const head = location.split(",")[0]!.trim().toLowerCase();
  for (const [k, e] of Object.entries(entries)) {
    if (!k.includes("feeds.meteoalarm.org")) continue;
    const j = JSON.parse(e.body);
    const all: any[] = j.warnings ?? [];
    const areaNames = (w: any): string => JSON.stringify((w?.alert?.info ?? []).flatMap((i: any) => (i.area ?? []).map((a: any) => a.areaDesc))).toLowerCase();
    const mine = all.filter((w) => areaNames(w).includes(head));
    const rest = all.filter((w) => !mine.includes(w)).slice(0, 12);
    entries[k] = { status: e.status, body: JSON.stringify({ ...j, warnings: [...mine.slice(0, 40), ...rest] }) };
  }
}

// ONLY=<regex> re-records just the matching scenarios and keeps the rest of the file
const only = process.env.ONLY ? new RegExp(process.env.ONLY, "i") : null;
const out: Scenario[] = [];
for (const s of scenarios.filter((x) => !only || only.test(x.name))) {
  const entries: Record<string, Entry> = {};
  const now = Date.now();
  const app = createApp(ctxFor(recordingFetch(real.fetch, entries), now));
  const r = await app(s.path, new URLSearchParams(s.query));
  trimFeeds(entries, s.query.location ?? "");
  trimZones(entries, s.query.location ?? "");
  // the stored answer is what the trimmed recording replays to, so the tests compare like with like
  const { fetch: replay } = replayFetch(entries);
  const again = await createApp(ctxFor(replay, now))(s.path, new URLSearchParams(s.query));
  console.log(again.status, s.name, JSON.stringify(again.body).slice(0, 200));
  out.push({ name: s.name, path: s.path, query: s.query, now, entries, status: again.status, body: again.body });
}
const file = new URL("../test/fixtures/recorded.json", import.meta.url);
const merged = only ? [...(JSON.parse(readFileSync(file, "utf8")) as Scenario[]).filter((x) => !out.some((o) => o.name === x.name)), ...out] : out;
writeFileSync(file, JSON.stringify(merged, null, 1));
console.log(`recorded ${out.length} scenarios`);
