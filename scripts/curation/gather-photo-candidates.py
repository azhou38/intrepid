#!/usr/bin/env python3
"""Lens candidate gathering by script (PIPELINES.md → "Lean runs"): searches, filters, de-duplicates and downloads photo
candidates for a group's `search` slots, and draws one numbered contact sheet per slot, so the judges only look and
choose. The image-searcher agent is left only the slots this finds nothing for, and the sources it could not reach.

  python3 scripts/curation/gather-photo-candidates.py <group-dir> [--max 10] [--slots spot:a,spot:b] [--force] [--google-all] [--no-google]

Reads <group-dir>/task.json (lens-triage.ts). Per `search` slot, in order:
  1. the Wikipedia article's lead image (a spot's default photo is always offered: image-searcher checklist),
  2. Commons: a geosearch round the pin (spots) and name searches qualified by destination and country; for a WHY-VISIT slot,
     the subject(s) the reason is about (scripts/curation/why-subjects.json, else inferred from the destination's spots): their
     lead image, a geosearch round their pin, their Commons category (and its sub-categories) and name searches in English and
     Chinese. A reason's own wording ("Explore Spring and Autumn period ruins") finds almost nothing; its subject does,
  3. Google Images through Apify (the johnvc/google-images-api actor, 50 results per slot, about $0.005 a slot), ONLY for
     slots where steps 1-2 found no proven photo (commons_proven: a spot's Commons photo whose file title starts with the
     place's name and that is geotagged within 300 m of the pin); proven slots are listed under `_google_skipped` with the
     file that proved them. --google-all searches Google for every slot (use it to re-gather a skipped slot the first judge
     rejected: --slots <ids> --force --google-all). Google runs when
     APIFY_TOKEN is set (in the environment or .env.local): one call per group for every slot not already cached. A hit
     that is a Commons file joins step 2 (its licence then comes from Commons); the rest are kept only from hosts not in
     the `excluded` list of scripts/curation/photo-sources.json and wide enough, at most 8 per slot, labelled "official
     photo, used with permission" for the tourism and parks sites listed there and "web photo, permission not confirmed"
     otherwise (IMAGES.md tiers).
Only Commons licences IMAGES.md accepts: CC0, public domain, CC BY, CC BY-SA, CC BY-ND (no NC).
Then the IMAGES.md pre-filter in code: minimum width for the slot type, JPEG/PNG only, no map/drawing/flag/logo titles or
categories, nothing dated before 2000, no near-grey scans, nothing geotagged more than 25 km from a spot's pin (150 km for a
destination); duplicates dropped. Ranked by source, then by name: the lead image, Commons photos that name the place
(nearest first), Google hits from official tourism and parks sites, Commons photos found only by their geotag (at most
four), then other Google hits, so one sheet per slot shows both searches with the cleanest licences first. --max caps
the Commons photos; the Google hits (at most 8) come on top, so a slot Commons fills with near-misses still shows them.
Thumbnails (480 px) are cached in .cache/curation/thumbs/ and reused across runs.

Writes <group-dir>/candidates.json ({slot: [{n, file|url, page, width, height, licence, by, date, dist_m, source, thumb}]},
merged: an existing slot is kept unless --force) and <group-dir>/sheets/<slot>.jpg. `confirm` slots get their current
photos on <group-dir>/sheets/confirm.jpg for the first judge. A source that failed (rate limit, block, timeout) goes under
`_unresolved` in candidates.json: an open error to retry, never a finding that the place has no photo.
Prints one summary line.
"""
import hashlib, io, json, math, os, re, sys, time, unicodedata, urllib.parse, urllib.request
from PIL import Image, ImageDraw, ImageFont

UA = 'IntrepidApp-Curation/1.0'
CACHE = os.path.join('.cache', 'curation')
os.makedirs(os.path.join(CACHE, 'api'), exist_ok=True)
os.makedirs(os.path.join(CACHE, 'thumbs'), exist_ok=True)
BAD = re.compile(r'\b(map|maps|satellite|locator|flag|coat of arms|logo|plan|diagram|drawing|illustration|sketch|painting|engraving|lithograph|poster|chart|landsat|stamp|banknote|coin|svg|historical images|black and white)\b', re.I)
MIN_W = {'header': 960, 'why': 960, 'spot': 960}
last = {}

def pace(host):
    w = last.get(host, 0) + 1.0 - time.time()
    if w > 0: time.sleep(w)
    last[host] = time.time()

def get(url, referer=None, cache_days=14, binary=False):
    """GET with the shared pace, backoff on 429 and an on-disk cache. Returns (status, body) — status 0 on failure."""
    key = hashlib.sha1(url.encode()).hexdigest()
    path = os.path.join(CACHE, 'thumbs' if binary else 'api', key + ('.jpg' if binary else '.json'))
    if os.path.exists(path) and time.time() - os.path.getmtime(path) < cache_days * 86400:
        return 200, open(path, 'rb').read() if binary else open(path).read()
    host = urllib.parse.urlparse(url).netloc
    headers = {'User-Agent': 'Mozilla/5.0 (Macintosh) ' + UA if binary else UA}
    if referer: headers['Referer'] = referer
    for i in range(4):
        pace(host)
        try:
            body = urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=40).read()
            if binary: open(path, 'wb').write(body)
            else: open(path, 'w').write(body.decode('utf-8', 'replace'))
            return 200, body if binary else body.decode('utf-8', 'replace')
        except urllib.error.HTTPError as e:
            if e.code == 429 and i < 3: time.sleep(30 * 2 ** i); continue
            return e.code, None
        except Exception:
            if i < 2: time.sleep(5); continue
            return 0, None
    return 429, None

