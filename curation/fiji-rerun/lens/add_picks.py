#!/usr/bin/env python3
"""Fiji run: make every first-judge pick findable by second-judge.py.

A first judge may pick (a) a photo from the previous Fiji run ("prior:<key>", prior-photos.json) or (b) a file listed under
another slot of the same group. second-judge.py only finds a pick among the slot's own candidates, so this appends the
picked photo to that slot's list in candidates.json (idempotent).

  python3 curation/fiji-rerun/lens/add_picks.py
"""
import glob, json, os
from PIL import Image

L = 'curation/fiji-rerun/lens'
prior = json.load(open(f'{L}/prior-photos.json'))
norm = lambda x: os.path.basename(str(x or '').split('?')[0]).replace('_', ' ').lower()
added = []
ALLC = [c for f in glob.glob(f'{L}/*/candidates.json') for k, v in json.load(open(f)).items() if isinstance(v, list) for c in v]
for j1p in sorted(glob.glob(f'{L}/*/judge-1*.json')):
    gd = os.path.dirname(j1p)
    cp = f'{gd}/candidates.json'
    cands = json.load(open(cp)) if os.path.exists(cp) else {}
    j1 = json.load(open(j1p))
    j1 = j1.get('slots', j1)
    allc = [c for k, v in cands.items() if isinstance(v, list) for c in v]
    for slot, v in j1.items():
        ch = str((v or {}).get('choice') or '') if isinstance(v, dict) else ''
        if not ch or ch.startswith('none') or ch == 'keep-current':
            continue
        lst = cands.setdefault(slot, [])
        if any(ch == str(c.get('file')) or norm(ch) == norm(c.get('file')) or ch == str(c.get('n')) for c in lst):
            continue
        n = max([c.get('n', 0) for c in lst] or [0]) + 1
        if ch.startswith('prior:'):
            key = ch[len('prior:'):]
            p = prior.get(key)
            if not p:
                print('MISSING prior', slot, key); continue
            w, h = Image.open(p['local']).size
            cr = p['entry'].get('credit', {})
            new = {'file': ch, 'page': cr.get('page'), 'width': p['entry'].get('ow') or w, 'height': h * (p['entry'].get('ow') or w) // w,
                   'licence': cr.get('license'), 'by': cr.get('by'), 'source': 'prior-run', 'thumb': p['local'], 'n': n,
                   'prior_key': key, 'external': p['entry']}
        else:
            src = next((c for c in allc + ALLC if norm(ch) == norm(c.get('file'))), None)
            if not src:
                print('NOT FOUND in group', gd, slot, ch); continue
            new = {**src, 'n': n}
        lst.append(new)
        added.append((os.path.basename(gd), slot, ch))
    json.dump(cands, open(cp, 'w'), indent=1, ensure_ascii=False)
for a in added:
    print('added', *a)
print(len(added), 'picks added')
