// A plain-language answer, a confidence and the reason for it, added to every successful reply.
// isobar.yaml points the node's signal mapping at these fields (label -> answer, confidence -> confidence,
// reason -> reason). Nothing here changes a value: every sentence is built only from fields already in the body.

type Body = Record<string, unknown>;

const n1 = (v: unknown): string => {
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString("en-US", { maximumFractionDigits: 1 }) : String(v);
};

function verifyText(b: Body): { answer: string; confidence: number; reason: string } {
  const observed = `On ${b.date} ${b.location} recorded a high of ${n1(b.temp_max_c)} °C, a low of ${n1(b.temp_min_c)} °C and ${n1(b.precipitation_mm)} mm of precipitation (${b.condition}). Precipitation for the day was ${b.precipitation_class === "none recorded" ? "none recorded (a dry day)" : `${b.precipitation_class} (daily total ${n1(b.precipitation_mm)} mm; light up to 2.5 mm, moderate up to 10 mm, heavy up to 50 mm)`}${Number(b.temp_min_c) <= 0 ? "; the low was at or below freezing" : ""}.`;
  const station =
    b.cross_check === "unavailable"
      ? " No NOAA GHCN-Daily station within 35 km reported that day, so there is no station cross-check."
      : ` NOAA station ${b.noaa_station_name} (${b.noaa_distance_km} km away) recorded a high of ${n1(b.noaa_temp_max_c)} °C and a low of ${n1(b.noaa_temp_min_c)} °C, which ${b.cross_check === "agrees" ? "agrees within 3 °C" : "differs by more than 3 °C (a grid cell and a single station can differ)"}.`;
  const era5 = b.source_model === "era5";
  let confidence = era5 ? 0.93 : 0.88;
  if (b.cross_check === "agrees") confidence += 0.04;
  if (b.cross_check === "differs") confidence -= 0.1;
  const reason = `${String(b.source).replace(/^open-meteo/, "Open-Meteo")} for the grid cell at ${b.grid_latitude}, ${b.grid_longitude}, with the day bounded by local midnight in ${b.timezone}.${station}`;
  if (b.verdict) {
    const parts: string[] = [];
    for (const [f, label, u, tol] of [
      ["temp_max", "high", "°C", b.tolerance_c],
      ["temp_min", "low", "°C", b.tolerance_c],
      ["precipitation", "precipitation", "mm", `max(${b.tolerance_mm} mm, 25%)`],
    ] as const) {
      const claimKey = f === "precipitation" ? "claimed_precipitation_mm" : `claimed_${f}_c`;
      if (b[claimKey] == null) continue;
      const orig = b[`claimed_${f}_original`] ? ` (${b[`claimed_${f}_original`]})` : "";
      parts.push(`claimed ${label} ${n1(b[claimKey])} ${u}${orig} vs recorded ${n1(b[f === "precipitation" ? "precipitation_mm" : `${f}_c`])} ${u}: ${String(b[`${f}_verdict`]).replace("_", " ")} (tolerance ${tol}${typeof tol === "number" ? " °C" : ""})`);
    }
    return {
      answer: `The forecast claim for ${b.location} on ${b.date} is ${b.verdict === "verified" ? "verified" : "not verified"}. ${observed}`,
      confidence: Math.min(0.97, confidence),
      reason: `${parts.join("; ")}. ${reason}`,
    };
  }
  return { answer: observed, confidence: Math.min(0.97, confidence), reason };
}

export function explain(path: string, b: Body): { answer: string; confidence: number; reason: string } {
  const e = explainBase(path, b);
  if (typeof b.assumption !== "string" || !b.assumption) return e;
  return { answer: `${e.answer} Assumption: ${b.assumption}`, confidence: Math.min(e.confidence, 0.85), reason: `${e.reason} Assumption: ${b.assumption}` };
}