def api_json(url):
    st, body = get(url)
    if st != 200 or not body: return st, None
    try: return 200, json.loads(body)
    except Exception: return 0, None

def commons(params):
    return api_json('https://commons.wikimedia.org/w/api.php?' + urllib.parse.urlencode({**params, 'format': 'json', 'formatversion': 2}))

def hav(a, b):
    la1, lo1, la2, lo2 = map(math.radians, [a[0], a[1], b[0], b[1]])
    return 2 * 6371000 * math.asin(math.sqrt(math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2))

# Places, parsed from the data files (no TypeScript run needed).
SPOTS_SRC = open('src/data/spots.ts').read()
DEST_SRC = open('src/data/destinations.ts').read()
def field(line, name):
    m = re.search(name + r': ("(?:[^"\\]|\\.)*"|\'(?:[^\'\\]|\\.)*\')', line)
    return m.group(1)[1:-1] if m else None
def spot(sid):
    m = re.search(r"\{ id: ['\"]%s['\"],[^\n]*" % re.escape(sid), SPOTS_SRC)
    if not m: return None
    l = m.group(0); c = re.search(r'latitude: (-?[\d.]+), longitude: (-?[\d.]+)', l)
    return {'name': field(l, 'name'), 'wiki': field(l, 'wiki'), 'dest': field(l, 'destinationId'), 'country': field(l, 'country'),
            'coords': (float(c.group(1)), float(c.group(2))) if c else None}
def destination(did):
    m = re.search(r"id: ['\"]%s['\"], name: (\"[^\"]*\"|'[^']*')" % re.escape(did), DEST_SRC)
    if not m: return None
    block = DEST_SRC[m.start():m.start() + 6000]
    c = re.search(r'latitude: (-?[\d.]+), longitude: (-?[\d.]+)', block)
    why = re.search(r'whyVisit: \[([^\]]*)\]', block)
    return {'name': m.group(1)[1:-1], 'country': field(block, 'country'), 'coords': (float(c.group(1)), float(c.group(2))) if c else None,
            'why': [w[1:-1] for w in re.findall(r'"[^"]*"|\'[^\']*\'', why.group(1))] if why else []}

# ── Why-visit slots: search by the SUBJECT the reason is about, not by the reason's wording ───────────────────────────────────
# "Explore Spring and Autumn period ruins" finds almost nothing on Commons, while its subject, the Yancheng Site, has a category
# of about 40 photos. Each reason is tied to the spot(s) or place(s) it is about: written when the copy is written
# (scripts/curation/why-subjects.json, one entry per reason: { "spots": [ids], "names": [place or Wikipedia titles] }), or, for a
# destination without an entry, inferred from the words the reason shares with the destination's spots' names and bios.
WHY_SUBJECTS_FILE = os.path.join(os.path.dirname(__file__), 'why-subjects.json')
WHY_SUBJECTS = json.load(open(WHY_SUBJECTS_FILE)) if os.path.exists(WHY_SUBJECTS_FILE) else {}
REASON_STOP = {'the', 'and', 'of', 'to', 'in', 'on', 'a', 'an', 'at', 'for', 'with', 'from', 'by', 'see', 'visit', 'walk', 'explore', 'stroll', 'climb', 'taste', 'ride', 'cross', 'follow',
               'wander', 'learn', 'tour', 'browse', 'hike', 'cruise', 'watch', 'spot', 'enjoy', 'discover', 'old', 'ancient', 'historic', 'small', 'local', 'famous', 'along', 'through', 'around', 'into'}
def dest_spots(did):
    out = []
    for l in SPOTS_SRC.split('\n'):
        if f"destinationId: '{did}'" not in l and f'destinationId: "{did}"' not in l: continue
        m = re.search(r"\{ id: ['\"]([^'\"]+)['\"]", l); c = re.search(r'latitude: (-?[\d.]+), longitude: (-?[\d.]+)', l)
        if m: out.append({'id': m.group(1), 'name': field(l, 'name'), 'wiki': field(l, 'wiki'), 'bio': field(l, 'bio') or '', 'coords': (float(c.group(1)), float(c.group(2))) if c else None})
    return out
def reason_words(text):
    return {w for w in re.findall(r"[a-z]{4,}", (text or '').lower()) if w not in REASON_STOP}
# ── Right place, right country (IMAGES.md, check 1) ──────────────────────────────────────────────────────────────────
# A bare name is not a place: "Horsham" is the English town, "Lorne" a TV producer, "Portland" Oregon. Every search is the
# place's name followed by its country (place_query), and a Wikipedia article is used (its lead image, its Commons category)
# only when it is about the place itself: its coordinates are within PLACE_RADIUS_M of the place's pin, or, with no
# coordinates, its introduction names the country (resolve_wiki). An exact title that fails is replaced by the first search
# hit for "<name>, <country>" that passes; with none, the slot gets no Wikipedia candidates rather than another place's.
PLACE_RADIUS_M = 200_000
def place_query(name, country):
    return name if not country or country.lower() in name.lower() else f'{name}, {country}'
