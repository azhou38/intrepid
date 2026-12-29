#!/usr/bin/env python3
"""Victoria recovery: every approved photo pick whose download hit the site's bot wall (agreed and disputed alike),
with what apply-photos.py needs, and whether the slot is still unfilled in the app."""
import json, glob, os, re
L = 'curation/victoria/lens-flat/second/'
cand, out = {}, {}
for f in glob.glob(L + 'batch-[0-9][0-9].json'):
    for s in json.load(open(f))['slots']: cand[s['id']] = {c['n']: c['file'] for c in s['candidates']}
for f in glob.glob(L + 'batch-[0-9][0-9].out.json'): out.update(json.load(open(f)))
norm = lambda x: os.path.basename(str(x)).split('?')[0] if x else x
blocked = {r['slot'] for r in json.load(open('curation/victoria/lens/blocked-agreed.json'))}
blocked |= {s for s, why in json.load(open('curation/victoria/lens/judge-2-vic-dis-skipped.json')) if 'blocked' in why}
dest = open('src/data/destinations.ts').read()
ov = open('src/data/imageOverrides.ts').read()
ext = json.load(open('src/data/externalPhotos.json'))
spots = open('src/data/spots.ts').read()
rows = []
for sid, v in out.items():
    g, slot = sid.split('|', 1)
    if slot not in blocked: continue
    d = 'curation/victoria/lens/' + g.replace('--', '/', 1) + '/'
    j1 = json.load(open(d + 'judge-1.json')); j1 = j1.get('slots', j1)
    s1 = json.load(open(d + 'judge-1-search.json')).get('slots', {}) if os.path.exists(d + 'judge-1-search.json') else {}
    r1 = s1.get(slot) or j1.get(slot) or {}
    ch = v.get('choice'); f2 = cand.get(sid, {}).get(ch) if isinstance(ch, int) else ch
    recs = []
    for fn in ('candidates.json', 'candidates-search.json'):
        if os.path.exists(d + fn): recs += [e for e in json.load(open(d + fn)).get(slot, []) if isinstance(e, dict)]
    rec = next((e for e in recs if e.get('file') == f2 or e.get('url') == f2 or norm(e.get('file') or e.get('url')) == norm(f2)), {})
    url = f2 if str(f2).startswith('http') else rec.get('url')
    hc = r1.get('hero_crop') if isinstance(r1.get('hero_crop'), dict) else (v.get('hero_crop') if isinstance(v.get('hero_crop'), dict) else None)
    # still unfilled? why-visit: its whyVisitPhotos entry is ""; header/spot: no override and no external photo
    filled = None
    m = re.match(r'dest:([^:]+):why(\d)$', slot)
    if m:
        mm = re.search(r"id: ['\"]%s['\"],.*?whyVisitPhotos: \[(.*?)\]" % re.escape(m.group(1)), dest, re.S)
        arr = re.findall(r'"([^"]*)"', mm.group(1)) if mm else []
        filled = bool(arr[int(m.group(2)) - 1]) if len(arr) >= int(m.group(2)) else None
    rows.append({'slot': slot, 'group': g, 'url': url, 'page': rec.get('page'), 'licence': rec.get('licence'),
                 'author': rec.get('by'), 'hero_crop': hc, 'why_filled': filled})
json.dump(rows, open('curation/victoria/lens/recover/blocked.json', 'w'), indent=1, ensure_ascii=False)
print(len(rows), 'blocked picks;', sum(':why' in r['slot'] for r in rows), 'why-visit;',
      sum(r['why_filled'] is True for r in rows), 'why already filled since;', sum(not r['url'] for r in rows), 'without URL')
from collections import Counter
print(Counter(re.match(r'https?://([^/]+)', r['url'] or 'x://none').group(1) for r in rows))
