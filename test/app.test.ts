import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { localParts, parseWindow, type FetchFn } from "../src/core.ts";
import { areaMatches, gustScore, levelOf } from "../src/storm.ts";
import { parseClaim } from "../src/units.ts";
import { windowCondition } from "../src/forecast.ts";
import { ctxFor, replayFetch, type Scenario } from "./replay.ts";

const recorded: Scenario[] = JSON.parse(readFileSync(new URL("./fixtures/recorded.json", import.meta.url), "utf8"));
const by = (name: string): Scenario => {
  const s = recorded.find((x) => x.name === name);
  assert.ok(s, `no recorded scenario ${name}`);
  return s;
};
async function replay(name: string) {
  const s = by(name);
  const { fetch, misses } = replayFetch(s.entries);
  const r = await createApp(ctxFor(fetch, s.now))(s.path, new URLSearchParams(s.query));
  return { s, r, misses };
}

// ---- recorded real responses (2026-12-17), replayed with the same clock and no network ----

test("every recorded live scenario replays to the same answer", async () => {
  assert.ok(recorded.length >= 30);
  for (const s of recorded) {
    const { fetch, misses } = replayFetch(s.entries);
    const r = await createApp(ctxFor(fetch, s.now))(s.path, new URLSearchParams(s.query));
    assert.equal(r.status, s.status, s.name);
    assert.deepEqual(JSON.parse(JSON.stringify(r.body)), s.body, s.name);
    assert.deepEqual(misses, [], `${s.name} asked for something that was not recorded`);
  }
});

test("every successful reply carries answer, confidence and reason without placeholders", async () => {
  let n = 0;
  for (const s of recorded.filter((x) => x.status === 200)) {
    const b = s.body;
    assert.equal(typeof b.answer, "string", s.name);
    assert.ok((b.answer as string).length > 20, s.name);
    assert.ok(!/undefined|NaN|null/.test(`${b.answer} ${b.reason}`), `${s.name}: ${b.answer} ${b.reason}`);
    assert.ok(typeof b.confidence === "number" && b.confidence > 0 && b.confidence <= 1, s.name);
    n++;
  }
  assert.ok(n >= 15);
});

test("verify: flat scalar fields match the intent schema", async () => {
  const { r } = await replay("verify london era5");
  assert.equal(r.status, 200);
  assert.equal(typeof r.body.location, "string");
  assert.equal(r.body.date, "2026-11-20");
  for (const k of ["temp_max_c", "temp_min_c", "precipitation_mm"]) assert.equal(typeof r.body[k], "number", k);
  assert.equal(typeof r.body.condition, "string");
  assert.equal(r.body.source_model, "era5");
  for (const v of Object.values(r.body)) assert.ok(typeof v !== "object" || v === null);
});

test("verify: NOAA station cross-check is reported when a station reported that day", async () => {
  const { r } = await replay("verify new york with noaa");
  assert.equal(r.body.cross_check, "agrees");
  assert.match(String(r.body.noaa_station_name), /CENTRAL PARK/);
});

test("verify: recent day falls back to the analysis series and says so", async () => {
  const { r } = await replay("verify recent best match");
  assert.equal(r.body.source_model, "best_match");
  assert.match(String(r.body.source), /not yet published/);
  assert.ok((r.body.confidence as number) < 0.93);
});

test("verify: claims get a verdict with tolerance, Fahrenheit is converted", async () => {
  const f = (await replay("verify chicago claim fahrenheit verified")).r.body;
  assert.equal(f.verdict, "verified");
  assert.equal(f.verified, true);
  assert.equal(f.claimed_temp_max_original, "54");
  assert.equal(f.tolerance_c, 2);
  const bad = (await replay("verify claim not verified")).r.body;
  assert.equal(bad.verdict, "not_verified");
  assert.equal(bad.temp_max_verdict, "not_verified");
  assert.equal(bad.precipitation_verdict, "not_verified");
  assert.match(String(bad.answer), /not verified/);
});

test("verify: future and same-day windows are refused", async () => {
  for (const n of ["verify future refused", "verify today refused"]) {
    const { r } = await replay(n);
    assert.equal(r.status, 400, n);
    assert.equal(r.body.error, "date_not_past", n);
  }
});

