// Builds src/data/imageManifest.json: for every destination, spot and country the app shows a photo
// for, which Wikimedia image to use, so the app can build image URLs locally instead of asking
// Wikipedia's API on every launch.
//
// Run from the project root (needs network; tsx is fetched on demand, it isn't a project dependency):
//   npx tsx scripts/build-image-manifest.ts            incremental (default): only new or changed entries
//   npx tsx scripts/build-image-manifest.ts --verify   incremental lookups, but re-check every image URL
//   npx tsx scripts/build-image-manifest.ts --full     look up and verify everything from scratch
//
// Incremental: an entry already in the manifest is kept as it is unless what decides its photo changed — a
// hand-picked override added, changed or removed (tracked in scripts/image-manifest.sigs.json) — or it had no
// photo last time. Only the rest go to Wikimedia, so a normal rebuild takes seconds, not the ~30 minutes of a
// full one. The one thing it cannot see is a Wikipedia article's own lead image changing underneath an
// unchanged entry; run --full now and then (monthly is plenty) to pick that up.
//
// Resolution deliberately mirrors utils/photoCache.ts's fetchWikiThumbnail — hand-picked override
// first, then exact article title, then full-text search — so the manifest picks the same photo the
// app has been showing. Re-run it after adding a destination/spot or an image override.
//
// Kind to the API: the MediaWiki API takes up to 50 titles per query, so the override and exact-title
// lookups are sent in batches (a handful of requests instead of hundreds; sending one per title got the
// script rate-limited), only the titles that miss both fall back to a per-title search, everything is
// sequential with a minimum gap and Retry-After honoured, and a batch that still fails after retries
// aborts the run — a failed request is never recorded as "this place has no photo".

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { DESTINATIONS } from '../src/data/destinations';
import { SPOTS, spotPhotoTitle, spotCountry, spotDestination } from '../src/data/spots';
import { NO_PHOTO, WIKI_IMAGE_OVERRIDES } from '../src/data/imageOverrides';
import { manifestKey, buildThumbUrl, THUMB_STEPS, type ManifestEntry } from '../src/utils/imageUrl';
import { checkCuratedHeaders, checkHeaderDimensions } from './destination-header-policy';

const UA = 'IntrepidApp-ImageManifest/1.0 (personal hobby project)';   // Wikimedia asks for a descriptive UA
const TEMPLATE_WIDTH = 960;
const MIN_GAP_MS = 1500;         // between any two API calls
const VERIFY_GAP_MS = 300;       // between image-URL checks
const BATCH = 50;                // titles per pageimages query (the API's limit)
const META_BATCH = 25;           // titles per imageinfo+extmetadata query (larger responses)

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// One global pacing gate: every request waits its turn and leaves at least `gap` ms after the previous one.
let nextSlot = 0;
async function pace(gap: number) {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + gap;
  if (at > now) await sleep(at - now);
}

class RequestFailed extends Error {}

// Returns parsed JSON, or throws RequestFailed after exhausting retries.
async function getJson(url: string): Promise<any> {
  let lastErr = 'unknown';
  for (let attempt = 0; attempt < 8; attempt++) {
    await pace(MIN_GAP_MS);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA } });
      if (res.status === 429 || res.status >= 500) {
        const hint = Number(res.headers.get('retry-after'));
        const wait = Math.max(Number.isFinite(hint) ? hint * 1000 + 500 : 0, 2000 * (attempt + 1));
        lastErr = `HTTP ${res.status}`;
        console.log(`  … ${lastErr}, waiting ${Math.round(wait / 1000)}s`);
        nextSlot = Math.max(nextSlot, Date.now() + wait);
        continue;
      }
      return await res.json();
    } catch (e) {
      lastErr = String(e);
      nextSlot = Math.max(nextSlot, Date.now() + 1000 * (attempt + 1));
    }
  }
  throw new RequestFailed(`${lastErr} for ${url.slice(0, 140)}`);
}

