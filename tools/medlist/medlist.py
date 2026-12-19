#!/usr/bin/env python3
"""
Build the UK medicine list the app searches (medicine book B3, signed off 19 Dec 2026,
pack Vd2VwsCb, B3.1 to B3.7 and D1 to D5 all (a); B3-7 owner choice 19 Dec: simple
labels go live by themselves when two separate readers agree, labels with conditions
wait for a person; the list rebuilds itself).

    python3 tools/medlist/medlist.py            # nightly: only if the VMD file or a check changed
    python3 tools/medlist/medlist.py --sweep    # every 2 weeks: re-download and re-read every label

Writes (into --out, default data/):
  uk-med-gb.json    products usable in Great Britain (territory GB or UK), with checked rules
  uk-med-ni.json    products usable in Northern Ireland (territory NI or UK)
  uk-med-old.json   expired products (name, Vm number, expiry, label) for matching old records
  uk-med-queue.json labels waiting for a person, in priority order, with the section text
  uk-med-state.json ETag, file date, label hashes, what was published

Guard: if more than 5% of products change their figures in one run, nothing is written
and the run exits with code 3, so the scheduled job fails and GitHub emails the owner.

LICENCE: the VMD file is Open Government Licence v3.0. Every output carries the line
"Contains public sector information licensed under the Open Government Licence v3.0."
Only figures and the short withdrawal line are kept from labels, with the label's month
and a link (owner D3: the VMD is asked in writing whether the short line may be quoted).
"""

import argparse, datetime, hashlib, json, os, re, sys, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import vmd, labels  # noqa: E402

OGL = 'Contains public sector information licensed under the Open Government Licence v3.0.'
TRUTH = 'The label is the source of truth. Your vet’s figure wins if it is longer.'
GUARD = 0.05

GROUP_ORDER = [
    ('Antibiotics', re.compile(r'(?i)antimicrob|antibio')),
    ('Wormers', re.compile(r'(?i)anthelmint(?!.*fluk)|endectocide')),
    ('Flukicides', re.compile(r'(?i)fluk')),
    ('Vaccines', re.compile(r'(?i)vaccine|immunolog')),
    ('Dips and pour ons', re.compile(r'(?i)ectoparasit')),
    ('Others', re.compile(r'.')),
]


def kind_of(group):
    g = (group or '').lower()
    if 'vaccine' in g:
        return 'vaccine'
    if re.search(r'anthelmint|endectocide|fluk', g):
        return 'dose'
    if 'ectoparasit' in g:
        return 'dip'
    if re.search(r'mineral|vitamin|replacement', g):
        return 'mineral'
    return 'vet'


def group_of(p):
    for name, rx in GROUP_ORDER:
        if rx.search(p.get('group') or ''):
            return name
    return 'Others'


def load_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return default


def write_json(path, obj):
    tmp = path + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(obj, f, ensure_ascii=False, separators=(',', ':'))
        f.write('\n')
    os.replace(tmp, path)


class Ameg:
    def __init__(self, path):
        a = load_json(path, {})
        self.alias = {k.lower(): v for k, v in (a.get('aliases') or {}).items()}
        self.subs = a.get('substances') or {}
        self.source = a.get('source', {})

    def of(self, actives):
        """(is_antibiotic, category letter, keys)."""
        rank = {'A': 4, 'B': 3, 'C': 2, 'D': 1}
        best, keys = '', []
        for raw in actives or []:
            r = re.sub(r',\s*(non-)?micronised$', '', raw.strip(), flags=re.I).strip().lower()
            k = self.alias.get(r)
            if not k:
                continue
            keys.append(k)
            c = (self.subs.get(k) or {}).get('cat', '')
            if c and rank.get(c, 0) > rank.get(best, 0):
                best = c
        return bool(keys), best, keys


def fetch_checks(url, key):
    """Person checks from Supabase (med_checks, public read). Returns {spc_doc: newest check}."""
    if not url:
        return {}
    req = urllib.request.Request(url.rstrip('/') + '/rest/v1/med_checks?select=*&order=at.asc',
                                 headers={'apikey': key, 'Authorization': 'Bearer ' + key, 'User-Agent': vmd.UA})
    with urllib.request.urlopen(req, timeout=60) as r:
        rows = json.loads(r.read().decode())
    out = {}
    for row in rows:
        out[row['spc_doc']] = row   # the newest wins (ordered by time)
    return out