def wiki_in_place(page, country, coords):
    co = (page.get('coordinates') or [None])[0]
    if co and coords: return hav(coords, (co['lat'], co['lon'])) <= PLACE_RADIUS_M
    return bool(country) and country in (page.get('extract') or '')
_RESOLVED = {}
def resolve_wiki(title, country, coords, unresolved):
    """The English Wikipedia title for this place, checked to be the place itself; None when no article passes."""
    key = (title, country, coords)
    if key in _RESOLVED: return _RESOLVED[key]
    props = {'prop': 'coordinates|extracts', 'colimit': 'max', 'exintro': 1, 'explaintext': 1, 'exchars': 600, 'exlimit': 'max',
             'redirects': 1, 'format': 'json', 'formatversion': 2, 'action': 'query'}
    st, d = api_json('https://en.wikipedia.org/w/api.php?' + urllib.parse.urlencode({**props, 'titles': title}))
    if d is None: unresolved.append(f'wikipedia page of "{title}": HTTP {st}'); return None
    pages = [p for p in d.get('query', {}).get('pages', []) if not p.get('missing')]
    out = pages[0]['title'] if pages and wiki_in_place(pages[0], country, coords) else None
    if not out:
        st, d = api_json('https://en.wikipedia.org/w/api.php?' + urllib.parse.urlencode(
            {**props, 'generator': 'search', 'gsrsearch': place_query(title, country), 'gsrlimit': 5}))
        hits = sorted((d or {}).get('query', {}).get('pages', []), key=lambda p: p.get('index', 0))
        out = next((p['title'] for p in hits if wiki_in_place(p, country, coords)), None)
        if out != title: print(f'  wiki: "{title}" is another place; using {out!r}')
    _RESOLVED[key] = out
    return out
def subjects_for(did, i, reason):
    """The places reason number `i` of destination `did` is about: the recorded ones, else the best-matching spots."""
    rec = (WHY_SUBJECTS.get(did) or [])
    rec = rec[i] if i < len(rec) and rec[i] else None
    spots = dest_spots(did)
    out = []
    if rec:
        for sid in rec.get('spots', []):
            s = next((x for x in spots if x['id'] == sid), None) or spot(sid)
            if s: out.append({'name': s['name'], 'wiki': s.get('wiki') or s['name'], 'coords': s.get('coords'), 'recorded': True})
        for n in rec.get('names', []): out.append({'name': n, 'wiki': n, 'coords': None, 'recorded': True})
        return out[:3]
    rw = reason_words(reason)
    if not rw: return []
    df = {}
    for s in spots:
        for w in reason_words(s['name'] + ' ' + s['bio']): df[w] = df.get(w, 0) + 1
    scored = []
    for s in spots:
        nw, bw = reason_words(s['name']), reason_words(s['bio'])
        # a word in the spot's NAME counts triple; rare words (few spots use them) count more
        sc = sum((3 if w in nw else 1) / df.get(w, 1) for w in rw if w in nw or w in bw)
        if sc >= 1.5 or (sc >= 1 and rw & nw): scored.append((sc, s))
    best = sorted(scored, key=lambda x: -x[0])[:2]
    for sc, s in best:
        out.append({'name': s['name'], 'wiki': s['wiki'] or s['name'], 'coords': s['coords']})
    if not best or best[0][0] < 2.5:
        out += wiki_subjects(reason, did)[:2 - len(out)] if len(out) < 2 else []   # no spot clearly matches: ask Wikipedia
    return out
def wiki_subjects(reason, did):
    """Fallback for a reason whose subject is not one of the destination's spots: the English Wikipedia articles the reason's words
    find near the destination (an article with coordinates within 100 km of it, other than the destination itself)."""
    d = destination(did)
    if not d or not d['coords'] or not reason: return []
    q = place_query(' '.join(sorted(reason_words(reason))) + ' ' + d['name'], d['country'])
    st, r = api_json('https://en.wikipedia.org/w/api.php?' + urllib.parse.urlencode({'action': 'query', 'list': 'search', 'srsearch': q, 'srlimit': 8, 'format': 'json', 'formatversion': 2}))
    titles = [x['title'] for x in (r or {}).get('query', {}).get('search', []) if x['title'].lower() != d['name'].lower()]
    if not titles: return []
    st, r = api_json('https://en.wikipedia.org/w/api.php?' + urllib.parse.urlencode({'action': 'query', 'prop': 'coordinates', 'titles': '|'.join(titles), 'colimit': 20, 'format': 'json', 'formatversion': 2}))
    out = []
    for t in titles:
        pg = next((p for p in (r or {}).get('query', {}).get('pages', []) if p.get('title') == t), None)
        co = (pg or {}).get('coordinates', [None])[0]
        if co and hav(d['coords'], (co['lat'], co['lon'])) <= 100_000: out.append({'name': re.sub(r'\s*\([^)]*\)$', '', t), 'wiki': t, 'coords': (co['lat'], co['lon'])})
    return out
