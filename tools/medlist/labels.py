"""
Read the withdrawal section of a UK veterinary label (SPC) into rules.

Owner decision 19 Dec 2026 (B3-7): a label goes live by itself only when
  1. reader A (PyMuPDF text + a strict grammar of plain statements) reads every
     word of the section, with nothing left over,
  2. reader B (pypdf text + a different method: each figure tied to the nearest
     produce and species word) finds exactly the same figures, and
  3. the label words reader A quotes are found word for word in reader B's text,
  4. and the figures pass the sense checks.
Anything else (conditions by route, dose, course, calving, a ban before calving,
calves only, words left over) waits for a person on the checker page.

Rule shape (one figure):
  {sp: cattle|sheep|goats, pr: meat|milk, k: num|zero|notauth, v: number, u: d|h,
   w: label words, c: {conditions} (person-checked rules only)}
"""

import re

SECTION_HEAD = re.compile(r'(?im)^[ \t]*(3[ \t]*\.[ \t]*12|4[ \t]*\.[ \t]*11)\.?[ \t]*(\n[ \t]*)?Withdrawal[ \t]+periods?(\(s\))?[ \t]*:?[ \t]*$')
SECTION_HEAD_LOOSE = re.compile(r'(?im)^[ \t]*(3[ \t]*\.[ \t]*12|4[ \t]*\.[ \t]*11)\.?[ \t]*(\n[ \t]*)?Withdrawal[ \t]+periods?(\(s\))?')
NEXT_HEAD = re.compile(r'(?m)^[ \t]*(\d{1,2}[ \t]*\.[ \t]*(\d{1,2}\.?)?[ \t]*$|\d{1,2}\.\d{1,2}\.?[ \t]+[A-Z]|\d{1,2}\.[ \t]+[A-Z]{4,}|[A-Z][A-Z ,]{10,}$)')
FOOTER = re.compile(r'(?i)^\s*(revised\s*:|amended pages\s*:|an\s*:|page \d+ of \d+|ma split from|date of revision|issued\s*:|[0-9]{4,5}/[0-9]{4,5}\s*$)')
REV = re.compile(r'(?i)(Revised|Amended pages|Date of revision of the text)\s*:?\s*([A-Z][a-z]+)\s+(\d{4})')
ANRE = re.compile(r'AN\s*:\s*([0-9]{4,5}\s*/\s*[0-9]{4,5})')

MONTHS = {m: i + 1 for i, m in enumerate(['january', 'february', 'march', 'april', 'may', 'june', 'july',
                                          'august', 'september', 'october', 'november', 'december'])}


def text_fitz(path):
    import fitz
    with fitz.open(path) as d:
        return '\n'.join(p.get_text() for p in d)


def text_pypdf(path):
    import pypdf
    r = pypdf.PdfReader(path)
    return '\n'.join((p.extract_text() or '') for p in r.pages)


def norm_ws(s):
    s = s.replace(' ', ' ').replace('–', '-').replace('—', '-').replace('’', "'").replace('ﬁ', 'fi')
    return re.sub(r'\s+', ' ', s).strip()


def revision(full):
    """Latest month in the footers ('Revised: September 2026'). Returns ('2026-09', 'September 2026') or ('','')."""
    best = None
    for m in REV.finditer(full):
        mo = MONTHS.get(m.group(2).lower())
        if not mo:
            continue
        k = '%s-%02d' % (m.group(3), mo)
        if best is None or k > best[0]:
            best = (k, '%s %s' % (m.group(2).capitalize(), m.group(3)))
    return best or ('', '')


def an_no(full):
    m = ANRE.search(full)
    return re.sub(r'\s+', '', m.group(1)) if m else ''


