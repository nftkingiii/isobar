# Isobar

A Telegraph miner for four weather intents, one endpoint each. No API keys. TypeScript on Node 24, same shape as Plumb (route table, `HttpError` refusals, one request-log line per call, `answer` / `confidence` / `reason` on every reply). `isobar.yaml` maps the signal to those three fields.

| Intent | Endpoint | Sources |
|---|---|---|
| WEATHER_FORECAST_VERIFY_GENERAL | `GET /verify?location=&date=` (optional `claim_temp_max`, `claim_temp_min`, `claim_precipitation`, `tolerance_c`, `tolerance_mm`) | Open-Meteo archive (ERA5); nearest NOAA GHCN-Daily station (NCEI) as cross-check; ECMWF analysis series for the last ~2 days before ERA5 exists, named in `source` |
| STORM_ALERT_GENERAL | `GET /storm?location=&window_hours=` | NWS alerts API (US), MeteoAlarm country feeds (Europe), Open-Meteo hourly gusts, rain and thunder |
| WEATHER_FORECAST_GENERAL | `GET /forecast?location=&window_hours=` | Open-Meteo forecast; NWS hourly gridpoints cross-check for US points |
| WEATHER_CHECK_TEMPERATURE | `GET /temperature?location=` | Open-Meteo current `temperature_2m` (the answer); MET Norway locationforecast as cross-check |

Response fields are flat scalars named as in each intent's live schema (read from `devnode.telegraphprotocol.com/engine/v1/intents/<ID>` on 2026-12-17): verify `location, date, temp_max_c, temp_min_c, precipitation_mm, condition`; storm `location, risk_score, risk_level, peak_gust_kmh, precipitation_mm, window`; forecast `location, when, temp_max_c, temp_min_c, precipitation_probability_pct, condition`; temperature `temperature_c` (the one scored field: number, degrees Celsius, range -90 to 60). Extra fields carry the evidence (source, cross-check, alerts).

## Behaviour worth knowing
- WEATHER_CHECK_TEMPERATURE is deterministic: the node's checker asks "What is the current air temperature in {key}, in degrees Celsius?" for London, Karachi and Tokyo, compares with scale 10 and a 20 bps tolerance, and takes no adapter. `temperature_c` is Open-Meteo's current `temperature_2m` for the geocoded point, unrounded; atlas-telegraph and pinpoint-weather return the same figures (9.7 / 17.7 / 4.8 on the recorded run), while gauge-observed averages Open-Meteo with MET Norway and so differs by up to a degree. What the scorer's own reference value is was not observable: the live schema only gives the field, unit and comparator. MET Norway is a cross-check that lowers confidence when more than 3 °C apart and never replaces the answer. A reading older than two hours is refused (`observation_stale`).
- Not added: AIR_QUALITY_INDEX_GENERAL (lifecycle `registered`, judgment class, no input or output schema, so nothing to match; kept out on the earlier trap note) and the other non-weather intents that merely mention weather (SHIPMENT_DELAY_RISK, TRAVEL_DISRUPTION, SATELLITE_IMAGERY_ANALYSIS, DATACENTER_TELEMETRY). No other active weather, climate or environment intent exists on the node as of 2026-12-17.
- Places are geocoded with Open-Meteo. A qualifier after a comma ("Paris, Texas", "Springfield, IL") must match the place's region, county or country and is never dropped; a bare name shared by places is resolved to the most populous match and the answer says so (`assumption`, repeated in `answer` as "Assumption: ...", confidence capped at 0.85); only when none of the matches has a population is it refused with candidates (`ambiguous_location`). A bare country name ("Portugal") is assessed at the country's reference point and says so. "Baltimore MD" and "Türkiye" style spellings resolve. Unknown names are `unknown_location` (404). `lat,lon` is accepted.
- Verify refuses a date that is not before today in the place's own time zone (`date_not_past`), dates before 1940, and a claim whose unit belongs to the other quantity (`unit_mismatch`). Verdicts: temperature within `tolerance_c` (default 2 °C); rain within the larger of `tolerance_mm` (default 2) and 25% of the recorded amount.
- Storm accepts several areas joined by `;` or `/` and NWS forecast-zone names ("Santa Barbara County Southwestern Coast", "Northwest Randolph, West Virginia"). A name the geocoder does not know is looked up in the NWS zone list (cached a day; the whole list is 7 MB and is warmed at start-up), warnings are read by zone and the forecast is taken at the zone outline's centre. With several areas the highest risk, strongest gust and largest precipitation of any are reported. A country is assessed at its reference point, with MeteoAlarm warnings counted country-wide where a feed exists.
- Forecast answers state the period with its UTC offset, high and low in °C and °F, peak precipitation chance and total, sustained wind and gusts in km/h, the retrieval time (Open-Meteo publishes no model-run time, which the answer says) and that these are model forecasts. Verify answers add the day's rain class (light up to 2.5 mm, moderate up to 10, heavy up to 50) so a claim such as "heavy rain" can be judged.
- Storm: no active warnings is a normal answer. Risk score is the larger of the warning grade (minor 0.25, moderate 0.45, severe 0.7, extreme 0.9) and a forecast grade from gusts, rain, thunder and heavy snow. It is a screening index, not an official warning. MeteoAlarm areas are matched by exact area name to the place, its district, county or region, so unmatched warnings in the country are counted but not attributed. Countries with no free feed are answered from the forecast alone and flagged `alerts_checked: no_official_feed`.
- Large MeteoAlarm feeds (Germany is 5.6 MB, about 22 s) are downloaded once, cached for 10 minutes and shared between requests. A request waits up to 12 s (`ISOBAR_FEED_WAIT_MS`); if the feed is still loading it answers from the forecast and says `alerts_checked: meteoalarm_slow`, with confidence 0.75. **The first storm request for a large country after a restart is therefore forecast-only and takes about 12 s; the next is complete.**
- The server also accepts a `/isobar` path prefix, whether or not the proxy strips it. `GET /isobar.yaml` serves the miner YAML.