test("verify: unit mismatch, bad date and out-of-range tolerance are refused", async () => {
  const u = await replay("verify unit mismatch");
  assert.equal(u.r.status, 400);
  assert.equal(u.r.body.error, "unit_mismatch");
  assert.equal((await replay("verify bad date")).r.body.error, "invalid_date");
  const app = createApp(ctxFor(async () => { throw new Error("no network"); }, Date.now()));
  assert.equal((await app("/verify", new URLSearchParams({ location: "London", date: "2020-01-01", tolerance_c: "99" }))).body.error, "invalid_tolerance");
  assert.equal((await app("/verify", new URLSearchParams({ location: "London", date: "2020-01-01", claim_precipitation: "5 F" }))).body.error, "unit_mismatch");
  assert.equal((await app("/verify", new URLSearchParams({ location: "London", date: "1900-01-01" }))).body.error, "date_before_archive");
  assert.equal((await app("/verify", new URLSearchParams({ location: "London" }))).body.error, "missing_date");
});

test("places: a bare name shared by several places uses the most populous and says so; a qualifier picks another and is never dropped", async () => {
  for (const n of ["verify ambiguous springfield", "forecast ambiguous", "storm ambiguous"]) {
    const { r } = await replay(n);
    assert.equal(r.status, 200, n);
    assert.match(String(r.body.location), /Springfield, Missouri/, n);
    assert.match(String(r.body.assumption), /most populous/, n);
    assert.match(String(r.body.answer), /Assumption: .*most populous/, n);
    assert.ok((r.body.confidence as number) <= 0.85, n);
  }
  assert.match(String((await replay("verify qualified springfield")).r.body.location), /Illinois/);
  assert.equal((await replay("verify qualified springfield")).r.body.assumption, undefined);
  assert.match(String((await replay("verify paris texas")).r.body.location), /Texas/);
  const nowhere = await replay("verify paris in nowhere");
  assert.equal(nowhere.r.status, 404);
  assert.equal(nowhere.r.body.error, "unknown_location");
});

test("places: a name with no population to choose by is still refused with candidates", async () => {
  const rows = [place({ name: "Nowhereton", population: undefined, admin1: "A" }), place({ name: "Nowhereton", population: undefined, admin1: "B" })];
  const app = createApp(ctxFor(synth({ geocoding: geoOf(rows) }), NOW));
  const r = await app("/forecast", new URLSearchParams({ location: "Nowhereton" }));
  assert.equal(r.status, 400);
  assert.equal(r.body.error, "ambiguous_location");
});

test("places: unresolvable places are refused by all three endpoints", async () => {
  for (const n of ["verify unknown place", "forecast unknown", "storm unknown"]) {
    const { r } = await replay(n);
    assert.equal(r.status, 404, n);
    assert.equal(r.body.error, "unknown_location", n);
  }
});

test("places: coordinates are accepted and bad ones refused", async () => {
  assert.equal((await replay("verify coordinates")).r.body.temp_max_c, 14);
  const app = createApp(ctxFor(async () => { throw new Error("no network"); }, Date.now()));
  assert.equal((await app("/forecast", new URLSearchParams({ location: "95,10" }))).body.error, "invalid_coordinates");
});

test("forecast: schema fields, default window, NWS cross-check for a US point", async () => {
  const d = (await replay("forecast denver with nws")).r.body;
  for (const k of ["temp_max_c", "temp_min_c", "precipitation_probability_pct"]) assert.equal(typeof d[k], "number", k);
  assert.equal(typeof d.when, "string");
  assert.equal(typeof d.condition, "string");
  assert.equal(d.cross_check, "agrees");
  assert.ok((d.temp_max_c as number) >= (d.temp_min_c as number));
  const t = (await replay("forecast tokyo default window")).r.body;
  assert.equal(t.window_hours, 24);
  assert.equal(t.cross_check, "not_applicable");
  assert.equal((await replay("forecast sydney 72h")).r.body.hours_covered, 72);
});

test("forecast: window outside 1..240 is refused", async () => {
  const { r } = await replay("forecast window out of range");
  assert.equal(r.status, 400);
  assert.equal(r.body.error, "window_hours_out_of_range");
  assert.equal(parseWindow(""), 24);
  assert.equal(parseWindow("48 hours"), 48);
  assert.throws(() => parseWindow("0"));
  assert.throws(() => parseWindow("abc"));
});

