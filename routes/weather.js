// Weather for the call sheet (John, 2026-11-28). US only, from the US National
// Weather Service (api.weather.gov: free, public domain, fine for commercial
// use). Forecasts reach about 7 days ahead; anything else (outside the US, too
// far out, the service down) answers { available: false } and the call sheet
// prints as it did before, with no weather row.
//
// GET /api/weather?lat=..&lon=..&date=YYYY-MM-DD   (requireAuth, in server.js)
//   -> { available: true, condition, high, low, unit: 'F', precip, icon }
//      high or low can be null (e.g. today after dark: only "Tonight" is left).
//      icon: sun | partly | cloudy | rain | storm | snow | fog
//
// Only coordinates go to the Weather Service, rounded to 4 decimals (~10 m):
// no names, addresses or project details. NWS asks every caller to send a
// User-Agent with contact details.

const express = require('express');
const router = express.Router();

const UA = 'Slater (slater.productionlabs.io, hello@productionlabs.io)';
const TIMEOUT_MS = 8000;
const POINT_TTL = 24 * 60 * 60 * 1000;   // which forecast grid a spot is in: changes rarely
const FORECAST_TTL = 60 * 60 * 1000;     // NWS updates forecasts about hourly

const pointCache = new Map();    // "lat,lon" -> { at, forecastUrl | null (not US) }
const forecastCache = new Map(); // forecastUrl -> { at, periods }

async function nws(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/geo+json' }, signal: ctl.signal });
    if (r.status === 404) return null; // outside the US
    if (!r.ok) throw new Error('NWS ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

async function forecastUrlFor(lat, lon) {
  const key = lat + ',' + lon;
  const hit = pointCache.get(key);
  if (hit && Date.now() - hit.at < POINT_TTL) return hit.forecastUrl;
  const d = await nws('https://api.weather.gov/points/' + key);
  const url = d && d.properties && typeof d.properties.forecast === 'string' ? d.properties.forecast : null;
  if (pointCache.size > 5000) pointCache.clear();
  pointCache.set(key, { at: Date.now(), forecastUrl: url });
  return url;
}

async function periodsFor(url) {
  const hit = forecastCache.get(url);
  if (hit && Date.now() - hit.at < FORECAST_TTL) return hit.periods;
  const d = await nws(url);
  const periods = d && d.properties && Array.isArray(d.properties.periods) ? d.properties.periods : [];
  if (forecastCache.size > 2000) forecastCache.clear();
  forecastCache.set(url, { at: Date.now(), periods });
  return periods;
}

// Short forecast text -> one of the call sheet's icons. Order matters:
// "Showers And Thunderstorms" is a storm, "Rain And Snow" is snow.
function iconFor(text) {
  const t = String(text || '').toLowerCase();
  if (/thunder|t-storm|tstorm/.test(t)) return 'storm';
  if (/snow|flurr|sleet|ice|freezing|blizzard|wintry/.test(t)) return 'snow';
  if (/rain|shower|drizzle/.test(t)) return 'rain';
  if (/fog|haze|smoke|mist|dust/.test(t)) return 'fog';
  if (/partly|mostly sunny|mostly clear|few clouds|partly sunny/.test(t)) return 'partly';
  if (/cloud|overcast/.test(t)) return 'cloudy';
  return 'sun';
}

// The periods for one local date: the daytime one (high, condition) and the
// night after it (low). The date in startTime is already local to the spot.
function pick(periods, date) {
  const day = periods.find(p => p.isDaytime && String(p.startTime).slice(0, 10) === date);
  let night;
  if (day) night = periods.find(p => p.number === day.number + 1 && !p.isDaytime);
  else night = periods.find(p => !p.isDaytime && String(p.startTime).slice(0, 10) === date);
  const main = day || night;
  if (!main) return null;
  const pct = p => (p && p.probabilityOfPrecipitation && typeof p.probabilityOfPrecipitation.value === 'number') ? p.probabilityOfPrecipitation.value : null;
  return {
    available: true,
    condition: String(main.shortForecast || '').slice(0, 120),
    high: day && typeof day.temperature === 'number' ? day.temperature : null,
    low: night && typeof night.temperature === 'number' ? night.temperature : null,
    unit: main.temperatureUnit === 'C' ? 'C' : 'F',
    precip: pct(day || night),
    icon: iconFor(main.shortForecast),
  };
}

router.get('/', async (req, res) => {
  const lat = Number(req.query.lat), lon = Number(req.query.lon), date = String(req.query.date || '');
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'lat, lon and date (YYYY-MM-DD) are required' });
  }
  try {
    const url = await forecastUrlFor(lat.toFixed(4), lon.toFixed(4));
    if (!url) return res.json({ available: false, reason: 'outside_us' });
    const w = pick(await periodsFor(url), date);
    res.json(w || { available: false, reason: 'no_forecast' }); // past, or beyond ~7 days
  } catch (e) {
    console.warn('weather:', e.message);
    res.json({ available: false, reason: 'unavailable' });
  }
});

module.exports = router;
module.exports._test = { iconFor, pick };
