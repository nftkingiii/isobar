import assert from "node:assert/strict";
import { test } from "node:test";
import { requestLine } from "../src/log.ts";

test("request line is one JSON line with route, query, status and timing", () => {
  const line = requestLine({ at: new Date("2026-12-17T00:00:00Z"), route: "/storm", query: new URLSearchParams("location=Oslo&window_hours=24"), status: 200, ms: 12.4, ip: "1.2.3.4" });
  assert.ok(line.startsWith("req {"));
  const o = JSON.parse(line.slice(4));
  assert.equal(o.route, "/storm");
  assert.equal(o.query.location, "Oslo");
  assert.equal(o.ms, 12);
  assert.ok(!line.includes("\n"));
});

test("request line caps long values and parameter counts", () => {
  const q = new URLSearchParams();
  for (let i = 0; i < 40; i++) q.set(`k${i}`, "v");
  q.set("location", "y".repeat(500));
  const o = JSON.parse(requestLine({ at: new Date(), route: "/x", query: q, status: 400, error: "e", ms: 1, ip: "ip" }).slice(4));
  assert.ok(Object.keys(o.query).length <= 20);
  assert.ok(JSON.stringify(o).length < 3000);
});

import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { createApp } from "../src/app.ts";

test("isobar.yaml: signal mapping, supported intents and mapped endpoints exist", () => {
  const y = parse(readFileSync(new URL("../isobar.yaml", import.meta.url), "utf8"));
  assert.deepEqual(y.semantics.signal_mapping, { label_field: "answer", confidence_field: "confidence", reason_field: "reason" });
  assert.equal(y.base_url, "https://34-9-78-236.sslip.io/isobar");
  const paths = new Set(y.endpoints.map((e: any) => e.path));
  for (const id of y.semantics.supported_intents) assert.ok(paths.has(y.intent_mapping[id].endpoint), id);
  assert.equal(y.endpoints.length, 4);
  assert.ok(y.semantics.supported_intents.includes("WEATHER_CHECK_TEMPERATURE"));
  assert.deepEqual(Object.keys(y.intent_mapping).sort(), [...y.semantics.supported_intents].sort());
});