test("storm: no active alerts is an answer, not an error", async () => {
  let quiet = 0;
  for (const n of ["storm kansas nws", "storm anchorage nws", "storm berlin meteoalarm", "storm madrid meteoalarm", "storm reykjavik meteoalarm", "storm seattle nws"]) {
    const { r } = await replay(n);
    assert.equal(r.status, 200, n);
    if (r.body.alerts_count === 0) {
      quiet++;
      assert.match(String(r.body.answer), /no official warnings/, n);
    } else {
      assert.match(String(r.body.answer), /official warning/, n);
    }
    assert.ok(["LOW", "MODERATE", "HIGH", "SEVERE"].includes(String(r.body.risk_level)));
    assert.equal(typeof r.body.risk_score, "number");
    assert.equal(typeof r.body.peak_gust_kmh, "number");
    assert.equal(typeof r.body.window, "string");
  }
  assert.ok(quiet >= 3, "the recording should include several quiet places");
});

test("storm: a country with no free feed is forecast-only and says so", async () => {
  const { r } = await replay("storm lagos no feed");
  assert.equal(r.body.alerts_checked, "no_official_feed");
  assert.ok((r.body.confidence as number) < 0.8);
});

test("storm: a stormy forecast raises the level without any warning", async () => {
  const { r } = await replay("storm seattle nws");
  assert.equal(r.body.alerts_count, 0);
  assert.notEqual(r.body.risk_level, "LOW");
  assert.ok(["gust", "precipitation"].includes(String(r.body.risk_driver)));
});

// ---- synthetic upstreams (labelled synthetic: hand-built to reach states the live run did not show) ----

const NOW = Date.parse("2026-12-17T20:00:00Z");
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });

function synth(handlers: Record<string, (url: string) => Response>): FetchFn {
  return async (url) => {
    for (const [frag, h] of Object.entries(handlers)) if (url.includes(frag)) return h(url);
    throw new TypeError(`unexpected ${url}`);
  };
}
const geoOf = (rows: object[]) => () => json({ results: rows });
const place = (o: object) => ({ name: "X", latitude: 1, longitude: 2, timezone: "UTC", country_code: "US", country: "United States", feature_code: "PPLA", population: 100000, ...o });
const hourlyOf = (gust: number, rain: number, code = 3) => () => {
  const time = Array.from({ length: 24 }, (_, i) => `2026-12-17T${String((i + 20) % 24).padStart(2, "0")}:00`);
  return json({
    timezone: "UTC",
    hourly: {
      time,
      temperature_2m: time.map(() => 5),
      precipitation_probability: time.map(() => 10),
      precipitation: time.map(() => rain / 24),
      weather_code: time.map(() => code),
      wind_gusts_10m: time.map(() => gust),
    },
  });
};

test("storm: an NWS warning in force sets the level, headline and area", async () => {
  const nws = () =>
    json({
      features: [
        { properties: { event: "Tornado Warning", severity: "Extreme", status: "Actual", headline: "Tornado Warning issued", areaDesc: "Dallas, TX", onset: "2026-12-17T19:00:00Z", ends: "2026-12-17T23:00:00Z" } },
        { properties: { event: "Wind Advisory", severity: "Minor", status: "Actual", headline: "Wind Advisory", areaDesc: "Dallas, TX", onset: "2026-12-17T19:00:00Z", ends: "2026-12-18T01:00:00Z" } },
        { properties: { event: "Old Watch", severity: "Severe", status: "Actual", areaDesc: "Dallas, TX", ends: "2026-12-17T10:00:00Z" } },
        { properties: { event: "Exercise", severity: "Extreme", status: "Exercise", areaDesc: "Dallas, TX", ends: "2026-12-18T10:00:00Z" } },
      ],
    });
  const app = createApp(ctxFor(synth({ "geocoding": geoOf([place({ name: "Dallas", admin1: "Texas", population: 1300000 })]), "api.weather.gov/alerts": nws, "api.open-meteo.com": hourlyOf(30, 0) }), NOW));
  const r = await app("/storm", new URLSearchParams({ location: "Dallas", window_hours: "24" }));
  assert.equal(r.status, 200);
  assert.equal(r.body.alerts_count, 2);
  assert.equal(r.body.top_alert, "Tornado Warning");
  assert.equal(r.body.risk_level, "SEVERE");
  assert.equal(r.body.risk_driver, "official_warning");
  assert.match(String(r.body.answer), /Tornado Warning/);
});

