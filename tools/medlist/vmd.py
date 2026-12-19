"""
Read the VMD Product Information Database file and fetch label (SPC) PDFs.

The file is published under the Open Government Licence v3.0:
https://www.vmd.defra.gov.uk/productinformationdatabase/downloads
It is rebuilt each evening at about 19:05 (file header and Last-Modified seen
14, 17 and 18 Dec 2026). It holds product identity only: no withdrawal periods,
strengths or GTINs. Withdrawal periods come from each label (section 3.12 or 4.11).
"""

import hashlib, json, os, re, time, urllib.request, urllib.error
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor

PID_URL = 'https://www.vmd.defra.gov.uk/productinformationdatabase/downloads/VMD_ProductInformationDatabase.xml'
UA = 'AgriInsights/1.0 (UK farm records; medicine list refresh)'
RUMINANT = re.compile(r'\b(Cattle|Sheep|Goats?)\b')


def http_get(url, headers=None, timeout=120, tries=3):
    """GET with retries. Returns (status, headers, body). 304 returns body None."""
    h = {'User-Agent': UA}
    h.update(headers or {})
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers=h)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.status, dict(r.headers), r.read()
        except urllib.error.HTTPError as e:
            if e.code == 304:
                return 304, dict(e.headers), None
            if e.code in (404, 410):
                return e.code, dict(e.headers), None
            last = e
        except Exception as e:  # network blips
            last = e
        time.sleep(2 * (i + 1))
    raise last


def fetch_pid(path, etag=None):
    """Download the PID XML to path unless the ETag still matches. Returns (changed, etag, created)."""
    st, hd, body = http_get(PID_URL, {'If-None-Match': etag} if etag else None, timeout=300)
    if st == 304:
        return False, etag, None
    if st != 200 or not body:
        raise RuntimeError('VMD file: HTTP %s' % st)
    with open(path, 'wb') as f:
        f.write(body)
    m = re.search(rb'File created on:\s*([0-9/]+ [0-9:]+)', body[:600])
    return True, hd.get('ETag') or hd.get('etag'), (m.group(1).decode() if m else None)


def _t(e, tag):
    x = e.find(tag)
    return (x.text or '').strip() if x is not None and x.text else ''


def split_list(s):
    """VMD lists are comma separated, but a few actives carry a comma inside
    ("Benzylpenicillin Procaine, micronised"). Glue those fragments back on."""
    out = []
    for p in [p.strip() for p in (s or '').split(',')]:
        if not p:
            continue
        if out and re.match(r'^(micronised|non-micronised|anhydrous|monohydrate|dihydrate|trihydrate|as .+)$', p, re.I):
            out[-1] = out[-1] + ', ' + p
        else:
            out.append(p)
    return out


def norm_vm(s):
    """'Vm 02000/4113' -> '02000/4113'."""
    s = re.sub(r'(?i)^\s*vm\s*', '', s or '').strip()
    return re.sub(r'\s+', '', s)


def spc_doc(link):
    m = re.search(r'SPC_(\d+)\.PDF', link or '', re.I)
    return m.group(1) if m else ''


def species_of(s):
    out = []
    for p in split_list(s):
        p2 = p.strip().lower()
        if p2 == 'cattle':
            out.append('cattle')
        elif p2 == 'sheep':
            out.append('sheep')
        elif p2 in ('goat', 'goats'):
            out.append('goats')
    return out


def read_pid(path):
    """Return a dict of products keyed on VMDProductNo, for cattle, sheep and goat
    products (current and suspended) plus every expired product (the expired block has
    no species, so it is kept whole and filtered later against farm records)."""
    root = ET.parse(path).getroot()
    created = None
    with open(path, 'rb') as f:
        m = re.search(rb'File created on:\s*([0-9/]+ [0-9:]+)', f.read(600))
        created = m.group(1).decode() if m else None
    prods = {}
    for e in root:
        kind = e.tag
        no = _t(e, 'VMDProductNo')
        if not no:
            continue
        rec = {
            'id': no,
            'name': re.sub(r'\s+', ' ', _t(e, 'Name')),
            'vm': norm_vm(_t(e, 'VMNo')),
            'holder': _t(e, 'MAHolder'),
            'link': _t(e, 'SPC_Link'),
        }
        rec['spc'] = spc_doc(rec['link'])
        rec['ema'] = 'ema.europa.eu' in rec['link'] or 'medicines.health.europa.eu' in rec['link']
        acts = split_list(_t(e, 'ActiveSubstances'))
        if kind == 'CurrentAuthorisedProducts' or kind == 'SuspendedProducts':
            sp = species_of(_t(e, 'TargetSpecies'))
            if not sp:
                continue
            rec.update({
                'status': 'current' if kind == 'CurrentAuthorisedProducts' else 'suspended',
                'terr': _t(e, 'Territory'),
                'actives': acts,
                'species': sp,
                'allSpecies': split_list(_t(e, 'TargetSpecies')),
                'cat': _t(e, 'DistributionCategory'),
                'form': _t(e, 'PharmaceuticalForm'),
                'group': _t(e, 'TherapeuticGroup'),
                'issued': _t(e, 'DateOfIssue'),
            })
            if kind == 'SuspendedProducts':
                rec['suspended'] = _t(e, 'DateOfSuspension')[:10]
        elif kind == 'ExpiredProducts':
            rec.update({'status': 'expired', 'actives': acts, 'expired': _t(e, 'DateOfExpiration')[:10],
                        'terr': _t(e, 'Territory')})
        else:
            continue
        prods[no] = rec
    return prods, created


def fetch_pdfs(links, cache_dir, workers=4, log=print):
    """Download each SPC PDF once into cache_dir/<doc>.pdf. A doc id is a version
    pointer (a new label gets a new id), so a cached file never goes stale; a
    sweep with refresh=True re-downloads to catch an in-place replacement."""
    os.makedirs(cache_dir, exist_ok=True)
    todo = [(d, u) for d, u in links if d and not os.path.exists(os.path.join(cache_dir, d + '.pdf'))]
    got, bad = 0, []

    def one(item):
        d, u = item
        try:
            st, hd, body = http_get(u, timeout=90)
            if st == 200 and body and body[:4] == b'%PDF':
                tmp = os.path.join(cache_dir, d + '.pdf.part')
                with open(tmp, 'wb') as f:
                    f.write(body)
                os.replace(tmp, os.path.join(cache_dir, d + '.pdf'))
                return d, None
            return d, 'HTTP %s' % st
        except Exception as e:
            return d, str(e)[:120]

    with ThreadPoolExecutor(max_workers=workers) as ex:
        for d, err in ex.map(one, todo):
            if err:
                bad.append((d, err))
            else:
                got += 1
    log('labels: %d downloaded, %d already held, %d failed' % (got, len(links) - len(todo), len(bad)))
    return bad


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for b in iter(lambda: f.read(65536), b''):
            h.update(b)
    return h.hexdigest()
