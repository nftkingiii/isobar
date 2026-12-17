# Isobar (work in progress, not finished)

Weather miner for WEATHER_FORECAST_VERIFY_GENERAL (/verify), STORM_ALERT_GENERAL (/storm), WEATHER_FORECAST_GENERAL (/forecast).

## Done
- src: geo (Open-Meteo geocoding, ambiguity refusal), verify (ERA5 archive + NOAA NCEI cross-check), forecast (Open-Meteo + NWS gridpoints), storm (NWS alerts + MeteoAlarm with slow-feed fallback), explain (answer/confidence/reason), app route table, server, request log.
- scripts/record.ts records live responses into test/fixtures/recorded.json (31 scenarios, recorded 2026-12-17). Typecheck is clean.

## Not done
- test/*.test.ts (replay of recorded.json plus synthetic cases: ambiguous names, timezone edges, future date refused, no alerts answered, unit mismatch, alert-present NWS and MeteoAlarm).
- isobar.yaml (copy plumb.yaml shape; signal_mapping answer/confidence/reason; endpoints /verify, /forecast, /storm; params location, date, window_hours).
- Live local run of the server and README live-check notes.
- Known bug: MeteoAlarm areaMatches treats "Sierra de Madrid" as Madrid city (matches on the place name as a word). Madrid then shows 15 warnings and MODERATE. Tighten to exact area name or admin1/admin2 equality.
- Verify response fields: location, date, temp_max_c, temp_min_c, precipitation_mm, condition (match the live schema). Storm: risk_score, risk_level, peak_gust_kmh, precipitation_mm, window. Forecast: when, temp_max_c, temp_min_c, precipitation_probability_pct, condition.
- Nothing pushed, deployed or registered.