const enc = (titles: string[]) => titles.map(encodeURIComponent).join('%7C');

// Queries `titles` in batches and returns page-by-requested-title. The API normalises titles (underscores to
// spaces, first letter upper-cased) and reports that in `query.normalized`; that mapping is undone here so
// callers can look pages up by exactly what they asked for. Redirects are deliberately NOT followed, to match
// the app's own single-title request.
async function queryPages(host: string, props: string, titles: string[], size: number): Promise<Map<string, any>> {
  const out = new Map<string, any>();
  for (let i = 0; i < titles.length; i += size) {
    const chunk = titles.slice(i, i + size);
    const data = await getJson(`https://${host}/w/api.php?action=query&titles=${enc(chunk)}&${props}&format=json&origin=*`);
    const norm = new Map<string, string>((data?.query?.normalized ?? []).map((n: any) => [n.from, n.to]));
    const byTitle = new Map<string, any>(Object.values(data?.query?.pages ?? {}).map((p: any) => [p.title, p]));
    for (const t of chunk) out.set(t, byTitle.get(norm.get(t) ?? t));
  }
  return out;
}

interface Hit { source: string; file: string }

// ── Right place, right country ──────────────────────────────────────────────────────────────────────────────────
// A bare name is not a place: "Horsham" is the English town, "Lorne" a TV producer, "Portland" Oregon, "Ararat" the
// mountain in Turkey. Every destination and spot photo found by a Wikipedia lookup (an article's lead image, not a
// hand-picked override) must come from an article about the place itself: the article's coordinates are within
// PLACE_RADIUS_KM of the place's pin, or, for an article with no coordinates, its introduction names the place's
// country. An exact-title article that fails falls through to a search for "<name>, <country>", and a search result
// must pass the same test. A place nothing passes for gets no photo rather than another place's (IMAGES.md, check 1).
type Place = { country: string; lat: number; lon: number; hints: string[] };   // hints: the country, and a spot's destination
const PLACE_RADIUS_KM = 200;
const placeOf = new Map<string, Place>();
for (const d of DESTINATIONS) if (!placeOf.has(d.name)) placeOf.set(d.name, { country: d.country, lat: d.coordinates.latitude, lon: d.coordinates.longitude, hints: [d.country] });
for (const s of SPOTS) {
  const t = spotPhotoTitle(s);
  const country = spotCountry(s);
  const dest = spotDestination(s)?.name;
  if (country && !placeOf.has(t)) placeOf.set(t, { country, lat: s.coordinates.latitude, lon: s.coordinates.longitude, hints: dest ? [country, dest] : [country] });
}
const km = (a: number, b: number, c: number, d: number) => {
  const r = Math.PI / 180, x = Math.sin((c - a) * r / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
};
// Whether a Wikipedia page (with prop=coordinates and, where it has none, prop=extracts) is about `place`.
function inPlace(page: any, place: Place | undefined): boolean {
  if (!place) return true;                                 // a country's own name: nothing to confuse it with
  const co = page?.coordinates?.[0];
  if (co) return km(place.lat, place.lon, co.lat, co.lon) <= PLACE_RADIUS_KM;
  return typeof page?.extract === 'string' && place.hints.some(h => page.extract.includes(h));   // "Belconnen Arts Centre … in Canberra"
}
// The search query for a place: its name followed by its country ("Horsham, Australia"), never the bare name.
const placeQuery = (title: string, place: Place | undefined, context?: string) =>
  [title, context, place && !title.includes(place.country) && context !== place.country ? place.country : undefined].filter(Boolean).join(', ');
const EXTRACT = 'exintro=1&explaintext=1&exchars=600';

// A lead image that is a map, flag, logo or other drawing is never a place's photo (IMAGES.md, "Every photo"): a shire
// map for Surf Coast, an island-group map for the Whitsundays, a zoo's logo. Such a place gets no default photo.
// Countries are exempt: their flag is what the app shows for them.
const DIAGRAM = /\.svg|(^|[_\s(-])(maps?|locator|location|logo|flag|coat[_\s]of[_\s]arms|diagram)([_\s.),-]|$)|map\.(png|jpe?g|gif)$|^locat(ion|or)/i;
const isDiagram = (file: string) => DIAGRAM.test(decodeURIComponent(file));

// Where a name's own article title redirects ("Marokopa Falls" → "Marokopa River", "Wineglass Bay" → "Freycinet National
// Park"): Wikipedia's editors have said that article covers the place, so a search hit on it is the place's article.
const redirectTo = new Map<string, string>();
async function loadRedirects(titles: string[]) {
  for (let i = 0; i < titles.length; i += BATCH) {
    const data = await getJson(`https://en.wikipedia.org/w/api.php?action=query&titles=${enc(titles.slice(i, i + BATCH))}&redirects=1&format=json&origin=*`);
    const norm = new Map<string, string>((data?.query?.normalized ?? []).map((n: any) => [n.to, n.from]));
    for (const r of data?.query?.redirects ?? []) redirectTo.set(norm.get(r.from) ?? r.from, r.to);
  }
}

async function viaSearch(query: string, place: Place | undefined, name: string): Promise<Hit | null> {
  const data = await getJson(
    `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(query)}` +
    `&gsrlimit=5&prop=pageimages|coordinates|extracts&piprop=thumbnail|name&colimit=max&exlimit=max&${EXTRACT}` +
    `&format=json&pithumbsize=${TEMPLATE_WIDTH}&origin=*`);
  const pages = data?.query?.pages;
  if (!pages) return null;
  // Results come back keyed by page id, not in relevance order — re-sort by the API's own `index`.
  const ordered = (Object.values(pages) as any[]).sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0));
  for (const p of ordered) if (p?.thumbnail?.source && p?.pageimage && !(place && isDiagram(p.pageimage)) && inPlace(p, place) && (sameName(p.title, name) || p.title === redirectTo.get(name))) return { source: p.thumbnail.source, file: p.pageimage };
  return null;
}

