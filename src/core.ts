export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface Ctx {
  fetch: FetchFn;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  timeoutMs: number;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

export interface Reply {
  status: number;
  body: Record<string, unknown>;
}

export const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** Round to a fixed number of decimals and drop float noise (12.299999 -> 12.3). */
export const round = (n: number, d = 1): number => {
  const f = 10 ** d;
  return Math.round(n * f) / f;
};

export class TtlCache<V> {
  private m = new Map<string, { v: V; at: number }>();
  constructor(
    private ttlMs: number,
    private now: () => number,
    private max = 2000,
  ) {}
  get(k: string): V | undefined {
    const e = this.m.get(k);
    if (!e) return undefined;
    if (this.now() - e.at >= this.ttlMs) {
      this.m.delete(k);
      return undefined;
    }
    return e.v;
  }
  set(k: string, v: V): void {
    if (this.m.size >= this.max) this.m.clear();
    this.m.set(k, { v, at: this.now() });
  }
}

// NWS asks every client to identify itself; a generic product name, no personal contact.
export const USER_AGENT = "isobar-weather-miner/0.1";

export async function fetchJson(ctx: Ctx, url: string, init?: RequestInit, timeoutMs = ctx.timeoutMs): Promise<{ status: number; json: any }> {
  let res: Response;
  try {
    res = await ctx.fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new HttpError(502, "source_unreachable", { source: new URL(url).host });
  }
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON body: leave null */
  }
  return { status: res.status, json };
}

/** Local calendar date (YYYY-MM-DD) and hour at an instant in an IANA time zone. */
export function localParts(ms: number, timeZone: string): { date: string; hour: number } {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

/** Parse an integer window in hours within [1, 240]; empty means the schema default of 24. */
export function parseWindow(raw: string): number {
  const s = raw.trim().toLowerCase().replace(/\s*(hours?|hrs?|h)$/, "");
  if (!s) return 24;
  if (!/^\d+$/.test(s)) throw new HttpError(400, "invalid_window_hours", { min: 1, max: 240 });
  const n = Number(s);
  if (n < 1 || n > 240) throw new HttpError(400, "window_hours_out_of_range", { min: 1, max: 240 });
  return n;
}
