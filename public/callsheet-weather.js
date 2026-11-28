// Call sheet weather (John, 2026-11-28): forecast + colored icon for each
// call sheet day, US only (US National Weather Service via /api/weather,
// routes/weather.js). Used by generateDoc() in app.js:
//   CallSheetWeather.forDay(scheduleDay) -> Promise<weather | null>
//   weather = { condition, high, low, unit, precip, icon, png (Uint8Array) }
// null = no weather row on that call sheet (no location with an address, not
// in the US, outside the ~7-day forecast, or the lookup failed / timed out).
window.CallSheetWeather = (function () {
  'use strict';

  // Colored icons, drawn here (64x64) and turned into PNGs for Word.
  var SUN = '#FFB300', CLOUD = '#B6C2CB', CLOUD_DARK = '#8D9CA8', STORM = '#6B7C89', BLUE = '#1E88E5', ICE = '#4FC3F7', BOLT = '#FFC107';
  function rays(cx, cy, r1, r2, color, w) {
    var s = '';
    for (var i = 0; i < 8; i++) {
      var a = i * Math.PI / 4, c = Math.cos(a), n = Math.sin(a);
      s += '<line x1="' + (cx + c * r1).toFixed(1) + '" y1="' + (cy + n * r1).toFixed(1) + '" x2="' + (cx + c * r2).toFixed(1) + '" y2="' + (cy + n * r2).toFixed(1) + '" stroke="' + color + '" stroke-width="' + w + '" stroke-linecap="round"/>';
    }
    return s;
  }
  function cloud(dx, dy, s, fill) {
    return '<g transform="translate(' + dx + ' ' + dy + ') scale(' + s + ')" fill="' + fill + '">' +
      '<circle cx="22" cy="34" r="10"/><circle cx="34" cy="27" r="13"/><circle cx="46" cy="35" r="9"/>' +
      '<rect x="12" y="33" width="44" height="12" rx="6"/></g>';
  }
  var SVG = {
    sun: '<circle cx="32" cy="32" r="12" fill="' + SUN + '"/>' + rays(32, 32, 18, 26, SUN, 4),
    partly: '<circle cx="24" cy="23" r="9" fill="' + SUN + '"/>' + rays(24, 23, 13, 19, SUN, 3.2) + cloud(6, 10, 0.95, CLOUD),
    cloudy: cloud(10, -2, 0.8, CLOUD) + cloud(0, 8, 1, CLOUD_DARK),
    rain: cloud(0, -4, 1, CLOUD_DARK) + ['18', '30', '42'].map(function (x) {
      return '<line x1="' + x + '" y1="48" x2="' + (x - 4) + '" y2="58" stroke="' + BLUE + '" stroke-width="4" stroke-linecap="round"/>';
    }).join(''),
    storm: cloud(0, -6, 1, STORM) + '<polygon points="34,36 24,50 31,50 27,62 42,45 34,45 38,36" fill="' + BOLT + '"/>',
    snow: cloud(0, -6, 1, CLOUD) + [[18, 50], [32, 56], [46, 50]].map(function (p) {
      return '<g stroke="' + ICE + '" stroke-width="2.6" stroke-linecap="round">' +
        '<line x1="' + (p[0] - 5) + '" y1="' + p[1] + '" x2="' + (p[0] + 5) + '" y2="' + p[1] + '"/>' +
        '<line x1="' + (p[0] - 2.5) + '" y1="' + (p[1] - 4.3) + '" x2="' + (p[0] + 2.5) + '" y2="' + (p[1] + 4.3) + '"/>' +
        '<line x1="' + (p[0] + 2.5) + '" y1="' + (p[1] - 4.3) + '" x2="' + (p[0] - 2.5) + '" y2="' + (p[1] + 4.3) + '"/></g>';
    }).join(''),
    fog: cloud(4, -10, 0.85, CLOUD) + [[10, 44, 44], [16, 52, 40], [8, 60, 36]].map(function (l) {
      return '<line x1="' + l[0] + '" y1="' + l[1] + '" x2="' + (l[0] + l[2]) + '" y2="' + l[1] + '" stroke="' + CLOUD_DARK + '" stroke-width="4" stroke-linecap="round"/>';
    }).join(''),
  };
  var pngCache = {};
  function iconPng(name) {
    if (!SVG[name]) name = 'sun';
    if (pngCache[name]) return pngCache[name];
    pngCache[name] = new Promise(function (resolve, reject) {
      var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 64 64">' + SVG[name] + '</svg>';
      var img = new Image();
      img.onload = function () {
        var c = document.createElement('canvas'); c.width = 128; c.height = 128;
        c.getContext('2d').drawImage(img, 0, 0, 128, 128);
        c.toBlob(function (b) {
          if (!b) return reject(new Error('icon'));
          b.arrayBuffer().then(function (buf) { resolve(new Uint8Array(buf)); }, reject);
        }, 'image/png');
      };
      img.onerror = function () { reject(new Error('icon')); };
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    });
    pngCache[name].catch(function () { delete pngCache[name]; });
    return pngCache[name];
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

  return { forDay: forDay, lines: lines, _iconPng: iconPng, _svg: SVG };
})();