def subject_extras(subj, unresolved, country=None):
    """Commons category members and the Chinese-language title for one subject (Wikipedia → Wikidata → Commons category)."""
    cat, zh = None, None
    st, d = api_json('https://en.wikipedia.org/w/api.php?' + urllib.parse.urlencode({'action': 'query', 'prop': 'pageprops|langlinks', 'ppprop': 'wikibase_item', 'lllang': 'zh', 'redirects': 1, 'titles': subj['wiki'], 'format': 'json', 'formatversion': 2})) if subj['wiki'] else (None, {})
    if d is None: unresolved.append(f'wikipedia page of "{subj["wiki"]}": HTTP {st}'); return None, None
    for p in d.get('query', {}).get('pages', []):
        zh = (p.get('langlinks') or [{}])[0].get('title') or zh
        q = (p.get('pageprops') or {}).get('wikibase_item')
        if q:
            st, w = api_json(f'https://www.wikidata.org/w/api.php?action=wbgetentities&ids={q}&props=claims|sitelinks&format=json')
            if w is None: unresolved.append(f'wikidata {q}: HTTP {st}'); continue
            e = (w.get('entities') or {}).get(q, {})
            p373 = (e.get('claims', {}).get('P373') or [{}])[0].get('mainsnak', {}).get('datavalue', {}).get('value')
            cat = p373 or (e.get('sitelinks', {}).get('commonswiki', {}).get('title') or '').replace('Category:', '') or None
    if not cat:
        # no Wikipedia article or Wikidata link: look for a Commons category of that name ("Yancheng Ruins" has about 40 photos)
        st, d = commons({'action': 'query', 'list': 'search', 'srsearch': place_query(subj['name'], country), 'srnamespace': 14, 'srlimit': 5})
        ws = name_words(subj['name'])
        for r in (d or {}).get('query', {}).get('search', []):
            t = r['title'].replace('Category:', '')
            if ws and all(w in t.lower() for w in ws): cat = t; break
    return cat, zh
def category_files(cat, limit=70):
    """File titles in a Commons category and, one level down, its subcategories (a place's category often holds its views in them)."""
    files, subs = [], []
    for ct in ('file', 'subcat'):
        st, d = commons({'action': 'query', 'list': 'categorymembers', 'cmtitle': 'Category:' + cat, 'cmtype': ct, 'cmlimit': 120 if ct == 'file' else 6})
        if d is None: continue
        for m in d.get('query', {}).get('categorymembers', []):
            (files if ct == 'file' else subs).append(m['title'])
    for s in subs[:5]:
        st, d = commons({'action': 'query', 'list': 'categorymembers', 'cmtitle': s, 'cmtype': 'file', 'cmlimit': 30})
        if d is None: continue
        files += [m['title'] for m in d.get('query', {}).get('categorymembers', [])]
    return [f[5:] for f in files if f.startswith('File:')][:limit]

def fileinfo(titles):
    """Commons imageinfo for up to 50 File: titles at once."""
    out = {}
    for i in range(0, len(titles), 50):
        st, d = commons({'action': 'query', 'titles': '|'.join('File:' + t for t in titles[i:i + 50]), 'prop': 'imageinfo|coordinates|categories',
                         'iiprop': 'url|size|mime|extmetadata', 'iiurlwidth': 480, 'cllimit': 'max', 'clshow': '!hidden'})
        if not d: continue
        for p in d.get('query', {}).get('pages', []):
            if p.get('imageinfo'): out[p['title'][5:]] = p
    return out

def slot_context(sl):
    kind, _, rest = sl['slot'].partition(':')
    if kind == 'spot':
        s = spot(rest)
        if not s: return None
        d = destination(s['dest']) if s['dest'] else None
        quals = [x for x in [d and d['name'], s['country'] or (d and d['country'])] if x]
        country = s['country'] or (d and d['country'])
        return {'type': 'spot', 'name': s['name'], 'wiki': s['wiki'] or s['name'], 'coords': s['coords'], 'quals': quals, 'reason': None, 'country': country}
    did, _, part = rest.partition(':')
    d = destination(did)
    if not d: return None
    if part.startswith('why'):
        i = int(part[3:]) - 1
        reason = d['why'][i] if i < len(d['why']) else None
        return {'type': 'why', 'name': d['name'], 'wiki': d['name'], 'coords': d['coords'], 'quals': [d['country']], 'reason': reason, 'country': d['country'],
                'subjects': subjects_for(did, i, reason)}
    return {'type': 'header', 'name': d['name'], 'wiki': d['name'], 'coords': d['coords'], 'quals': [d['country']], 'reason': None, 'country': d['country']}

STOP = {'the', 'of', 'and', 'national', 'park', 'beach', 'reserve', 'lookout', 'point', 'head', 'bay', 'mount', 'lake', 'river', 'falls', 'island', 'big', 'new', 'old', 'north', 'south', 'east', 'west', 'museum', 'gallery', 'garden', 'gardens', 'walk', 'track', 'trail', 'town', 'village', 'house', 'hill', 'nature'}
def name_words(name):
    base = re.findall(r"[a-z']+", re.sub(r'\([^)]*\)', '', name.lower()))
    return [w for w in base if len(w) > 3 and w not in STOP] or [w for w in base if len(w) > 3]