test("storm: MeteoAlarm warnings are matched by exact area name only", async () => {
  const w = (area: string, id: string) => ({
    alert: { identifier: id, status: "Actual", info: [{ language: "en", event: "Wind warning", severity: "Moderate", onset: "2026-12-17T21:00:00+01:00", expires: "2026-12-18T09:00:00+01:00", headline: "Wind", area: [{ areaDesc: area }] }] },
  });
  const feed = () => json({ warnings: [w("Sierra de Madrid", "a"), w("Madrid", "b"), w("Barcelona", "c")] });
  const app = createApp(ctxFor(synth({ "geocoding": geoOf([place({ name: "Madrid", admin1: "Madrid", country_code: "ES", country: "Spain", feature_code: "PPLC", population: 3000000 })]), "feeds.meteoalarm.org": feed, "api.open-meteo.com": hourlyOf(20, 0) }), NOW));
  const r = await app("/storm", new URLSearchParams({ location: "Madrid" }));
  assert.equal(r.body.alerts_count, 1);
  assert.equal(r.body.top_alert_area, "Madrid");
  assert.equal(r.body.country_warnings_elsewhere, 2);
  assert.equal(r.body.risk_level, "MODERATE");
  assert.ok(areaMatches("Sierra de MADRID".replace("Sierra de ", ""), { name: "Madrid" } as any));
  assert.ok(!areaMatches("Sierra de Madrid", { name: "Madrid", admin1: "Madrid" } as any));
});

test("storm: an unreachable warning feed degrades to forecast-only, flagged", async () => {
  const app = createApp(ctxFor(synth({ "geocoding": geoOf([place({ name: "Dallas", admin1: "Texas", population: 1300000 })]), "api.weather.gov/alerts": () => json({}, 500), "api.open-meteo.com": hourlyOf(10, 0) }), NOW));
  const r = await app("/storm", new URLSearchParams({ location: "Dallas" }));
  assert.equal(r.status, 200);
  assert.equal(r.body.alerts_checked, "nws_unavailable");
});

test("storm: precipitation, thunder and hail raise the forecast grade", async () => {
  const mk = (gust: number, rain: number, code: number) =>
    createApp(ctxFor(synth({ "geocoding": geoOf([place({ name: "Dallas", admin1: "Texas", population: 1300000 })]), "api.weather.gov/alerts": () => json({ features: [] }), "api.open-meteo.com": hourlyOf(gust, rain, code) }), NOW));
  const wet = await mk(20, 120, 65)("/storm", new URLSearchParams({ location: "Dallas" }));
  assert.equal(wet.body.risk_level, "SEVERE");
  const hail = await mk(20, 0, 99)("/storm", new URLSearchParams({ location: "Dallas" }));
  assert.equal(hail.body.thunder_forecast, true);
  assert.equal(hail.body.risk_level, "HIGH");
  assert.equal(levelOf(0.24), "LOW");
  assert.equal(levelOf(0.75), "SEVERE");
  assert.ok(gustScore(120) > gustScore(80));
});

// ---- timezone edges ----