function explainBase(path: string, b: Body): { answer: string; confidence: number; reason: string } {
  switch (path) {
    case "/verify":
      return verifyText(b);
    case "/forecast": {
      const f = (c: unknown) => n1((Number(c) * 9) / 5 + 32);
      const rain = b.precipitation_probability_pct != null ? `peak chance of precipitation ${n1(b.precipitation_probability_pct)}%, about ${n1(b.precipitation_mm)} mm in total` : `about ${n1(b.precipitation_mm)} mm of precipitation in total`;
      const wind = b.wind_max_kmh != null ? `sustained wind up to ${n1(b.wind_max_kmh)} km/h${b.wind_gust_kmh != null ? `, gusts to ${n1(b.wind_gust_kmh)} km/h` : ""}` : "wind not available";
      const nws =
        b.cross_check === "agrees" || b.cross_check === "differs"
          ? ` The NWS hourly gridpoint forecast gives ${n1(b.nws_temp_max_c)} °C / ${n1(b.nws_temp_min_c)} °C, which ${b.cross_check === "agrees" ? "agrees within 3 °C" : `differs by ${n1(b.nws_max_diff_c)} °C`}.`
          : "";
      return {
        answer:
          `Forecast for ${b.location}: ${b.when} (${b.utc_offset}). ` +
          `Temperature (degrees Celsius): high ${n1(b.temp_max_c)} °C, low ${n1(b.temp_min_c)} °C (${f(b.temp_max_c)} °F / ${f(b.temp_min_c)} °F). ` +
          `Precipitation: ${rain}. Wind: ${wind}. Expected conditions: ${b.condition}. ` +
          `Retrieved ${b.issued_at} (UTC) from the Open-Meteo hourly forecast; the source publishes no separate model-run time, so the retrieval time is given rather than an issue time. ` +
          `These are model forecasts, not observations.${nws}`,
        confidence: b.cross_check === "agrees" ? 0.92 : b.cross_check === "differs" ? 0.78 : 0.86,
        reason: `Open-Meteo hourly forecast (best-match blend of national weather-service models) for ${b.hours_covered} hours; the high and low are the extremes of the hourly 2 m temperatures in the window, the wind figures are the maxima of the hourly 10 m speed and gusts, and the condition is the most significant weather lasting two hours or more.${nws}`,
      };
    }
    case "/temperature": {
      const second =
        b.cross_check === "unavailable"
          ? " MET Norway could not be reached, so there is no second source."
          : ` MET Norway's locationforecast gives ${n1(b.second_source_temperature_c)} °C for the same point, which ${b.cross_check === "agrees" ? "agrees within 3 °C" : `differs by ${n1(b.source_difference_c)} °C`}.`;
      return {
        answer: `The current air temperature in ${b.location} is ${b.temperature_c} °C (observed ${b.observed_at}).`,
        confidence: b.cross_check === "agrees" ? 0.95 : b.cross_check === "differs" ? 0.8 : 0.88,
        reason: `Open-Meteo current 2 m air temperature for ${b.latitude}, ${b.longitude}, valid ${b.age_minutes} minutes ago and reported unrounded in degrees Celsius.${second}`,
      };
    }
    case "/storm": {
      const warn = Number(b.alerts_count) > 0
        ? `${b.alerts_count} official warning${Number(b.alerts_count) > 1 ? "s" : ""} in force or due: ${b.top_alert} (${b.top_alert_severity})`
        : "no official warnings in force or due";
      const checked: Record<string, string> = {
        nws: "the NWS alerts API",
        meteoalarm: "MeteoAlarm",
        outside_nws: "no NWS coverage at these coordinates",
        no_official_feed: "no free official warning feed for this country (forecast only)",
        nws_unavailable: "the NWS alerts API (unreachable, so forecast only)",
        meteoalarm_unavailable: "MeteoAlarm (unreachable, so forecast only)",
        meteoalarm_slow: "MeteoAlarm (its country feed was still downloading, so forecast only; it is cached for the next request)",
      };
      const elsewhere = b.country_warnings_elsewhere ? ` ${b.country_warnings_elsewhere} other warning(s) in the country do not name this area.` : "";
      const live = b.alerts_checked === "nws" || b.alerts_checked === "meteoalarm";
      return {
        answer: `Storm risk for ${b.location} over the next ${b.window_hours} h is ${b.risk_level} (${b.risk_score}): ${warn}; peak gust ${n1(b.peak_gust_kmh)} km/h, ${n1(b.precipitation_mm)} mm of precipitation${b.thunder_forecast ? ", thunderstorms forecast" : ""}.`,
        confidence: live ? 0.88 : 0.75,
        reason: `Warnings from ${checked[String(b.alerts_checked)] ?? b.alerts_checked}; gust, precipitation and thunder from the Open-Meteo hourly forecast for ${b.window}. The score is the larger of the warning grade (minor 0.25, moderate 0.45, severe 0.7, extreme 0.9) and the forecast grade (forecast ${b.forecast_risk}, driven by ${String(b.risk_driver).replace("_", " ")}); LOW < 0.25 <= MODERATE < 0.5 <= HIGH < 0.75 <= SEVERE. It is a screening index, not an official warning.${elsewhere}`,
      };
    }
    default:
      return { answer: "", confidence: 0, reason: "" };
  }
}