def section(full, loose=False):
    """The withdrawal section's body (footers removed) or None."""
    m = SECTION_HEAD.search(full) or (SECTION_HEAD_LOOSE.search(full) if loose else None)
    if not m:
        return None, ''
    num = re.sub(r'\s', '', m.group(1))
    rest = full[m.end():]
    lines, out = rest.split('\n'), []
    for i, ln in enumerate(lines):
        if FOOTER.match(ln):
            continue
        if out and NEXT_HEAD.match(ln) and not re.match(r'^\s*\d+\s*(days?|hours?)', ln, re.I):
            break
        out.append(ln)
        if len(out) > 60:
            break
    return num, norm_ws('\n'.join(out))


# ---------- reader A: a strict grammar of plain statements ----------

SP_WORD = {'cattle': 'cattle', 'sheep': 'sheep', 'goats': 'goats', 'goat': 'goats'}
SP_PERSON = {'cows', 'cow', 'sows', 'mares', 'calves', 'calf', 'lambs', 'lamb', 'ewes', 'kids', 'dairy cows', 'lactating cows', 'heifers', 'bulls', 'beef cattle', 'adult cattle', 'young cattle'}
SP_OTHER = {'pigs', 'pig', 'horses', 'horse', 'chickens', 'chicken', 'turkeys', 'turkey', 'rabbits', 'rabbit', 'ducks',
            'poultry', 'fish', 'salmon', 'trout', 'bees', 'deer', 'camelids', 'donkeys', 'game birds', 'pheasants', 'partridges'}
NUM_WORDS = {'zero': 0, 'nil': 0, 'one': 1, 'two': 2, 'three': 3, 'four': 4, 'five': 5, 'six': 6, 'seven': 7}

SPEC = r'(?P<sp>[A-Z][a-z]+(?:(?:,\s*|\s+and\s+|\s+)[a-z]+){0,6})\s*(?P<spx>\((?:[^()]{0,40})\))?\s*:'
PRODHEAD = r'(?P<ph>Meat and offal|Meat & offal|Meat|Milk)\s*:?\s*(?=(?:[A-Z][a-z]+(?:(?:,\s*|\s+and\s+)[a-z]+){0,6})\s*:)'
SPFIG = r'(?P<sf>[A-Z][a-z]+(?:(?:,\s*|\s+and\s+)[a-z]+){0,6})\s*:\s*(?P<sv>\d+|[Zz]ero|[Nn]il)\s*(?P<su>days?|hours?)\b\.?'
MEAT = r'(?P<pw>Meat and offal|Meat & offal|Meat and Offal|Meat|Edible tissues|Meat, offal)\s*:?\s*(?P<mv>\d+|[Zz]ero|[Nn]il)\s*(?P<mu>[Dd]ays?|[Hh]ours?)\b(?:\s*\(\s*\d+(?:\.\d+)?\s*(?:days?|hours?)\s*\))?\.?'
MILK = r'(?P<kw>Milk)\s*:?\s*(?P<kv>\d+(?:\.5)?|[Zz]ero|[Nn]il)\s*(?P<ku>[Dd]ays?|[Hh]ours?)\b(?:\s*\(\s*\d+(?:\.\d+)?\s*(?:days?|hours?)\s*\))?\.?'
ZERO_ALL = r'(?P<z>(?:Meat(?:,| and) offal and milk|Meat and milk|Meat, milk)?\s*:?\s*[Zz]ero (?:days|hours)\.?)'
NOMILK = (r'(?P<nm>(?:Milk\s*:\s*)?(?:This product )?(?:is )?(?:Not (?:authori[sz]ed|permitted)(?: for use)?|Do not use|Not for use|must not be used|Not to be used)\s+in\s+'
          r'(?P<nmsp>(?:[a-z]+\s+){0,4}?(?:animals|cattle|cows|sheep|ewes|goats|ruminants))\s+'
          r'(?:which are\s+|that are\s+)?(?:producing|that produce|which produce|lactating and producing)\s+milk\s+'
          r'for\s+human\s+consumption(?:\s+or\s+(?:industrial|processing)\s+purposes)?\.?)')