test("timezone: 'past' is judged on the calendar at the place, not UTC", async () => {
  // 2026-12-17T20:00Z is already 18 Dec in Auckland and still 17 Dec (10:00) in Honolulu
  assert.equal(localParts(NOW, "Pacific/Auckland").date, "2026-12-18");
  assert.equal(localParts(NOW, "Pacific/Honolulu").date, "2026-12-17");
  const archive = () => json({ latitude: 1, longitude: 2, daily: { time: ["2026-12-17"], temperature_2m_max_era5: [20], temperature_2m_min_era5: [10], precipitation_sum_era5: [0], weather_code_era5: [1] } });
  const mk = (timezone: string, cc: string) =>
    createApp(ctxFor(synth({ "geocoding": geoOf([place({ name: "Zed", timezone, country_code: cc, country: "Zedland", population: 500000 })]), "archive-api": archive, "ncei.noaa.gov": () => json({ results: [] }) }), NOW));
  const auckland = await mk("Pacific/Auckland", "NZ")("/verify", new URLSearchParams({ location: "Zed", date: "2026-12-17" }));
  assert.equal(auckland.status, 200);
  assert.equal(auckland.body.local_today, "2026-12-18");
  assert.equal(auckland.body.cross_check, "unavailable");
  const honolulu = await mk("Pacific/Honolulu", "US")("/verify", new URLSearchParams({ location: "Zed", date: "2026-12-17" }));
  assert.equal(honolulu.status, 400);
  assert.equal(honolulu.body.error, "date_not_past");
  assert.equal(honolulu.body.local_today, "2026-12-17");
});

test("timezone: local hour handles a DST-free zone with a half-hour offset", () => {
  assert.deepEqual(localParts(Date.parse("2026-12-17T18:45:00Z"), "Asia/Kolkata"), { date: "2026-12-18", hour: 0 });
  assert.equal(localParts(Date.parse("2026-12-17T23:59:00Z"), "UTC").date, "2026-12-17");
});

test("verify: archive with no values yet is refused, not guessed", async () => {
  const archive = () => json({ latitude: 1, longitude: 2, daily: { time: ["2026-12-16"], temperature_2m_max_era5: [null], temperature_2m_min_era5: [null], precipitation_sum_era5: [null], weather_code_era5: [null] } });
  const app = createApp(ctxFor(synth({ "geocoding": geoOf([place({ name: "Zed", population: 500000 })]), "archive-api": archive, "ncei.noaa.gov": () => json({ results: [] }) }), NOW));
  const r = await app("/verify", new URLSearchParams({ location: "Zed", date: "2026-12-16" }));
  assert.equal(r.status, 404);
  assert.equal(r.body.error, "not_yet_recorded");
});

test("upstream failure: unreachable archive gives 502 after one retry", async () => {
  let calls = 0;
  const app = createApp(ctxFor(synth({ "geocoding": geoOf([place({ name: "Zed", population: 500000 })]), "archive-api": () => { calls++; throw new TypeError("down"); }, "ncei.noaa.gov": () => json({ results: [] }) }), NOW));
  const r = await app("/verify", new URLSearchParams({ location: "Zed", date: "2026-12-16" }));
  assert.equal(r.status, 502);
  assert.equal(calls, 2);
});

// ---- units, conditions, routing ----

test("units: temperatures and rain convert, wrong-quantity units are a mismatch", () => {
  assert.equal(parseClaim("75F", "temperature")!.canonical, 23.89);
  assert.equal(parseClaim("24 °C", "temperature")!.canonical, 24);
  assert.equal(parseClaim("300 K", "temperature")!.canonical, 26.85);
  assert.equal(parseClaim("0.5 in", "precipitation")!.canonical, 12.7);
  assert.equal(parseClaim("10", "precipitation", "mm")!.canonical, 10);
  assert.equal(parseClaim("", "temperature"), undefined);
  assert.throws(() => parseClaim("12 mm", "temperature"), (e: any) => e.code === "unit_mismatch");
  assert.throws(() => parseClaim("20 C", "precipitation"), (e: any) => e.code === "unit_mismatch");
  assert.throws(() => parseClaim("20 parsecs", "temperature"), (e: any) => e.code === "unknown_unit");
});

test("forecast condition: thunder wins, a single wet hour does not", () => {
  assert.equal(windowCondition([3, 3, 95, 3]).condition, "thunderstorm");
  assert.equal(windowCondition([3, 3, 61, 3]).condition, "overcast");
  assert.equal(windowCondition([61, 61, 3]).condition, "slight rain");
});

test("routing: unknown paths 404, oversize parameters 400", async () => {
  const app = createApp(ctxFor(async () => { throw new Error("no network"); }, NOW));
  assert.equal((await app("/nope", new URLSearchParams())).status, 404);
  const r = await app("/forecast", new URLSearchParams({ location: "x".repeat(300) }));
  assert.equal(r.status, 400);
  assert.equal(r.body.error, "param_too_long");
});