## Run
```powershell
npm install
npm test          # 49 tests, no network
npm run typecheck
$env:PORT = 8094; npm start
npm run record    # re-records test/fixtures/recorded.json from the live services
npm run record:temperature   # re-records test/fixtures/recorded-temperature.json
```

## Tests
`test/fixtures/recorded.json` holds 31 scenarios recorded from the live services on 2026-12-17 and replayed with the recorded clock and no network. `test/fixtures/recorded-temperature.json` holds 7 more (London, Karachi, Tokyo, coordinates, Paris Texas, ambiguous, unknown). Large MeteoAlarm feeds are trimmed to the warnings naming the place plus a few others. Synthetic upstreams (hand-built responses, labelled in the test file) cover states the live run did not show: an NWS Tornado Warning in force (expired and exercise alerts ignored), MeteoAlarm exact-area matching ("Sierra de Madrid" is not Madrid), an unreachable feed, hail and heavy rain, today's date in Auckland vs Honolulu, an archive with no values yet, and an archive outage (one retry, then 502). The temperature tests add a stale reading, a missing value, a disagreeing and an unreachable second source, and Open-Meteo down (one retry, then 502). Also: ambiguous and unknown places, a future window refused, no active alerts answered, unit mismatch, claim verdicts, Fahrenheit conversion, window bounds, request log, YAML mapping.

## Live local checks (2026-12-17, port 8094, real upstreams, not deployed)
| Request | Result |
|---|---|
| `/health` | 200 |
| `/verify` London 2026-11-20 | 200, 9.4 / 3.7 °C, 0 mm, overcast, ERA5; no NOAA station that day (`cross_check: unavailable`); 5.5 s |
| `/isobar/verify` New York 2026-12-01 claim 48F | 200, Central Park station agrees; 6.1 s (NCEI is the slow part) |
| `/verify` London 2026-12-30 | 400 `date_not_past` |
| `/verify` claim `12mm` as a temperature | 400 `unit_mismatch` |
| `/forecast` Denver, CO 24 h | 200, NWS gridpoints agree within 0.6 °C; 1.5 s |
| `/forecast` Springfield | 400 `ambiguous_location` with five candidates |
| `/storm` Miami 48 h | 200, HIGH 0.539, one NWS Rip Current Statement; 2.1 s |
| `/storm` Berlin 24 h, first call | 200 LOW, `meteoalarm_slow` after 12 s; second call 9 ms, `meteoalarm` |
| `/storm` Qwzxplatz | 404 `unknown_location` |

Not checked: behaviour behind Caddy, and a real MeteoAlarm warning being attributed to a place (only the synthetic test and the Madrid recording, which correctly found none).
