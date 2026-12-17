import { HttpError, parseWindow, type Ctx, type Reply } from "./core.ts";
import { explain } from "./explain.ts";
import { createForecast, createHourly, createNws } from "./forecast.ts";
import { createGeo } from "./geo.ts";
import { createStorm } from "./storm.ts";
import { createTemperature } from "./temperature.ts";
import { createVerify } from "./verify.ts";

export const defaultCtx = (): Ctx => ({
  fetch: (url, init) => fetch(url, init),
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  timeoutMs: 6000,
});

export function createApp(ctx: Ctx = defaultCtx()) {
  const geo = createGeo(ctx);
  const hourly = createHourly(ctx);
  const nws = createNws(ctx);
  const verify = createVerify(ctx);
  const forecast = createForecast(ctx, { geo, hourly, nws });
  const storm = createStorm(ctx, { geo, hourly });
  const temperature = createTemperature(ctx, { geo });
  const p = (q: URLSearchParams, ...keys: string[]): string => {
    for (const k of keys) {
      const v = q.get(k);
      if (v != null && v.trim() !== "") return v;
    }
    return "";
  };

  const routes: Record<string, (q: URLSearchParams) => Promise<Record<string, unknown>>> = {
    "/verify": (q) =>
      verify({
        location: p(q, "location", "place", "city"),
        date: p(q, "date"),
        claim_temp_max: p(q, "claim_temp_max", "claimed_high", "forecast_high"),
        claim_temp_min: p(q, "claim_temp_min", "claimed_low", "forecast_low"),
        claim_precipitation: p(q, "claim_precipitation", "claimed_precipitation", "forecast_precipitation"),
        unit: p(q, "unit", "units"),
        tolerance_c: p(q, "tolerance_c", "tolerance"),
        tolerance_mm: p(q, "tolerance_mm"),
      }),
    "/forecast": (q) => forecast(p(q, "location", "place", "city"), parseWindow(p(q, "window_hours", "hours"))),
    "/temperature": (q) => temperature(p(q, "location", "place", "city")),
    "/storm": (q) => storm(p(q, "location", "place", "city"), parseWindow(p(q, "window_hours", "hours"))),
  };

  return async function handle(path: string, query: URLSearchParams): Promise<Reply> {
    const route = routes[path];
    if (!route) return { status: 404, body: { error: "not_found" } };
    for (const v of query.values()) {
      if (v.length > 256) return { status: 400, body: { error: "param_too_long", max: 256 } };
    }
    try {
      // upstream weather APIs drop a request now and then; one retry before refusing
      const body = await route(query).catch(async (e) => {
        if (!(e instanceof HttpError) || e.status !== 502) throw e;
        await ctx.sleep(600);
        return route(query);
      });
      return { status: 200, body: { ...body, ...explain(path, body) } };
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.code, ...e.extra } };
      return { status: 502, body: { error: "upstream_failure" } };
    }
  };
}
