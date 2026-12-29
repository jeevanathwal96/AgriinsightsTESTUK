/* sus-usage-uk.js - Sustainability release 5: reads a supplier's electricity usage file (rows of cells, from CSV or Excel) into kWh by month.
   No page, no saving: parse(grid) only, so it is tested on its own (tools/uk-sus45-usage.mjs). Loaded only when a file is chosen.
   The half hours are used, not the file's printed day total, and any difference is said. Gas, water, steam, export and reactive power are
   never ticked for the farmer; m3 and kW can't be used at all. */
(function (W) {
  'use strict';
  function txt(v) { return String(v == null ? '' : v).replace(/^["\s\uFEFF]+|["\s]+$/g, ''); }
  function nr(v) { if (typeof v === 'number') return isFinite(v) ? v : null; var s = txt(v).replace(/,/g, ''); return /^-?(\d+\.?\d*|\.\d+)(e-?\d+)?$/i.test(s) ? Number(s) : null; }
  function p2(n) { return (n < 10 ? '0' : '') + n; }
  function mk(y, m, d) { y = +y; if (y < 100) y += 2000; m = +m; d = +d; if (!(y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= new Date(y, m, 0).getDate())) return null; return y + '-' + p2(m) + '-' + p2(d); }
  var MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  /* us = month first, decided once for the whole file */
  function day(v, us) {
    if (typeof v === 'number' || /^\d{5}(\.\d+)?$/.test(txt(v))) { var n = Number(v); if (n > 36526 && n < 73051) { var d = new Date(Date.UTC(1899, 11, 30) + Math.floor(n + 1e-6) * 864e5); return d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate()); } return null; }
    var s = txt(v), m = /^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})(?!\d)/.exec(s); if (m) return mk(m[1], m[2], m[3]);
    m = /^(\d{1,2})[\/.](\d{1,2})[\/.](\d{4}|\d{2})(?!\d)/.exec(s) || /^(\d{1,2})-(\d{1,2})-(\d{4})(?!\d)/.exec(s); if (m) return us ? mk(m[3], m[1], m[2]) : mk(m[3], m[2], m[1]);
    m = /^(\d{2})-(\d{1,2})-(\d{1,2})(?!\d)/.exec(s); if (m) return mk(m[1], m[2], m[3]);
    m = /^(\d{1,2})[\s-]+([a-z]{3})[a-z]*[\s,-]+(\d{4}|\d{2})(?!\d)/i.exec(s); if (m && MON[m[2].toLowerCase()]) return mk(m[3], MON[m[2].toLowerCase()], m[1]);
    m = /^([a-z]{3})[a-z]*\s+(\d{1,2}),?\s+(\d{4})(?!\d)/i.exec(s); if (m && MON[m[1].toLowerCase()]) return mk(m[3], MON[m[1].toLowerCase()], m[2]);
    return null;
  }
  /* is this heading a time of day? Only the shape matters: which half hour it is does not change a day's total */
  function slot(h) {
    if (typeof h === 'number' || /^0?\.\d{3,}$|^[01](\.0+)?$/.test(txt(h))) { var x = Number(h); if (x >= 0 && x <= 1 && Math.abs(x * 48 - Math.round(x * 48)) < 0.01) return 't'; }
    var s = txt(h).toLowerCase(); if (!s || /kvar|kva\b|flag|status|total|type|reactive|leading|lagging/.test(s)) return null;
    if (/^\[?([01]?\d|2[0-4]):[0-5]\d(:\d\d)?\]?(\s*(-|to)\s*\[?\d{1,2}:\d\d(:\d\d)?\]?)?(\s*\(?kwh\)?)?$/.test(s)) return 't';
    if (/^(h|hr|t)?([01]\d|2[0-4])[03]0$/.test(s)) return 't';
    if (/^(hh|kwh|p|period|hh_?period|interval|value|v|k)[\s_-]*0{0,3}([1-9]|[1-4]\d|50)$/.test(s)) return 't';
    return /^([1-9]|[1-4]\d|50)$/.test(s) ? 'n' : null;
  }
  var OTHER = [[/\bgas\b|mprn\b/i, 'gas'], [/\bwater\b/i, 'water'], [/\bsteam\b|\bheat\b/i, 'heat'], [/\bexport|\bA?E\b(?=$)/i, 'export'], [/reactive|kvar/i, 'reactive power'], [/\bsolar\b|generation/i, 'solar made']];
  function kindOf(label, unit) {
    var u = unit.toLowerCase().replace(/\s/g, '');
    if (/^(m3|m³|ft3|scf|hcf|litres?|l)$/.test(u)) return { k: 'no', why: 'measured in ' + unit + ', so it isn’t electricity' };
    if (/^kw$|^kva$/.test(u)) return { k: 'no', why: 'measured in ' + unit + ', not units used (kWh)' };
    if (/kvar/.test(u)) return { k: 'other', why: 'reactive power' };
    for (var i = 0; i < OTHER.length; i++) if (OTHER[i][0].test(label)) return { k: 'other', why: OTHER[i][1] };
    return { k: 'elec', why: '' };
  }
  function scale(unit) { var u = unit.toLowerCase().replace(/\s/g, ''); return u === 'mwh' ? 1000 : u === 'wh' ? 0.001 : 1; }

  function heading(grid) {   /* the row of headings, and which columns hold what */
    for (var r = 0; r < Math.min(25, grid.length); r++) { var g = grid[r] || [], t = [], n = [], date = -1, val = -1, tot = -1, ids = [], unit = -1;
      for (var c = 0; c < g.length; c++) { var s = txt(g[c]), k = slot(g[c]); if (k === 't') t.push(c); else if (k === 'n') n.push(c);
        else if (s) { if (date < 0 && /date|^day$|datetime|time ?stamp|period start|start time|^from$/i.test(s)) date = c; else if (/^(reporting ?)?units?$|^uom$|unit of measure/i.test(s)) unit = c;
          else if (/total|^sum$|consumption.*day/i.test(s)) tot = c;
          else if (val < 0 && /kwh|consumption|usage|\bused\b|^value$|import/i.test(s) && !/cost|£|price|rate|co2|kvar/i.test(s)) val = c;
          else if (/mpan|mpr|mpn|meter|msn|site|channel|location|supply|name|data ?type|^type$|serial/i.test(s) && !/read ?type|post ?code/i.test(s)) ids.push(c); } }
      if (t.length < 24 && n.length >= 46) t = n;
      if (date >= 0 && t.length >= 24) return { r: r, date: date, slots: t.slice(0, 50), tot: tot, ids: ids, unit: unit, names: g };
      if (date >= 0 && val >= 0) return { r: r, date: date, val: val, ids: ids, unit: unit, names: g }; }
    /* no headings: a date, then a day of numbers */
    for (r = 0; r < Math.min(10, grid.length); r++) { g = grid[r] || []; for (c = 0; c < g.length; c++) { if (!day(g[c]) || (typeof g[c] === 'number' && c > 6)) continue;
      t = []; for (var j = c + 1; j < g.length; j++) if (nr(g[j]) !== null || (t.length && txt(g[j]) === '')) t.push(j);
      if (t.length >= 46 && t.length <= 51) { ids = []; for (j = 0; j < c; j++) if (txt(g[j])) ids.push(j); return { r: r - 1, date: c, slots: t.length === 49 || t.length === 51 ? t.slice(0, t.length - 1) : t, tot: t.length === 49 || t.length === 51 ? t[t.length - 1] : -1, ids: ids, unit: -1, names: [] }; } } }
    return null;
  }
  function parse(grid) {
    grid = (grid || []).filter(function (r) { return r && r.length; });
    var H = heading(grid); if (!H) return { err: 'We couldn’t find the dates and the half hours in this file. It needs a date column, and either a column for each half hour or a kWh column.' };
    var rows = grid.slice(H.r + 1), us = false, a = 0, b = 0;
    rows.forEach(function (g) { var m = /^(\d{1,2})[\/.](\d{1,2})[\/.]\d{2,4}/.exec(txt(g[H.date])); if (m) { if (+m[1] > 12) a++; if (+m[2] > 12) b++; } }); us = b > 0 && a === 0;
    var M = {}, bad = 0, unitHead = H.names.map(txt).join(' '), hu = /\bkwh\b|kwh_/i.test(unitHead) ? 'kWh' : '';
    rows.forEach(function (g) {
      var d = day(g[H.date], us); if (!d) { if (g.some(function (x) { return txt(x); })) bad++; return; }
      var id = H.ids.map(function (c) { return txt(g[c]); }).filter(Boolean).filter(function (x, i, l) { return l.indexOf(x) === i; }), key = id.join(', ') || 'Meter', u = H.unit >= 0 ? txt(g[H.unit]) : hu;
      var k = key + '|' + u, m = M[k] = M[k] || { label: key, unit: u, days: {}, printed: 0, hasPrinted: false, dup: 0, raw: [] }, v = 0, n = 0;
      if (H.slots) { H.slots.forEach(function (c) { var x = nr(g[c]); if (x !== null) { v += x; n++; } }); if (!n) { bad++; return; }
        var t = H.tot >= 0 ? nr(g[H.tot]) : null; if (t === null && H.tot < 0) { var last = H.slots[H.slots.length - 1] + 1; t = nr(g[last]); if (t !== null && Math.abs(t - v) > Math.max(1, v * 0.2)) t = null; }
        if (m.days[d]) m.dup++; m.days[d] = { v: v, n: n, need: H.slots.length >= 46 ? 46 : H.slots.length - 1, t: t }; }
      else { var y = nr(g[H.val]); if (y === null) { bad++; return; } m.raw.push(y); var o = m.days[d] = m.days[d] || { v: 0, n: 0, need: 0, t: null, seen: {} }, tm = txt(g[H.date]); if (o.seen[tm] != null) { o.v -= o.seen[tm]; o.n--; m.dup++; } o.seen[tm] = y; o.v += y; o.n++; }
    });
    var meters = Object.keys(M).map(function (k) {
      var m = M[k], ds = Object.keys(m.days).sort(), sc = scale(m.unit), kd = kindOf(m.label + ' ' + unitHead.replace(/date|time/gi, ''), m.unit), mo = {}, tot = 0, pr = 0, hp = ds.length > 0, short = 0;
      if (!H.slots) { var c = {}; ds.forEach(function (d) { var n = m.days[d].n; c[n] = (c[n] || 0) + 1; }); var usual = +Object.keys(c).sort(function (x, y) { return c[y] - c[x]; })[0]; ds.forEach(function (d) { m.days[d].need = usual > 2 ? usual - 2 : usual; });
        /* a dial reading only ever goes up: that is a meter reading, not units used */
        var up = m.raw.length > 10 && m.raw[0] > 0 && m.raw.every(function (x, i) { return !i || x >= m.raw[i - 1]; }) && m.raw[m.raw.length - 1] > m.raw[0]; if (up) kd = { k: 'no', why: 'these are meter readings, not units used' }; }
      ds.forEach(function (d) { var x = m.days[d], p = d.slice(0, 7), q = mo[p] = mo[p] || { kwh: 0, days: 0, of: new Date(+d.slice(0, 4), +d.slice(5, 7), 0).getDate() }; q.kwh += x.v * sc; tot += x.v * sc; if (x.n >= x.need) q.days++; else short++; if (x.t !== null) pr += x.t * sc; else hp = false; });
      if (kd.k === 'elec' && tot < 0) kd = { k: 'no', why: 'the total is below zero' };
      return { label: m.label, unit: m.unit, kind: kd.k, why: kd.why, unsure: !m.unit, from: ds[0], to: ds[ds.length - 1], nDays: ds.length, months: mo, kwh: Math.round(Object.keys(mo).reduce(function (z, p) { return z + Math.round(mo[p].kwh * 10) / 10; }, 0) * 10) / 10, printed: hp ? Math.round(pr * 10) / 10 : null, dup: m.dup, shortDays: short };
    });
    if (!meters.length) return { err: 'We found the headings but no readings under them.' };
    return { meters: meters, skipped: bad, us: us };
  }
  /* the chosen meters added up, month by month. A month counts when no more than 3 of its days are missing. */
  function months(meters) { var o = {}; meters.forEach(function (m) { Object.keys(m.months).forEach(function (p) { var x = m.months[p], q = o[p] = o[p] || { kwh: 0, days: 0, of: x.of }; q.kwh += x.kwh; q.days = Math.max(q.days, x.days); }); });
    /* two meters that ran together are each held to it: one with a gap makes the month short */
    Object.keys(o).forEach(function (p) { var seen = meters.filter(function (m) { return m.months[p]; }), miss = 0; seen.forEach(function (m) { if (p !== m.from.slice(0, 7) && p !== m.to.slice(0, 7)) miss = Math.max(miss, m.months[p].of - m.months[p].days); }); if (miss) o[p].days = Math.min(o[p].days, o[p].of - miss);
      if (seen.length > 1 && o[p].days < o[p].of) { var sum = seen.reduce(function (s, m) { return s + m.months[p].days; }, 0); if (sum <= o[p].of && !miss) o[p].days = sum; }   /* renamed part way through the month */
      o[p].kwh = Math.round(o[p].kwh * 10) / 10; o[p].whole = o[p].of - o[p].days <= 3; }); return o; }
  W.SusUsage = { parse: parse, months: months, day: day };
}(typeof window !== 'undefined' ? window : globalThis));