// ---- WEATHER_CHECK_TEMPERATURE ----

const recordedTemp: Scenario[] = JSON.parse(readFileSync(new URL("./fixtures/recorded-temperature.json", import.meta.url), "utf8"));
async function replayTemp(name: string) {
  const s = recordedTemp.find((x) => x.name === name);
  assert.ok(s, `no recorded scenario ${name}`);
  const { fetch, misses } = replayFetch(s.entries);
  const r = await createApp(ctxFor(fetch, s.now))(s.path, new URLSearchParams(s.query));
  return { s, r, misses };
}

test("temperature: every recorded live scenario replays to the same answer", async () => {
  assert.ok(recordedTemp.length >= 7);
  for (const s of recordedTemp) {
    const { r, misses } = await replayTemp(s.name);
    assert.equal(r.status, s.status, s.name);
    assert.deepEqual(JSON.parse(JSON.stringify(r.body)), s.body, s.name);
    assert.deepEqual(misses, [], s.name);
  }
});

test("temperature: the scored field is a flat number in degrees Celsius, with answer, confidence and reason", async () => {
  for (const n of ["temperature london", "temperature karachi", "temperature tokyo"]) {
    const { r } = await replayTemp(n);
    assert.equal(r.status, 200, n);
    assert.equal(typeof r.body.temperature_c, "number", n);
    assert.ok((r.body.temperature_c as number) > -90 && (r.body.temperature_c as number) < 60, n);
    assert.match(String(r.body.answer), new RegExp(`${r.body.temperature_c} °C`));
    assert.ok(typeof r.body.confidence === "number" && r.body.confidence > 0.8 && r.body.confidence <= 1, n);
    assert.ok(!/undefined|NaN|null/.test(`${r.body.answer} ${r.body.reason}`), n);
    for (const v of Object.values(r.body)) assert.ok(typeof v !== "object" || v === null, n);
  }
});

test("temperature: places resolve as for the other endpoints, coordinates included", async () => {
  assert.match(String((await replayTemp("temperature qualified paris texas")).r.body.location), /Texas/);
  assert.equal((await replayTemp("temperature coordinates")).r.body.latitude, 40.71);
  const amb = (await replayTemp("temperature ambiguous")).r;
  assert.equal(amb.status, 200);
  assert.match(String(amb.body.location), /Springfield, Missouri/);
  assert.match(String(amb.body.answer), /Assumption: .*most populous/);
  const unk = (await replayTemp("temperature unknown")).r;
  assert.equal(unk.status, 404);
  assert.equal(unk.body.error, "unknown_location");
  const app = createApp(ctxFor(async () => { throw new Error("no network"); }, NOW));
  assert.equal((await app("/temperature", new URLSearchParams())).body.error, "missing_location");
});

const tempApp = (omTime: string, omTemp: unknown, met: () => Response) =>
  createApp(
    ctxFor(
      synth({
        geocoding: geoOf([place({ name: "Zed", population: 500000 })]),
        "api.open-meteo.com": () => json({ current: { time: omTime, temperature_2m: omTemp } }),
        "api.met.no": met,
      }),
      NOW,
    ),
  );
const metOf = (t: number) => () => json({ properties: { timeseries: [{ data: { instant: { details: { air_temperature: t } } } }] } });

test("temperature: the Open-Meteo value is reported unrounded; a second source that differs only lowers confidence", async () => {
  const agree = await tempApp("2026-12-17T19:45", 12.34, metOf(11.9))("/temperature", new URLSearchParams({ location: "Zed" }));
  assert.equal(agree.body.temperature_c, 12.34);
  assert.equal(agree.body.age_minutes, 15);
  assert.equal(agree.body.cross_check, "agrees");
  const differ = await tempApp("2026-12-17T19:45", 12.34, metOf(20))("/temperature", new URLSearchParams({ location: "Zed" }));
  assert.equal(differ.body.temperature_c, 12.34);
  assert.equal(differ.body.cross_check, "differs");
  assert.ok((differ.body.confidence as number) < (agree.body.confidence as number));
});

