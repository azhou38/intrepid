#!/usr/bin/env python3
"""Samoa run: append each first-judge pick (prior-run photo or Commons file) to its slot in candidates.json so second-judge.py finds it."""
import json, os, re, time, urllib.parse, urllib.request
from PIL import Image
L = 'curation/samoa-destinations/lens'
prior = json.load(open(f'{L}/prior-photos.json'))
UA = {'User-Agent': 'curation-script/1.0'}
def get(u):
    for i in range(5):
        try: return urllib.request.urlopen(urllib.request.Request(u, headers=UA), timeout=60).read()
        except Exception as e: time.sleep(3 * (i + 1)); err = e
    raise err
def commons(f):
    q = urllib.parse.urlencode({'action': 'query', 'prop': 'imageinfo', 'iiprop': 'url|size|extmetadata', 'iiurlwidth': 960, 'titles': 'File:' + f, 'format': 'json'})
    p = list(json.loads(get('https://commons.wikimedia.org/w/api.php?' + q))['query']['pages'].values())[0]
    i = p['imageinfo'][0]; m = i.get('extmetadata', {})
    th = f'{L}/prior/' + re.sub(r'[^A-Za-z0-9]+', '-', f)[:80] + '.jpg'
    if not os.path.exists(th): open(th, 'wb').write(get(i['thumburl'])); time.sleep(1)
    by = re.sub('<[^>]+>', '', m.get('Artist', {}).get('value', ''))
    return {'file': f, 'page': i['descriptionurl'], 'width': i['width'], 'height': i['height'], 'licence': m.get('LicenseShortName', {}).get('value'), 'by': by, 'source': 'prior-run', 'thumb': th}
for g in ('upolu', 'savaii'):
    cp = f'{L}/{g}/candidates.json'; c = json.load(open(cp)); j = json.load(open(f'{L}/{g}/judge-1.json'))
    for slot, v in j.items():
        ch = str(v.get('choice') or '')
        if not ch or ch.startswith('none') or ch == 'keep-current': continue
        lst = c.setdefault(slot, [])
        f = v.get('file') or ch
        if any(x.get('file') in (f, ch) for x in lst): continue
        key = ch[6:] if ch.startswith('prior:') else None
        p = prior.get(key) if key else None
        if p and p.get('local'):
            w, h = Image.open(p['asset']).size; cr = p['credit']
            new = {'file': ch, 'page': cr.get('page'), 'width': w, 'height': h, 'licence': cr.get('license'), 'by': cr.get('by'), 'source': 'prior-run', 'thumb': p['local'], 'prior_key': key, 'external': {'o': p['commit_url'], 'ow': w, 'credit': cr}}
        else:
            new = commons(p['commons_file'] if p else f)
            if key: new['file'] = ch; new['commons_file'] = p['commons_file'] if p else f
        new['n'] = max([x.get('n', 0) for x in lst] or [0]) + 1
        lst.append(new); print('added', g, slot, new['file'], new['width'], new['licence'])
    json.dump(c, open(cp, 'w'), indent=1, ensure_ascii=False)
