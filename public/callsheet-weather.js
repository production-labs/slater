// Call sheet weather (John, 2026-11-28): forecast + colored icon for each
// call sheet day, US only (US National Weather Service via /api/weather,
// routes/weather.js). Used by generateDoc() in app.js:
//   CallSheetWeather.forDay(scheduleDay) -> Promise<weather | null>
//   weather = { condition, high, low, unit, precip, icon, png (Uint8Array) }
//   CallSheetWeather.sunIcons() -> Promise<{ sunrise, sunset }> (PNG bytes or null)
// null = no weather row on that call sheet (no location with an address, not
// in the US, outside the ~7-day forecast, or the lookup failed / timed out).
window.CallSheetWeather = (function () {
  'use strict';

  // John's icons (public/weather-icons/*.png, 2026-11-28), embedded in Word
  // as they are. Weather: sun, partly, cloudy, rain, storm, snow, fog. Also
  // sunrise / sunset, beside those times on every call sheet.
  var ICONS = ['sun', 'partly', 'cloudy', 'rain', 'storm', 'snow', 'fog', 'sunrise', 'sunset'];
  var pngCache = {};
  function iconPng(name) {
    if (ICONS.indexOf(name) < 0) name = 'sun';
    if (pngCache[name]) return pngCache[name];
    pngCache[name] = fetch('/weather-icons/' + name + '.png').then(function (r) {
      if (!r.ok) throw new Error('icon ' + name);
      return r.arrayBuffer();
    }).then(function (buf) { return new Uint8Array(buf); });
    pngCache[name].catch(function () { delete pngCache[name]; });
    return pngCache[name];
  }
  // Sunrise / sunset icons for the call sheet; null when one can't be loaded
  // (the time then prints without it).
  function sunIcons() {
    function get(n) { return iconPng(n).catch(function () { return null; }); }
    return Promise.all([get('sunrise'), get('sunset')]).then(function (a) { return { sunrise: a[0], sunset: a[1] }; });
  }

  function todayIso() { var d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function daysFromToday(iso) { return Math.round((new Date(iso + 'T12:00:00') - new Date(todayIso() + 'T12:00:00')) / 86400000); }
  function withTimeout(p, ms) { return Promise.race([p, new Promise(function (r) { setTimeout(function () { r(null); }, ms); })]); }

  // sd = a schedule day from gather() (date_iso, location_id, loc_name).
  function forDay(sd) {
    var iso = sd && sd.date_iso;
    if (!iso) return Promise.resolve(null);
    var n = daysFromToday(iso);
    if (n < 0 || n > 7) return Promise.resolve(null); // past, or beyond the forecast
    var loc = window.ProjectPeopleV2 ? ProjectPeopleV2.location(sd.location_id, sd.loc_name || sd.loc_id) : null;
    if (!loc || (!loc.address && !loc.city)) return Promise.resolve(null);
    if (loc.country && loc.country !== 'US') return Promise.resolve(null);
    var addr = [loc.address, loc.city, loc.state, loc.zip].filter(Boolean).join(', ');
    return withTimeout(geocode(addr).then(function (c) {
      return fetch('/api/weather?lat=' + c.lat + '&lon=' + c.lng + '&date=' + iso, { credentials: 'same-origin' });
    }).then(function (r) { return r.ok ? r.json() : null; }).then(function (w) {
      if (!w || !w.available) return null;
      return iconPng(w.icon).then(function (png) { w.png = png; return w; }, function () { w.png = null; return w; });
    }).catch(function () { return null; }), 12000);
  }

  // The lines under WEATHER: "Light Rain Likely", "49° / 44°F", "68% chance of rain".
  function lines(w) {
    var u = '°' + (w.unit || 'F');
    var temp = w.high != null && w.low != null ? w.high + '° / ' + w.low + u
      : w.high != null ? 'High ' + w.high + u : w.low != null ? 'Low ' + w.low + u : '';
    return { condition: w.condition || '', temp: temp, precip: w.precip ? w.precip + (w.icon === 'snow' ? '% chance of snow' : '% chance of rain') : '' };
  }

  return { forDay: forDay, lines: lines, sunIcons: sunIcons, _iconPng: iconPng, _icons: ICONS };
})();
