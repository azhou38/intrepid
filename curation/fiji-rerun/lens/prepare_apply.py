#!/usr/bin/env python3
"""Fiji run: turn each group's judge-1/judge-2 verdicts into what scripts/curation/apply-photos.py reads, and apply the
photos that need no upload.

  python3 curation/fiji-rerun/lens/prepare_apply.py

Writes curation/fiji-rerun/lens/judge-2-C01.json (Commons and new web photos the second judge passed, in apply-photos.py's
format), applies directly the previous run's photos the judges passed ("prior:<key>": already hosted on main at a pinned
commit, so their externalPhotos entry is reused as is), and writes every judge's subject point for a kept current photo
into PHOTO_SUBJECT. Run apply-photos.py stage/link after it (PHOTO_RUN=fiji-rerun JUDGE_GLOB=...C01.json).
"""
import glob, json, os, re

L = 'curation/fiji-rerun/lens'
prior = json.load(open(f'{L}/prior-photos.json'))
ext = json.load(open('src/data/externalPhotos.json'))
ov = open('src/data/imageOverrides.ts').read()
dest = open('src/data/destinations.ts').read()
spots = open('src/data/spots.ts').read()
jq = lambda s: json.dumps(s, ensure_ascii=False)
norm = lambda x: os.path.basename(str(x or '').split('?')[0]).replace('_', ' ').lower()


def spot_key(sid):
    m = re.search(r"\{ id: ['\"]%s['\"],[^\n]*" % re.escape(sid), spots)
    if not m: return None
    w = re.search(r'\bwiki: "([^"]*)"', m.group(0)) or re.search(r'\bname: "([^"]*)"', m.group(0))
    return w.group(1)


def dest_name(did):
    return re.search(r"id: '%s', name: \"([^\"]*)\"" % re.escape(did), dest).group(1)


def set_in(block, key, val):
    global ov
    a = ov.index('export const ' + block); b = ov.index('\n};', a); blk = ov[a:b]
    kk = jq(key); pat = re.compile(r'^  ' + re.escape(kk) + r': .*,$', re.M)
    blk = pat.sub(lambda m: f'  {kk}: {val},', blk, 1) if pat.search(blk) else blk + f'\n  {kk}: {val},'
    ov = ov[:a] + blk + ov[b:]


def crop(hc):
    return '{ ' + ', '.join(f'{a}: {hc[a]}' for a in ('x', 'y', 'zoom') if hc.get(a) is not None) + ' }'


def set_why(did, i, fname):
    global dest
    m = re.search(r"id: '%s',.*?whyVisitPhotos: \[(.*?)\]" % re.escape(did), dest, re.S)
    arr = json.loads('[' + m.group(1) + ']')
    arr[i - 1] = fname
    new = 'whyVisitPhotos: [' + ', '.join(jq(a) for a in arr) + ']'
    dest = dest[:m.start()] + re.sub(r'whyVisitPhotos: \[.*?\]', lambda _: new, dest[m.start():m.end()], 1, flags=re.S) + dest[m.end():]


out, applied_prior, crops, missing = [], [], [], []
for gd in sorted(glob.glob(f'{L}/*/')):
    if not os.path.exists(gd + 'task.json'): continue
    cands = {}
    for f in ('candidates.json', 'candidates-search.json'):
        if os.path.exists(gd + f):
            for s, v in json.load(open(gd + f)).items():
                if isinstance(v, list): cands.setdefault(s, []).extend(v)
    j1 = {}
    for f in ('judge-1.json', 'judge-1-search.json'):
        if os.path.exists(gd + f): j1.update(json.load(open(gd + f)))
    j2 = json.load(open(gd + 'judge-2.json')) if os.path.exists(gd + 'judge-2.json') else {}
    for t in json.load(open(gd + 'task.json'))['slots']:
        slot = t['slot']
        v1, v2 = j1.get(slot) or {}, j2.get(slot) or {}
        why = re.match(r'dest:([^:]+):why(\d)$', slot)
        key = spot_key(slot[5:]) if slot.startswith('spot:') else (dest_name(slot.split(':')[1]) if slot.endswith(':header') else None)
        if isinstance(v1, dict) and v1.get('choice') == 'keep-current':
            hc = v1.get('hero_crop')
            if isinstance(hc, dict) and key: set_in('PHOTO_SUBJECT', key, crop(hc)); crops.append(key)
            continue
        if not (isinstance(v2, dict) and v2.get('pass') and v2.get('choice') and not str(v2['choice']).startswith('none')):
            missing.append((slot, (v2 or {}).get('choice') or (v1 or {}).get('choice') or 'no candidate'))
            continue
        ch = str(v2['choice'])
        hc = v2.get('hero_crop') if isinstance(v2.get('hero_crop'), dict) else (v1.get('hero_crop') if isinstance(v1.get('hero_crop'), dict) else None)
        if ch.startswith('prior:'):
            pk = ch[6:]; e = prior[pk]['entry']
            if why:
                fname = pk[5:] if pk.startswith('File:') else f"ext-fiji-{re.sub(r'[^a-z0-9]+', '-', pk.lower()).strip('-')}.jpg"
                ext['File:' + fname] = e; set_why(why.group(1), int(why.group(2)), fname)
                if hc: set_in('PHOTO_SUBJECT', 'File:' + fname, crop(hc))
            else:
                ext[key] = e
                if hc: set_in('PHOTO_SUBJECT', key, crop(hc))
            applied_prior.append((slot, pk)); continue
        c = next((x for x in cands.get(slot, []) if ch in (str(x.get('file')), str(x.get('url'))) or norm(ch) == norm(x.get('file') or x.get('url'))), None)
        if not c:
            missing.append((slot, 'pick not found among candidates: ' + ch[:60])); continue
        commons = 'commons.wikimedia.org' in str(c.get('page') or '') or (c.get('source') or '').startswith('commons') or c.get('source') == 'wikipedia-lead'
        r = {'slot': slot, 'hero_crop': hc}
        if commons:
            r.update({'accept': re.sub(r'^File:', '', c['file']), 'source': 'commons'})
        else:
            loc = c.get('local') or c.get('thumb')
            r.update({'accept': os.path.abspath(loc), 'source': 'web', 'page': c.get('page'), 'author': c.get('by'), 'licence': c.get('licence')})
        out.append(r)

open('src/data/imageOverrides.ts', 'w').write(ov); open('src/data/destinations.ts', 'w').write(dest)
json.dump(ext, open('src/data/externalPhotos.json', 'w'), indent=1, ensure_ascii=False)
json.dump(out, open(f'{L}/judge-2-C01.json', 'w'), indent=1, ensure_ascii=False)
json.dump(missing, open(f'{L}/still-missing.json', 'w'), indent=1, ensure_ascii=False)
print(f"prior applied {len(applied_prior)}; to apply-photos: {sum(1 for r in out if r['source']=='commons')} commons, "
      f"{sum(1 for r in out if r['source']=='web')} web; keep-current crops {len(crops)}; still missing {len(missing)}")