def fetch_requests(url, key):
    if not url:
        return {}
    req = urllib.request.Request(url.rstrip('/') + '/rest/v1/rpc/med_request_counts', data=b'{}', method='POST',
                                 headers={'apikey': key, 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json', 'User-Agent': vmd.UA})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return {x['vmd_no']: x['n'] for x in json.loads(r.read().decode())}
    except Exception:
        return {}


def rules_sig(rules):
    return json.dumps(sorted([[r.get('sp'), r.get('pr'), r.get('k'), r.get('v'), r.get('u'), json.dumps(r.get('c') or {}, sort_keys=True)] for r in rules or []], key=str))


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default=os.path.join(os.path.dirname(os.path.dirname(HERE)), 'data'))
    ap.add_argument('--cache', default=os.path.join(os.path.dirname(os.path.dirname(HERE)), '.medcache'))
    ap.add_argument('--pid', help='use this PID file instead of downloading')
    ap.add_argument('--sweep', action='store_true', help='re-download and re-read every label')
    ap.add_argument('--force', action='store_true', help='publish even past the 5%% guard')
    ap.add_argument('--supabase', default=os.environ.get('MED_SUPABASE_URL', ''))
    ap.add_argument('--anon', default=os.environ.get('MED_SUPABASE_ANON', ''))
    ap.add_argument('--checks-file', help='tests: person checks from a JSON list instead of the server')
    a = ap.parse_args(argv)
    os.makedirs(a.out, exist_ok=True)
    os.makedirs(a.cache, exist_ok=True)
    now = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
    st_path = os.path.join(a.out, 'uk-med-state.json')
    state = load_json(st_path, {})
    log = lambda *x: print(*x, flush=True)

    # 1. the VMD file
    pid_path = a.pid or os.path.join(a.cache, 'pid.xml')
    changed = True
    if not a.pid:
        changed, etag, created = vmd.fetch_pid(pid_path, None if (a.sweep or not os.path.exists(pid_path)) else state.get('etag'))
        if changed:
            state['etag'] = etag
        log('VMD file:', 'new' if changed else 'unchanged (ETag)')
    prods, created = vmd.read_pid(pid_path)
    if not prods or len(prods) < 500:
        raise SystemExit('VMD file looks wrong: %d products' % len(prods))
    state['fileCreated'] = created or state.get('fileCreated')

    # 2. person checks and "Ask us to check" counts
    checks = fetch_checks(a.supabase, a.anon) if a.supabase else {}
    if a.checks_file:
        checks = {row['spc_doc']: row for row in load_json(a.checks_file, [])}
    reqs = fetch_requests(a.supabase, a.anon) if a.supabase else {}
    chk_sig = hashlib.sha1(json.dumps(checks, sort_keys=True, default=str).encode()).hexdigest()[:12]
    if not changed and not a.sweep and chk_sig == state.get('checksSig') and os.path.exists(os.path.join(a.out, 'uk-med-gb.json')):
        log('Nothing new. Done.')
        state['lastRun'] = now.isoformat()
        write_json(st_path, state)
        return 0

    # 3. labels: download what is new (a sweep re-downloads all and compares the hash)
    cur = {k: p for k, p in prods.items() if p['status'] in ('current', 'suspended')}
    docs = {}
    for p in cur.values():
        if p['spc'] and not p['ema']:
            docs.setdefault(p['spc'], p)
    pdf_dir = os.path.join(a.cache, 'spc')
    if a.sweep:
        for d in list(docs):
            f = os.path.join(pdf_dir, d + '.pdf')
            if os.path.exists(f):
                os.replace(f, f + '.prev')
    bad = vmd.fetch_pdfs([(d, p['link']) for d, p in docs.items()], pdf_dir, log=log)
    for d, _ in bad:
        prev = os.path.join(pdf_dir, d + '.pdf.prev')
        if os.path.exists(prev):
            os.replace(prev, os.path.join(pdf_dir, d + '.pdf'))   # keep the last good copy if a re-download fails

    # 4. read each label once per file hash
    ameg = Ameg(os.path.join(HERE, 'ameg.json'))
    rd_path = os.path.join(a.cache, 'readings.json')
    readings = load_json(rd_path, {})
    reader_ver = hashlib.sha1(open(os.path.join(HERE, 'labels.py'), 'rb').read()).hexdigest()[:10]
    lab = {}
    for d, p in docs.items():
        f = os.path.join(pdf_dir, d + '.pdf')
        if not os.path.exists(f):
            lab[d] = {'state': 'nofile', 'why': ['label not downloaded']}
            continue
        sha = vmd.sha256(f)
        key = d + ':' + sha + ':' + reader_ver
        if key not in readings:
            abx = ameg.of(p.get('actives'))[0]
            try:
                readings[key] = labels.read_label(f, p, abx)
            except Exception as e:
                readings[key] = {'state': 'person', 'why': ['could not read the PDF: %s' % str(e)[:80]]}
        r = dict(readings[key])
        r['sha'] = sha
        lab[d] = r
    keep = {k for k in readings if k.split(':')[0] in docs}
    readings = {k: v for k, v in readings.items() if k in keep}
    write_json(rd_path, readings)

    # 5. person checks win over the machine, for the same label file only
    for d, r in lab.items():
        c = checks.get(d)
        if not c:
            continue
        if c.get('pdf_sha') and c['pdf_sha'] != r.get('sha'):
            r['why'] = (r.get('why') or []) + ['checked on an earlier copy of this label']
            continue
        if c.get('state') == 'checked' and c.get('rules'):
            r['state'] = 'checked'
            r['rules'] = c['rules']
            r['by'] = c.get('by_name') or ''
            r['at'] = str(c.get('at') or '')[:10]
            r['second'] = bool(c.get('second_by'))
        elif c.get('state') == 'needs_vet':
            r['why'] = (r.get('why') or []) + ['marked "needs a vet" by ' + (c.get('by_name') or 'a checker')]

    # 6. build per nation, and spot labels that changed since the last publish
    prev = {}
    for nat in ('gb', 'ni'):
        old = load_json(os.path.join(a.out, 'uk-med-%s.json' % nat), {})
        for q in old.get('p') or []:
            prev[q['i']] = (q, (old.get('L') or {}).get(q.get('d')) or (old.get('L') or {}).get(q.get('od')))

    def prod_row(p):
        abx, cat, keys = ameg.of(p.get('actives'))
        row = {'i': p['id'], 'n': p['name'], 'vm': p['vm'], 't': {'Great Britain': 'GB', 'Northern Ireland': 'NI', 'United Kingdom': 'UK'}.get(p['terr'], p['terr']),
               's': p['species'], 'f': p.get('form', ''), 'k': kind_of(p.get('group')), 'g': p.get('group', ''),
               'a': p.get('actives') or [], 'c': p.get('cat', ''), 'h': p.get('holder', '')}
        if abx:
            row['ab'] = cat or '?'
        if p['status'] == 'suspended':
            row['x'] = 'suspended ' + (p.get('suspended') or '')
        if p['ema']:
            row['e'] = p['link']
            row['ls'] = 'ema'
            return row
        row['d'] = p['spc']
        r = lab.get(p['spc']) or {}
        if r.get('state') in ('auto', 'checked'):
            row['ls'] = r['state']
        else:
            row['ls'] = 'todo'
            pv = prev.get(p['id'])
            if pv and pv[0].get('d') and pv[0]['d'] != p['spc'] and pv[1] and pv[1].get('R'):
                row['ls'] = 'changed'
                row['od'] = pv[0]['d']
                row['cd'] = now.date().isoformat() if pv[0].get('ls') != 'changed' else pv[0].get('cd', now.date().isoformat())
            elif pv and pv[0].get('ls') == 'changed' and pv[1] and pv[1].get('R'):
                row['ls'] = 'changed'
                row['od'] = pv[0].get('od')
                row['cd'] = pv[0].get('cd')
        return row

    def label_row(d):
        r = lab.get(d) or {}
        out = {'w': r.get('revW', ''), 'r': r.get('rev', ''), 'an': r.get('an', ''), 'sec': r.get('sec', '')}
        if r.get('state') in ('auto', 'checked'):
            out['R'] = r['rules']
            out['st'] = r['state']
            if r.get('by'):
                out['by'] = r['by']
        return out

    outs = {}
    for nat, terrs in (('gb', ('Great Britain', 'United Kingdom')), ('ni', ('Northern Ireland', 'United Kingdom'))):
        rows = [prod_row(p) for p in cur.values() if p['terr'] in terrs]
        rows.sort(key=lambda x: x['n'].lower())
        L = {}
        for x in rows:
            if x.get('d'):
                L[x['d']] = label_row(x['d'])
            if x.get('od') and x['od'] not in L:
                pv = prev.get(x['i'])
                if pv and pv[1]:
                    L[x['od']] = pv[1]
        outs[nat] = {'about': OGL + ' ' + TRUTH, 'file': state.get('fileCreated'), 'made': now.isoformat(),
                     'ameg': {'doc': ameg.source.get('doc', ''), 'url': ameg.source.get('url', '')}, 'p': rows, 'L': L}

    # 7. guard: how many products changed their figures since the last publish
    moved, total = 0, 0
    for nat in ('gb', 'ni'):
        for x in outs[nat]['p']:
            total += 1
            pv = prev.get(x['i'])
            if not pv:
                continue
            old_r = (pv[1] or {}).get('R') if pv[0].get('ls') in ('auto', 'checked') else None
            new_r = outs[nat]['L'].get(x.get('d'), {}).get('R') if x.get('ls') in ('auto', 'checked') else None
            if old_r and new_r and rules_sig(old_r) != rules_sig(new_r):
                moved += 1
    had_prev = bool(prev)
    log('products: GB %d, NI %d; figures changed since last publish: %d' % (len(outs['gb']['p']), len(outs['ni']['p']), moved))
    if had_prev and total and moved / total > GUARD and not a.force:
        log('GUARD: %d of %d products changed their figures (over 5%%). Nothing published.' % (moved, total))
        return 3

    # 8. the queue for people, in the agreed order (antibiotics first; asked for first; NI only last)
    q = []
    for p in cur.values():
        if p['ema'] or not p['spc']:
            continue
        r = lab.get(p['spc']) or {}
        if r.get('state') in ('auto', 'checked'):
            continue
        q.append(p)
    seen, items = set(), []
    order = [g[0] for g in GROUP_ORDER]
    q.sort(key=lambda p: (order.index(group_of(p)), -int(reqs.get(p['id'], 0)), p['terr'] == 'Northern Ireland', p['name'].lower()))
    for p in q:
        if p['spc'] in seen:
            continue
        seen.add(p['spc'])
        r = lab.get(p['spc']) or {}
        items.append({'d': p['spc'], 'link': p['link'], 'sha': r.get('sha', ''), 'n': p['name'], 'i': p['id'], 'vm': p['vm'],
                      'grp': group_of(p), 's': p['species'], 'ab': ameg.of(p.get('actives'))[1], 'asked': int(reqs.get(p['id'], 0)),
                      'sec': r.get('sec', ''), 'rev': r.get('revW', ''), 'an': r.get('an', ''), 'text': r.get('text', ''),
                      'why': r.get('why', []), 'draft': r.get('draft') or []})
    counts = {}
    for it in items:
        counts[it['grp']] = counts.get(it['grp'], 0) + 1
    done = sum(1 for r in lab.values() if r.get('state') in ('auto', 'checked'))
    # D2: a second person checks antibiotics and rules with conditions (published on the first OK, owner choice B3-7)
    second = []
    for d, r in lab.items():
        if r.get('state') != 'checked' or r.get('second'):
            continue
        p = docs.get(d) or {}
        if ameg.of(p.get('actives'))[0] or any(x.get('c') for x in r.get('rules') or []):
            second.append({'d': d, 'link': p.get('link', ''), 'sha': r.get('sha', ''), 'n': p.get('name', ''), 'i': p.get('id', ''), 'vm': p.get('vm', ''),
                           's': p.get('species', []), 'by': r.get('by', ''), 'at': r.get('at', ''), 'rules': r.get('rules'), 'text': r.get('text', ''), 'rev': r.get('revW', '')})
    queue = {'made': now.isoformat(), 'file': state.get('fileCreated'), 'counts': counts, 'done': done, 'second': second,
             'auto': sum(1 for r in lab.values() if r.get('state') == 'auto'),
             'checked': sum(1 for r in lab.values() if r.get('state') == 'checked'), 'items': items}

    old_rows = [{'i': p['id'], 'n': p['name'], 'vm': p['vm'], 'x': p.get('expired', ''), 'd': p['spc'], 'e': p['link'] if p['ema'] else ''}
                for p in prods.values() if p['status'] == 'expired']
    old_rows.sort(key=lambda x: x['n'].lower())

    for nat in ('gb', 'ni'):
        body = json.dumps(outs[nat], sort_keys=True, ensure_ascii=False)
        outs[nat]['v'] = hashlib.sha1(body.encode()).hexdigest()[:10]
        write_json(os.path.join(a.out, 'uk-med-%s.json' % nat), outs[nat])
    write_json(os.path.join(a.out, 'uk-med-old.json'), {'about': OGL, 'file': state.get('fileCreated'), 'p': old_rows})
    write_json(os.path.join(a.out, 'uk-med-queue.json'), queue)
    state.update({'lastRun': now.isoformat(), 'checksSig': chk_sig, 'gb': outs['gb']['v'], 'ni': outs['ni']['v'],
                  'labels': len(docs), 'auto': queue['auto'], 'checked': queue['checked'], 'waiting': len(items),
                  'failed': [d for d, _ in bad]})
    if a.sweep:
        state['lastSweep'] = now.isoformat()
    write_json(st_path, state)
    log('published: %d labels read by machine, %d checked by a person, %d waiting' % (queue['auto'], queue['checked'], len(items)))
    return 0


if __name__ == '__main__':
    sys.exit(main())