test("temperature: an unreachable second source is flagged, the answer still stands", async () => {
  const r = await tempApp("2026-12-17T19:45", -3.5, () => json({}, 503))("/temperature", new URLSearchParams({ location: "Zed" }));
  assert.equal(r.status, 200);
  assert.equal(r.body.temperature_c, -3.5);
  assert.equal(r.body.cross_check, "unavailable");
  assert.match(String(r.body.reason), /no second source/);
});

test("temperature: a stale or missing reading is refused, never presented as current", async () => {
  const stale = await tempApp("2026-12-17T10:00", 5, metOf(5))("/temperature", new URLSearchParams({ location: "Zed" }));
  assert.equal(stale.status, 502);
  assert.equal(stale.body.error, "observation_stale");
  const none = await tempApp("2026-12-17T19:45", null, metOf(5))("/temperature", new URLSearchParams({ location: "Zed" }));
  assert.equal(none.status, 502);
  assert.equal(none.body.error, "temperature_unavailable");
});

test("temperature: Open-Meteo down gives 502 after one retry, not a guess from the second source", async () => {
  let calls = 0;
  const app = createApp(ctxFor(synth({ geocoding: geoOf([place({ name: "Zed", population: 500000 })]), "api.open-meteo.com": () => { calls++; throw new TypeError("down"); }, "api.met.no": metOf(9) }), NOW));
  const r = await app("/temperature", new URLSearchParams({ location: "Zed" }));
  assert.equal(r.status, 502);
  assert.equal(calls, 2);
});

// ---- leaderboard failures of 2026-12-23 (isobar.tsv): each case is replayed from a live recording ----

test("tsv forecast: Salinas (refused as ambiguous) now resolves to Salinas, California, with the assumption stated", async () => {
  const { r } = await replay("forecast salinas most populous");
  assert.equal(r.status, 200);
  assert.match(String(r.body.location), /Salinas, California/);
  assert.match(String(r.body.answer), /Assumption: "Salinas" matches \d+ places; the most populous, Salinas, California/);
  assert.equal(typeof r.body.temp_max_c, "number");
});

test("tsv forecast: 'Istanbul, T\u00fcrkiye' (refused as unknown) resolves to Istanbul", async () => {
  const { r } = await replay("forecast istanbul turkiye");
  assert.equal(r.status, 200);
  assert.match(String(r.body.location), /Istanbul/);
  assert.equal(r.body.assumption, undefined);
});

test("tsv forecast: the answer states period, units, wind, gusts, precipitation, retrieval time and that these are model forecasts", async () => {
  const b = (await replay("forecast kashan full detail")).r.body;
  const a = String(b.answer);
  assert.match(a, /2026-12-23T\d\d:00 to 2026-12-24T\d\d:00 local time \(Asia\/Tehran\), next 24 h \(UTC\+03:30\)/);
  assert.match(a, /degrees Celsius.*°C.*°F/);
  assert.match(a, /peak chance of precipitation \d+%/);
  assert.match(a, /wind up to [\d.]+ km\/h, gusts to [\d.]+ km\/h/);
  assert.match(a, /Retrieved 2026-12-23T[\d:]+Z \(UTC\)/);
  assert.match(a, /no separate model-run time/);
  assert.match(a, /not observations/);
  assert.equal(typeof b.wind_max_kmh, "number");
  assert.equal(typeof b.wind_gust_kmh, "number");
  assert.ok((b.wind_gust_kmh as number) >= (b.wind_max_kmh as number));
  assert.equal(b.utc_offset, "UTC+03:30");
});

test("tsv forecast: a country is forecast at its reference point and the answer says so", async () => {
  const { r } = await replay("forecast portugal country");
  assert.equal(r.status, 200);
  assert.equal(r.body.location, "Portugal");
  assert.match(String(r.body.answer), /Assumption: "Portugal" is a country, not a point/);
});