// Whether a search result's article is about the named thing, not a neighbour or namesake that merely shares the
// country ("Cathedral Cave" → "Nick Cave", "Auckland Point" → "Auckland FC", "Hokianga Sand Dunes" → "Lake Taupō").
// Every distinctive word of the name must be in the article's title ("The Louvre" → "Louvre", "Prado Museum" →
// "Museo del Prado", "Whitsundays" → "Whitsunday Islands"), or every distinctive word of a title of two or more such
// words must be in the name ("Hell's Gate (New Zealand)" for "Hell's Gate Geothermal Park and Mud Spa"). Words that
// titles commonly drop (the, of, museum, gallery, shrine…) are not distinctive; feature words (cave, point, beach, bay)
// are. A stand-in is never a photo of the place (IMAGES.md), so a place no title matches gets no photo.
const NOT_DISTINCTIVE = new Set(['the', 'of', 'and', 'a', 'de', 'del', 'la', 'le', 'di', 'museum', 'museo', 'musee',
  'gallery', 'galleria', 'village', 'district', 'shrine', 'temple', 'church', 'basilica', 'old', 'town', 'area',
  'scenic', 'centre', 'center', 'new', 'zealand', 'australia', 'fortress', 'wharf']);
const words = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/\s*\(.*?\)\s*/g, ' ').split(',')[0].replace(/[’']/g, "'").split(/[^a-z0-9']+/)
  .map(w => w.replace(/'s$/, '').replace(/s$/, '')).filter(w => w && !NOT_DISTINCTIVE.has(w));
function sameName(title: string, name: string): boolean {
  const t = new Set(words(title)), n = new Set(words(name));
  if (!t.size || !n.size) return false;
  if ([...t].join('') === [...n].join('')) return true;   // "Waiotapu" for "Wai-O-Tapu"
  if ([...n].every(w => t.has(w))) return true;
  return t.size >= 2 && [...t].every(w => n.has(w));
}

// ── File metadata: original URL/size (a thumbnail can't be wider than the source) + credit ─────

const stripHtml = (s?: string) => (s ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim() || undefined;
type FileInfo = { o: string; ow: number; oh: number; credit: ManifestEntry['credit'] };

function toFileInfo(page: any): FileInfo | null {
  const info = page?.imageinfo?.[0];
  if (!info?.url) return null;
  const m = info.extmetadata ?? {};
  return {
    o: info.url as string,
    ow: (info.width as number) ?? 0,
    oh: (info.height as number) ?? 0,
    credit: {
      by: stripHtml(m.Artist?.value),
      license: stripHtml(m.LicenseShortName?.value),
      licenseUrl: m.LicenseUrl?.value as string | undefined,
      page: info.descriptionurl as string | undefined,
    },
  };
}

async function fileInfos(files: string[]): Promise<Map<string, FileInfo | null>> {
  const props = 'prop=imageinfo&iiprop=url|size|extmetadata';
  const titles = files.map(f => 'File:' + f);
  const out = new Map<string, FileInfo | null>();
  const onCommons = await queryPages('commons.wikimedia.org', props, titles, META_BATCH);
  const missing: string[] = [];
  for (const f of files) {
    const info = toFileInfo(onCommons.get('File:' + f));
    if (info) out.set(f, info); else missing.push(f);
  }
  if (missing.length) {                                   // locally-hosted (non-Commons) files live on the wiki itself
    const onWiki = await queryPages('en.wikipedia.org', props, missing.map(f => 'File:' + f), META_BATCH);
    for (const f of missing) out.set(f, toFileInfo(onWiki.get('File:' + f)));
  }
  return out;
}

// Turns "…/960px-File.jpg?utm=…" into a template with {w}, or null when the API handed back the
// original (which happens when the source is narrower than the width asked for).
function toTemplate(source: string): string | null {
  const clean = source.split('?')[0];
  const m = clean.match(/^(.*\/)(\d+)px-(.*)$/);
  return m ? `${m[1]}{w}px-${m[3]}` : null;
}

// ── What the app looks up ──────────────────────────────────────────────────────────────────────

const lookups = new Map<string, { title: string; context?: string }>();
const want = (title: string, context?: string) => lookups.set(manifestKey(title, context), { title, context });

for (const d of DESTINATIONS) want(d.name);
for (const s of SPOTS) if (!NO_PHOTO.has(spotPhotoTitle(s))) want(spotPhotoTitle(s));   // NO_PHOTO: deliberately photoless
const countries = [...new Set(DESTINATIONS.map(d => d.country))];
for (const c of countries) {
  want(c);                                            // country name on its own (pills, fallback header)
  // Country sheet header: the country's top destination's photo, looked up with the country as context.
  const top = DESTINATIONS
    .filter(d => d.country === c)
    .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name))[0];
  if (top) want(top.name, c);
}

async function main() {
  const started = Date.now();

  // Every destination needs a hand-picked header image (see destination-header-policy.ts / IMAGES.md).
  // Checked before any network work, so a new destination can't slip into the manifest with whatever
  // photo happens to lead its Wikipedia article.
  const headerCheck = checkCuratedHeaders();
  for (const w of headerCheck.warnings) console.warn(`warning: ${w}`);
  if (headerCheck.errors.length) {
    for (const e of headerCheck.errors) console.error(`error: ${e}`);
    console.error('ABORTED — no manifest written. Give these destinations a hand-picked header image first.');
    process.exit(1);
  }

  const overrides = WIKI_IMAGE_OVERRIDES as Record<string, string>;
  const full = process.argv.includes('--full');
  const verifyAll = full || process.argv.includes('--verify');
  const keys = [...lookups.keys()].sort();
  // Hand-picked Commons files (destination.whyVisitPhotos), keyed "File:<name>" — these name an exact file
  // rather than an article, so they skip the override/exact/search steps entirely.
  const whyFiles = [...new Set(DESTINATIONS.flatMap(d => d.whyVisitPhotos ?? []))].filter(Boolean);   // "" = no photo yet
  for (const f of whyFiles) keys.push('File:' + f);

  // What decides each key's photo: an override file, a named file, or the article's default lead image.
  const sigOf = (key: string): string => {
    if (key.startsWith('File:')) return 'f';
    const o = overrides[lookups.get(key)?.title ?? key];
    return o ? `o:${o}` : 'd:place4';   // d:place4 = default lead image, checked to be the right place (inPlace) and, from a search, the right name (sameName)
  };
  const OUT = process.env.MANIFEST_OUT ?? resolvePath(process.cwd(), 'src/data/imageManifest.json');
  const SIGS = resolvePath(process.cwd(), 'scripts/image-manifest.sigs.json');
  const read = (path: string): any => { try { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null; } catch { return null; } };
  const old = full ? null : read(OUT);
  const oldEntries: Record<string, ManifestEntry> = old?.entries ?? {};
  const oldSigs: Record<string, string> = full ? {} : (read(SIGS) ?? {});
  const stepsSame = !old || JSON.stringify(old.steps) === JSON.stringify(THUMB_STEPS);
  // The Commons file an existing entry points at, from its credit page ("…/wiki/File:Name.jpg").
  const fileOf = (e: ManifestEntry) => {
    const m = e.credit?.page?.match(/\/wiki\/File:([^?#]+)/);
    return m ? decodeURIComponent(m[1]).replace(/_/g, ' ') : undefined;
  };
  const reusable = (key: string): boolean => {
    const e = oldEntries[key];
    if (full || !stepsSame || !e) return false;
    const sig = sigOf(key);
    // Entries written before signatures were tracked: an overridden title is trusted only if its entry really
    // points at the override file; anything else is assumed to be the default lead image (what it was).
    const had = oldSigs[key] ?? (sig.startsWith('o:') ? (fileOf(e) === sig.slice(2).replace(/_/g, ' ') ? sig : undefined) : sig);
    return had === sig;
  };
  const reused = new Set(keys.filter(reusable));
  const todo = keys.filter(k => !reused.has(k));
  const titles = [...new Set(todo.filter(k => !k.startsWith('File:')).map(k => lookups.get(k)!.title))];
  console.log(`${keys.length} lookups: ${reused.size} reused from the manifest, ${todo.length} to look up`
    + (full ? ' (--full)' : '') + '.');

  // A. Hand-picked overrides, one batched Commons query for all of them.
  const overrideTitles = titles.filter(t => overrides[t]);
  const overridePages = await queryPages(
    'commons.wikimedia.org', `prop=imageinfo&iiprop=url&iiurlwidth=${TEMPLATE_WIDTH}`,
    overrideTitles.map(t => 'File:' + overrides[t]), BATCH);
  const byTitle = new Map<string, Hit>();
  for (const t of overrideTitles) {
    const url = overridePages.get('File:' + overrides[t])?.imageinfo?.[0]?.thumburl;
    if (url) byTitle.set(t, { source: url, file: overrides[t] });
  }
  console.log(`A. overrides: ${byTitle.size}/${overrideTitles.length} resolved`);

  // B. Exact article title, batched, for everything the overrides didn't settle, kept only when the article is about the
  //    place itself (inPlace): the bare title "Horsham" is the English town, not Horsham in Victoria.
  const exactTitles = titles.filter(t => !byTitle.has(t));
  const exactPages = await queryPages(
    'en.wikipedia.org', `prop=pageimages|coordinates&piprop=thumbnail|name&colimit=max&pithumbsize=${TEMPLATE_WIDTH}`, exactTitles, BATCH);
  const noCoords = exactTitles.filter(t => { const p = exactPages.get(t); return p?.thumbnail && !p?.coordinates && placeOf.has(t); });
  const extracts = await queryPages('en.wikipedia.org', `prop=extracts&exlimit=max&${EXTRACT}`, noCoords, 20);
  const wrongPlace: string[] = [];
  for (const t of exactTitles) {
    const p = exactPages.get(t);
    if (!p?.thumbnail?.source || !p?.pageimage) continue;
    if (placeOf.has(t) && isDiagram(p.pageimage)) continue;   // a map or logo: search for a photo instead
    if (!inPlace({ ...p, extract: extracts.get(t)?.extract }, placeOf.get(t))) { wrongPlace.push(t); continue; }
    byTitle.set(t, { source: p.thumbnail.source, file: p.pageimage });
  }
  console.log(`B. exact title: ${exactTitles.filter(t => byTitle.has(t)).length}/${exactTitles.length} resolved`
    + (wrongPlace.length ? `; ${wrongPlace.length} articles were another place, searched with the country instead` : ''));

  // C. Full-text search for what's still unresolved, one query per (title, context) the app actually makes.
  const hitFor = new Map<string, Hit>();                  // manifest key -> hit
  const needSearch: string[] = [];
  for (const key of todo.filter(k => !k.startsWith('File:'))) {
    const { title } = lookups.get(key)!;
    const settled = byTitle.get(title);
    if (settled) hitFor.set(key, settled); else needSearch.push(key);
  }
  await loadRedirects([...new Set(needSearch.map(k => lookups.get(k)!.title))]);
  let searched = 0;
  for (const key of needSearch) {
    const { title, context } = lookups.get(key)!;
    const hit = await viaSearch(placeQuery(title, placeOf.get(title), context), placeOf.get(title), title);
    if (hit) hitFor.set(key, hit);
    if (++searched % 10 === 0) console.log(`  search ${searched}/${needSearch.length}`);
  }
  console.log(`C. search: ${needSearch.filter(k => hitFor.has(k)).length}/${needSearch.length} resolved`);

  // C2. The why-visit files that still need resolving (see above).
  const newWhy = whyFiles.filter(f => todo.includes('File:' + f));
  const whyPages = await queryPages(
    'commons.wikimedia.org', `prop=imageinfo&iiprop=url&iiurlwidth=${TEMPLATE_WIDTH}`,
    newWhy.map(f => 'File:' + f), BATCH);
  for (const f of newWhy) {
    const key = 'File:' + f;
    const url = whyPages.get(key)?.imageinfo?.[0]?.thumburl;
    if (url) hitFor.set(key, { source: url, file: f });
  }
  console.log(`C2. why-visit files: ${newWhy.filter(f => hitFor.has('File:' + f)).length}/${newWhy.length} resolved`);

  // D. File metadata (size + credit) for every distinct photo picked, batched.
  // Plus every destination's header file, so the header size/shape check below still covers all of them even
  // when their entries were reused (the manifest keeps a width but not a height).
  const headerFiles = DESTINATIONS.map(d => overrides[d.name]).filter(Boolean);
  const files = [...new Set([...[...hitFor.values()].map(h => h.file), ...headerFiles])];
  const infos = await fileInfos(files);
  console.log(`D. file info: ${[...infos.values()].filter(Boolean).length}/${files.length} resolved`);

  // Hand-picked destination headers that are too small, or too wide/tall for the phone's near-square
  // header crop. Reported (not fatal) so the photo can be swapped — see destination-header-policy.ts.
  const headerProblems = checkHeaderDimensions(file => {
    const info = infos.get(file);
    return info ? { w: info.ow, h: info.oh } : undefined;
  });

  const entries: Record<string, ManifestEntry> = {};
  const missing: string[] = [];                           // the API answered, and there is no usable photo
  for (const key of keys) {
    if (reused.has(key)) { entries[key] = oldEntries[key]; continue; }
    const hit = hitFor.get(key);
    const info = hit ? infos.get(hit.file) : null;
    if (!hit || !info) { missing.push(key); continue; }
    entries[key] = { t: toTemplate(hit.source), o: info.o, ow: info.ow, credit: info.credit };
  }

  // Photos that aren't on Commons (supplied by hand, stored in the repo) — see src/data/externalPhotos.json. They win
  // over anything looked up, and are not reported as missing.
  const external = read(resolvePath(process.cwd(), 'src/data/externalPhotos.json')) ?? {};
  for (const [key, e] of Object.entries(external)) {
    entries[key] = e as ManifestEntry;
    const i = missing.indexOf(key);
    if (i >= 0) missing.splice(i, 1);
  }

  // Verify the URLs the app will actually build — the first and last width step (they share one path
  // pattern, so this catches a wrong template or a size the source can't supply).
  console.log('Verifying URLs…');
  const bad: string[] = [];
  const checks = new Map<string, string>();
  for (const [key, e] of Object.entries(entries)) {
    if (!verifyAll && reused.has(key)) continue;          // verified when it was first written
    for (const w of [THUMB_STEPS[0], THUMB_STEPS[THUMB_STEPS.length - 1]]) checks.set(buildThumbUrl(e, w), key);
  }
  let v = 0;
  for (const [url, key] of checks) {
    let ok = false;
    for (let a = 0; a < 4 && !ok; a++) {
      await pace(VERIFY_GAP_MS);
      const res = await fetch(url, { method: 'HEAD', headers: { 'User-Agent': UA } }).catch(() => null);
      if (res?.ok) ok = true;
      else if (res && res.status !== 429 && res.status < 500) break;
      else await sleep(1500 * (a + 1));
    }
    if (!ok) bad.push(`${key} -> ${url}`);
    if (++v % 50 === 0) console.log(`  verified ${v}/${checks.size}`);
  }

  const sorted = Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(
    // MANIFEST_OUT lets a run write somewhere else (e.g. while another branch is checked out).
    OUT,
    JSON.stringify({ generatedAt: new Date().toISOString(), steps: THUMB_STEPS, entries: sorted, missing: missing.sort() }, null, 1) + '\n',
  );
  const sigs = Object.fromEntries(Object.keys(sorted).map(k => [k, sigOf(k)]));
  writeFileSync(SIGS, JSON.stringify(sigs, null, 1) + '\n');
  // Every width the app may request (THUMB_STEPS up to the photo's own width) must exist behind an external photo's thumbnail
  // template: Cave Stream's hero was blank because a 1920 px request hit a 404 (the repo had thumbs only up to 1280).
  {
    const ext = JSON.parse(readFileSync(resolvePath(process.cwd(), 'src/data/externalPhotos.json'), 'utf8')) as Record<string, { t?: string; ow: number }>;
    const bad: string[] = [];
    for (const [k, e] of Object.entries(ext)) {
      const m = e.t?.match(/\/assets\/photos\/thumbs\/(.+)-\{w\}\.jpg$/);
      if (!m) continue;
      const missing = THUMB_STEPS.filter(w => w <= e.ow && !existsSync(resolvePath(process.cwd(), `assets/photos/thumbs/${m[1]}-${w}.jpg`)));
      if (missing.length) bad.push(`${k} (${missing.join(', ')})`);
    }
    if (bad.length) console.log(`\nExternal photos missing thumbnail widths (blank images at those sizes): ${bad.join('; ')}`);
  }
  console.log(`\nDone in ${Math.round((Date.now() - started) / 1000)}s. Wrote ${Object.keys(entries).length} of ${keys.length} entries `
    + `(${reused.size} reused, ${Object.keys(entries).length - reused.size} looked up).`);
  console.log(`No photo found for ${missing.length}:`, missing);
  if (wrongPlace.length) console.log(`Exact-title articles rejected as another place (${wrongPlace.length}):`, wrongPlace);
  console.log(`URLs that failed verification: ${bad.length}`, bad.slice(0, 20));
  if (headerProblems.length) {
    console.warn(`\nDestination header images to review (${headerProblems.length}):`);
    for (const p of headerProblems) console.warn(`  - ${p}`);
  }
}

main().catch(e => { console.error('ABORTED — no manifest written:', e); process.exit(1); });
