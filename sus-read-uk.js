/* MADE FILE: do not edit. tools/make-sus-read.mjs makes it from the phone app's receipt.ts and billuse.ts, so both read a bill the same way.
   Reads lines of text only: fuelOn (litres), powerOn (kWh), fertOn (kg and N %), orderedLines (words back into rows). Loaded only when a bill is read. */
(function (W) { 'use strict';
var A = (function () {
const FUEL_WORDS = /\b(diesel|petrol|brandstof|fuel|unleaded|50ppm|500ppm|ulp\d*|lrp\d*|dsl\s?\d*|d50|d500|gas\s?oil|derv|kerosene|ulsd)\b/i;
/* "Litres: 150.00", "Qty (L) 45.23": the unit first, then the figure. */
const LITRES_FIRST = /\b(?:litres?|liters?|ltrs?|qty\s*\(?l\)?|volume)\s*:?\s*(\d+(?:[.,]\d{1,3})?)/i;
const RATE = /(?:@|per\s*(?:l|litre|liter)|\bR\/l\b)\s*[R\u00a3]?\s*(\d+(?:[.,]\d{1,3})?)(?!\s*(?:p\b|ppl|pence))/i;
/* UK merchants price fuel in pence a litre: "@ 72.0p", "72.0 ppl", "72.0p/l". Read as pounds. */
const RATE_PENCE = /(\d+(?:\.\d{1,3})?)\s*(?:p\b|ppl\b|p\s*\/\s*l\b|pence)/i;

/** Over this, VAT Act s20(5) is not enough: SARS wants a full tax invoice. */
function readAmount(s        )                {
  if (!s) return null;
  let cleaned = String(s)
    .replace(/[Rr]\s*/g, '')
    .replace(/[\s  ]/g, '');
  /* Both marks on one figure: the LAST one is the decimal. "R4.902,82" is how a till set
     up for a European locale prints four thousand rand, and reading it as R4,90 would
     file a cost R4 898 short. */
  const lastDot = cleaned.lastIndexOf('.'), lastComma = cleaned.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    cleaned = lastComma > lastDot
      ? cleaned.replace(/\./g, '').replace(',', '.')
      : cleaned.replace(/,/g, '');
  } else {
    cleaned = cleaned
      .replace(/,(\d{1,2})$/, '.$1')     // a trailing comma group is the decimal mark
      .replace(/,/g, '');                // anything else is a thousands separator
  }
  const m = /-?\d+(\.\d+)?/.exec(cleaned);
  if (!m) return null;
  const v = Number(m[0]);
  return isFinite(v) ? Math.abs(v) : null;
}
const LOOKS_LIKE                         = {
  'O': '0', 'o': '0', 'О': '0', 'о': '0', 'D': '0', 'З': '3', 'з': '3', 'I': '1', 'l': '1', '|': '1', 'І': '1',
  'S': '5', 'B': '8',
};
/* S and B are real letters in half the words on a slip ("SAAD", "BOUTE"), so they are only
   put back with a digit on BOTH sides: "R2 941,S6", "1B0,00". */
const BOTH_SIDES = new Set(['S', 'B']);
function digitsBack(line        )         {
  const ch = Array.from(line);
  const isDigit = (c         ) => !!c && c >= '0' && c <= '9';
  /* Explicit ranges, not \p{L}: Latin with the Afrikaans accents, and Cyrillic, which is where
     a stray З comes from. Unicode property escapes are not a thing every JS engine on a phone has. */
  const isLetter = (c         ) => !!c && /[A-Za-z\u00C0-\u024F\u0400-\u04FF]/.test(c);
  for (let i = 0; i < ch.length; i++) {
    const to = LOOKS_LIKE[ch[i]];
    if (!to) continue;
    /* Look past one separator either side: "9.O2", "З 311". */
    const l1 = ch[i - 1], l2 = ch[i - 2], r1 = ch[i + 1], r2 = ch[i + 2];
    const leftDigit = isDigit(l1) || (/[.,\s]/.test(l1 || '') && isDigit(l2));
    const rightDigit = isDigit(r1) || (/[.,\s]/.test(r1 || '') && isDigit(r2));
    /* The rand sign is not a word: "Rl 128,50" is R1 128,50. */
    const currency = (l1 === 'R' || l1 === 'r') && !isLetter(l2);
    const leftLetter = isLetter(l1) && !currency;
    const rightLetter = isLetter(r1);
    /* The cents: "803.4S" — a digit, a decimal mark, a digit, then the letter where the last
       cent should be. Nothing but a figure is shaped like that. */
    const centsSlot = isDigit(l1) && /[.,]/.test(l2 || '') && isDigit(ch[i - 3]) && !rightLetter && !isDigit(r1);
    if (BOTH_SIDES.has(ch[i])) { if ((leftDigit && rightDigit) || centsSlot) ch[i] = to; continue; }
    if ((leftDigit && rightDigit) || (leftDigit && !rightLetter) || (rightDigit && !leftLetter)) ch[i] = to;
  }
  return ch.join('');
}

/* Money as a till prints it, in ONE consistent format per figure: space thousands
   (R11 367,04), comma thousands (4,902.82), dot thousands (4.902,82), or none (233.09).
   Holding the format steady is what stops "VAT 15.008 233.09" — a % sign read as an 8 —
   being joined into one number. */
const MONEY_TOKENS = /(^|[^\d.,])(\d{1,3}(?:[   ]\d{3})+[.,]\d{2}|\d{1,3}(?:,\d{3})+\.\d{2}|\d{1,3}(?:\.\d{3})+,\d{2}|\d+[.,]\d{2})(?!\d)/g;

/** The line's own figure. A till prints it on the RIGHT, with its cents: on "BTW 15% R5,22"
 *  and "4 X 89.00  356.00" the figure is the last money on the line, not the biggest number
 *  on it — the biggest-number rule filed a padstal's 15% rate as R15 of VAT. Where nothing
 *  on the line has cents ("TOTAL R 2 400"), the biggest whole number stands in. */
function amountDetail(raw        )                                                              {
  const fixed = digitsBack(raw);
  const repaired = fixed !== raw;
  const line = fixed.replace(/\*{2,}\s*\d{2,4}\b/g, ' ');     // "VISA **** 4821" is not money
  let last                = null;
  MONEY_TOKENS.lastIndex = 0;
  for (let m = MONEY_TOKENS.exec(line); m; m = MONEY_TOKENS.exec(line)) last = m[2];
  if (last != null) return { value: readAmount(last), clean: true, repaired };
  const nums = line.match(/[Rr]?\s?\d[\d\s .,]*\d|\d/g) || [];
  let best                = null;
  for (const n of nums) {
    const v = readAmount(n);
    if (v != null && (best == null || v > best)) best = v;
  }
  return { value: best, clean: false, repaired };
}
const UNIT_L = '(?:l|lt|lts|ltr|ltrs|litre|liter|liters|litres)';
/* The figure before the unit. A currency sign in front makes it a price a litre. */
const QTY_L = new RegExp(`(^|[^\\d.,])(\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,3})?|\\d+(?:[.,]\\d{1,3})?)\\s*${UNIT_L}\\b`, 'gi');
const SPACED_L = new RegExp(`(?:^|[^\\d.,])(\\d{1,3}(?: \\d{3})+(?:[.,]\\d{1,2})?)\\s*${UNIT_L}\\b`, 'i');
/* A litre that prices something ("PER LTR", "£1.00 LITRE"), so the figures are in columns. */
const PRICED_BY_L = new RegExp(`(?:per\\s*|\\/\\s*|[R\\u00a3\\u20ac]\\s*\\d+[.,]\\d{1,3}\\s*)${UNIT_L}\\b`, 'i');
const PER_TIME = /\b(?:per|a|each|every)\s+(?:day|hour|hr|week|shift|month)\b|\/\s*(?:day|hour|hr|week)\b/i;
/* Sold by the litre, and not fuel. */
const NOT_FUEL = /ad ?blue|engine oil|lube|lubricant|hydraulic|gear oil|transmission oil|two.?stroke|grease|additive|anti.?freeze|coolant|screen ?wash|herbicide|fungicide|insecticide|pesticide|spray|roundup|glyphosate|\bmilk\b|\bwater\b|olie\b/i;

function fuelKindOf(l        , gb         )                  {
  if (/\b(gas\s?oil|red\s+diesel|rebated|tractor diesel|35\s?sec)/i.test(l)) return 'red';
  if (/\b(derv|road diesel|white diesel|ulsd)\b|\buls\s+road\b/i.test(l)) return 'road';
  if (/\b(petrol|unleaded|ulp\d*|lrp\d*)\b/i.test(l)) return 'petrol';
  if (/\b(kerosene|heating oil|28\s?sec)\b/i.test(l)) return 'kerosene';
  if (/\b(lpg|propane)\b/i.test(l)) return 'lpg';
  if (!gb && /\b(diesel|50ppm|500ppm|dsl\s?\d*|d50|d500)\b/i.test(l)) return 'diesel';
  return null;
}

/** Every money figure on a line, in order. */
function moneyOn(l        )           {
  const out           = [];
  MONEY_TOKENS.lastIndex = 0;
  for (let m = MONEY_TOKENS.exec(l); m; m = MONEY_TOKENS.exec(l)) { const v = readAmount(m[2]); if (v != null) out.push(v); }
  return out;
}
/* Litres x price against a printed amount: a penny of rounding, or a fifth of one per cent on
   a big load where the price a litre was itself rounded. */
const pays = (litres        , rate        , amount        ) => Math.abs(litres * rate - amount) <= Math.max(0.02, amount * 0.002);
/* Same length, one digit different: what a misread looks like (33.42 for 53.42). */
function oneDigitOut(a        , b        )          {
  const x = a.toFixed(2), y = b.toFixed(2);
  if (x.length !== y.length) return false;
  let n = 0;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) n++;
  return n === 1;
}
const round2 = (v        ) => Math.round(v * 100) / 100;

function rateOn(l        )                {
  const pp = RATE_PENCE.exec(l);
  if (pp) return Math.round(Number(pp[1]) * 1000) / 100000;
  const r = RATE.exec(l) || new RegExp(`[R\\u00a3\\u20ac]\\s*(\\d+[.,]\\d{1,3})\\s*${UNIT_L}\\b`, 'i').exec(l);
  return r ? readAmount(r[1]) : null;
}

function fuelLine(l        , gb         , page          , pageRate               )                  {
  const kind = fuelKindOf(l, gb);
  const line = (litres               , rate               , sure      , own         )           => ({ litres, rate, kind, sure, own, from: l });
  const money = moneyOn(l);
  const rate = rateOn(l);

  /* 1. Litres printed as litres. */
  const seen           = [];
  QTY_L.lastIndex = 0;
  for (let m = QTY_L.exec(l); m; m = QTY_L.exec(l)) {
    const before = l.slice(0, m.index) + m[1];
    if (/[R\u00a3\u20ac@]\s*$/.test(before)) continue;         // that is the price
    const v = readAmount(m[2]);
    if (v != null && v > 0) seen.push(v);
  }
  const first = LITRES_FIRST.exec(l);
  if (!seen.length && first && !PRICED_BY_L.test(l)) { const v = readAmount(first[1]); if (v != null && v > 0) seen.push(v); }
  /* "7 500 L" is seven and a half thousand, or a 7 beside 500 litres. The price decides. */
  const sp = SPACED_L.exec(l);
  const spaced = sp ? readAmount(sp[1]) : null;
  if (seen.length) {
    if (PER_TIME.test(l)) return line(null, rate, 'low', false);
    const cand = spaced != null ? [spaced, ...seen] : seen;
    const r = rate ?? pageRate;
    if (r != null && r > 0) {
      for (const c of cand) if (money.some((a) => a !== c && Math.abs(a - r * 100) >= 0.01 && pays(c, r, a))) return line(c, r, 'high', true);
      for (const c of cand) if (page.some((a) => a !== c && pays(c, r, a))) return line(c, r, 'high', false);
      /* The price does not agree. Where the line's own amount gives the same figure bar one
         digit, that digit was misread: offer the figure the money vouches for, and ask. */
      for (const c of cand) for (const a of money) {
        const w = round2(a / r);
        if (oneDigitOut(c, w)) return line(w, r, 'low', true);
      }
      return line(cand[0], r, 'low', rate != null && money.some((a) => a > r && a !== cand[0]));
    }
    /* No price a litre anywhere, so nothing vouches for the figure: 612 read as 692 looks as
       good as the truth. It is offered, and asked. */
    return line(cand[0], null, 'low', false);
  }

  /* 2. Columns: "30 GAS OIL PER LTR  1.00  30.00", or "FUEL £1.00 LITRE £64.00" with the
     quantity in a box the photograph lost. */
  if (!PRICED_BY_L.test(l) || !(FUEL_WORDS.test(l) || money.length >= 2)) return null;
  if (PER_TIME.test(l)) return line(null, rate, 'low', false);
  const lo = gb ? 0.2 : 5, hi = gb ? 3 : 60;
  const nums = (l.match(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:[.,]\d+)?/g) || []).map((x) => readAmount(x)          ).filter((v) => v > 0);
  /* Merchants print the price to four places (0.8994), so it is not always a money figure. */
  const rates = rate != null ? [rate] : nums.filter((v) => v >= lo && v <= hi);
  for (const r of rates) for (const a of [...money].reverse()) {
    if (a <= r && nums.length > 2 && !nums.some((q) => pays(q, r, a) && q !== r)) continue;
    /* Three figures that multiply out. At a price of 1.00 the amount "is" the litres, so a
       figure only counts as the quantity when it stands apart from the amount. */
    const i = nums.lastIndexOf(a), rest = nums.filter((v, k) => k < i && v !== r);   // the amount is printed last
    const q = rest.find((x) => pays(x, r, a));
    /* At 1.00 a litre every amount "pays" for itself, so two rows run together (30 litres, then a
       5.00 collection charge) both look right. With more than one to choose from, it is asked. */
    const even = r === 1 ? new Set(money.filter((v) => v !== 1 && nums.filter((x) => x === v).length > 1)).size : 1;
    if (q != null && !(r === 1 && a <= 1)) return even > 1 ? line(null, r, 'low', true) : line(q, r, 'high', true);
  }
  if (rate != null && rate >= lo && rate <= hi) {
    const a = money.filter((v) => v !== rate).pop();
    if (a != null && a > 0) return line(round2(a / rate), rate, 'low', true);     // worked out, so asked
  }
  return FUEL_WORDS.test(l) ? line(null, rate, 'low', false) : null;
}

/** The fuel on a slip: red diesel first, since that is what goes in a machine. */
function fuelOn(rows          , country                )                  {
  const gb = country === 'GB';
  const all = rows.join(' \n ');
  if (!FUEL_WORDS.test(all)) return null;
  const fuelRows = rows.filter((l) => !NOT_FUEL.test(l) || (FUEL_WORDS.test(l) && !/ad ?blue|engine oil|spray/i.test(l)));
  const pageRate = rateOn(fuelRows.join(' \n '));
  /* The price itself, in pence, is not an amount: 100.14 litres at 130.74p comes to 130.92. */
  const isPrice = (v        ) => pageRate != null && Math.abs(v - pageRate * 100) < 0.01;
  const page           = [];
  for (const l of rows) page.push(...moneyOn(l).filter((v) => !isPrice(v)));
  const lines             = [];
  for (const l of fuelRows) {
    const f = fuelLine(l, gb, page, pageRate);
    if (f) lines.push(f);
    /* "ULS Road Derv 173.50155 T1C.11 ppl": a fuel line whose litres could not be made out. */
    else if (/ppl\b/i.test(l) && FUEL_WORDS.test(l)) lines.push({ litres: null, rate: null, kind: fuelKindOf(l, gb), sure: 'low', own: true, from: l });
  }
  if (!lines.length) return null;
  /* Lines that carry their own money are separate deliveries and add up. The rest of a till
     slip repeats one fill two or three ways ("64.37L @ R22.89", "LITRES 64.37"): first wins. */
  const groups = new Map                             ();
  for (const f of lines) {
    const g = groups.get(f.kind) || [];
    const again = g.length > 0 && !(f.own && g.every((x) => x.own));
    if (again) {
      if (f.sure === 'high' && g[0].sure !== 'high') groups.set(f.kind, [f]);
      continue;
    }
    if (gb || !g.length) groups.set(f.kind, [...g, f]);
  }
  /* A line that names no fuel ("Litres: 1000") belongs to the one fuel the page does name. */
  const kinds = new Set          ();
  for (const l of fuelRows) { const k = fuelKindOf(l, gb); if (k) kinds.add(k); }
  const bare = groups.get(null);
  if (bare && kinds.size) {
    if (groups.size > 1) groups.delete(null);
    else if (kinds.size === 1) { groups.delete(null); groups.set([...kinds][0], bare); }
  }
  const sum = (g            ) => (g.some((x) => x.litres == null) ? null : round2(g.reduce((t, x) => t + (x.litres || 0), 0)));
  const list = [...groups.entries()].map(([kind, g]) => ({ kind, g, litres: sum(g) }));
  list.sort((a, b) => Number(b.kind === 'red') - Number(a.kind === 'red') || (b.litres ?? -1) - (a.litres ?? -1));
  const top = list[0];
  return { litres: top.litres, rate: top.g.length === 1 ? top.g[0].rate : null, kind: top.kind,
    sure: top.litres != null && top.g.every((x) => x.sure === 'high') ? 'high' : 'low',
    from: top.g.map((x) => x.from).join('\n'), others: list.slice(1).map(({ kind, litres }) => ({ kind, litres })) };
}

const num = (v         )                => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Lines in reading order, with anything printed across the same row joined into one.
 *  Falls back to the order the recogniser gave when it reports no boxes at all — some
 *  do not, and a slip read in the wrong order still beats no slip. */
function orderedLines(blocks                                )           {

  const flat         = [];
  for (const b of blocks || []) {
    const lines = (b?.lines && b.lines.length) ? b.lines : [{ text: b?.text ?? '', frame: b?.frame ?? null }];
    for (const l of lines) {
      const text = String(l?.text ?? '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const f = l?.frame ?? null;
      /* The slope of the line's own top edge, where the recogniser gave its corners and the
         line is long enough for two corners to mean something. */
      let tilt                = null;
      const c = (l            )?.cornerPoints;
      if (c && c.length >= 2) {
        const x0 = num(c[0]?.x), y0 = num(c[0]?.y), x1 = num(c[1]?.x), y1 = num(c[1]?.y);
        const h = num(f?.height) ?? 0;
        if (x0 != null && y0 != null && x1 != null && y1 != null && x1 - x0 > Math.max(8, h * 2)) tilt = (y1 - y0) / (x1 - x0);
      }
      flat.push({ text, top: num(f?.top), left: num(f?.left), h: num(f?.height), w: num(f?.width), tilt });
    }
  }
  if (!flat.length) return [];
  /* No geometry: keep what we were given. */
  if (flat.every((x) => x.top == null)) return flat.map((x) => x.text);

  const heights = flat.map((x) => x.h).filter((h)              => h != null && h > 0).sort((a, b) => a - b);
  const typical = heights.length ? heights[Math.floor(heights.length / 2)] : 12;
  const cy = (x      ) => (x.top ?? 0) + ((x.h ?? typical) / 2);
  const cx = (x      ) => (x.left ?? 0) + ((x.w ?? 0) / 2);

  /* The page is never level. A phone held over a slip on a bakkie seat tilts it a few
     degrees, and across a 600-pixel line that lifts the amount on the right half a line
     above its label on the left — enough to drop it into the row above, so "TOTAAL" and
     "R628,80" never meet. Measured on 195 photographed slips read by an on-device
     recogniser, this took phone shots from reading 2 in 39 to 36 in 39.

     The TEXT decides the tilt: try angles, and keep the one under which clearly more
     labels line up with amounts than leaving the page level does. "Clearly" matters — a
     guess that "corrects" a flat scan breaks the slips that were already right. Each
     line's own corners, where the recogniser gives them, only break a tie: on a real
     photograph the page is not one angle top to bottom, and short lines' corners are
     noisy, so measured on the same 195 slips they did worse than the text (51% against
     92% on phone photos) as the deciding vote. */
  const tolerance = (x      ) => Math.max(4, (x.h ?? typical) * 0.5);
  let slope = 0;
  if (flat.some((x) => x.w != null) && flat.length > 2) {
    /* Each fragment pairs once, with the nearest side-by-side fragment on its row. */
    const pairsAt = (k        ) => {
      const ys = flat.map((x) => ({ x, y: cy(x) - cx(x) * k })).sort((a, b) => a.y - b.y);
      let n = 0;
      for (let i = 1; i < ys.length; i++) {
        const a = ys[i - 1], b = ys[i];
        if (b.y - a.y > tolerance(b.x) * 0.6) continue;
        const aL = a.x.left ?? 0, aR = aL + (a.x.w ?? 0), bL = b.x.left ?? 0, bR = bL + (b.x.w ?? 0);
        if (aR <= bL || bR <= aL) { n++; i++; }
      }
      return n;
    };
    const flat0 = pairsAt(0);
    let best = flat0, bestK = 0;
    for (let deg = -8; deg <= 8; deg += 0.25) {
      if (deg === 0) continue;
      const k = Math.tan((deg * Math.PI) / 180);
      const n = pairsAt(k);
      if (n > best) { best = n; bestK = k; }
    }
    if (best >= flat0 + 2 && best >= flat0 * 1.25) slope = bestK;
    else {
      const tilts = flat.map((x) => x.tilt).filter((t)              => t != null && Math.abs(t) < 0.15).sort((a, b) => a - b);
      if (tilts.length >= 3) {
        const measured = tilts[Math.floor(tilts.length / 2)];
        if (pairsAt(measured) > flat0) slope = measured;
      }
    }
  }
  const level = (x      ) => cy(x) - cx(x) * slope;

  const sorted = [...flat].sort((a, b) => (level(a) - level(b)) || ((a.left ?? 0) - (b.left ?? 0)));

  const rows           = [];
  for (const item of sorted) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(level(item) - level(row[0])) <= tolerance(item)) row.push(item);
    else rows.push([item]);
  }
  return rows.map((row) => row
    .sort((a, b) => (a.left ?? 0) - (b.left ?? 0))
    /* Two spaces, not one: the parser's money rules look for a gap between a label and
       its figure, and "TOTAAL" glued to "R13 351,50" is a different string. */
    .map((x) => x.text).join('  ')
    .replace(/\s+/g, ' ').trim());
}
return { orderedLines: orderedLines, fuelOn: fuelOn };
}());
var B = (function () {
/* What a bill says was USED: electricity in kWh, fertiliser in kg of nitrogen (29 Dec 2026).
 *
 * receipt.ts reads the money. This reads the quantity, for the farm's footprint, from the same
 * lines of text. The same rule holds: a figure the money beside it vouches for is 'high';
 * anything worked out, estimated or half read is 'low' and is put to the farmer; nothing is
 * filled in from an average.
 *
 * Pure, no imports, so scripts/check-logic.mjs can run it under Node.
 */

const num = (s        )         => Number(String(s).replace(/,(?=\d{3})/g, '').replace(/ (?=\d{3})/g, ''));
const round2 = (v        ) => Math.round(v * 100) / 100;
const pays = (q        , r        , a        ) => Math.abs(q * r - a) <= Math.max(0.02, a * 0.002);
const MONEY = /(?:^|[^\d.,])((?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})(?!\d)/g;
function moneyOn(l        )           {
  const out           = [];
  MONEY.lastIndex = 0;
  for (let m = MONEY.exec(l); m; m = MONEY.exec(l)) out.push(num(m[1]));
  return out;
}

/* ---- electricity ---- */
/* A minus sign is kept: a credit for an earlier bill comes off the units, it is not added. */
const KWH = /(?:^|[^\d.,])((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(-?)\s*kwh\b(\s*cr\b)?/gi;
/* The same units charged again by the network or as a tax, or a year's forecast: not use. */
const NOT_USE = /distribution|transmission|\bduos\b|\btnuos\b|\bbsuos\b|availability|capacity|climate change|\bccl\b|levy|renewables? obligation|feed.?in|\bfit\b|annual|per year|a year|last year|same period|average|export|\bnbp\b|pass.?through|\binvoiced @|\*?\b(?:red|amber|green) charge|\bcfd\b|balancing|settlement|\bEACV\b|maximum demand/i;
/* What the energy itself is called. Where a page has such lines, only they count: suppliers print
   the same units again under each network charge and tax, sometimes with no name on the line. */
const ENERGY = /electricity (?:consumption|used|charges?)|energy (?:charges?|used)|unit (?:rate|charge)|units? used|\bday\b|\bnight\b|evening|weekend|\bpeak\b|all ?times|any ?time|single rate|standard rate/i;
const GAS_HEAD = /^\W*(gas\b|(your )?gas (supply|charges|meter|usage)|total gas)|\bmprn\b|gas meter/i;
const ELEC_HEAD = /^\W*(electricity\b|(your )?electricity (supply|charges|meter|usage))|\bmpan\b|electricity supply number/i;
const P_RATE = /(\d+(?:\.\d+)?)\s*p(?:ence)?\s*(?:\/|per)?\s*(?:kwh)?(?![a-z])/i;

function powerOn(lines          )                   {
  const rows = (lines || []).map((l) => String(l || '').trim()).filter(Boolean);
  const all = rows.join(' \n ');
  if (!/electric/i.test(all) || !/kwh|unit charge/i.test(all)) return null;
  let gas = false, network = false, short = false;
  let got                                                      = [];
  for (const l of rows) {
    if (GAS_HEAD.test(l) && !/\d\s*%/.test(l)) gas = true;   // "Gas 52.6%" is the supplier's fuel mix
    if (ELEC_HEAD.test(l) && !/^\W*total/i.test(l)) { gas = false; }
    if (/^\W*(distribution|transmission|network) charges/i.test(l)) network = true;
    if (/^\W*(supply charges|electricity (consumption|charges|used))/i.test(l)) network = false;
    if (gas || network || NOT_USE.test(l.replace(/estimated annual usage.*$/i, '')) || /^\W*total|\btotal (units|kwh|consumption)/i.test(l)) continue;
    const text = l.replace(/estimated annual usage.*$/i, '');
    const pr = P_RATE.exec(text);
    const money = moneyOn(pr ? text.replace(pr[0], ' ') : text);
    /* Some suppliers price in pounds to five or six places: 258569.1 kWh  0.181830. */
    const lb = pr ? null : /(?:^|[^\d.])(0\.\d{4,6})(?!\d)/.exec(text);
    const rate = pr ? Number(pr[1]) / 100 : lb ? Number(lb[1]) : null;
    const seen           = [];
    KWH.lastIndex = 0;
    for (let m = KWH.exec(text); m; m = KWH.exec(text)) { const v = num(m[1]);
      const at = m.index + m[0].indexOf(m[1]);
      const credit = /(?:^|[\s(])[-\u2212\u2013]\s?$/.test(text.slice(0, at)) || m[2] === '-' || !!m[3];
      if (v > 0) seen.push(credit ? -v : v); }
    if (seen.length) {
      const paid = rate != null && seen.find((q) => money.some((a) => a !== Math.abs(q) && pays(Math.abs(q), rate, a)));
      got.push({ kwh: paid || seen[0], sure: paid ? 'high' : 'low', from: l });
      continue;
    }
    /* "Energy Charge at kWh £100.00": a charge whose units were lost. The sum is short. */
    if (/\bkwh\b/i.test(text) && !/per\s*kwh|\/\s*kwh/i.test(text) && money.length) short = true;
    /* A rate in pence beside an amount with the units in another column, or lost in the photo:
       "437.00  13.730p  £60.00". Standing charges are priced by the day and never come here. */
    if (rate != null && rate >= 0.03 && rate <= 1 && !/\d\s*days?\b|(?:per|a)\s+day\b|\/\s*day|standing/i.test(text)) {
      const a = money[money.length - 1];
      if (a == null) continue;
      const q = money.find((x) => x !== a && pays(x, rate, a));
      if (q != null) got.push({ kwh: q, sure: 'high', from: l });
      else got.push({ kwh: Math.round(a / rate), sure: 'low', from: l });
    }
  }
  if (got.some((x) => ENERGY.test(x.from))) got = got.filter((x) => ENERGY.test(x.from));
  if (!got.length || got.reduce((t, x) => t + x.kwh, 0) <= 0) return null;   // a credit note has no use to record
  /* The bill's own summary says the same: "Electricity consumption 6,533.0 £602.56". */
  const sum = round2(got.reduce((t, x) => t + x.kwh, 0)), used = got.map((x) => x.from);
  const summed = rows.some((l) => !used.includes(l) && /^\W*(electricity consumption|total (energy|electricity|units|kwh|consumption))/i.test(l) && !NOT_USE.test(l) &&
    (l.match(/(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/g) || []).some((x) => Math.abs(num(x) - sum) < 0.06));
  const estimated = /\bestimated (read|reading)|\bestimate(d)? =|\d\s?e\b/i.test(all);
  return { short, kwh: sum, estimated,
    sure: !short && (got.every((x) => x.sure === 'high') || summed) ? 'high' : 'low', lines: got.map((x) => x.from) };
}

/* ---- fertiliser ----
 * Strengths are the makers' own (Yara UK's England, Scotland and N. Ireland pages; CF's Nitram
 * sheet, 17 Mar 2022; both read 29 Dec 2026). A strength printed on the bill always wins.
 * Left out on purpose: names whose strength differs by nation (Multi-Crop, Maincrop S, 52 S) and
 * liquids, which are sold by the litre with nitrogen as kg in 100 litres, not by weight. */
const PRODUCTS                                                  = [
  [/\bnitram\b/i, 'Nitram', 34.5, 0, 0],
  [/\bextran\b(?!\s*s\b)/i, 'YaraBela Extran', 33.5, 0, 0],
  [/\baxan\b/i, 'YaraBela Axan', 27, 0, 0],
  [/\bsulphan\b/i, 'YaraBela Sulphan', 24, 0, 0],
  [/\bsulfan\b/i, 'YaraBela Sulfan', 26, 0, 0],
  [/\bamidas\b/i, 'YaraVera Amidas', 40, 0, 0],
  [/\bamiplus\b/i, 'YaraVera AmiPlus', 46, 0, 0],
  [/\btropicote\b/i, 'YaraLiva Tropicote', 15.5, 0, 0],
  [/\bnitrabor\b/i, 'YaraLiva Nitrabor', 15.4, 0, 0],
  [/\bextragrass\b/i, 'YaraMila ExtraGrass', 27, 5, 5],
  [/\bstock ?booster\b/i, 'YaraMila Stock Booster S', 25, 5, 5],
  [/\bsulphur ?cut\b/i, 'YaraMila Sulphur Cut', 22, 4, 14],
  [/\bactyva\b/i, 'YaraMila Actyva S', 16, 15, 15],
  [/\bgranular urea\b|\burea\b(?! ammonium)/i, 'Urea', 46, 0, 0],
];
const LIQUID = /\bnuram\b|\bnufol\b|\bliquid\b|\buan\b|\blitres?\b|\bltrs?\b/i;
/* 27-4-4, 20:10:10, 0-24-24. A zero in front of a figure (31-08-11) is a date, never a grade. */
const GRADE = /(?:^|[^\d\-:/.])((?:0|[1-9]\d?)(?:\.\d)?)\s*[-:]\s*((?:0|[1-9]\d?)(?:\.\d)?)\s*[-:]\s*((?:0|[1-9]\d?)(?:\.\d)?)(?![\d\-:/])/;
const N_PCT = /(\d{1,2}(?:\.\d+)?)\s*%\s*(?:n\b|nitrogen)|\b(?:nitram|urea|\ban\b|\bcan\b)[^\d%]{0,12}(\d{1,2}(?:\.\d+)?)\s*%/i;
const FERT_CTX = /fertili[sz]er|\bnpk\b|\bn\b|nitrogen|\bkgs?\b|\d\s*kgs?\b|\btonnes?\b|\bbags?\b|\d\s*t\b|yara|nitram|urea/i;

/** The weight on a line in kg: "7 x 50kg", "5 50KG", "24 x 600 kg bags", "1.44 t", "10 tonnes". */
function weightOn(l        )                {
  const s = l.replace(/@?\s*\d+(?:\.\d+)?\s*kgs?\s*(?:\/|per)\s*(?:ha|hectare|acre)/gi, ' ');
  let m = /(?:^|[^\d.])(\d{1,4})\s*(?:x|×|bags?(?:\s+of)?|no\.?)?\s*(\d{2,4})\s*kgs?\b/i.exec(s);
  if (m) return Number(m[1]) * Number(m[2]);
  m = /(\d{2,4})\s*kgs?\s*(?:bags?)?\s*(?:x|×)\s*(\d{1,4})\b/i.exec(s);
  if (m) return Number(m[1]) * Number(m[2]);
  m = /(?:^|[^\d.])(\d{1,3}(?:\.\d+)?)\s*(?:t|tonnes?|te|mt)\b/i.exec(s);
  if (m) return Math.round(Number(m[1]) * 1000);
  m = /(?:^|[^\d.])((?:\d{1,3}(?:,\d{3})+|\d{2,5}))\s*kgs?\b/i.exec(s);
  return m ? num(m[1]) : null;
}

function fertOn(lines          )             {
  const rows = (lines || []).map((l) => String(l || '').trim()).filter(Boolean);
  const out             = [];
  rows.forEach((l) => {
    if (/herbicide|fungicide|analysis\b.*\bvat|sample/i.test(l)) return;
    const g = FERT_CTX.test(l) ? GRADE.exec(l) : null;
    const grade = g && Number(g[1]) + Number(g[2]) + Number(g[3]) <= 75 ? [Number(g[1]), Number(g[2]), Number(g[3])] : null;
    const known = PRODUCTS.find(([re]) => re.test(l));
    const pc = N_PCT.exec(l);
    const printed = pc ? Number(pc[1] || pc[2]) : null;
    if (!grade && !known && printed == null) return;
    const liquid = LIQUID.test(l);
    const n = liquid ? null : grade ? grade[0] : printed != null && printed > 0 && printed <= 82 ? printed : known ? known[2] : null;
    let kg = liquid ? null : weightOn(l), sure          = kg != null ? 'high' : 'low';
    if (kg == null && !liquid) {
      /* Price a tonne and the amount, with the tonnes in another box: £325.00 and £468.00 are
         1.44 t. Offered, and asked. */
      const m = moneyOn(l), a = m[m.length - 1], r = m[m.length - 2];
      if (m.length >= 2 && r >= 100 && r <= 1200 && a > 0) kg = Math.round((a / r) * 1000);
    }
    const name = known ? known[1] : grade ? grade.join('-') : 'Fertiliser';
    out.push({ product: name, n, p: grade ? grade[1] : known ? known[3] : null, k: grade ? grade[2] : known ? known[4] : null,
      kg, nKg: n != null && kg != null ? round2((kg * n) / 100) : null, sure, from: l });
  });
  return out;
}

return { powerOn: powerOn, fertOn: fertOn };
}());
W.SusRead = { orderedLines: A.orderedLines, fuelOn: function (l) { return A.fuelOn(l, 'GB'); }, powerOn: B.powerOn, fertOn: B.fertOn };
}(typeof window !== 'undefined' ? window : globalThis));