SLAUGHTER = r'(?P<sl>(?P<slsp>Cattle|Sheep|Goats)(?: and (?P<slsp2>cattle|sheep|goats))? may be slaughtered for human consumption only after (?P<slv>\d+) days from the last treatment\.?)'
SPPROD = r'(?P<pp>(?P<ppsp>[A-Z][a-z]+)\s*\((?P<ppw>meat and offal|meat & offal|meat|milk)\)\s*:\s*(?P<ppv>\d+|[Zz]ero|[Nn]il)\s*(?P<ppu>[Dd]ays?|[Hh]ours?)\b\.?)'
STATEMENT = re.compile('|'.join([SLAUGHTER, SPPROD, MEAT, MILK, NOMILK, ZERO_ALL]))
SPEC_RE = re.compile(SPEC)
CONDITION_WORDS = re.compile(r'(?i)\b(within|before|prior|after|parturition|calving|lambing|kidding|pregnan|dry period|dry cows?|'
                             r'heifers?|calves|lambs?|ewes?|dose|mg/kg|injection site|route|intravenous|subcutaneous|intramuscular|'
                             r'i\.v\.|s\.c\.|i\.m\.|course|treatment days|repeat|if |when |unless|except|based (solely )?on|ear|'
                             r'never|must not be slaughtered|horses?|pigs?|infusion|first lactation)\b')


def _num(s):
    s = s.lower()
    if s in NUM_WORDS:
        return NUM_WORDS[s]
    return float(s) if '.' in s else int(s)


def _unit(u):
    return 'h' if u.lower().startswith('hour') else 'd'


def _sp_list(w):
    """'Cattle, sheep and goats' -> (['cattle','sheep','goats'], others, person_words)."""
    parts = [p.strip().lower() for p in re.split(r',\s*|\s+and\s+', w) if p.strip()]
    rum, oth, per = [], [], []
    for p in parts:
        if p in SP_WORD:
            rum.append(SP_WORD[p])
        elif p in SP_OTHER or p.split(' ')[0] in SP_OTHER:
            oth.append(p)
        elif p in SP_PERSON:
            per.append(p)
        else:
            return None
    return rum, oth, per


