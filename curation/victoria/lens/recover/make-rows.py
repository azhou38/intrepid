#!/usr/bin/env python3
"""Victoria recovery, step 2: turn the downloaded originals of the blocked picks into the rows apply-photos.py reads.

    python3 curation/victoria/lens/recover/make-rows.py
    PHOTO_RUN=victoria JUDGE_GLOB='curation/victoria/lens/judge-2-vic-recovered.json' python3 scripts/curation/apply-photos.py stage

Each original is saved in curation/victoria/lens/recover/files/ named for its slot, with ':' replaced by '_'
(dest_melbourne_why1.jpg, spot_ararat-3.jpg). A file that is not a real image (a bot-wall page) or is narrower than the
slot's floor is listed, not applied.
"""
import json, os, re, glob
from PIL import Image

R = 'curation/victoria/lens/recover/'
rows, missing, bad = [], [], []
for r in json.load(open(R + 'blocked.json')):
    stem = r['slot'].replace(':', '_')
    hits = [p for p in glob.glob(R + 'files/' + stem + '.*') if not p.endswith('.part')]
    if not hits: missing.append(r['slot']); continue
    path = hits[0]
    try:
        im = Image.open(path); im.load(); w = im.width
    except Exception:
        bad.append((r['slot'], 'not an image (blocked page?)')); continue
    floor = 1500 if r['slot'].endswith(':header') else 1280 if ':why' in r['slot'] else 960
    if w < floor:
        bad.append((r['slot'], f'{w}px, floor {floor}')); continue
    lic = r.get('licence') or ''
    rows.append({'slot': r['slot'], 'accept': os.path.abspath(path), 'source': 'web', 'ow': w, 'page': r.get('page'), 'licence': lic or None,
                 'author': r.get('author'), 'hero_crop': r.get('hero_crop'), 'needs_brighten': False,
                 'copyright_risk': bool(re.search(r'not confirmed', lic, re.I)), 'group': r['group']})
json.dump(rows, open('curation/victoria/lens/judge-2-vic-recovered.json', 'w'), indent=1, ensure_ascii=False)
print(f'{len(rows)} ready to apply ({sum(":why" in x["slot"] for x in rows)} why-visit); {len(missing)} not downloaded; {len(bad)} unusable')
for b in bad: print('UNUSABLE', b)