SOURCES = json.load(open(os.path.join(os.path.dirname(__file__), 'photo-sources.json')))
GCACHE = os.path.join(CACHE, 'google'); os.makedirs(GCACHE, exist_ok=True)

def apify_token():
    if os.environ.get('APIFY_TOKEN'): return os.environ['APIFY_TOKEN']
    if os.path.exists('.env.local'):
        m = re.search(r'^APIFY_TOKEN=(.+)$', open('.env.local').read(), re.M)
        if m and 'paste-your-token' not in m.group(1): return m.group(1).strip()
    return None

def google_query(ctx):
    c = ctx.get('country')
    where = ' '.join(q for q in ctx['quals'] if q and q != c and q.lower() not in ctx['name'].lower())
    subj = [x['name'] for x in ctx.get('subjects') or []][:2]
    what = ' '.join(subj) + ' ' + ctx['name'] if subj else f"{ctx['reason']} {ctx['name']}" if ctx['reason'] else ctx['name']   # a why-visit photo is searched by its subject
    return place_query(f'{what} {where}'.strip(), c)   # always ends with the country: "Horsham, Australia

def google_results(queries, unresolved):
    """{query: [result]} from the cache (30 days), with one Apify call for the queries not cached. Billed per image."""
    out, todo = {}, []
    for q in queries:
        f = os.path.join(GCACHE, hashlib.sha1(q.encode()).hexdigest() + '.json')
        if os.path.exists(f) and time.time() - os.path.getmtime(f) < 30 * 86400: out[q] = json.load(open(f))
        else: todo.append(q)
    if not todo: return out
    token = apify_token()
    if not token:
        for q in todo: unresolved.setdefault(q, []).append('google images: no APIFY_TOKEN set')
        return out
    body = json.dumps({'queries': todo, 'maxResultsPerQuery': 50, 'gl': 'us', 'hl': 'en'}).encode()
    req = urllib.request.Request('https://api.apify.com/v2/acts/johnvc~google-images-api/run-sync-get-dataset-items?timeout=290',
                                 data=body, headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
    try:
        items = json.loads(urllib.request.urlopen(req, timeout=320).read())
    except Exception as e:
        for q in todo: unresolved.setdefault(q, []).append(f'google images: {e}')
        return out
    notice = next((x.get('message') for x in items if x.get('notice')), None)
    got = {}
    for x in items:
        if x.get('query'): got.setdefault(x['query'], []).append(x)
    for q in todo:
        if q in got:
            out[q] = got[q]
            json.dump(got[q], open(os.path.join(GCACHE, hashlib.sha1(q.encode()).hexdigest() + '.json'), 'w'))
        else:
            unresolved.setdefault(q, []).append('google images: ' + (notice or 'no results returned'))
    return out

def host(url):
    m = re.match(r'https?://([^/]+)', url or '')
    return (m.group(1).lower() if m else '').removeprefix('www.')

def commons_proven(items, ctx):
    """A Commons photo that proves the place by the same test as photo-prove.py, so the slot needs no Google search: a spot's
    photo from the Wikipedia lead image or Commons whose file title starts with the place's name and that is geotagged within
    300 m of the pin (stricter than photo-prove.py's test, since here it decides whether a slot is shown any other options). gather() has already required the rest of the proof: JPEG or PNG, at least the slot's minimum
    width, no excluded title or category, not dated before 2000, not grey. Headers and why-visit photos have no pin to prove
    against, so they always get the Google search. Returns the file, or None."""
    if ctx['type'] != 'spot': return None
    def flat(t): return re.sub(r'[^a-z0-9]+', ' ', unicodedata.normalize('NFKD', t or '').encode('ascii', 'ignore').decode().lower()).strip()
    name = flat(ctx['name'])
    for c in items:
        # The file title must START with the place's name ("Hagley Park New Zealand", "Christchurch Botanic Gardens 16"): a
        # title that only contains it is usually something else there or seen from it ("Totem Maori en Te Papa", "View from
        # the Sky Tower", "Devil's Home at Wai-O-Tapu"), and a geotag or category alone also covers a museum's exhibits.
        title = flat(re.sub(r'\.(jpe?g|png)$', '', c.get('file') or '', flags=re.I))
        if c['source'] in ('wikipedia-lead', 'commons-geo', 'commons-search') and c.get('dist_m') is not None and c['dist_m'] <= 300 \
                and name and title.startswith(name):
            return c['file']
    return None

def gather(sl, ctx, maxn, unresolved, google=None):
    titles, origin = [], {}
    def add(t, src):
        if t not in origin: titles.append(t); origin[t] = src
    # 1. The Wikipedia lead image, of the article about this place (resolve_wiki), never of a namesake elsewhere.
    wiki = resolve_wiki(ctx['wiki'], ctx.get('country'), ctx['coords'], unresolved)
    st, d = api_json('https://en.wikipedia.org/w/api.php?' + urllib.parse.urlencode({'action': 'query', 'prop': 'pageimages', 'piprop': 'name', 'redirects': 1, 'titles': wiki, 'format': 'json', 'formatversion': 2})) if wiki else (None, None)
    if wiki and d is None: unresolved.append(f'wikipedia lead image: HTTP {st}')
    elif d:
        for p in d.get('query', {}).get('pages', []):
            if p.get('pageimage'): add(p['pageimage'].replace('_', ' '), 'wikipedia-lead')
    # 2. Commons geosearch (spots) and name searches.
    if ctx['type'] == 'spot' and ctx['coords']:
        st, d = commons({'action': 'query', 'list': 'geosearch', 'gscoord': f"{ctx['coords'][0]}|{ctx['coords'][1]}", 'gsradius': 1500, 'gsnamespace': 6, 'gslimit': 40})
        if d is None: unresolved.append(f'commons geosearch: HTTP {st}')
        else:
            for g in d.get('query', {}).get('geosearch', []): add(g['title'][5:], 'commons-geo')
    base = ctx['reason'] or ctx['name']
    # every name search carries the country (a bare "Horsham" finds West Sussex); a destination qualifier is added to it
    c = ctx.get('country')
    queries = [place_query(f'"{ctx["name"]}" {q}' if q != c else f'"{ctx["name"]}"', c) for q in ctx['quals'][:2]] or [place_query(f'"{ctx["name"]}"', c)]
    if ctx['reason']: queries.insert(0, place_query(f'{ctx["name"]} {ctx["reason"]}', c))
    for q in queries:
        st, d = commons({'action': 'query', 'list': 'search', 'srsearch': q + ' filetype:bitmap', 'srnamespace': 6, 'srlimit': 20})
        if d is None: unresolved.append(f'commons search "{q}": HTTP {st}'); continue
        for r in d.get('query', {}).get('search', []): add(r['title'][5:], 'commons-search')
    # 3. Why-visit slots: the subject(s) the reason is about (see subjects_for): Wikipedia lead image, Commons geosearch round the
    #    subject's pin, its Commons category, and name searches in English and in Chinese.
    cat_titles = set()
    for sj in ctx.get('subjects') or []:
        sj = {**sj, 'wiki': resolve_wiki(sj['wiki'], ctx.get('country'), sj.get('coords') or ctx['coords'], unresolved)}
        if not sj['wiki']: sj['wiki'] = None
        st, d = api_json('https://en.wikipedia.org/w/api.php?' + urllib.parse.urlencode({'action': 'query', 'prop': 'pageimages', 'piprop': 'name', 'redirects': 1, 'titles': sj['wiki'], 'format': 'json', 'formatversion': 2})) if sj['wiki'] else (None, None)
        for p in (d or {}).get('query', {}).get('pages', []):
            if p.get('pageimage'): add(p['pageimage'].replace('_', ' '), 'subject-lead')
        if sj.get('coords'):
            st, d = commons({'action': 'query', 'list': 'geosearch', 'gscoord': f"{sj['coords'][0]}|{sj['coords'][1]}", 'gsradius': 1500, 'gsnamespace': 6, 'gslimit': 40})
            if d is None: unresolved.append(f'commons geosearch for "{sj["name"]}": HTTP {st}')
            else:
                for g in d.get('query', {}).get('geosearch', []): add(g['title'][5:], 'commons-geo')
        cat, zh = subject_extras(sj, unresolved, ctx.get('country')) if sj['wiki'] or sj.get('recorded') else (None, None)
        if cat:
            for t in category_files(cat):
                add(t, 'commons-category')
                if sj.get('recorded'): cat_titles.add(t)   # a recorded subject's category names the place; a guessed one only adds candidates
        for q in [place_query(f'"{sj["name"]}"', ctx.get('country'))] + ([zh] if zh else []):
            st, d = commons({'action': 'query', 'list': 'search', 'srsearch': q + ' filetype:bitmap', 'srnamespace': 6, 'srlimit': 20})
            if d is None: unresolved.append(f'commons search "{q}": HTTP {st}'); continue
            for r in d.get('query', {}).get('search', []): add(r['title'][5:], 'commons-search')
    web = []
    for r in google or []:
        img, page = r.get('imageUrl') or '', r.get('link') or ''
        m = re.search(r'upload\.wikimedia\.org/wikipedia/commons/(?:thumb/)?[0-9a-f]/[0-9a-f]{2}/([^/?]+)', img) or re.search(r'commons\.wikimedia\.org/wiki/File:([^?#]+)', page)
        if m: add(urllib.parse.unquote(m.group(1)).replace('_', ' '), 'google-commons'); continue
        h = host(page)
        if not h or any(x in h for x in SOURCES['excluded']) or 'wikipedia.org' in h or 'wikimedia.org' in h: continue
        if (r.get('imageWidth') or 0) < MIN_W[ctx['type']] or BAD.search(img.rsplit('/', 1)[-1]): continue
        official = any(h == d or h.endswith('.' + d) for d in SOURCES['official_with_permission'])
        web.append({'url': img, 'page': page, 'width': r.get('imageWidth'), 'height': r.get('imageHeight'),
                    'licence': 'official photo, used with permission' if official else 'web photo, permission not confirmed',
                    'by': h, 'title': r.get('title'), 'date': '', 'dist_m': None, 'source': 'google-official' if official else 'google',
                    'named': all(w in (r.get('title') or '').lower() for w in name_words(ctx['name'])),
                    'thumb_url': r.get('thumbnailUrl') or img})
    web = sorted(web, key=lambda c: c['source'] != 'google-official')[:8]   # keeps Google's order within each group
    info = fileinfo(titles)
    cands, minw = [], MIN_W[ctx['type']]
    for t in titles:
        p = info.get(t)
        if not p: continue
        ii = p['imageinfo'][0]; md = ii.get('extmetadata', {})
        cats = ' '.join(c['title'] for c in p.get('categories', []))
        if ii.get('mime') not in ('image/jpeg', 'image/png') or ii.get('width', 0) < minw: continue
        if re.search(r'\bNC\b|non-?commercial', md.get('LicenseShortName', {}).get('value', ''), re.I): continue
        if BAD.search(t) or BAD.search(cats): continue
        date = re.sub('<[^>]+>', '', md.get('DateTimeOriginal', {}).get('value', '') or md.get('DateTime', {}).get('value', ''))
        yr = re.search(r'(1[5-9]\d\d|20\d\d)', date)
        if yr and int(yr.group(1)) < 2000: continue
        text = ' '.join([t, cats, md.get('ImageDescription', {}).get('value', ''), md.get('ObjectName', {}).get('value', '')]).lower()
        rec = [sj for sj in ctx.get('subjects') or [] if sj.get('recorded')]
        # a why-visit photo with recorded subjects is "named" by them (or by their category), not by the destination's name
        named = (any(all(w in text for w in name_words(sj['name'])) for sj in rec) or t in cat_titles) if rec else all(w in text for w in name_words(ctx['name']))
        co = p['coordinates'][0] if p.get('coordinates') else None
        dist = int(hav(ctx['coords'], (co['lat'], co['lon']))) if co and ctx['coords'] else None
        # Geotagged far from the place: another place of the same name (Sovereign Hill's Red Hill Road for Canberra's Red Hill).
        if dist is not None and dist > (25_000 if ctx['type'] == 'spot' else 150_000): continue
        cands.append({'file': t, 'page': ii.get('descriptionurl'), 'width': ii['width'], 'height': ii['height'],
                      'licence': re.sub('<[^>]+>', '', md.get('LicenseShortName', {}).get('value', '')),
                      'by': re.sub('<[^>]+>', '', md.get('Artist', {}).get('value', ''))[:80], 'date': (yr.group(1) if yr else ''),
                      'dist_m': dist, 'source': origin[t], 'named': named or origin[t] == 'google-commons', 'thumb_url': ii.get('thumburl')})
    cands += web
    # Ranked: the lead image, then photos that NAME the place (title, categories or description), nearest geotag first, then
    # at most four unnamed photos found only by their geotag (a geosearch also returns the cars, schools and offices nearby).
    seen, out, unnamed, n_commons = set(), [], 0, 0
    def rank(c):
        s = c['source']
        g = (0 if s == 'wikipedia-lead' else 2 if s == 'google-official' else 4 if s == 'google' else 1 if c['named'] else 3)
        return (g, c['dist_m'] if c['dist_m'] is not None else 10 ** 7)
    cands.sort(key=rank)   # a stable sort, so Google hits keep Google's order within their group
    for c in cands:
        k = c.get('file') or c.get('url')
        if k in seen: continue
        seen.add(k)
        is_web = c['source'] in ('google', 'google-official')
        if not is_web and n_commons >= maxn: continue   # Commons keeps its own --max; Google's (at most 8) come on top
        if c['source'] in ('commons-geo', 'commons-search') and not c['named']:
            if unnamed >= 4: continue
            unnamed += 1
        st, raw = get(c['thumb_url'], binary=True)
        if raw is None: unresolved.append(f'thumbnail {k}: HTTP {st}'); continue
        try:
            im = Image.open(io.BytesIO(raw)).convert('RGB')
        except Exception:
            unresolved.append(f'thumbnail {k}: not an image'); continue
        hsv = im.resize((64, 48)).convert('HSV')
        if sum(p[1] for p in hsv.getdata()) / (255 * 64 * 48) <= 0.08: continue   # near-grey scan
        c['thumb'] = os.path.join(CACHE, 'thumbs', hashlib.sha1(c['thumb_url'].encode()).hexdigest() + '.jpg')
        del c['thumb_url']
        out.append(c)
        n_commons += 0 if is_web else 1
    for i, c in enumerate(out, 1): c['n'] = i
    return out

def sheet(items, path, label):
    """A numbered grid: each tile is the photo with its number, width, licence and distance from the pin."""
    if not items: return
    W, H, cols = 320, 240, 4
    rows = (len(items) + cols - 1) // cols
    im = Image.new('RGB', (cols * W, rows * (H + 28)), 'white'); dr = ImageDraw.Draw(im)
    font = ImageFont.load_default()
    for i, it in enumerate(items):
        x, y = (i % cols) * W, (i // cols) * (H + 28)
        try:
            t = Image.open(it['thumb']).convert('RGB'); t.thumbnail((W - 6, H - 6))
            im.paste(t, (x + (W - t.width) // 2, y + (H - t.height) // 2))
        except Exception: pass
        dr.text((x + 6, y + H + 2), label(it)[:52], fill='black', font=font)
        dr.rectangle([x + 4, y + 4, x + 30, y + 22], fill='black'); dr.text((x + 9, y + 7), str(it.get('n', i + 1)), fill='white', font=font)
    im.save(path, quality=82)

def main():
    a = sys.argv[1:]
    if not a: print(__doc__); sys.exit(1)
    gdir = a[0]
    maxn = int(a[a.index('--max') + 1]) if '--max' in a else 10
    only = set(a[a.index('--slots') + 1].split(',')) if '--slots' in a else None
    force = '--force' in a
    task = json.load(open(os.path.join(gdir, 'task.json')))
    cpath = os.path.join(gdir, 'candidates.json')
    cands = json.load(open(cpath)) if os.path.exists(cpath) else {}
    os.makedirs(os.path.join(gdir, 'sheets'), exist_ok=True)
    unresolved_all = cands.get('_unresolved', {})
    n_slots = n_c = n_empty = 0
    google_all = '--google-all' in a
    skipped_all = cands.get('_google_skipped', {})
    todo = [sl for sl in task['slots'] if sl['status'] == 'search' and not (only and sl['slot'] not in only)
            and (sl['slot'] not in cands or force or sl['slot'] in unresolved_all)]
    ctxs = {sl['slot']: slot_context(sl) for sl in todo}
    # Commons first: the Wikipedia lead image and Commons for every slot, and Google Images (billed per image) only for the
    # slots where Commons has no proven photo of the place (commons_proven). The second gather below re-reads Commons from the
    # on-disk cache, so it costs no extra requests.
    first, skip = {}, {}
    for sl in todo:
        ctx = ctxs.get(sl['slot'])
        if not ctx: continue
        un = []
        items = gather(sl, ctx, max(maxn, 14) if ctx.get('subjects') else maxn, un, None)
        first[sl['slot']] = (items, un)
        proof = None if google_all else commons_proven(items, ctx)
        if proof: skip[sl['slot']] = proof
    gun = {}
    gres = {} if '--no-google' in a else google_results(sorted({google_query(c) for s, c in ctxs.items() if c and s not in skip}), gun)
    for sl in task['slots']:
        if sl['status'] != 'search' or (only and sl['slot'] not in only): continue
        if sl['slot'] in cands and not force and sl['slot'] not in unresolved_all: continue
        ctx = ctxs.get(sl['slot']) or slot_context(sl)
        if not ctx: unresolved_all[sl['slot']] = ['place not found in src/data']; continue
        if sl['slot'] in skip:
            items, un = first[sl['slot']]
            skipped_all[sl['slot']] = {'proven_by': skip[sl['slot']], 'on': time.strftime('%Y-%m-%d')}
        else:
            q = google_query(ctx)
            un = list(gun.get(q, []))
            items = gather(sl, ctx, max(maxn, 14) if ctx.get('subjects') else maxn, un, gres.get(q))
            skipped_all.pop(sl['slot'], None)
        cands[sl['slot']] = items
        if un: unresolved_all[sl['slot']] = un
        else: unresolved_all.pop(sl['slot'], None)
        safe = re.sub(r'[^a-z0-9]+', '-', sl['slot'].lower())
        sheet(items, os.path.join(gdir, 'sheets', safe + '.jpg'),
              lambda it: f"{it['width']}px {it['by'][:22]} {it['source']}" if it['source'].startswith('google') and it['source'] != 'google-commons'
                         else f"{it['width']}px {it['licence'][:12]} {(str(it['dist_m']) + 'm') if it['dist_m'] is not None else ''} {it['source'][:14]}")
        n_slots += 1; n_c += len(items); n_empty += 0 if items else 1
    # The current photos of the confirm slots, on one sheet for the first judge.
    conf = []
    for sl in task['slots']:
        if sl['status'] != 'confirm' or not (sl.get('current') or {}).get('file') or sl['current']['file'].startswith('external:'): continue
        p = fileinfo([sl['current']['file']]).get(sl['current']['file'])
        if not p: continue
        ii = p['imageinfo'][0]
        st, raw = get(ii.get('thumburl'), binary=True)
        if raw is None: continue
        conf.append({'n': len(conf) + 1, 'slot': sl['slot'], 'width': ii['width'],
                     'thumb': os.path.join(CACHE, 'thumbs', hashlib.sha1(ii['thumburl'].encode()).hexdigest() + '.jpg')})
    sheet(conf, os.path.join(gdir, 'sheets', 'confirm.jpg'), lambda it: f"{it['slot'][5:]} {it['width']}px")
    if conf: cands['_confirm_sheet'] = [{'n': c['n'], 'slot': c['slot']} for c in conf]
    cands['_unresolved'] = unresolved_all
    cands['_google_skipped'] = skipped_all
    json.dump(cands, open(cpath, 'w'), indent=1, ensure_ascii=False)
    print(f'{gdir}: {n_slots} search slots, {n_c} candidates, {n_empty} with none, {len(skip)} proven on Commons (no Google search), {len(unresolved_all)} with unresolved sources, {len(conf)} confirm photos on sheets/confirm.jpg')

if __name__ == '__main__':
    main()