def reader_a(body, species):
    """Returns (rules, leftover_text, reason). rules=None when not plain."""
    if not body:
        return None, '', 'no section'
    s = re.sub(r'^(Withdrawal periods?(\(s\))?\s*:?\s*)', '', body, flags=re.I)
    pos, cur_sp, cur_pr, rules, left = 0, None, None, [], []
    for m in re.finditer(PRODHEAD + '|' + STATEMENT.pattern + '|' + SPFIG + '|' + SPEC, s):
        if m.start() > pos:
            left.append(s[pos:m.start()])
        pos = m.end()
        gd = m.groupdict()
        if gd.get('ph'):
            cur_pr = 'milk' if gd['ph'].lower() == 'milk' else 'meat'
            cur_sp = None
            continue
        if gd.get('sf') or gd.get('sp'):
            w = gd.get('sf') or gd.get('sp')
            sl = _sp_list(w)
            if sl is None:
                if w.lower() in ('meat', 'milk', 'meat and offal', 'edible tissues'):
                    return None, s, 'produce line not plain'
                left.append(m.group(0))
                continue
            rum, oth, per = sl
            if per or (gd.get('spx') and re.search(r'(?i)calves|calf|lambs?|ewes?|cows?|heifers?|kids', gd['spx'])):
                return None, s, 'species group "%s" (not plain)' % w
            if gd.get('spx') and not re.fullmatch(r'\((cattle|sheep|goats?)\)', gd['spx'].lower()):
                return None, s, 'bracket after the species "%s"' % gd['spx']
            if gd.get('sf'):
                if not cur_pr:
                    return None, s, 'a figure with no meat or milk word'
                v = _num(gd['sv'])
                for sp in rum:
                    rules.append({'sp': sp, 'pr': cur_pr, 'k': 'zero' if v == 0 else 'num', 'v': v, 'u': _unit(gd['su']),
                                  'w': norm_ws(('Meat and offal' if cur_pr == 'meat' else 'Milk') + ': ' + m.group(0)).rstrip('.')})
                continue
            cur_sp = rum if rum else ['other']
            cur_pr = None
            continue
        if cur_pr and not cur_sp:
            # a produce heading followed by a plain statement: not the produce first shape
            cur_pr = None
        sps = cur_sp if cur_sp else (species or [])
        if cur_sp == ['other']:
            continue
        words = norm_ws(m.group(0)).rstrip('.')
        if gd.get('pw'):
            v = _num(gd['mv'])
            for sp in sps:
                rules.append({'sp': sp, 'pr': 'meat', 'k': 'zero' if v == 0 else 'num', 'v': v, 'u': _unit(gd['mu']), 'w': words})
        elif gd.get('kw'):
            v = _num(gd['kv'])
            for sp in sps:
                rules.append({'sp': sp, 'pr': 'milk', 'k': 'zero' if v == 0 else 'num', 'v': v, 'u': _unit(gd['ku']), 'w': words})
        elif gd.get('sl'):
            for w2 in (gd['slsp'], gd.get('slsp2')):
                if w2:
                    rules.append({'sp': SP_WORD[w2.lower()], 'pr': 'meat', 'k': 'num', 'v': int(gd['slv']), 'u': 'd', 'w': words, '_sl': 1})
        elif gd.get('pp'):
            if gd['ppsp'].lower() not in SP_WORD:
                if gd['ppsp'].lower() in SP_OTHER:
                    continue
                return None, s, 'species "%s" not known' % gd['ppsp']
            v = _num(gd['ppv'])
            rules.append({'sp': SP_WORD[gd['ppsp'].lower()], 'pr': 'milk' if gd['ppw'].lower() == 'milk' else 'meat',
                          'k': 'zero' if v == 0 else 'num', 'v': v, 'u': _unit(gd['ppu']), 'w': words})
        elif gd.get('nm'):
            named = gd.get('nmsp') or ''
            if not re.search(r'(?i)animals|ruminants', named):
                ns = set()
                for w2, sp2 in (('cattle', 'cattle'), ('cows', 'cattle'), ('sheep', 'sheep'), ('ewes', 'sheep'), ('goats', 'goats')):
                    if re.search(r'(?i)\b' + w2 + r'\b', named):
                        ns.add(sp2)
                sps = sorted(ns)   # the species the sentence names win
            for sp in sps:
                rules.append({'sp': sp, 'pr': 'milk', 'k': 'notauth', 'v': None, 'u': None, 'w': words})
        elif gd.get('z'):
            for sp in sps:
                for pr in ('meat', 'milk'):
                    rules.append({'sp': sp, 'pr': pr, 'k': 'zero', 'v': 0, 'u': 'd', 'w': words})
    if pos < len(s):
        left.append(s[pos:])
    rest = norm_ws(' '.join(left))
    rest2 = re.sub(r'[\s.,;:()\-]+', ' ', rest).strip()
    rest2 = re.sub(r'(?i)\b(and|withdrawal periods?|\(s\)|s)\b', ' ', rest2).strip()
    if rest2:
        return None, rest, 'words left over'
    if CONDITION_WORDS.search(' '.join(r['w'] for r in rules if not r.get('_sl'))):
        return None, rest, 'condition words'
    for r in rules:
        r.pop('_sl', None)
    seen = {}
    for r in rules:
        key = (r['sp'], r['pr'])
        if key in seen:
            return None, rest, 'two figures for %s %s' % key
        seen[key] = r
    return rules, rest, ''


# ---------- reader B: figures tied to the nearest words, other PDF engine ----------

