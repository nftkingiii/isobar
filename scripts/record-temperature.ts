// Records live upstream responses for the WEATHER_CHECK_TEMPERATURE scenarios into test/fixtures/recorded-temperature.json:
// npm run record:temperature. Kept apart from recorded.json so re-recording one does not change the other.
import { writeFileSync } from "node:fs";
import { createApp, defaultCtx } from "../src/app.ts";
import { ctxFor, recordingFetch, replayFetch, type Entry, type Scenario } from "../test/replay.ts";

const real = defaultCtx();
const scenarios: { name: string; query: Record<string, string> }[] = [
  { name: "temperature london", query: { location: "London" } },
  { name: "temperature karachi", query: { location: "Karachi" } },
  { name: "temperature tokyo", query: { location: "Tokyo" } },
  { name: "temperature coordinates", query: { location: "40.71,-74.01" } },
  { name: "temperature qualified paris texas", query: { location: "Paris, Texas" } },
  { name: "temperature ambiguous", query: { location: "Springfield" } },
  { name: "temperature unknown", query: { location: "Qwzxplatz" } },
];

const out: Scenario[] = [];
for (const s of scenarios) {
  const entries: Record<string, Entry> = {};
  const now = Date.now();
  await createApp(ctxFor(recordingFetch(real.fetch, entries), now))("/temperature", new URLSearchParams(s.query));
  const { fetch: replay } = replayFetch(entries);
  const again = await createApp(ctxFor(replay, now))("/temperature", new URLSearchParams(s.query));
  console.log(again.status, s.name, JSON.stringify(again.body).slice(0, 220));
  out.push({ name: s.name, path: "/temperature", query: s.query, now, entries, status: again.status, body: again.body });
}
writeFileSync(new URL("../test/fixtures/recorded-temperature.json", import.meta.url), JSON.stringify(out, null, 1));
console.log(`recorded ${out.length} scenarios`);
