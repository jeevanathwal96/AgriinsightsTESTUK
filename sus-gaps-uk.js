/* sus-gaps-uk.js - Sustainability -483 (build plan release 1), UK desktop: "Finish your figures".
 *
 * One list of what is missing (yearGaps), read by the Overview, Carbon, Energy, the targets and the packs. Each gap names the
 * records, says what it changes and opens the box there. Nothing is typed twice:
 *   - litres and kWh from a bill go on that bill in Money (ukBillQtySave in index-uk.html, which shows the VAT change and asks
 *     about a filed return first);
 *   - N %, amounts and lime go on the field record in Crops; meter readings with Crops, Compliance;
 *   - litres worked out from the £ (owner pick Q2 a, 22 Dec 2026) stay in Sustainability and move carbon only: never the bill,
 *     VAT, the duty record or the year-end fuel stock.
 * The fuel log and the bills are never added together; if they disagree while bills are missing litres the farmer says which (Q3 a).
 * Off switch: window.SUS_GAPS_OFF = true puts the old plain list back.
 */
(function (W) {
  'use strict';
  var A = function () { return W._susApi || null; };
  function e(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function N(x, dp) { var v = Number(x); return isFinite(v) ? v.toLocaleString('en-GB', { maximumFractionDigits: dp == null ? 0 : dp }) : ''; }
  function gbp(x) { return '£' + N(Math.abs(Number(x) || 0)); }
  function pl(n, one, many) { return N(n) + ' ' + (n === 1 ? one : (many || one + 's')); }
  function D(x) { try { return typeof W.dispDate === 'function' ? W.dispDate(x) : x; } catch (er) { return x; } }
  function toast(m, k) { if (typeof W.toast === 'function') W.toast(m, k || 'info'); }
  function set() { return A().set(); }
  var FUELS = [['gas_oil', 'Red diesel'], ['diesel', 'Road diesel'], ['hvo', 'HVO (renewable diesel)'], ['biodiesel', 'Biodiesel'], ['petrol', 'Petrol'], ['kerosene', 'Heating oil'], ['lpg', 'LPG'], ['none', 'Not a fuel']];
  var PAGE = 10, _ui = { open: null, last: null, more: {} };

  /* ── a bill's own name, the same on every device: its server or client id, or for a sample row its date, £ and words ── */
  function billKeys(t) { var k = []; if (t.cuid) k.push(String(t.cuid)); if (t.id != null && t.id !== '') k.push(String(t.id));
    if (!k.length) k.push('r-' + [t.date, t.amt, t.desc].join('|').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 70)); return k; }
  function look(map, t) { if (!map) return null; var ks = billKeys(t); for (var i = 0; i < ks.length; i++) if (map[ks[i]] != null) return map[ks[i]]; return null; }
  function billOf(key) { return ((W.ST && W.ST.txns) || []).filter(function (t) { return t && t.type === 'expense' && billKeys(t).indexOf(key) >= 0; })[0] || null; }
  /* sold with fuel, and not fuel. A line that names both ("Red diesel and engine oil") keeps its fuel: fuelPart is what is left of it */
  var NOTF = /engine oil|\blube|lubricant|hydraulic|gear oil|transmission oil|two.?stroke|grease|\butto\b|\bstou\b|ad ?blue|additive|anti.?freeze|coolant|filter|(exhaust|emission)s? fluid|\bdef\b|(?:diesel|motor|tractor) (?:engine )?oil\b(?!.{0,3}(?:gas|heating))|fuel (?:card fee|treatment|bug)|tank (?:hire|rental|repair|clean|service|inspection)|\b1[05]w.?[34]0\b/i;
  function fuelPart(desc) { var d = String(desc || ''); if (!NOTF.test(d)) return d;
    return d.split(/\band\b|\bplus\b|\bwith\b|\s[-–—]\s|[&+,;:()\/]/i).filter(function (p) { return !NOTF.test(p) && /diesel|petrol|gas ?oil|kero|heating oil|burning oil|\blpg\b|propane|\bhvo\b|\bderv\b|unleaded/i.test(p); }).join(', '); }
  function notFuel(desc) { return NOTF.test(String(desc || '')) && !fuelPart(desc); }

  /* the farm's own price a litre for that fuel: this year's bills first, then the nearest other year. No bills, no guess. */
  function price(P, fuel, y) {
    var ys = Object.keys(P.fuel).sort(function (a, b) { return Math.abs(a - y) - Math.abs(b - y); });
    for (var i = 0; i < ys.length; i++) { var l = 0, a = 0; P.fuel[ys[i]].forEach(function (f) { if (!f.est && f.fuel === fuel && f.amt > 0) { l += f.litres; a += f.amt; } }); if (l > 0 && a > 0) return a / l; }
    return null;
  }
  function round(v) { return v >= 1000 ? Math.round(v / 10) * 10 : Math.round(v); }
  function pctFrom(product) {
    var p = String(product || ''), m = p.match(/(\d+(?:\.\d+)?)\s*%/); if (m && +m[1] > 0 && +m[1] <= 82) return +m[1];
    m = p.match(/\b(\d{1,2}(?:\.\d+)?)\s*[:\-]\s*(\d{1,2}(?:\.\d+)?)\s*[:\-]\s*(\d{1,2}(?:\.\d+)?)\b/); if (m) return +m[1];
    var f = A() && A().productBy ? A().productBy(p) : null; return f && f.value != null ? Number(f.value) : null;
  }

  /* ── the list for one year. R = the year's figures (sus-health yearFp). holds: true = a comparison would mislead until it is filled ── */
  function yearGaps(P, y, R, today) {
    var out = [], g = P.gaps[y] || [], none = P.gapNone || {}, src = R.fp.src, cur = String(y) === String(today).slice(0, 4), early = cur && today < y + '-03-01';
    var tPerL = {}, lOf = R.fp.energy.fuel || {}; R.fp.rows.forEach(function (r) { if (r.unit === 'litres' && r.qty > 0) Object.keys(lOf).forEach(function (f) { if (Math.abs(lOf[f] - r.qty) < 1e-6) tPerL[f] = r.t / r.qty; }); });
    var fu = g.filter(function (x) { return x.area === 'fuel'; });
    if (R.fuelFrom === 'log') fu = fu.filter(function (x) { return x.needKind || !W.SusEngineUK.isDiesel(x.fuel) || R.logAsk; });
    fu.forEach(function (x) { var p = x.needLitres && x.fuel ? price(P, x.fuel, y) : null; x.price = p; x.guess = p ? round(x.amt / p) : null; x.t = (x.litres || x.guess || 0) * (tPerL[x.fuel || 'gas_oil'] || 0.00276); });
    var byT = function (a, b) { return b.t - a.t || b.amt - a.amt; }, sum = function (l) { return l.reduce(function (s, x) { return s + (x.t || 0); }, 0); };
    if (R.logAsk) out.push({ k: 'log', area: 'Fuel', holds: true, t: 1e6, log: R.fuelLog, billed: R.dieselBilled, words: 'your fuel log says ' + N(R.fuelLog) + ' litres of diesel, your bills say ' + N(R.dieselBilled) + '. Which should count?', cta: 'Choose' });
    if (fu.length) { var nl = fu.filter(function (x) { return x.needLitres; }).length, nk = fu.length - nl;
      out.push({ k: 'fuel', area: 'Fuel', holds: true, t: R.fuelFrom === 'log' && R.logAsk ? 0 : sum(fu), n: fu.length, rows: fu.sort(byT),
        words: [nl ? pl(nl, 'fuel bill has', 'fuel bills have') + ' no litres' : '', nk ? pl(nk, 'fuel bill doesn’t', 'fuel bills don’t') + ' say which fuel' : ''].filter(Boolean).join(', and '), cta: nl ? 'Add the litres' : 'Choose the fuel' }); }
    else if (!R.fuelRows.length && !none['fuel:' + y] && !early) out.push({ k: 'fuelnone', area: 'Fuel', t: 0, words: 'no litres on fuel bills or in the fuel log for ' + y, cta: 'Answer' });
    var eu = R.elecUse || null, el = g.filter(function (x) { return x.area === 'elec' && !(eu && eu.dropKeys[x.key]); });
    if (eu && eu.ask) out.push({ k: 'elecpick', area: 'Electricity', holds: true, t: 1e6, use: eu, words: 'your usage file says ' + N(eu.file) + ' kWh, your bills say ' + N(eu.billed) + '. Which should count?', cta: 'Choose' });
    if (el.length) { var ek = 0, ea = 0; (P.elec[y] || []).forEach(function (b) { if (b.kwh > 0 && b.amt > 0) { ek += b.kwh; ea += b.amt; } }); var er = R.fp.rows.filter(function (r) { return r.src === 'Electricity'; })[0];
      el.forEach(function (x) { x.t = ek && ea && er ? x.amt / ea * er.t : 0; x.price = ek ? ea / ek : null; });
      out.push({ k: 'elec', area: 'Electricity', holds: true, t: sum(el), n: el.length, rows: el.sort(byT), words: pl(el.length, 'power bill has', 'power bills have') + ' no kWh', cta: 'Add the kWh' }); }
    else if (!(R.fp.energy.gridKwh > 0) && !none['elec:' + y] && !early) out.push({ k: 'elecnone', area: 'Electricity', t: 0, words: 'no power bills for ' + y, cta: 'Answer' });
    var fr = R.fert.filter(function (r) { return r.kgN === null; }), per = R.fN > 0 ? (src['Fertiliser'] || 0) / R.fN : 0;
    if (fr.length) out.push({ k: 'fert', area: 'Fertiliser', holds: true, n: fr.length, t: fr.reduce(function (s, r) { var p = r.nPct != null ? r.nPct : pctFrom(r.product), q = r.qtyUnit === 'kg/ha' ? r.qty * (r.ha || 0) : r.qtyUnit === 't/ha' ? r.qty * 1000 * (r.ha || 0) : r.qtyUnit === 't' ? r.qty * 1000 : r.qtyUnit === 'kg' ? r.qty : 0; return s + (p > 0 && q > 0 && !r.big ? q * p / 100 * per : 0); }, 0), rows: fr,
      words: (function () { var b = fr.filter(function (r) { return r.big; }).length, m = fr.length - b; return [m ? pl(m, 'fertiliser record is', 'fertiliser records are') + ' missing the N % or the amount' : '', b ? pl(b, 'fertiliser record has', 'fertiliser records have') + ' an amount that can’t be right' : ''].filter(Boolean).join(', and '); })(), cta: fr.every(function (r) { return r.big; }) ? 'Correct it' : 'Add what’s missing' });
    else if (!R.fert.length && P.fertOpen[y] > 0) out.push({ k: 'fertnone', area: 'Fertiliser', holds: true, t: 0, gbp: P.fertOpen[y], words: gbp(P.fertOpen[y]) + ' of fertiliser bought, nothing recorded on fields', cta: 'Answer' });
    var li = R.lime.filter(function (r) { return !(r.tonnes > 0); });
    if (li.length) out.push({ k: 'lime', area: 'Lime', holds: true, t: 0, n: li.length, rows: li, words: li.every(function (r) { return r.big; }) ? pl(li.length, 'lime record has', 'lime records have') + ' an amount that can’t be right' : pl(li.length, 'lime record is', 'lime records are') + ' missing the tonnes', cta: 'Add the tonnes' });
    out.forEach(function (x) { x.y = +y; });
    return out.sort(function (a, b) { return b.t - a.t || (b.holds ? 1 : 0) - (a.holds ? 1 : 0); });
  }
  /* the gaps that are not carbon: they never hold a comparison back */
  function others(c, H, Y) {
    var out = [], w = H.water[Y], rs = (W.ST_CROP && W.ST_CROP.compliance && W.ST_CROP.compliance.waterReadings) || [];
    if (Y !== H.Y) { if (H.waterLicence && !(w && w.readings >= 2)) out.push({ k: 'waterold', area: 'Water', t: 0, words: 'fewer than two meter readings in the licence year' }); return out; }
    if (H.waterLicence && !(w && w.readings >= 2)) out.push({ k: 'water', area: 'Water', t: 0, words: 'fewer than two meter readings in the licence year', cta: 'Add a reading' });
    else if (H.waterLicence && !rs.some(function (r) { return String(r.date || '').slice(0, 7) === c.today.slice(0, 7); })) out.push({ k: 'water', area: 'Water', t: 0, words: 'this month’s meter reading', cta: 'Add a reading' });
    if (!H.hab.features) out.push({ k: 'hab', area: 'Nature', t: 0, words: 'no hedges, woodland, ponds or margins recorded', cta: 'Add one' });
    if (H.reviewDue) out.push({ k: 'review', area: 'Targets', t: 0, words: 'review due ' + D(H.reviewBy), cta: 'Review' });
    return out.map(function (x) { x.y = Y; return x; });
  }
  function soilGap(c) { var S0 = c.n && c.n.soil, f = S0 ? (S0.fields || []).filter(function (x) { return x.state === 'missing' || x.state === 'due'; }) : []; return f.length ? [{ k: 'soil', area: 'Soil tests', t: 0, n: f.length, rows: f, y: c.year, words: pl(f.length, 'field has', 'fields have') + ' no soil test in time', cta: 'Add a test' }] : []; }
  /* which gaps a record in a pack has */
  var REC = { footprint: ['Fuel', 'Electricity', 'Fertiliser', 'Lime'], inputs: ['Fuel', 'Electricity', 'Fertiliser', 'Lime'], energy: ['Fuel', 'Electricity'], nvz: ['Fertiliser'], water: ['Water'], habitats: ['Nature'], soil: ['Soil tests'] };
  function forRecords(c, keys) { var H = c.h; if (!H || W.SUS_GAPS_OFF) return []; var R = H.years[H.view], want = {}; keys.forEach(function (k) { (REC[k] || []).forEach(function (a) { want[a] = 1; }); });
    return (R ? R.gaps : []).concat(others(c, H, c.year), soilGap(c)).filter(function (x) { return want[x.area]; }); }
  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  function dot(s) { return /[.?!]$/.test(s) ? s : s + '.'; }

  /* ── the forms: they open under the line, save to the real record, and the total moves there and then ── */
  function inp(id, lab, o) { o = o || {}; return '<label class="sus-f"><span>' + e(lab) + '</span><input type="' + (o.type || 'number') + '" inputmode="' + (o.type ? 'text' : 'decimal') + '" step="any" min="0" id="' + e(id) + '" data-sg-in="' + e(o.k || '') + '"' + (o.max ? ' max="' + e(o.max) + '"' : '') + ' value="' + e(o.v == null ? '' : o.v) + '"></label>'; }
  function sel(id, lab, opts, v) { return '<label class="sus-f"><span>' + e(lab) + '</span><select id="' + e(id) + '" data-sg-in=""><option value="">Choose</option>' + opts.map(function (o) { return '<option value="' + e(o[0]) + '"' + (v === o[0] ? ' selected' : '') + '>' + e(o[1]) + '</option>'; }).join('') + '</select></label>'; }
  function rowH(what, sub, boxes, note) { return '<div class="sus-gr"><div class="sus-grw"><b>' + e(what) + '</b><small class="sus-mini">' + e(sub) + '</small></div><div class="sus-grb">' + boxes + '</div>' + (note || '') + '</div>'; }
  function rowId(g, i) { return 'sg-' + g.k + '-' + g.y + '-' + String(g.rows[i].key || g.rows[i].id).replace(/[^a-zA-Z0-9_-]/g, '_'); }
  function shown(g) { return g.rows.slice(0, _ui.more[g.k] ? 200 : PAGE); }
  function form(c, g, kid) {
    var h = '', bt = function (lab) { return '<div class="sus-bt"><button type="button" class="btn-pri sm" data-sg="save" data-v="' + g.k + ':' + g.y + '">' + e(lab || 'Save') + '</button><button type="button" class="btn-sec sm" data-sg="open" data-v="">Cancel</button></div>'; };
    if (g.rows && g.rows.length > PAGE && !_ui.more[g.k]) h += '<p class="sus-mini">The biggest ' + PAGE + ' of ' + g.rows.length + '. <button type="button" class="sus-lnk" data-sg="more" data-v="' + g.k + '">Show them all</button></p>';
    if (g.k === 'fuel' || g.k === 'fuelest') {
      h += '<p class="sus-mini">Type the litres from the bill. No bill? Tick to use the estimate: it counts for carbon only, never for VAT, duty or tax.</p>';
      h += shown(g).map(function (r, i) { var id = rowId(g, i);
        return rowH(r.desc || 'Fuel', D(r.date) + ', ' + gbp(r.amt), (r.needKind ? sel(id + '-kd', 'Fuel', FUELS, r.kind || '') : '') + (r.needLitres ? inp(id + '-q', 'Litres', { k: 'fuel' }) : ''),
          (r.needLitres && W.susBills ? W.susBills.gapBtn(r.key, id, 'fuel') : '') + (r.needLitres && r.guess ? '<label class="sus-ges"><input type="checkbox" id="' + e(id) + '-g" data-sg-in="fuel"' + (r.used ? ' checked' : '') + '><span>No bill: use about ' + N(r.guess) + ' litres (your usual ' + (r.price < 1 ? N(r.price * 100, 1) + 'p' : '£' + r.price.toFixed(2)) + ' a litre)</span></label>' : '')); }).join('');
      return h + '<p class="sus-mini sus-gv" id="sg-vat" aria-live="polite"></p>' + bt();
    }
    if (g.k === 'elec') return h + '<p class="sus-mini">The units used, in kWh, are on each bill.</p>' + shown(g).map(function (r, i) { return rowH(r.desc || 'Electricity', D(r.date) + ', ' + gbp(r.amt), inp(rowId(g, i) + '-q', 'kWh', { k: 'elec' }), W.susBills ? W.susBills.gapBtn(r.key, rowId(g, i), 'elec') : ''); }).join('') + '<p class="sus-mini sus-gv" id="sg-vat" aria-live="polite"></p>' + bt();
    if (g.k === 'fert' || g.k === 'lime') return h + shown(g).map(function (r, i) { var id = rowId(g, i), p = g.k === 'fert' && r.nPct == null ? pctFrom(r.product) : null, okU = ['kg/ha', 't/ha', 'kg', 't'].indexOf(r.qtyUnit) >= 0, needQ = !(r.qty > 0) || !okU || !!r.big, per = /\/ha$/.test(r.qtyUnit || '');
        return rowH(r.product || (g.k === 'lime' ? 'Lime' : 'Fertiliser'), [r.field, D(r.date), needQ ? '' : N(r.qty, 2) + ' ' + r.qtyUnit].filter(Boolean).join(', '),
          (g.k === 'fert' && r.nPct == null ? inp(id + '-n', 'N %', { v: p }) : '') + (needQ ? inp(id + '-q', 'Amount') + sel(id + '-u', 'Unit', [['kg/ha', 'kg a hectare'], ['t/ha', 'tonnes a hectare'], ['kg', 'kg in all'], ['t', 'tonnes in all']], okU ? r.qtyUnit : '') : '') + (!(r.ha > 0) && (g.k === 'fert' || needQ || per) ? inp(id + '-h', 'Hectares') : ''),
          p != null ? '<p class="sus-mini">' + N(p, 1) + '% comes from the product’s name. Check it against the bag.</p>' : ''); }).join('') + bt();
    if (g.k === 'log') return '<p class="sus-mini">They are never added together. The log can miss fuel, and bills can include fuel still in the tank, so only you know. You can change this under Energy.</p><div class="sus-bt"><button type="button" class="btn-pri sm" data-sg="use" data-v="log:' + g.y + '">Use the fuel log, ' + N(g.log) + ' litres</button><button type="button" class="btn-sec sm" data-sg="use" data-v="bills:' + g.y + '">Use the bills</button></div>';
    if (g.k === 'fuelnone' || g.k === 'elecnone') return '<div class="sus-bt"><button type="button" class="btn-pri sm" data-sg="go" data-v="money">Add a bill in Money</button><button type="button" class="btn-sec sm" data-sg="none" data-v="' + (g.k === 'fuelnone' ? 'fuel' : 'elec') + ':' + g.y + '">' + (g.k === 'fuelnone' ? 'We bought no fuel in ' + g.y : 'I don’t get a power bill') + '</button></div>';
    if (g.k === 'elecpick') return '<p class="sus-mini">They’re the same power, so only one counts. You can change this under Energy.</p><div class="sus-bt"><button type="button" class="btn-pri sm" data-sb="upick" data-v="file:' + g.y + '">Use the file, ' + N(g.use.file) + ' kWh</button><button type="button" class="btn-sec sm" data-sb="upick" data-v="bills:' + g.y + '">Use the bills</button></div>';
    if (g.k === 'fertnone') return (W.susBills ? W.susBills.gapFert(g.y) : '') + '<div class="sus-bt"><button type="button" class="btn-pri sm" data-sg="go" data-v="crop">Record the spreading in Crops</button><button type="button" class="btn-sec sm" data-sg="none" data-v="fert:' + g.y + '">It’s still in store</button></div>';
    if (g.k === 'water') return '<div class="sus-row3">' + inp('sg-w-on', 'Reading date', { type: 'date', max: c.today, v: c.today }) + inp('sg-w-m3', 'Meter reading, m³') + '</div>' + bt();
    if (g.k === 'soil') return '<div class="sus-row3">' + sel('sg-s-land', 'Field', g.rows.map(function (f) { return [String(f.id), f.name]; }), String(g.rows[0].id)) + inp('sg-s-on', 'Sampled on', { type: 'date', max: c.today }) + '</div><div class="sus-row3">' + inp('sg-s-ph', 'pH') + inp('sg-s-p', 'P Index') + inp('sg-s-k', 'K Index') + inp('sg-s-mg', 'Mg Index') + '</div>' + bt('Save the test');
    return '';
  }
  function line(c, g) {
    var id = g.k + ':' + g.y, op = _ui.open === id, eff = g.t >= 0.5 && g.t < 1e6 ? 'About ' + N(g.t) + ' t CO₂e not counted' : '';
    return '<div class="sus-gp' + (op ? ' on' : '') + '" data-gap="' + g.k + '"><div class="sus-gph"><div><b>' + e(dot(cap(g.words))) + '</b>' + (eff ? '<small class="sus-mini">' + eff + '</small>' : '') + '</div>' +
      (g.cta && !op ? '<button type="button" class="btn-sec sm" data-sg="' + (g.k === 'hab' || g.k === 'review' ? 'tab' : 'open') + '" data-v="' + (g.k === 'hab' ? 'na' : g.k === 'review' ? 't' : id) + '"' + (g.k === 'hab' || g.k === 'review' ? '' : ' aria-expanded="false"') + '>' + e(g.cta) + '</button>' : '') + '</div>' + (op ? '<div class="sus-gf">' + form(c, g) + '</div>' : '') + '</div>';
  }
  function lastNote(Y) { var l = _ui.last; return l && l.y === Y ? '<p class="sus-mini sus-gl" role="status">' + e(l.words) + '</p>' : ''; }
  function card(c, H, Y, list) {
    var g = list || H.years[Y].gaps.concat(others(c, H, Y === H.view ? H.Y : Y));   /* the readings and reviews are today's, whichever year is shown */ if (!g.length) return _ui.last && _ui.last.y === Y ? '<div class="sus-card">' + lastNote(Y) + '</div>' : '';
    var hold = g.filter(function (x) { return x.holds; }).length;
    return '<div class="sus-card sus-gaps"><h3>' + (hold ? 'Finish your ' + Y + ' figures' : 'Still to add' + (Y === H.Y ? ' for ' + Y : '')) + '</h3>' + (hold ? '<p class="sus-mini">Your carbon figure is too low, or can’t be compared, until these are in.</p>' : '') + lastNote(Y) + g.map(function (x) { return line(c, x); }).join('') + '</div>';
  }
  /* Energy: estimates in use, and the log or bills answer, both open to change */
  function energyNotes(c, H, Y) {
    var R = H.years[Y], P = c.inputs.p4, h = '', est = R.fuel.filter(function (f) { return f.est; });
    if (est.length) { var g = { k: 'fuelest', y: Y, area: 'Fuel', t: 0, rows: est.map(function (f) { var p = price(P, f.fuel, Y); return { key: f.key, date: f.date, desc: f.desc, amt: f.amt, needLitres: true, fuel: f.fuel, guess: f.litres, price: f.amt / f.litres, used: true }; }), words: pl(est.length, 'fuel bill uses', 'fuel bills use') + ' litres worked out from the £', cta: 'Add the real litres' }; h += line(c, g); }
    if (P.fuelUse[Y]) h += '<p class="sus-mini">Diesel for ' + Y + ' comes from ' + (P.fuelUse[Y] === 'log' ? 'the fuel log' : 'the bills') + ', as you chose. <button type="button" class="sus-lnk" data-sg="use" data-v=":' + Y + '">Change</button></p>';
    return h;
  }
  function printed(list) { return list.map(function (g) { return { area: g.area, words: dot(cap(g.words)) }; }); }

  /* ── saving ── */
  function total(y) { try { var c = W.susCompute(); return c.h.years[y].fp.total || 0; } catch (er) { return 0; } }
  function val(id) { var x = document.getElementById(id); return x ? String(x.value || '').replace(/,/g, '').trim() : ''; }
  function find(id) { var c = W.susCompute(), p = id.split(':'), y = +p[1], H = c && c.h; if (!H || !H.years[y]) return null; if (p[0] === 'fuelest') { var R = H.years[y]; return { c: c, g: { k: 'fuelest', y: y, rows: R.fuel.filter(function (f) { return f.est; }).map(function (f) { return { key: f.key, needLitres: true, fuel: f.fuel, guess: f.litres, amt: f.amt }; }) } }; }
    var g = H.years[y].gaps.concat(others(c, H, y), y === c.year ? soilGap(c) : []).filter(function (x) { return x.k === p[0]; })[0]; return g ? { c: c, g: g } : null; }
  function redraw() { try { W.susRedraw(); } catch (er) {} try { if (W._susAsks && W._susAsks.redraw) W._susAsks.redraw(); } catch (er) {} }
  function done(y, before, words) {
    var d = Math.round(total(y) - before); _ui.open = null;
    _ui.last = { y: y, words: words + (d ? ', ' + (d > 0 ? '+' : '−') + N(Math.abs(d)) + ' t CO₂e in ' + y : '') + '.' }; redraw();
  }
  function bad(id, msg) { toast(msg, 'error'); var x = document.getElementById(id); if (x) x.focus(); return null; }
  /* what is typed in the bill rows -> {real, guess, kinds} or null when something is wrong */
  function readBills(g, quiet) {
    var out = { real: [], guess: [], kinds: [], drop: [] }, unit = g.k === 'elec' ? 'kWh' : 'L', ok = true;
    shown(g).forEach(function (r, i) { if (!ok) return; var id = rowId(g, i), t = billOf(r.key), q = val(id + '-q'), v = Number(q), gb = document.getElementById(id + '-g'), kd = val(id + '-kd'); if (!t) return;
      if (r.needKind && kd) out.kinds.push({ t: t, kind: kd });
      if (r.needKind && kd === 'none') return;
      if (q !== '') { if (!(v > 0) || !isFinite(v)) { ok = false; if (!quiet) bad(id + '-q', (unit === 'L' ? 'Litres' : 'kWh') + ' must be more than 0.'); return; }
        if (r.needKind && !kd) { ok = false; if (!quiet) bad(id + '-kd', 'Choose the fuel for this bill too.'); return; }
        out.real.push({ t: t, qty: v, unit: unit, row: r }); }
      else if (gb && gb.checked) out.guess.push({ t: t, litres: r.guess });
      else if (gb && !gb.checked && g.k === 'fuelest') out.drop.push(t); });
    return ok ? out : null;
  }
  function odd(b) { return b.real.filter(function (x) { return x.row.price && (x.row.amt / x.qty < x.row.price / 3 || x.row.amt / x.qty > x.row.price * 3); })[0] || null; }
  function vatLine() {
    var n = document.getElementById('sg-vat'); if (!n || !_ui.open) return; var f = find(_ui.open); if (!f) return; var b = readBills(f.g, true), s = '';
    if (b) { var o = odd(b); if (b.real.length && typeof W.ukVatTrial === 'function') s = W.ukVatChangeWords(W.ukVatTrial(b.real.map(function (x) { return { t: x.t, nv: { qty: x.qty, unit: x.unit } }; })), b.real.length > 1);
      if (o) s = (s ? s + ' ' : '') + 'Check ' + N(o.qty) + ' ' + (o.unit === 'L' ? 'litres' : 'kWh') + ': that works out at £' + (o.row.amt / o.qty).toFixed(2) + ' each, not your usual £' + o.row.price.toFixed(2) + '.'; }
    n.textContent = s;
  }
  function saveBills(f) {
    var g = f.g, b = readBills(g); if (!b) return; var n = b.real.length + b.guess.length + b.kinds.length + b.drop.length; if (!n) { toast(g.k === 'elec' ? 'Type the kWh for at least one bill' : 'Type the litres for at least one bill, or tick an estimate', 'info'); return; }
    var before = total(g.y), st = set(), key = function (t) { return billKeys(t)[0]; };
    (b.real.length ? W.ukBillQtySave(b.real) : Promise.resolve({ ok: true })).then(function (r) {
      if (!r.ok) { if (!r.said) toast('Nothing was saved.', 'error'); return; } if (W.susBills) W.susBills.attachHeld(b.real.map(function (x) { return x.t; }));
      var gl = Object.assign({}, st.gapLitres || {}), gk = Object.assign({}, st.gapKind || {}), ch = false;
      b.real.concat(b.drop.map(function (t) { return { t: t }; })).forEach(function (x) { billKeys(x.t).forEach(function (k) { if (k in gl) { delete gl[k]; ch = true; } }); });
      b.guess.forEach(function (x) { gl[key(x.t)] = x.litres; ch = true; }); b.kinds.forEach(function (x) { gk[key(x.t)] = x.kind; ch = true; });
      if (ch) { st.gapLitres = gl; st.gapKind = gk; A().save(); }
      var bills = {}; b.real.concat(b.guess, b.kinds).forEach(function (x) { bills[key(x.t)] = 1; }); var m = Object.keys(bills).length;
      done(g.y, before, (m ? pl(m, 'bill') + ' done' : 'Estimate removed') + (b.guess.length ? ' (' + pl(b.guess.length, 'estimate') + ')' : ''));
      toast('Saved' + (r.unlogged && g.k !== 'elec' ? '. ' + N(r.unlogged) + ' litres of red diesel not yet logged to a machine' : ''), 'success');
    });
  }
  function saveRecs(f, sure) {
    var asks = [], g = f.g, before = total(g.y), todo = [], ok = true;
    shown(g).forEach(function (r, i) { if (!ok) return; var id = rowId(g, i), has = function (x) { return !!document.getElementById(id + x); }, q = val(id + '-q'), u = val(id + '-u'), n = val(id + '-n'), h = val(id + '-h'), nv = {};
      if (has('-q') && !q) return;   /* this record is left for later */
      if (has('-n') && !n) { if (has('-q') && q) { ok = false; bad(id + '-n', 'Type the N % from the bag (0 if none).'); } return; }
      if (has('-n')) { if (!(Number(n) >= 0 && Number(n) <= 100)) { ok = false; bad(id + '-n', 'N % is between 0 and 100.'); return; } nv.nPct = Number(n); }
      if (has('-q')) { if (!(Number(q) > 0)) { ok = false; bad(id + '-q', 'The amount must be more than 0.'); return; } if (!u) { ok = false; bad(id + '-u', 'Choose the unit.'); return; } nv.qty = Number(q); nv.qtyUnit = u; }
      if (has('-h') && (g.k === 'fert' || /\/ha$/.test(nv.qtyUnit || r.qtyUnit || ''))) { if (!(Number(h) > 0)) { ok = false; bad(id + '-h', 'Type the hectares it went on.'); return; } nv.areaHa = Number(h); }
      var ac = A().amountCheck({ nPct: nv.nPct != null ? nv.nPct : r.nPct, qty: nv.qty || r.qty, unit: nv.qtyUnit || r.qtyUnit, ha: nv.areaHa || r.ha, product: r.product });   /* -500 (fault 3) */
      if (ac && ac.err) { ok = false; bad(id + (has('-q') ? '-q' : has('-n') ? '-n' : '-h'), cap(ac.err)); return; } if (ac) asks.push(cap(ac.ask));
      todo.push([r.id, nv]); });
    if (!ok) return; if (asks.length && sure !== true) { W.appConfirm(asks.slice(0, 3).join('\n'), { title: 'Check the amount', okLabel: 'It’s right', cancelLabel: 'Change it', danger: false }).then(function (y) { if (y) saveRecs(f, true); }); return; } if (!todo.length) { toast('Fill in at least one record', 'info'); return; }
    var n0 = todo.filter(function (x) { return W.cropInputNutSet(x[0], x[1]); }).length; if (!n0) return;
    done(g.y, before, pl(n0, 'record') + ' done'); toast('Saved in Crops', 'success');
  }
  function save(id) {
    var f = find(id); if (!f) { _ui.open = null; redraw(); return; } var k = f.g.k;
    if (k === 'fuel' || k === 'fuelest' || k === 'elec') { saveBills(f); return; }
    if (k === 'fert' || k === 'lime') { saveRecs(f); return; }
    if (k === 'water') { var on = val('sg-w-on'), m = val('sg-w-m3'); if (!/^\d{4}-\d{2}-\d{2}$/.test(on) || on > f.c.today) { bad('sg-w-on', 'Pick the reading date, not after today.'); return; } if (m === '' || !(Number(m) >= 0)) { bad('sg-w-m3', 'Type the meter reading.'); return; }
      W.cropAddWaterReading(on, Number(m)); _ui.open = null; _ui.last = { y: f.g.y, words: 'Reading added.' }; redraw(); return; }
    if (k === 'soil') { if (A().soilAdd({ land: val('sg-s-land'), on: val('sg-s-on'), ph: val('sg-s-ph'), p: val('sg-s-p'), k: val('sg-s-k'), mg: val('sg-s-mg') })) { _ui.open = null; _ui.last = { y: f.g.y, words: 'Soil test added.' }; redraw(); } }
  }
  function onClick(ev) {
    var b = ev.target && ev.target.closest ? ev.target.closest('[data-sg]') : null; if (!b || !A()) return; var a = b.getAttribute('data-sg'), v = b.getAttribute('data-v') || '';
    try { var f = document.activeElement; if (f && f !== b && /^(INPUT|SELECT)$/.test(f.tagName)) f.blur(); } catch (er) {}   /* the page is never redrawn under a box in use */
    if (a === 'open') { _ui.open = v || null; _ui.more = {}; redraw(); if (v) setTimeout(function () { var x = document.querySelector('.sus-gp.on input:not([type=hidden]),.sus-gp.on select,.sus-gp.on .sus-gf button'); if (x) x.focus(); vatLine(); }, 0); return; }
    if (a === 'more') { _ui.more[v] = true; redraw(); return; }
    if (a === 'save') { save(v); return; }
    if (a === 'use') { var p = v.split(':'), y = +p[1], bf = total(y), st = set(), m = Object.assign({}, st.fuelUse || {}); if (p[0]) m[y] = p[0]; else delete m[y]; st.fuelUse = m; A().save(); if (p[0]) done(y, bf, p[0] === 'log' ? 'Using the fuel log' : 'Using the bills'); else { _ui.last = null; redraw(); } return; }
    if (a === 'none') { var s2 = set(), o = Object.assign({}, s2.gapNone || {});
      if (/^fert:/.test(v) && W.susBills) W.susBills.fertKeys(v.slice(5)).forEach(function (k) { o[k] = true; }); else o[v] = true;   /* "in store" answers the bills there now, not next month's */
      s2.gapNone = o; _ui.open = null; A().save('Saved'); redraw(); return; }
    if (a === 'go') { var ov = document.getElementById('sus-ask-ov'); if (ov) ov.classList.remove('on'); W.nav(v === 'money' ? 'expenses' : 'crop'); return; }
    if (a === 'tab') { if (W._susHealthUi) { W._susHealthUi.tab = v; if (v === 'na') W._susHealthUi.hf = { kind: '' }; } var o2 = document.getElementById('sus-ask-ov'); if (o2) o2.classList.remove('on'); redraw(); }
  }
  document.addEventListener('click', onClick);
  document.addEventListener('input', function (ev) { var t = ev.target; if (!t || !t.getAttribute || t.getAttribute('data-sg-in') == null) return;
    if (t.type === 'number' && t.value) { var cb = document.getElementById(t.id.replace(/-q$/, '-g')); if (cb && cb !== t) cb.checked = false; } vatLine(); });
  document.addEventListener('change', function (ev) { var t = ev.target; if (t && t.type === 'checkbox' && t.getAttribute('data-sg-in') != null) { var q = document.getElementById(t.id.replace(/-g$/, '-q')); if (q && t.checked) q.value = ''; vatLine(); } });
  try {
    var css = '.sus-gaps h3{margin-bottom:4px}.sus-gaps>p{margin-bottom:10px}.sus-gf>p{margin-bottom:8px}.sus-gp{border-top:1px solid var(--br2);padding:12px 0}.sus-gp:last-child{padding-bottom:0}.sus-gph{display:flex;justify-content:space-between;align-items:center;gap:16px}.sus-gph b{font-size:14px;color:var(--t1)}.sus-gph small{display:block;margin-top:2px}.sus-gph .btn-sec{flex:none}' +
      '.sus-gf{margin-top:10px}.sus-gr{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px 16px;align-items:end;padding:10px 0;border-top:1px solid var(--br2);max-width:820px}.sus-grw{align-self:center;min-width:0}.sus-grw b{display:block;font-size:13.5px;overflow-wrap:anywhere}.sus-grw small{display:block}.sus-grb{display:flex;gap:8px;align-items:end;flex-wrap:wrap}.sus-grb .sus-f{width:130px}.sus-grb .sus-f input,.sus-grb .sus-f select{width:100%;box-sizing:border-box;margin:0}.sus-gr>p{grid-column:1/-1;margin:0}' +
      '.sus-ges{grid-column:1/-1;display:flex;gap:8px;align-items:center;font-size:13px;color:var(--t2);cursor:pointer}.sus-ges input{width:auto;margin:0;min-height:0;flex:none}.sus-gv{min-height:18px;font-weight:700;color:var(--t1)}.sus-gl{color:var(--gd);font-weight:700}@media (max-width:640px){.sus-gr{grid-template-columns:1fr}.sus-gph{flex-wrap:wrap}}';
    var stl = document.createElement('style'); stl.id = 'sus-gaps-css'; stl.textContent = css; (document.head || document.documentElement).appendChild(stl);
  } catch (er) {}
  W.susGaps = { yearGaps: yearGaps, card: card, energyNotes: energyNotes, forRecords: forRecords, printed: printed, billKeys: billKeys, look: look, notFuel: notFuel, fuelPart: fuelPart, pctFrom: pctFrom, ui: _ui };
}(window));