B_SPEC = re.compile(r'(?i)\b(cattle|cows?|sheep|goats?|calf|calves|lambs?|ewes?|kids|pigs?|sows?|piglets|horses?|mares?|chickens?|turkeys?|rabbits?|poultry|ducks?)\b')
B_PROD = re.compile(r'(?i)\b(meat|offal|edible tissues|milk|slaughtered)\b')
B_FIG = re.compile(r'(?i)\b(\d+|zero|nil)\s*(days?|hours?)\b')
B_NOMILK = re.compile(r'(?i)\b(not (authori[sz]ed|permitted)|do not use|not for use|must not be used|not to be used)\b[^.]{0,120}?\bmilk\b[^.]{0,40}?human consumption')


def reader_b(full_b, species):
    """A set of (sp, pr, k, v, u) from the pypdf text, by proximity. None if the section is not found."""
    t = norm_ws(full_b)
    m = re.search(r'(?i)(3\s*\.\s*12|4\s*\.\s*11)\.?\s*Withdrawal periods?(\(s\))?', t)
    if not m:
        return None, ''
    body = t[m.end():]
    e = re.search(r'(?i)\b(\d\.\s*(PHARMACOLOGICAL|IMMUNOLOGICAL|PHARMACEUTICAL|CLINICAL)|PHARMACOLOGICAL (PROPERTIES|INFORMATION)|'
                  r'IMMUNOLOGICAL (PROPERTIES|INFORMATION)|PHARMACEUTICAL PARTICULARS|ATC ?vet code)', body)
    body = body[:e.start()] if e else body[:1500]
    body = re.sub(r'(?i)(Revised|Amended pages)\s*:\s*[A-Z][a-z]+\s+\d{4}|AN\s*:\s*[0-9/ ]+|Page \d+ of \d+', ' ', body)
    body = re.sub(r'\(\s*\d+(\.\d+)?\s*(days?|hours?)\s*\)', ' ', body)   # "264 hours (11 days)": the bracket repeats it
    out = set()
    spans = []
    for mm in B_NOMILK.finditer(body):
        spans.append((mm.start(), mm.end()))
        inner = mm.group(0)[:mm.group(0).lower().find('milk')]
        named = [{'cows': 'cattle', 'ewes': 'sheep', 'goat': 'goats'}.get(x.lower(), x.lower()) for x in re.findall(r'(?i)\b(cattle|cows|sheep|ewes|goats?)\b', inner)]
        if named and not re.search(r'(?i)\banimals\b|ruminants', inner):
            sp = sorted(set(named))   # the species the sentence names win
        else:
            sp = _b_species(body, mm.start(), species)
        for s in sp:
            out.add((s, 'milk', 'notauth', None, None))
    for f in B_FIG.finditer(body):
        if any(a <= f.start() < b for a, b in spans):
            continue
        before = body[max(0, f.start() - 60):f.start()]
        prods = list(B_PROD.finditer(before))
        v = 0 if f.group(1).lower() in ('zero', 'nil') else int(f.group(1))
        u = 'h' if f.group(2).lower().startswith('hour') else 'd'
        sp = _b_species(body, f.start(), species)
        if not prods:
            if v == 0:   # "Zero days." on its own: meat and milk
                for s in sp:
                    out.add((s, 'meat', 'zero', 0, 'd'))
                    out.add((s, 'milk', 'zero', 0, 'd'))
                continue
            out.add(('?', '?', 'num', v, u))
            continue
        # "Meat and milk: zero days" takes both
        last = prods[-1]
        prs = {'milk' if last.group(1).lower() == 'milk' else 'meat'}
        # "Meat and milk: zero days" / "Meat, offal and milk": the words before it join with no figure between
        k = len(prods) - 2
        while k >= 0:
            gap = before[prods[k].end():prods[k + 1].start()]
            if B_FIG.search(gap) or len(gap) > 12:
                break
            prs.add('milk' if prods[k].group(1).lower() == 'milk' else 'meat')
            k -= 1
        for s in sp:
            for pr in prs:
                out.add((s, pr, 'zero' if v == 0 else 'num', v, u))
    return out, body