test("tsv storm: NWS zone names joined by semicolons are resolved by zone, with their warnings", async () => {
  for (const [n, a, b] of [
    ["storm sb coast zones", "Santa Barbara County Southwestern Coast", "Santa Barbara County Southeastern Coast"],
    ["storm slo beaches zones", "San Luis Obispo County Beaches", "Santa Barbara County Central Coast Beaches"],
  ] as const) {
    const { r, misses } = await replay(n);
    assert.equal(r.status, 200, n);
    assert.match(String(r.body.location), new RegExp(`${a}, CA; ${b}, CA`), n);
    assert.equal(r.body.alerts_checked, "nws", n);
    assert.match(String(r.body.assumption), /NWS forecast zone \(CAZ\d+\).*NWS forecast zone \(CAZ\d+\).*Several areas/, n);
    assert.equal(typeof r.body.risk_score, "number", n);
    assert.deepEqual(misses, [], n);
  }
});

test("tsv storm: 'Name, State' zone names (Northwest Randolph WV, Northwest Pocahontas WV, Far Northeast Highlands NM) resolve", async () => {
  for (const [n, loc, id] of [
    ["storm randolph wv zone", "Northwest Randolph, WV", "WVZ"],
    ["storm pocahontas wv zone", "Northwest Pocahontas, WV", "WVZ"],
    ["storm new mexico zone", "Far Northeast Highlands, NM", "NMZ"],
  ] as const) {
    const { r } = await replay(n);
    assert.equal(r.status, 200, n);
    assert.equal(r.body.location, loc, n);
    assert.match(String(r.body.assumption), new RegExp(`NWS forecast zone \\(${id}\\d+\\)`), n);
    assert.match(String(r.body.answer), /Assumption: /, n);
  }
});

test("tsv storm: 'Baltimore MD/Washington DC' is two places and the larger risk of the two is reported", async () => {
  const { r } = await replay("storm baltimore washington");
  assert.equal(r.status, 200);
  assert.match(String(r.body.location), /^Baltimore, Maryland, United States; Washington/);
  assert.match(String(r.body.assumption), /Several areas were named/);
});

test("tsv storm: countries (Portugal, Madagascar, Australia) are assessed at their reference point and say so", async () => {
  for (const [n, name] of [["storm portugal country", "Portugal"], ["storm madagascar country", "Madagascar"], ["storm australia country", "Australia"]] as const) {
    const { r } = await replay(n);
    assert.equal(r.status, 200, n);
    assert.equal(r.body.location, name, n);
    assert.match(String(r.body.assumption), /is a country, not a point/, n);
    assert.equal(typeof r.body.risk_score, "number", n);
  }
  assert.equal((await replay("storm portugal country")).r.body.alerts_checked, "meteoalarm");
  assert.equal((await replay("storm madagascar country")).r.body.alerts_checked, "no_official_feed");
});

test("storm: an unknown name that is also not a zone is still refused", async () => {
  const { r } = await replay("storm unknown");
  assert.equal(r.status, 404);
  assert.equal(r.body.error, "unknown_location");
});

test("tsv verify: the recorded day is described in words, so a claim such as 'heavy rain' can be judged", async () => {
  const rot = (await replay("verify rotterdam rain class")).r.body;
  assert.equal(rot.precipitation_class, "light");
  assert.match(String(rot.answer), /Precipitation for the day was light \(daily total 1\.9 mm/);
  const dry = (await replay("verify london era5")).r.body;
  assert.match(String(dry.answer), /none recorded \(a dry day\)/);
});

test("zones: an NWS zone with several same-named zones in different states names the one it used", async () => {
  const feat = (id: string, st: string) => ({ properties: { id, name: "Northwest Testing", state: st } });
  const outline = { geometry: { type: "Polygon", coordinates: [[[-80, 38], [-79, 38], [-79, 39], [-80, 39], [-80, 38]]] } };
  const app = createApp(
    ctxFor(
      synth({
        geocoding: () => json({}),
        "api.weather.gov/zones?": () => json({ features: [feat("WVZ001", "WV"), feat("MDZ001", "MD")] }),
        "api.weather.gov/zones/forecast/": () => json(outline),
        "api.weather.gov/alerts": () => json({ features: [] }),
        "api.open-meteo.com": hourlyOf(10, 0),
      }),
      NOW,
    ),
  );
  const r = await app("/storm", new URLSearchParams({ location: "Northwest Testing" }));
  assert.equal(r.status, 200);
  assert.match(String(r.body.assumption), /using WVZ001 of 2 zones with that name \(WVZ001, MDZ001\)/);
  assert.equal(r.body.latitude, 38.4);
});
