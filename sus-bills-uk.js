/* sus-bills-uk.js - Sustainability releases 4 and 5, UK desktop: less typing.
 *   1. a bill is read on this device and its litres or kWh put in the box, for the farmer to check and save;
 *   2. a fertiliser bill becomes field records, or stays in the store. The bill is already in Money, so nothing is costed twice;
 *   3. a supplier's usage file gives kWh by month (window.SUS_USAGE_ON or ?usage=pilot, until a real supplier file has loaded correctly);
 *   4. the month lambing starts, suggested from the farm's own records.
 * Nothing read is ever saved without the farmer pressing Save. From a photo a box is filled only when the bill's own sums agree (litres x
 * price = amount): otherwise it stays empty with the photo beside it. PDF text is read first; the text reader is only for pictures.
 * Off switch: window.SUS_BILLS_OFF = true puts -488 back.
 */
(function (W) {
  'use strict';
  var A = function () { return W._susApi || null; };
  function off() { return !!W.SUS_BILLS_OFF || !(W.SUS_FLAGS && W.SUS_FLAGS.pilot); }
  function e(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function N(x, dp) { var v = Number(x); return isFinite(v) ? v.toLocaleString('en-GB', { maximumFractionDigits: dp == null ? 0 : dp }) : ''; }
  function pl(n, one, many) { return N(n) + ' ' + (n === 1 ? one : (many || one + 's')); }
  function D(x) { try { return typeof W.dispDate === 'function' ? W.dispDate(x) : x; } catch (er) { return x; } }
  function toast(m, k) { if (typeof W.toast === 'function') W.toast(m, k || 'info'); }
  function $(id) { return document.getElementById(id); }
  function n0(v) { var s = String(v == null ? '' : v).replace(/,/g, '').trim(); if (s === '') return null; var x = Number(s); return isFinite(x) ? x : null; }
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var LIMIT = 15000, _ui = { held: {}, fb: null, us: null, seq: 0 };
  /* the rules are loaded the first time a bill or a file is chosen, so opening the app costs nothing */
  var _load = {};
  function script(src, name) { if (W[name]) return Promise.resolve(W[name]); if (_load[src]) return _load[src]; _load[src] = new Promise(function (ok, no) { var s = document.createElement('script'); s.src = src; s.onload = function () { W[name] ? ok(W[name]) : no(new Error('missing ' + name)); }; s.onerror = function () { delete _load[src]; no(new Error('could not load ' + src)); }; document.head.appendChild(s); }); return _load[src]; }
  function rules() { return script('sus-read-uk.js?v=uk1', 'SusRead'); }
  function usageRules() { return script('sus-usage-uk.js?v=uk1', 'SusUsage'); }

  /* ── reading ── */
  function buf(file) { return file.arrayBuffer ? file.arrayBuffer() : new Response(file).arrayBuffer(); }
  function isPdf(file) { return /pdf/i.test(file.type || '') || /\.pdf$/i.test(file.name || ''); }
  /* pdf.js gives pieces of text with their place. Pieces that touch are one word: "4" + "10.9" is 410.9 */
  function pageFrames(items, h) {
    var f = items.filter(function (x) { return x.str && x.str.trim(); }).map(function (x) { var t = x.transform, ht = Math.max(6, x.height || Math.abs(t[3]) || 9); return { text: x.str, left: t[4], top: h - t[5] - ht, width: x.width || 0, height: ht }; });
    f.sort(function (a, b) { return Math.abs(a.top - b.top) > 2 ? a.top - b.top : a.left - b.left; });
    var out = []; f.forEach(function (x) { var p = out[out.length - 1]; if (p && Math.abs(p.top - x.top) <= 2) { var gap = x.left - (p.left + p.width); if (gap > -1 && gap < x.height * 0.12 && /[\d.,]$/.test(p.text) && /^[\d.,]/.test(x.text)) { p.text += x.text; p.width = x.left + x.width - p.left; return; } } out.push(x); });
    return out.map(function (x) { return { text: x.text, frame: { left: x.left * 3, top: x.top * 3, width: x.width * 3, height: Math.max(18, x.height * 3) } }; });
  }
  function readPdf(file, S) {
    return W.ensurePdfJs().then(function (lib) { return buf(file).then(function (b) { return lib.getDocument({ data: b }).promise; }); }).then(function (pdf) {
      var lines = [], first = null, n = Math.min(8, pdf.numPages), i = 1;
      function next() { if (i > n) return null; return pdf.getPage(i).then(function (pg) { if (i === 1) first = pg; i++; return pg.getTextContent().then(function (tc) { lines = lines.concat(S.orderedLines([{ lines: pageFrames(tc.items, pg.view[3]) }])); return next(); }); }); }
      return Promise.resolve(next()).then(function () {
        if (lines.join('').replace(/\s/g, '').length >= 60) return { lines: lines, photo: false };
        /* a scan inside a PDF: the page becomes a picture, held to the photo rules */
        var v = first.getViewport({ scale: 1 }), vp = first.getViewport({ scale: Math.min(3, 1700 / v.width) }), c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
        return first.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise.then(function () { return { canvas: c, photo: true }; });
      });
    });
  }
  function loadImg(file) { return (W.createImageBitmap ? createImageBitmap(file, { imageOrientation: 'from-image' }) : Promise.reject()).catch(function () { return new Promise(function (ok, no) { var im = new Image(), u = URL.createObjectURL(file); im.onload = function () { URL.revokeObjectURL(u); ok(im); }; im.onerror = function () { URL.revokeObjectURL(u); no(new Error('not a picture')); }; im.src = u; }); })
    .then(function (im) { var k = Math.min(1, 3000 / Math.max(im.width, im.height)), c = document.createElement('canvas'); c.width = Math.round(im.width * k); c.height = Math.round(im.height * k); var x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(im, 0, 0, c.width, c.height); return c; }); }
  /* where is the paper? The biggest pale, low-colour patch of a thumbnail. Nothing clear: the whole picture */
  function paper(c) {
    var k = 160 / Math.max(c.width, c.height), w = Math.max(8, Math.round(c.width * k)), h = Math.max(8, Math.round(c.height * k)), t = document.createElement('canvas'); t.width = w; t.height = h; var x = t.getContext('2d', { willReadFrequently: true }); x.drawImage(c, 0, 0, w, h);
    var d = x.getImageData(0, 0, w, h).data, g = new Float32Array(w * h), hist = new Array(256).fill(0), i; for (i = 0; i < w * h; i++) { var r = d[i * 4], G = d[i * 4 + 1], b = d[i * 4 + 2], mx = Math.max(r, G, b), mn = Math.min(r, G, b); g[i] = Math.max(0, (r + G + b) / 3 - (mx - mn) * 0.8); hist[Math.round(g[i])]++; }
    var tot = w * h, sum = 0, sB = 0, wB = 0, best = 0, th = 128; for (i = 0; i < 256; i++) sum += i * hist[i]; for (i = 0; i < 256; i++) { wB += hist[i]; if (!wB || wB === tot) continue; sB += i * hist[i]; var m = sB / wB - (sum - sB) / (tot - wB), v = wB * (tot - wB) * m * m; if (v > best) { best = v; th = i; } }
    var on = new Uint8Array(tot), seen = new Uint8Array(tot), top = null; for (i = 0; i < tot; i++) on[i] = g[i] > th ? 1 : 0;
    for (i = 0; i < tot; i++) { if (!on[i] || seen[i]) continue; var q = [i], n = 0, cols = {}, rows = {}; seen[i] = 1; while (q.length) { var p = q.pop(), px = p % w, py = (p / w) | 0; n++; cols[px] = (cols[px] || 0) + 1; rows[py] = (rows[py] || 0) + 1; [px > 0 ? p - 1 : -1, px < w - 1 ? p + 1 : -1, p - w, p + w].forEach(function (z) { if (z >= 0 && z < tot && on[z] && !seen[z]) { seen[z] = 1; q.push(z); } }); } if (!top || n > top.n) top = { n: n, cols: cols, rows: rows }; }
    if (!top || top.n < tot * 0.06) return null;
    var span = function (o, len) { var ks = Object.keys(o).map(Number), mxv = Math.max.apply(null, ks.map(function (z) { return o[z]; })), us = ks.filter(function (z) { return o[z] >= mxv * 0.25; }); return [Math.max(0, Math.min.apply(null, us) - len * 0.015), Math.min(len, Math.max.apply(null, us) + 1 + len * 0.015)]; }, X = span(top.cols, w), Y = span(top.rows, h), box = { x: X[0] / w, y: Y[0] / h, w: (X[1] - X[0]) / w, h: (Y[1] - Y[0]) / h };
    return box.w * box.h > 0.9 || box.w < 0.12 || box.h < 0.12 ? null : box;
  }
  function crop(c, b) { b = b || { x: 0, y: 0, w: 1, h: 1 }; var sw = c.width * b.w, sh = c.height * b.h, k = Math.min(3, 1700 / sw); if (sw * sh * k * k > 4.2e6) k = Math.sqrt(4.2e6 / (sw * sh)); var o = document.createElement('canvas'); o.width = Math.max(1, Math.round(sw * k)); o.height = Math.max(1, Math.round(sh * k)); var x = o.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, o.width, o.height); x.imageSmoothingQuality = 'high'; x.filter = 'grayscale(1)'; x.drawImage(c, c.width * b.x, c.height * b.y, sw, sh, 0, 0, o.width, o.height); return o; }
  /* words from the text reader, stopped after 15 seconds. Loading the reader the first time is not counted */
  function ocr(canvas) {
    var wk = null, timer = null;
    return W.ensureTesseract().then(function (T) { return T.createWorker('eng', 1); }).then(function (w) { wk = w; return w.setParameters({ tessedit_pageseg_mode: '6' }); }).then(function () {
      return Promise.race([wk.recognize(canvas, {}, { blocks: true }), new Promise(function (ok, no) { timer = setTimeout(function () { no(new Error('slow')); }, LIMIT); })]);
    }).then(function (r) { clearTimeout(timer); var out = []; ((r.data && r.data.blocks) || []).forEach(function (b) { (b.paragraphs || []).forEach(function (p) { (p.lines || []).forEach(function (l) { var ws = (l.words || []).filter(function (w) { return w.confidence == null || w.confidence >= 30; }); if (ws.length) out.push({ text: ws.map(function (w) { return w.text; }).join(' '), frame: { left: l.bbox.x0, top: l.bbox.y0, width: l.bbox.x1 - l.bbox.x0, height: l.bbox.y1 - l.bbox.y0 } }); }); }); }); return out; })
      .then(function (o) { try { wk.terminate(); } catch (er) {} return o; }, function (er) { clearTimeout(timer); try { if (wk) wk.terminate(); } catch (x) {} throw er; });
  }
  /* a file -> {lines, photo, canvas, box, slow}. box = the part of the picture that was read */
  function read(file) {
    return rules().then(function (S) { return (isPdf(file) ? readPdf(file, S) : loadImg(file).then(function (c) { return { canvas: c, photo: true }; })).then(function (r) { if (!r.canvas) return r; r.box = isPdf(file) ? null : paper(r.canvas); return again(r, r.box); }); });
  }
  function again(r, box) { r.box = box; return ocr(crop(r.canvas, box)).then(function (o) { r.lines = W.SusRead.orderedLines([{ lines: o }]); r.slow = false; return r; }, function (er) { r.lines = []; r.slow = er && er.message === 'slow'; r.fail = !r.slow; return r; }); }
  var FUEL = { red: 'gas_oil', road: 'diesel', petrol: 'petrol', kerosene: 'kerosene', lpg: 'lpg', hvo: 'hvo', biodiesel: 'biodiesel' }, FN = { hvo: 'HVO', biodiesel: 'biodiesel', red: 'red diesel', road: 'road diesel', diesel: 'diesel', petrol: 'petrol', kerosene: 'heating oil', lpg: 'LPG' };
  /* -500 (fault 5): the shared reader knows five fuels. A bill for HVO or biodiesel and nothing else in a diesel tank is read as road fuel, then given its own name */
  function fuelOn(lines) {
    var all = lines.map(function (l) { return typeof l === 'string' ? l : l.text || ''; }).join('\n'), bio = /\bhvo ?(?:100)?\b|renewable diesel/i.test(all) ? 'hvo' : /\bbio.?diesel\b/i.test(all) ? 'biodiesel' : null;
    if (!bio || /\b(derv|gas\s?oil|red diesel|road diesel|white diesel)\b/i.test(all)) { var y = W.SusRead.fuelOn(lines); if (y && bio) y.others = (y.others || []).concat([{ kind: bio, litres: null }]); return y; }   /* both on one bill: said */
    var x = W.SusRead.fuelOn(lines.map(function (l) { var f = function (s) { return s.replace(/\bhvo ?(?:100)?\b|renewable diesel|\bbio.?diesel\b/gi, 'derv'); }; return typeof l === 'string' ? f(l) : Object.assign({}, l, { text: f(l.text || '') }); }));
    if (x && x.kind === 'road') x.kind = bio; return x;
  }
  /* what goes in the box, and what is said under it. v is null when we are not sure enough */
  function answer(r, want) {
    var S = W.SusRead, unit = want === 'elec' ? 'kWh' : 'litres', none = { v: null, say: (r.slow ? 'This photo was taking too long, so we stopped. ' : r.fail ? 'The photo reader couldn’t start. It needs the internet the first time. ' : 'We couldn’t find the ' + unit + '. ') + 'Type ' + (want === 'elec' ? 'the kWh' : 'them') + ' from the bill.' + (r.photo && !r.fail ? ' Or drag a box round the figures on the photo to try again.' : '') };
    if (!r.lines || !r.lines.length) return none;
    var x = want === 'elec' ? S.powerOn(r.lines) : fuelOn(r.lines), v = x ? (want === 'elec' ? x.kwh : x.litres) : null; if (!(v > 0)) return none;
    var sure = x.sure === 'high' && !(want === 'elec' && x.short), more = '';
    if (want === 'elec' && x.estimated) more = ' The supplier estimated this reading.';
    if (want !== 'elec' && x.others && x.others.length) more = ' The bill also has ' + x.others.map(function (o) { return (o.litres ? N(o.litres, 2) + ' litres of ' : '') + (FN[o.kind] || 'another fuel'); }).join(' and ') + ', which isn’t in this figure.';
    if (r.photo && !sure) return { v: null, say: 'We weren’t sure of the ' + unit + '. Type ' + (want === 'elec' ? 'the kWh' : 'them') + ' from the photo, or drag a box round the figures to try again.' };
    return { v: v, sure: sure, kind: want === 'elec' ? null : FUEL[x.kind] || null, say: (sure ? 'Read from the bill: ' : 'We think the bill says ') + N(v, 2) + ' ' + unit + (want !== 'elec' && x.kind ? ' of ' + FN[x.kind] : '') + '. ' + (sure ? 'Check it, then save.' : 'Check this one against the bill before you save.') + more };
  }

  /* ── the panel under a box: what was read, and the photo to check it against. Dragging on the photo reads just that part ── */
  function panel(el, file, want, onRead) {
    var id = ++_ui.seq, cur = function () { return el.isConnected && el.getAttribute('data-sb-id') === String(id); }; el.setAttribute('data-sb-id', id); el.className = 'sb-pn';
    el.innerHTML = '<p class="sb-say" role="status" aria-live="polite">Reading the bill…</p>'; var say = function (m, k) { var p = el.querySelector('.sb-say'); if (p) { p.textContent = m; p.className = 'sb-say' + (k ? ' ' + k : ''); } };
    function show(r) { if (!cur()) return; if (want === 'fert') { onRead(r); say(''); } else { var a = answer(r, want); say(a.say, a.v ? 'ok' : 'ask'); onRead(r, a); } if (r.canvas) photo(el, r, function (b) { say('Reading that part…'); again(r, b).then(show); }); }
    return read(file).then(show, function (er) { console.warn('bill read', er); if (cur()) { say(isPdf(file) ? 'This PDF couldn’t be opened. It may be locked. Type the figure from the bill.' : 'This picture couldn’t be opened. Type the figure from the bill.', 'ask'); onRead({ lines: [], fail: true }, { v: null }); } });
  }
  function photo(el, r, reread) {
    var o = el.querySelector('.sb-ph'); if (o) o.remove(); var w = document.createElement('div'); w.className = 'sb-ph'; var c = document.createElement('canvas'), k = Math.min(1, 1100 / r.canvas.width); c.width = r.canvas.width * k; c.height = r.canvas.height * k; c.getContext('2d').drawImage(r.canvas, 0, 0, c.width, c.height); c.setAttribute('role', 'img'); c.setAttribute('aria-label', 'Photo of the bill');
    var b = document.createElement('i'), g = document.createElement('div'); g.appendChild(c); g.appendChild(b); w.appendChild(g); el.appendChild(w); var put = function (q) { b.style.display = q ? 'block' : 'none'; if (q) { b.style.left = q.x * 100 + '%'; b.style.top = q.y * 100 + '%'; b.style.width = q.w * 100 + '%'; b.style.height = q.h * 100 + '%'; } }; put(r.box);
    var s = null, at = function (ev) { var z = c.getBoundingClientRect(); return [Math.max(0, Math.min(1, (ev.clientX - z.left) / z.width)), Math.max(0, Math.min(1, (ev.clientY - z.top) / z.height))]; }, bx = function (p) { return { x: Math.min(s[0], p[0]), y: Math.min(s[1], p[1]), w: Math.abs(p[0] - s[0]), h: Math.abs(p[1] - s[1]) }; };
    c.addEventListener('pointerdown', function (ev) { s = at(ev); try { c.setPointerCapture(ev.pointerId); } catch (er) {} ev.preventDefault(); }); c.addEventListener('pointermove', function (ev) { if (s) put(bx(at(ev))); });
    c.addEventListener('pointerup', function (ev) { if (!s) return; var q = bx(at(ev)); s = null; if (q.w < 0.04 || q.h < 0.02) { put(r.box); return; } reread(q); }); c.addEventListener('pointercancel', function () { s = null; put(r.box); });
  }
  /* the file on a bill: the one just chosen, or the stored one */
  function fileOf(t) { var k = W.susGaps.billKeys(t)[0]; if (_ui.held[k]) return Promise.resolve(_ui.held[k]); if (!t.receipt) return Promise.resolve(null);
    return W.txnReceiptSrc(t.receipt).then(function (src) { if (!src) return null; return fetch(src).then(function (r) { if (!r.ok) throw new Error('receipt ' + r.status); return r.blob(); }).then(function (b) { var f = new Blob([b], { type: b.type || (t.receipt.kind === 'pdf' ? 'application/pdf' : 'image/jpeg') }); f.name = t.receipt.name || ''; return f; }); }); }
  function choose(cb) { var i = document.createElement('input'); i.type = 'file'; i.accept = 'image/*,application/pdf'; i.setAttribute('data-sb-file', ''); i.style.display = 'none'; i.addEventListener('change', function () { var f = i.files && i.files[0]; i.remove(); if (!f) return; if (f.size > 5 * 1024 * 1024) { toast('File too big. The most is 5 MB', 'error'); return; } cb(f); }); document.body.appendChild(i); i.click(); }
  /* a bill chosen while filling a gap is kept with that bill in Money once its figure is saved */
  function attachHeld(ts) { ts.forEach(function (t) { var k = W.susGaps.billKeys(t)[0], f = _ui.held[k]; if (!f) return; delete _ui.held[k]; if (t.receipt) return; W.txnReceiptFromFile(f).then(function (rc) { if (!rc) return; t.receipt = rc; if (typeof W.saveState === 'function') W.saveState(); W.txnUploadReceipt(t); }).catch(function () { toast('The bill couldn’t be kept with the payment', 'error'); }); }); }

  /* ── 1. a gap row in Sustainability ── */
  function gapBtn(key, id, want) { if (off()) return ''; var t = billOf(key); if (!t) return ''; return '<div class="sb-row"><button type="button" class="sus-lnk" data-sb="gap" data-v="' + e(key) + '" data-id="' + e(id) + '" data-w="' + want + '">' + (t.receipt ? 'Read it from the bill' : _ui.held[key] ? 'Choose a different bill' : 'Add the bill and read it') + '</button><div id="' + e(id) + '-rd"></div></div>'; }
  function billOf(key) { return ((W.ST && W.ST.txns) || []).filter(function (t) { return t && t.type === 'expense' && W.susGaps.billKeys(t).indexOf(key) >= 0; })[0] || null; }
  function gapRead(key, id, want) {
    var t = billOf(key), go = function (f) { var el = $(id + '-rd'); if (!el) return; panel(el, f, want, function (r, a) { var q = $(id + '-q'), kd = $(id + '-kd'); if (kd && a.kind && !kd.value) kd.value = a.kind; if (q && a.v && !q.value) { q.value = a.v; q.dispatchEvent(new Event('input', { bubbles: true })); } }); };
    if (!t) return; (t.receipt ? fileOf(t) : Promise.resolve(null)).then(function (f) { if (f) go(f); else choose(function (f2) { _ui.held[W.susGaps.billKeys(t)[0]] = f2; go(f2); var bt = document.querySelector('[data-sb=gap][data-id="' + id + '"]'); if (bt) bt.textContent = 'Choose a different bill'; }); }, function () { toast('The stored bill couldn’t be opened. Check the internet and try again', 'error'); });
  }
  /* ── 2. the bill's own pop-up in Money ── */
  function wantOf(t) { return !t || t.type !== 'expense' || !(Number(t.amt) > 0) ? null : t.cat === 'Electricity' ? 'elec' : t.cat === 'Fuel & Oil' && !W.susGaps.notFuel(t.desc) ? 'fuel' : /^fertili[sz]er/i.test(t.cat || '') ? 'fert' : null; }
  function txdHtml(t) {
    if (off()) return ''; var w = wantOf(t); if (!w) return ''; if (w === 'fert') return '<div class="sb-tx">' + (fbDone(t) ? '<p class="sb-say">Already put on fields or in the store.</p>' : '<button type="button" class="btn-sec sm" data-sb="fert" data-v="' + e(W.susGaps.billKeys(t)[0]) + '">Put this fertiliser on fields</button>') + '</div>';
    if (Number(t.qty) > 0 || !t.receipt || W.ukQtyLocked(t)) return ''; return '<div class="sb-tx" id="sb-tx"><button type="button" class="btn-sec sm" data-sb="txd" data-w="' + w + '" data-v="' + e(W.susGaps.billKeys(t)[0]) + '">Read the ' + (w === 'elec' ? 'kWh' : 'litres') + ' from this bill</button></div>';
  }
  function txdRead(key, want) {
    var t = billOf(key), el = $('sb-tx'); if (!t || !el) return; var lab = want === 'elec' ? 'kWh' : 'Litres';
    fileOf(t).then(function (f) { if (!f) { toast('The bill couldn’t be opened', 'error'); return; } el.innerHTML = '<div id="sb-tx-pn"></div><div class="sb-sv"><label class="sus-f"><span>' + lab + '</span><input type="number" inputmode="decimal" step="any" min="0" id="sb-tx-q"></label><button type="button" class="btn-pri sm" data-sb="txsave" data-w="' + want + '" data-v="' + e(key) + '">Save</button></div><p class="sus-mini sus-gv" id="sb-tx-vat" aria-live="polite"></p>';
      var q = $('sb-tx-q'); q.addEventListener('input', function () { var v = n0(q.value), n = $('sb-tx-vat'); if (n) n.textContent = v > 0 ? W.ukVatChangeWords(W.ukVatTrial([{ t: t, nv: { qty: v, unit: want === 'elec' ? 'kWh' : 'L' } }])) : ''; });
      panel($('sb-tx-pn'), f, want, function (r, a) { if (a.v && !q.value) { q.value = a.v; q.dispatchEvent(new Event('input', { bubbles: true })); } }); }, function () { toast('The stored bill couldn’t be opened. Check the internet and try again', 'error'); });
  }
  function txdSave(key, want) { var t = billOf(key), v = n0(($('sb-tx-q') || {}).value), u = want === 'elec' ? 'kWh' : 'L'; if (!t) return; if (!(v > 0)) { toast((u === 'L' ? 'Litres' : 'kWh') + ' must be more than 0', 'error'); return; }
    W.ukBillQtySave([{ t: t, qty: v, unit: u }]).then(function (r) { if (!r.ok) return; toast('Saved ' + N(v, 2) + ' ' + (u === 'L' ? 'litres' : 'kWh'), 'success'); if (typeof W.renderTxnDetail === 'function') W.renderTxnDetail(); try { W.susRedraw(); } catch (er) {} }); }
  /* ── 3. Add expense: the box is filled as soon as the bill is attached ── */
  function formFile(file) {
    if (off() || !file) return; var cat = (W.ST && W.ST.expType) || '', want = cat === 'Electricity' ? 'elec' : cat === 'Fuel & Oil' ? 'fuel' : null, z = $('ae-upload'); if (!want || !z) return; if ($('ae-kind') && $('ae-kind').querySelector('[data-k=refund].on')) return;
    var el = $('sb-ae'); if (!el) { el = document.createElement('div'); el.id = 'sb-ae'; z.parentNode.insertBefore(el, z.nextSibling); }
    panel(el, file, want, function (r, a) { var q = $('ae-qty'), u = $('ae-unit'); if (a.v && q && !q.value && W.ST.expType === cat) { q.value = a.v; if (u) u.value = want === 'elec' ? 'kWh' : 'litre'; } });
  }
  function formClear() { var el = $('sb-ae'); if (el) el.remove(); }

  /* ── 4. fertiliser: one bill over the fields it went on, the rest left in the store ── */
  function fbKey(t) { return 'bill:' + W.susGaps.billKeys(t)[0]; }
  function fbDone(t) { var g = A() && A().set().gapNone; return !!(g && W.susGaps.billKeys(t).some(function (k) { return g['bill:' + k]; })); }
  function isoOf(t) { try { return W.aiTxnISO(t.date) || ''; } catch (er) { return ''; } }
  function fertBills(y) { return ((W.ST && W.ST.txns) || []).filter(function (t) { return wantOf(t) === 'fert' && isoOf(t).slice(0, 4) === String(y) && !fbDone(t); }).sort(function (a, b) { return b.amt - a.amt; }); }
  function gapFert(y) { if (off()) return ''; var l = fertBills(y); if (!l.length) return ''; return '<p class="sus-mini">Pick a bill and say which fields it went on. Nothing is added to your costs: the bill is already in Money.</p>' + l.slice(0, 10).map(function (t) { return '<div class="sus-gr"><div class="sus-grw"><b>' + e(t.desc || 'Fertiliser') + '</b><small class="sus-mini">' + e(D(isoOf(t))) + ', £' + N(t.amt) + '</small></div><div class="sus-grb"><button type="button" class="btn-sec sm" data-sb="fert" data-v="' + e(W.susGaps.billKeys(t)[0]) + '">Use this bill</button></div></div>'; }).join(''); }
  function lands() { return A().landsAll().filter(function (l) { return l.kind === 'crop' && l.area > 0; }); }
  function fbOpen(key) {
    var t = billOf(key); if (!t) return; var pr = guessProduct(t.desc), q = Number(t.qty) > 0 ? Number(t.qty) : null, u = String(t.unit || '').toLowerCase();
    _ui.fb = { key: key, t: t, i: 0, items: [{ product: pr.product, n: pr.n, p: pr.p, k: pr.k, kg: q && /^(t|tonnes?|tons?)$/.test(u) ? q * 1000 : q && /^kgs?$/.test(u) ? q : null }], on: isoOf(t), to: {}, why: '', reasons: null, form: '', saved: [] };
    fbDraw(true); var F0 = _ui.fb;
    /* no strength in the words on the bill: a brand name gives it (Nitram is 34.5) */
    if (pr.n == null) rules().then(function (S) { var g = S.fertOn(['fertiliser ' + (t.desc || '')])[0], x0; if (!g || g.n == null || _ui.fb !== F0) return; fbKeep(); x0 = F0.items[0]; if (F0.i || x0.n != null) return; x0.n = g.n; if (x0.p == null) x0.p = g.p; if (x0.k == null) x0.k = g.k; var a = document.activeElement, id = a && a.id; fbDraw(); if (id && $(id)) $(id).focus(); }, function () {});
    var el = $('sb-fb-rd'); if (t.receipt && el) fileOf(t).then(function (f) { if (f && _ui.fb && _ui.fb.t === t) fbRead(f); }, function () {});
  }
  function guessProduct(desc) { var s = String(desc || ''), pr = A().productBy ? A().productBy(s) : null; if (pr) return { product: pr.label, n: pr.value, p: pr.p2o5, k: pr.k2o }; var m = s.match(/\b(\d{1,2}(?:\.\d+)?)\s*[:\-]\s*(\d{1,2}(?:\.\d+)?)\s*[:\-]\s*(\d{1,2}(?:\.\d+)?)\b/); return { product: s.replace(/\s*\(.*$/, '').slice(0, 80), n: W.susGaps.pctFrom(s), p: m ? +m[2] : null, k: m ? +m[3] : null }; }
  function fbRead(f) {
    var el = $('sb-fb-rd'), F = _ui.fb; if (!el || !F) return;
    panel(el, f, 'fert', function (r) {
      if (_ui.fb !== F) return; F.r = r; var l = r.lines && r.lines.length ? W.SusRead.fertOn(r.lines) : [], say;
      /* several lines of the same product are one amount */
      var by = {}; l.forEach(function (x) { var k = x.product + '|' + x.n, o = by[k] = by[k] || Object.assign({}, x, { kg: 0, miss: false }); if (x.kg > 0) o.kg += x.kg; else o.miss = true; }); l = Object.keys(by).map(function (k) { return by[k]; }).filter(function (x) { return x.n !== 0 || x.p || x.k; });
      if (!l.length) say = 'We couldn’t find the fertiliser on this bill. Type it from the bill.';
      else { fbKeep(); var was = F.items[F.i] || {}; F.items = l.slice(0, 6).map(function (x) { return { product: x.product, n: x.n, p: x.p, k: x.k, kg: r.photo || x.miss ? null : x.kg }; }); F.i = 0; if (F.items.length === 1) { if (F.items[0].kg == null && was.kg) F.items[0].kg = was.kg; if (F.items[0].n == null && was.n != null) F.items[0].n = was.n; }
        say = 'Found ' + F.items.map(function (x) { return x.product + (x.n != null ? ' (' + N(x.n, 1) + '% N)' : ''); }).join(' and ') + '. ' + (r.photo ? 'Type the amount from the photo.' : 'Check it against the bill.'); }
      fbDraw(); setTimeout(function () { var s = $('sb-fb-rd') && $('sb-fb-rd').querySelector('.sb-say'); if (s) { s.textContent = say; s.className = 'sb-say ' + (l.length ? 'ok' : 'ask'); } }, 0);
    });
  }
  /* what is typed goes back into the form's own state before it is drawn again */
  function fbKeep() { var F = _ui.fb; if (!F || !$('sb-fb-p')) return; var x = F.items[F.i], a = n0($('sb-fb-q').value); x.product = $('sb-fb-p').value.trim(); x.n = n0($('sb-fb-n').value); x.kg = a === null ? null : a * ($('sb-fb-u').value === 't' ? 1000 : 1); F.unit = $('sb-fb-u').value; F.on = $('sb-fb-on').value; F.form = $('sb-fb-f').value; if ($('sb-fb-why')) F.why = $('sb-fb-why').value; lands().forEach(function (l) { var c = $('sb-fl-' + l.id); if (!c) return; if (c.checked) F.to[l.id] = n0($('sb-fk-' + l.id).value); else delete F.to[l.id]; }); }
  function share(kg, ids) { var L = lands().filter(function (l) { return ids.indexOf(String(l.id)) >= 0; }), ha = L.reduce(function (s, l) { return s + l.area; }, 0), left = Math.round(kg), o = {}; L.forEach(function (l, i) { var v = i === L.length - 1 ? left : Math.round(kg * l.area / ha); o[l.id] = v; left -= v; }); return o; }
  function fbDraw(first) {
    var ov = $('sb-fb-ov'), F = _ui.fb; if (!F) return; if (!ov) { ov = document.createElement('div'); ov.id = 'sb-fb-ov'; ov.className = 'rn-modal'; ov.innerHTML = '<div class="rn-sheet sus-sheet" role="dialog" aria-modal="true" aria-labelledby="sb-fb-t"><div id="sb-fb-hd"></div><div id="sb-fb-rd"></div><div id="sb-fb-box"></div></div>'; document.body.appendChild(ov); ov.addEventListener('click', function (ev) { if (ev.target === ov) fbClose(); }); ov.addEventListener('input', fbSum); ov.addEventListener('change', fbChange); ov.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') fbClose(); }); }
    if (first) { $('sb-fb-rd').innerHTML = ''; $('sb-fb-rd').className = ''; } var x = F.items[F.i], u = F.unit || (x.kg >= 1000 || x.kg == null ? 't' : 'kg'), L = lands(), t = F.t;
    $('sb-fb-hd').innerHTML = '<h3 id="sb-fb-t">Where did this fertiliser go?</h3><p class="sus-mini">' + e(t.desc || 'Fertiliser') + ', ' + e(D(isoOf(t))) + ', £' + N(t.amt) + (F.items.length > 1 ? '. Product ' + (F.i + 1) + ' of ' + F.items.length : '') + '</p>';
    $('sb-fb-box').innerHTML = (t.receipt || F.r ? '' : '<p><button type="button" class="sus-lnk" data-sb="fbfile">Add the bill and read it</button></p>') +
      '<div class="sus-row3"><label class="sus-f"><span>Fertiliser</span><input type="text" id="sb-fb-p" maxlength="120" value="' + e(x.product || '') + '"></label><label class="sus-f"><span>N % (0 if none)</span><input type="number" id="sb-fb-n" min="0" max="100" step="any" value="' + e(x.n == null ? '' : x.n) + '"></label></div>' +
      '<div class="sus-row3"><label class="sus-f"><span>Amount on the bill</span><input type="number" id="sb-fb-q" min="0" step="any" value="' + e(x.kg == null ? '' : u === 't' ? x.kg / 1000 : x.kg) + '"></label><label class="sus-f"><span>Unit</span><select id="sb-fb-u"><option value="t"' + (u === 't' ? ' selected' : '') + '>tonnes</option><option value="kg"' + (u === 'kg' ? ' selected' : '') + '>kg</option></select></label>' +
      '<label class="sus-f"><span>If it’s urea</span><select id="sb-fb-f">' + [['', 'Not urea'], ['urea_untreated', 'Urea, not treated'], ['urea_protected', 'Urea with an inhibitor']].map(function (o) { return '<option value="' + o[0] + '"' + (F.form === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select></label></div>' +
      '<div class="sus-row3"><label class="sus-f"><span>Spread on</span><input type="date" id="sb-fb-on" max="' + e(A().today()) + '" value="' + e(F.on) + '"></label></div>' +
      (L.length ? '<p class="sb-h"><b>Tick the fields it went on</b></p><div class="sb-fl">' + L.map(function (l) { var on = String(l.id) in F.to; return '<label class="' + (on ? 'on' : '') + '"><input type="checkbox" id="sb-fl-' + e(l.id) + '" data-sb-l="' + e(l.id) + '"' + (on ? ' checked' : '') + '><span><b>' + e(l.name) + '</b><small>' + N(l.area, 1) + ' ha' + (l.crop ? ', ' + e(l.crop) : '') + '<span id="sb-fh-' + e(l.id) + '"></span></small></span><span class="sb-k"><input type="number" min="0" step="any" aria-label="kg on ' + e(l.name) + '" id="sb-fk-' + e(l.id) + '"' + (on ? '' : ' disabled') + ' value="' + e(on && F.to[l.id] != null ? F.to[l.id] : '') + '"> kg</span></label>'; }).join('') + '</div>' : '<p class="sus-mini">No fields yet, so it will go in the fertiliser store. Add your fields in Crops.</p>') +
      (F.reasons ? '<label class="sus-f"><span>This date is in the closed period. Why was it spread?</span><select id="sb-fb-why"><option value="">Choose</option>' + F.reasons.map(function (o) { return '<option value="' + e(o.id) + '"' + (F.why === o.id ? ' selected' : '') + '>' + e(o.label) + '</option>'; }).join('') + '</select></label>' : '') +
      '<p class="sus-gv" id="sb-fb-sum" aria-live="polite"></p><div class="sus-bt"><button type="button" class="btn-pri sm" data-sb="fbsave" id="sb-fb-go">Save</button><button type="button" class="btn-sec sm" data-sb="fbclose">Cancel</button></div>';
    ov.classList.add('on'); fbSum(); if (first) setTimeout(function () { var i = $('sb-fb-p'); if (i) i.focus(); }, 0);
  }
  function fbSum() { var F = _ui.fb, s = $('sb-fb-sum'); if (!F || !s) return; fbKeep(); var x = F.items[F.i], put = Object.keys(F.to).reduce(function (a, k) { return a + (F.to[k] || 0); }, 0), n = Object.keys(F.to).length, g = $('sb-fb-go');
    lands().forEach(function (l) { var h = $('sb-fh-' + l.id), v = F.to[l.id]; if (h) h.textContent = v > 0 ? '. That’s ' + N(v / l.area) + ' kg a hectare' + (x.n > 0 ? ', ' + N(v / l.area * x.n / 100) + ' kg of it nitrogen' : '') : ''; });
    s.textContent = !(x.kg > 0) ? 'Type the amount on the bill.' : put > x.kg + 0.5 ? N(put) + ' kg on fields is more than the ' + N(x.kg) + ' kg on the bill.' : (n ? N(put) + ' of ' + N(x.kg) + ' kg on ' + pl(n, 'field') : 'All ' + N(x.kg) + ' kg in the store') + (n && x.kg - put > 0.5 ? ', ' + N(x.kg - put) + ' kg left in the store' : '') + (x.n > 0 ? '. That’s ' + N((n ? put : x.kg) * x.n / 100) + ' kg of nitrogen' : '') + '.'; if (g) g.textContent = n ? 'Save to these fields' : 'It’s still in store'; }
  function fbChange(ev) { var t = ev.target, F = _ui.fb; if (!F || !t) return; var id = t.getAttribute('data-sb-l'), again0 = false; fbKeep(); var x = F.items[F.i];
    if (id != null || t.id === 'sb-fb-q' || t.id === 'sb-fb-u') { if (x.kg > 0) F.to = share(x.kg, Object.keys(F.to)); F.typed = false; again0 = true; } if (t.id === 'sb-fb-on') { F.reasons = null; F.why = ''; again0 = true; }
    if (again0) { fbDraw(); var b = $(t.id); if (b) b.focus(); } }
  function fbClose() { var ov = $('sb-fb-ov'); if (ov) ov.classList.remove('on'); _ui.fb = null; $('sb-fb-rd').innerHTML = ''; try { W.susRedraw(); } catch (er) {} if ($('txd-modal-overlay') && $('txd-modal-overlay').style.display === 'flex' && typeof W.renderTxnDetail === 'function') W.renderTxnDetail(); }
  function ask(msg, title, no) { return W.appConfirm(msg, { title: title, okLabel: 'Save it with the warning', cancelLabel: no || 'Change it', danger: false }); }
  async function fbSave() {
    var F = _ui.fb; if (!F || F.busy) return; fbKeep(); var x = F.items[F.i], ids = Object.keys(F.to), bad = function (id, m) { toast(m, 'error'); var b = $(id); if (b) b.focus(); }, put = ids.reduce(function (a, k) { return a + (F.to[k] || 0); }, 0);
    if (!x.product) return bad('sb-fb-p', 'Which fertiliser was it?'); if (!(x.n >= 0 && x.n <= 82) || x.n === null) return bad('sb-fb-n', 'Type the N % from the bill or the bag (0 if none)'); if (!(x.kg > 0)) return bad('sb-fb-q', 'Type the amount on the bill');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(F.on) || F.on > A().today()) return bad('sb-fb-on', 'When was it spread? Not after today'); for (var i = 0; i < ids.length; i++) if (!(F.to[ids[i]] > 0)) return bad('sb-fk-' + ids[i], 'How many kg went on this field?'); if (put > x.kg + 0.5) return bad('sb-fk-' + ids[0], 'That’s more than the bill says');
    var form = F.form || null, urea = /urea/i.test(x.product) && !/ammonium nitrate|\buan\b/i.test(x.product); if (urea && !form) return bad('sb-fb-f', 'Is this urea treated with an inhibitor or not?');
    F.busy = true; try {
      /* 1200 typed for kg with the box on tonnes: the price gives it away */
      var pt = F.items.length === 1 && F.t.amt > 0 ? F.t.amt / (x.kg / 1000) : 0;
      if (pt && (pt < 20 || pt > 10000)) { if (!(await W.appConfirm('£' + N(F.t.amt) + ' for ' + (x.kg >= 1000 ? N(x.kg / 1000, 1) + ' tonnes' : N(x.kg, 1) + ' kg') + ' works out at ' + (pt < 1 ? N(pt * 100) + 'p' : '£' + N(pt)) + ' a tonne. Is the amount in the right unit, kg or tonnes?', { title: 'Check the amount', okLabel: 'It’s right', cancelLabel: 'Change it', danger: false }))) { var qb = $('sb-fb-q'); if (qb) qb.focus(); return; } if (_ui.fb !== F) return; }
      /* the same date checks as Crops, one field at a time because each has its own amount */
      var nut = {}, asks = [], reasons = null; for (i = 0; i < ids.length; i++) { var vals = { 'ci-n-type': 'min', 'ci-n-app': 'spread', 'ci-n-pct': x.n, 'ci-n-qty': F.to[ids[i]], 'ci-n-unit': 'kg', 'ci-n-area': '', 'ci-n-p': x.p, 'ci-n-k': x.k, 'ci-n-form': form || '', 'ci-n-why': F.why }, r = W.susCiRead([landId(ids[i])], F.on, x.product, null, vals) || {};
        if (r.err) { toast(r.err, 'error'); return; } if (r.ask) { reasons = (reasons || []).concat((r.reasons || []).filter(function (o) { return !(reasons || []).some(function (z) { return z.id === o.id; }); })); if (!asks.length) asks.push(r.ask); continue; }
        nut[ids[i]] = r.nut; if (r.warn) (nut.w = nut.w || []).push(r.warn.split('\n\nYour reason')[0]); if (r.urea) nut.u = r.urea; if (r.late) nut.l = r.late; if (r.amt) (nut.a = nut.a || []).push(r.amt); }
      if (asks.length) { F.reasons = reasons && reasons.length ? reasons : F.reasons; fbDraw(); toast(F.why ? asks[0] : 'This date is in the closed period. Choose why it was spread', 'info'); var w = $('sb-fb-why'); if (w) w.focus(); return; }
      if (nut.a && !(await W.appConfirm(nut.a.join('\n'), { title: 'Check the amount', okLabel: 'It’s right', cancelLabel: 'Change it', danger: false }))) return; if (_ui.fb !== F) return;
      if (nut.w && !(await ask(nut.w.join('\n') + '\n\nIt is saved with this warning.', 'Closed period', 'Change the date'))) return; if (nut.u && !(await ask(nut.u, 'Urea (Red Tractor)'))) return; if (_ui.fb !== F) return;
      var on = isoOf(F.t); if (ids.length && F.on < on) on = F.on;   /* spread before the bill came: the store counts from the spreading */
      A().S().fertStore.push({ id: A().uid('fs'), product: x.product.slice(0, 120), key: (function (p) { return p ? p.id.replace('fert.product.', '') : null; })(A().productBy(x.product)), nPct: x.n, p2o5Pct: x.p, k2oPct: x.k, nForm: form, qty: x.kg >= 1000 ? x.kg / 1000 : x.kg, qtyUnit: x.kg >= 1000 ? 't' : 'kg', on: on, supplier: String(F.t.party || '').slice(0, 120), _new: true });
      if (ids.length) W.cropFertFromBill(ids.map(function (k) { return { land: landId(k), date: F.on, product: x.product, nut: nut[k] }; }));
      F.saved.push(x.product); if (F.i < F.items.length - 1) { F.i++; F.to = {}; F.unit = null; F.form = ''; F.reasons = null; F.why = ''; A().save(); toast('Saved. Next product', 'success'); fbDraw(); return; }
      var st = A().set(), g = Object.assign({}, st.gapNone || {}); g[fbKey(F.t)] = true; st.gapNone = g; A().save();
      if (F.file) { _ui.held[W.susGaps.billKeys(F.t)[0]] = F.file; attachHeld([F.t]); } toast(ids.length ? 'Saved on ' + pl(ids.length, 'field') + (x.kg - put > 0.5 ? ', the rest is in the store' : '') : 'Kept in the fertiliser store', 'success'); if (nut.l) setTimeout(function () { toast(nut.l, 'info'); }, 400); fbClose();
    } finally { F.busy = false; }
  }
  function landId(k) { var l = lands().filter(function (z) { return String(z.id) === String(k); })[0]; return l ? l.id : k; }

  /* ── 5. a supplier's usage file ── */
  /* the address is read once, as this file loads: the app tidies it later, and ?sus=pilot&usage=pilot lost the second switch */
  try { var uq = new URLSearchParams(location.search).get('usage'); if (uq === 'pilot') localStorage.setItem('sus_usage', '1'); if (uq === 'off') localStorage.removeItem('sus_usage'); } catch (er) {}
  function usageOn() { if (off()) return false; if (W.SUS_USAGE_ON) return true; try { return localStorage.getItem('sus_usage') === '1'; } catch (er) { return false; } }
  /* Which kWh count for one year. The file and the bills are the same power, so a month is one or the other, never both. A monthly bill pays
     for the month before its date. bills: [{date, kwh, amt}]; mm: {'2026-05': kWh}; pick: 'file' | 'bills' | null. null = the bills alone */
  function elecUse(bills, mm, pick, y, today) {
    var have = {}, k, n = 0, file = 0; for (k in mm || {}) if (k.slice(0, 4) === String(y) && mm[k] >= 0) { have[+k.slice(5, 7)] = mm[k]; n++; file += mm[k]; } if (!n) return null;
    var cur = String(today).slice(0, 4) === String(y), last = cur ? +String(today).slice(5, 7) - 1 : 12, all = true, i; for (i = 1; i <= last; i++) if (have[i] == null) all = false;
    var ds = bills.map(function (b) { return b.date; }).sort(), gaps = []; for (i = 1; i < ds.length; i++) { var d = (Date.parse(ds[i]) - Date.parse(ds[i - 1])) / 864e5; if (d > 5) gaps.push(d); } gaps.sort(function (a, b) { return a - b; }); var mid = gaps.length ? gaps[gaps.length >> 1] : 0, monthly = !bills.length || (gaps.length ? mid >= 20 && mid <= 45 : false);
    var drop = {}, billed = 0, miss = 0; bills.forEach(function (b) { if (b.kwh > 0) billed += b.kwh; else if (b.amt > 0) miss++; });
    var o = { file: Math.round(file), billed: Math.round(billed), n: n, all: all, monthly: monthly, drop: drop, kwh: 0, from: 'bills', ask: false };
    if (pick === 'bills') return o; if (!all && !monthly && pick !== 'file' && billed > 0) { o.ask = true; return o; }   /* part of a year, and we can't tell which months a bill covers: the bills stay until the farmer says */
    o.kwh = file; o.from = all || pick === 'file' && !monthly ? 'file' : 'mix'; bills.forEach(function (b, j) { var m = +b.date.slice(5, 7) - 1; if (o.from === 'file' || (m === 0 ? have[12] != null : have[m] != null)) drop[j] = 1; });
    if (!pick && all && billed > 0 && !miss && Math.abs(file - billed) > Math.max(file, billed) * 0.1) o.ask = true;
    return o;
  }
  function monthsOf(map) { var o = {}; Object.keys(map || {}).forEach(function (k) { var p = k.slice(0, 7), v = Number(map[k]); if (/^\d{4}-\d{2}$/.test(p) && v >= 0) o[p] = (o[p] || 0) + v; }); return o; }
  function usageHtml(c, H, Y) {
    var m = c.inputs.p4.meter || {}, ks = Object.keys(m).filter(function (k) { return k.slice(0, 4) === String(Y); }).sort(), R = H.years[Y], eu = R.elecUse, h = '';
    if (eu && eu.ask) h += '<div class="sb-ask"><p><b>Your usage file says ' + N(eu.file) + ' kWh for ' + Y + '. Your bills say ' + N(eu.billed) + '.</b></p><p class="sus-mini">They’re the same power, so only one counts' + (eu.all ? '' : '. The file doesn’t cover the whole year') + '. Which should we use?</p><div class="sus-bt"><button type="button" class="btn-pri sm" data-sb="upick" data-v="file:' + Y + '">Use the file</button><button type="button" class="btn-sec sm" data-sb="upick" data-v="bills:' + Y + '">Use the bills</button></div></div>';
    else if (eu) h += '<p class="sus-mini">' + (eu.from === 'bills' ? 'Your bills are used for ' + Y + ', as you chose.' : eu.from === 'file' ? 'Your usage file is used for ' + Y + ', not the bills.' : 'Your usage file is used for ' + pl(eu.n, 'month') + ', and the bills for the rest.') + (c.inputs.p4.elecPick && c.inputs.p4.elecPick[Y] ? ' <button type="button" class="sus-lnk" data-sb="upick" data-v=":' + Y + '">Change</button>' : '') + '</p>';
    if (ks.length) h += '<table class="sus-t"><thead><tr><th>From your usage file</th><th style="text-align:right">kWh</th></tr></thead><tbody>' + ks.map(function (k) { return '<tr><td>' + MONTHS[+k.slice(5, 7) - 1] + '</td><td style="text-align:right">' + N(m[k]) + '</td></tr>'; }).join('') + '</tbody></table><button type="button" class="sus-lnk" data-sb="udel" data-v="' + Y + '">Remove these readings</button>';
    if (!usageOn()) return h; return h + '<div class="sus-bt"><button type="button" class="btn-sec sm" data-sb="ufile">Add a usage file</button></div><p class="sus-mini">A spreadsheet or CSV of your half-hourly or daily use, from your supplier’s website.</p>';
  }
  function uPick() { var i = document.createElement('input'); i.type = 'file'; i.accept = '.csv,.xlsx,.txt'; i.setAttribute('data-sb-file', ''); i.style.display = 'none'; i.addEventListener('change', function () { var f = i.files && i.files[0]; i.remove(); if (f) uRead(f); }); document.body.appendChild(i); i.click(); }
  function uRead(f) {
    if (/\.xls$/i.test(f.name)) { toast('This is an old Excel file. Open it, save it as .xlsx or CSV, and add that', 'error'); return Promise.resolve(); } if (f.size > 25 * 1024 * 1024) { toast('That file is too big. Try one year at a time', 'error'); return Promise.resolve(); }
    return usageRules().then(function (U) { return buf(f).then(function (b) { return /\.xlsx$/i.test(f.name) ? W.bgXlsxRead(b).then(function (x) { return x.sheets.map(function (s) { return s.grid; }); }) : [W.bgCsvGrid(new TextDecoder('utf-8').decode(b))]; }).then(function (gs) {
      var best = null; gs.forEach(function (g) { var p = U.parse(g); if (!best || (best.err && !p.err) || (!p.err && p.meters.length > best.meters.length)) best = p; }); if (!best || best.err) { toast(best ? best.err : 'That file is empty', 'error'); return; }
      _ui.us = { name: f.name, p: best, on: best.meters.map(function (m) { return m.kind === 'elec' && !m.unsure; }) }; uDraw(); }); }).catch(function (er) { console.warn('usage file', er); toast('That file couldn’t be read. Save it as .xlsx or CSV and try again', 'error'); });
  }
  function uDraw() {
    var X = _ui.us, ov = $('sb-us-ov'); if (!X) return; if (!ov) { ov = document.createElement('div'); ov.id = 'sb-us-ov'; ov.className = 'rn-modal'; ov.innerHTML = '<div class="rn-sheet sus-sheet" role="dialog" aria-modal="true" aria-labelledby="sb-us-t"><div id="sb-us-box"></div></div>'; document.body.appendChild(ov); ov.addEventListener('click', function (ev) { if (ev.target === ov) uClose(); }); ov.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') uClose(); }); ov.addEventListener('change', function (ev) { var i = ev.target.getAttribute('data-sb-m'); if (i != null) { _ui.us.on[+i] = ev.target.checked; uDraw(); var b = document.querySelector('#sb-us-box [data-sb-m="' + i + '"]'); if (b) b.focus(); } }); }
    var ms = X.p.meters, pick = ms.filter(function (m, i) { return X.on[i]; }), mo = W.SusUsage.months(pick), ks = Object.keys(mo).sort(), whole = ks.filter(function (k) { return mo[k].whole; });
    $('sb-us-box').innerHTML = '<h3 id="sb-us-t">Which of these is your electricity?</h3><p class="sus-mini">From ' + e(X.name) + '. Tick every meter that measures power you bought. If a meter changed its name part way through, tick both.</p><div class="sb-fl">' + ms.map(function (m, i) { var no = m.kind === 'no'; return '<label class="' + (X.on[i] ? 'on' : '') + (no ? ' no' : '') + '"><input type="checkbox" data-sb-m="' + i + '"' + (X.on[i] ? ' checked' : '') + (no ? ' disabled' : '') + '><span><b>' + e(m.label) + '</b><small>' + e(D(m.from)) + ' to ' + e(D(m.to)) + ', ' + N(m.kwh) + ' ' + e(m.unit && !/wh$/i.test(m.unit) ? m.unit : 'kWh') + (no ? '. Can’t be used: ' + e(m.why) : m.kind === 'other' ? '. Looks like ' + e(m.why) : m.unsure ? '. The file doesn’t say it’s in kWh: tick it only if you know it is' : '') + (m.printed !== null && Math.abs(m.printed - m.kwh) > Math.max(5, m.kwh * 0.005) ? '. The file’s own total is ' + N(m.printed) + '; we add up the half hours' : '') + '</small></span></label>'; }).join('') + '</div>' +
      (ks.length ? '<table class="sus-t"><thead><tr><th>Month</th><th style="text-align:right">kWh</th><th>Days</th></tr></thead><tbody>' + ks.map(function (k) { var q = mo[k]; return '<tr><td>' + MONTHS[+k.slice(5, 7) - 1] + ' ' + k.slice(0, 4) + '</td><td style="text-align:right">' + N(q.kwh) + '</td><td>' + (q.whole ? (q.days < q.of ? q.of - q.days + ' missing' : 'All') : 'Only ' + q.days + ' of ' + q.of + ', so not used') + '</td></tr>'; }).join('') + '</tbody></table>' : '') +
      '<p class="sus-gv">' + (whole.length ? N(whole.reduce(function (s, k) { return s + mo[k].kwh; }, 0)) + ' kWh over ' + pl(whole.length, 'month') + '. Your bills for the same months won’t be counted as well.' : pick.length ? 'No month is complete enough to use.' : 'Tick your electricity meter.') + '</p>' + (X.p.skipped ? '<p class="sus-mini">' + pl(X.p.skipped, 'row') + ' had no date or no readings and ' + (X.p.skipped === 1 ? 'was' : 'were') + ' left out.</p>' : '') +
      '<div class="sus-bt"><button type="button" class="btn-pri sm" data-sb="usave"' + (whole.length ? '' : ' disabled') + '>Save</button><button type="button" class="btn-sec sm" data-sb="uclose">Cancel</button></div>';
    ov.classList.add('on');
  }
  function uClose() { var ov = $('sb-us-ov'); if (ov) ov.classList.remove('on'); _ui.us = null; }
  /* a meter's own short name, so the same file added again replaces itself and a second meter adds to it */
  function slug(m) { var s = m.label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), h = 0, i; for (i = 0; i < m.label.length; i++) h = (h * 31 + m.label.charCodeAt(i)) >>> 0; return s.slice(-24) + '-' + h.toString(36); }
  function uSave() {
    var X = _ui.us; if (!X) return; var pick = X.p.meters.filter(function (m, i) { return X.on[i]; }), mo = W.SusUsage.months(pick), st = A().set(), map = Object.assign({}, st.meterKwh || {}), n = {};
    pick.forEach(function (m) { Object.keys(m.months).forEach(function (p) { if (!mo[p].whole) return; map[p + '|' + slug(m)] = Math.round(m.months[p].kwh * 10) / 10; n[p] = 1; }); }); n = Object.keys(n).length; if (!n) return;
    st.meterKwh = map; A().save(); uClose(); toast('Saved ' + pl(n, 'month') + ' of electricity', 'success'); try { W.susRedraw(); } catch (er) {}
  }

  /* ── 6. lambing: when it starts, from the farm's own records. A suggestion: nothing changes until it is used ── */
  function lambing(ewes) {   /* ewes: {herd id: 1} -> {m, from} or null */
    var L = W.ST_LS || {}, by = {}, tot = 0, seasons = {}, today = A().today(), old = (+today.slice(0, 4) - 3) + today.slice(4);
    (L.moves || []).forEach(function (m) { if (!m || m.reason !== 'born' || m.seasonDate || !ewes[String(m.herd)] || !(m.qty > 0) || !/^\d{4}-\d{2}/.test(m.date || '') || m.date < old) return; var k = +m.date.slice(5, 7); by[k] = (by[k] || 0) + Number(m.qty); tot += Number(m.qty); });
    /* the first month with a real share of the lambs, counting the season from August: a few early lambs don't move it */
    if (tot >= 10) for (var i = 0; i < 12; i++) { var mo = (7 + i) % 12 + 1; if ((by[mo] || 0) >= tot * 0.2) return { m: mo, from: 'the ' + N(tot) + ' lambs you’ve recorded' }; }
    var b = (L.breedings || []).filter(function (x) { return x && ewes[String(x.herd)] && /^\d{4}-\d{2}-\d{2}/.test(x.start || '') && x.start >= old; }).sort(function (p, q) { return p.start < q.start ? 1 : -1; })[0];
    if (b) { var d = new Date(Date.parse(b.start.slice(0, 10) + 'T12:00:00Z') + (Number(b.gestation) > 100 ? Number(b.gestation) : 147) * 864e5); return { m: d.getUTCMonth() + 1, from: 'when the rams went in, ' + D(b.start.slice(0, 10)) }; }
    return null;
  }
  function lambHtml(herds, now) { if (off() || now) return ''; var o = {}; herds.forEach(function (h) { o[String(h.id)] = 1; }); var x = lambing(o); return x ? '<p class="sus-mini sb-lamb">It looks like ' + MONTHS[x.m - 1] + ', from ' + e(x.from) + '. <button type="button" class="sus-lnk" data-sb="lamb" data-v="' + x.m + '">Use ' + MONTHS[x.m - 1] + '</button></p>' : ''; }

  /* ── 7. one line a month in the bell and on the Dashboard: bills up to the end of last month still missing a figure. It goes when they are filled ── */
  function monthly(c) {
    if (off() || W.__AI_GUEST === true || W.SUS_GAPS_OFF || !c || !c.h) return []; var st = A().set(); if (!(st.setup && st.setup.finishedAt)) return [];
    var first = c.today.slice(0, 7) + '-01', yr = c.today.slice(5, 7) === '01' ? c.year - 1 : c.year, R = c.h.years[yr]; if (!R) return []; var f = 0, k = 0, g = 0;
    R.gaps.forEach(function (x) { if (!x.rows) return; var n = x.rows.filter(function (r) { return r.date && r.date < first; }).length; if (x.k === 'fuel') f += n; if (x.k === 'elec') k += n; if (x.k === 'fert' || x.k === 'lime') g += n; });
    var n = f + k + g; if (!n) return []; var w = [f ? 'litres on ' + pl(f, 'fuel bill') : '', k ? 'kWh on ' + pl(k, 'power bill') : '', g ? 'amounts on ' + pl(g, 'spreading record') : ''].filter(Boolean), s = w.length > 1 ? w.slice(0, -1).join(', ') + ' and ' + w[w.length - 1] : w[0];
    return [{ tier: 'house', sev: 24, nm: 'Your carbon figures', lead: 'Finish last month’s carbon figures', sub: 'Still to add: ' + s + '.', st: pl(n, 'figure'), when: 9999, cta: 'Add them', action: function () { open0(R.y, f ? 'fuel' : k ? 'elec' : R.gaps.some(function (x) { return x.k === 'fert'; }) ? 'fert' : 'lime'); } }];
  }
  function open0(y, k) { if (W._susHealthUi) { W._susHealthUi.tab = 'ov'; W._susHealthUi.year = +y; } W.susGaps.ui.open = k + ':' + y; W.nav('sustain'); setTimeout(function () { try { W.susRedraw(); } catch (er) {} var x = document.querySelector('.sus-gp.on'); if (x) x.scrollIntoView({ block: 'center' }); }, 60); }

  document.addEventListener('click', function (ev) {
    var b = ev.target && ev.target.closest ? ev.target.closest('[data-sb]') : null; if (!b || off() || !A()) return; var a = b.getAttribute('data-sb'), v = b.getAttribute('data-v') || '';
    if (a === 'gap') gapRead(v, b.getAttribute('data-id'), b.getAttribute('data-w')); else if (a === 'txd') txdRead(v, b.getAttribute('data-w')); else if (a === 'txsave') txdSave(v, b.getAttribute('data-w')); else if (a === 'fert') fbOpen(v); else if (a === 'fbsave') fbSave(); else if (a === 'fbclose') fbClose();
    else if (a === 'fbfile') choose(function (f) { if (!_ui.fb) return; _ui.fb.file = f; fbRead(f); }); else if (a === 'ufile') uPick(); else if (a === 'usave') uSave(); else if (a === 'uclose') uClose();
    else if (a === 'upick') { var p = v.split(':'), st = A().set(), m = Object.assign({}, st.elecPick || {}); if (p[0]) m[p[1]] = p[0]; else delete m[p[1]]; st.elecPick = m; A().save(); W.susRedraw(); }
    else if (a === 'udel') { W.appConfirm('Remove the usage file readings for ' + v + '? Your bills will count again.', { title: 'Remove readings', okLabel: 'Remove', cancelLabel: 'Keep them' }).then(function (ok) { if (!ok) return; var s2 = A().set(), m2 = Object.assign({}, s2.meterKwh || {}); Object.keys(m2).forEach(function (k) { if (k.slice(0, 4) === v) delete m2[k]; }); s2.meterKwh = m2; var e2 = Object.assign({}, s2.elecPick || {}); delete e2[v]; s2.elecPick = e2; A().save(); W.susRedraw(); }); }
    else if (a === 'lamb') { var s3 = document.querySelector('[data-sf=lambing]'); if (s3) { s3.value = v; s3.dispatchEvent(new Event('change', { bubbles: true })); } }
  });
  try {
    var css = '.sb-row{grid-column:1/-1}.sb-pn{margin:8px 0}.sb-say{font-size:13px;font-weight:600;color:var(--t2);margin:0 0 8px}.sb-say:empty{display:none}.sb-say.ok{color:var(--gd)}.sb-say.ask{color:var(--t1)}.sb-ph>div{position:relative}.sb-ph{max-width:520px;max-height:420px;overflow:auto;border:1px solid var(--br);border-radius:10px;background:var(--bg)}.sb-ph canvas{display:block;width:100%;height:auto;cursor:crosshair;touch-action:none}.sb-ph i{position:absolute;border:2px solid var(--gd);border-radius:4px;pointer-events:none;display:none}' +
      '.sb-tx{margin-top:12px}.sb-sv{display:flex;gap:10px;align-items:end}.sb-sv .sus-f{flex:1}.sb-sv input{width:100%;box-sizing:border-box;margin:0}.sb-sv .btn-pri{min-height:40px}#sb-tx-vat:empty{display:none}.sb-h{margin:14px 0 6px}.sb-fl{display:flex;flex-direction:column;gap:6px;max-height:300px;overflow:auto;margin:8px 0 12px}.sb-fl label{display:flex;align-items:center;gap:12px;padding:9px 12px;border:1px solid var(--br);border-radius:10px;cursor:pointer;font-size:13.5px}.sb-fl label.on{border-color:var(--gd);background:var(--gp)}.sb-fl label.no{opacity:.65;cursor:default}.sb-fl input[type=checkbox]{width:auto;margin:0;flex:none;min-height:0}.sb-fl label>span{flex:1;min-width:0}.sb-fl small{display:block;color:var(--t3);font-size:12px;margin-top:1px}.sb-fl label>.sb-k{flex:none;display:flex;align-items:center;gap:6px;color:var(--t3)}.sb-fl .sb-k input{width:92px;margin:0;text-align:right}.sb-ask{border:1px solid var(--br);border-radius:12px;padding:12px;margin:0 0 12px}.sb-ask p{margin:0 0 6px}#sb-fb-ov .rn-sheet,#sb-us-ov .rn-sheet{max-width:640px}#sb-fb-ov .rn-sheet,#sb-us-ov .rn-sheet{padding:20px 22px;box-sizing:border-box}.sb-fl b{color:var(--t1)}#sb-fb-box .sus-row3,#sb-fb-box .sus-f{margin-bottom:10px}#sb-ae{margin-top:10px}';
    var stl = document.createElement('style'); stl.id = 'sus-bills-css'; stl.textContent = css; (document.head || document.documentElement).appendChild(stl);
  } catch (er) {}
  W.susBills = { off: off, fertKeys: function (y) { return fertBills(y).map(fbKey); }, gapBtn: gapBtn, gapFert: gapFert, attachHeld: attachHeld, txdHtml: txdHtml, formFile: formFile, formClear: formClear, elecUse: function () { return off() ? null : elecUse.apply(null, arguments); }, monthsOf: monthsOf, usageHtml: usageHtml, lambHtml: lambHtml, lambing: lambing, monthly: monthly, _read: read, _answer: answer, _paper: paper, _uRead: uRead, _fbRead: fbRead, ui: _ui, _elecUse: elecUse };
}(window));