def _b_species(body, at, species):
    hits = list(B_SPEC.finditer(body[:at]))
    if not hits:
        return list(species or [])
    # a list before a colon ("Cattle, sheep and goats:", "Cattle and horses:") counts whole
    lst = list(re.finditer(r'(?i)((?:\b(?:cattle|sheep|goats?|horses?|pigs?|donkeys|dogs|cats)\b(?:\s*,\s*|\s+and\s+)?)+)\s*:', body[:at]))
    if lst and lst[-1].end() >= hits[-1].end():
        ws = [{'goat': 'goats'}.get(x.lower(), x.lower()) for x in re.findall(r'(?i)\b(cattle|sheep|goats?)\b', lst[-1].group(1))]
        return ws or ['other:list']
    w = hits[-1].group(1).lower()
    w = {'goat': 'goats'}.get(w, w)
    if w in ('cattle', 'sheep', 'goats'):
        return [w]
    return ['other:' + w]


def as_set(rules):
    return {(r['sp'], r['pr'], r['k'], r['v'], r['u']) for r in rules}


# ---------- sense checks ----------

def sense(rules, prod):
    """Reasons a plain reading still needs a person. Figures for a species the VMD does not list
    as a target are dropped (the VMD species list says who the product is for)."""
    why = []
    sps = set(prod.get('species') or [])
    rules[:] = [r for r in rules if r['sp'] in sps]
    got = {(r['sp'], r['pr']) for r in rules}
    for sp in sps:
        if (sp, 'meat') not in got:
            why.append('no meat figure for %s' % sp)
        if (sp, 'milk') not in got:
            why.append('no milk line for %s' % sp)
    for r in rules:
        if r['sp'] not in sps:
            why.append('figure for %s, not a target species' % r['sp'])
        if r['k'] == 'num':
            days = r['v'] / 24.0 if r['u'] == 'h' else r['v']
            if r['pr'] == 'meat' and not (0 < days <= 700):
                why.append('meat %s out of range' % r['v'])
            if r['pr'] == 'milk' and not (0 < days <= 60):
                why.append('milk %s out of range' % r['v'])
        if r['pr'] == 'meat' and r['k'] == 'zero' and prod.get('abx'):
            why.append('an antibiotic with zero meat days')
    return why


def read_label(pdf_path, prod, abx=False):
    """The full machine reading of one label. Returns a dict for the label store."""
    full_a = text_fitz(pdf_path)
    num, body = section(full_a)
    loose = False
    if not body:
        num, body = section(full_a, loose=True)
        loose = bool(body)
    rev_k, rev_w = revision(full_a)
    out = {'sec': num or '', 'rev': rev_k, 'revW': rev_w, 'an': an_no(full_a), 'text': body[:4000]}
    if not body:
        out.update(state='person', why=['withdrawal section not found'])
        return out
    p = dict(prod)
    p['abx'] = abx
    rules, rest, reason = reader_a(body, prod.get('species'))
    if rules is None:
        out.update(state='person', why=[reason or 'not plain'], left=rest[:400])
        return out
    try:
        full_b = text_pypdf(pdf_path)
    except Exception as e:
        out.update(state='person', why=['second reader failed: %s' % str(e)[:80]], draft=rules)
        return out
    bset, bbody = reader_b(full_b, prod.get('species'))
    aset = as_set(rules)
    why = []
    if loose:
        why.append('heading found only loosely')
    if bset is None:
        why.append('second reader did not find the section')
    else:
        bset = {x for x in bset if not str(x[0]).startswith('other:')}
        if bset != aset:
            why.append('the two readers differ: A %s, B %s' % (sorted(aset - bset, key=str), sorted(bset - aset, key=str)))
        nb = norm_ws(full_b).lower()
        for r in rules:
            if norm_ws(r['w']).lower() not in nb:
                why.append('words not found in the PDF: "%s"' % r['w'])
    why += sense(rules, p)
    out['draft'] = rules
    if why:
        out.update(state='person', why=why)
    else:
        out.update(state='auto', rules=rules)
    return out
