import { Dimensions, Image, PixelRatio } from 'react-native';
import { NO_PHOTO, WIKI_IMAGE_OVERRIDES } from '../data/imageOverrides';
import imageManifest from '../data/imageManifest.json';
import blurhashes from '../data/blurhashes.json';
import { buildThumbUrl, manifestKey, type ManifestEntry } from './imageUrl';

// Which Wikimedia image each place uses, resolved ahead of time by scripts/build-image-manifest.ts. With
// an entry the thumbnail URL is built right here for any width — no Wikipedia API round trip, so photos
// no longer need a lookup on every launch. Anything the manifest doesn't have (a place added since it was
// last generated, or one it couldn't find a photo for) falls through to the live lookup below.
const MANIFEST = (imageManifest as { entries: Record<string, ManifestEntry> }).entries;

// Each photo's blurhash and aspect ratio (scripts/build-blurhashes.py), keyed by the photo's id: its manifest entry's
// thumbnail template, or its original URL when it has none. Every URL built from the manifest records its photo's id
// (thumbFrom), so a URL can be matched to its blurhash whatever width was asked for.
const BLURHASHES = blurhashes as unknown as Record<string, [string, number]>;
const urlPhotoId = new Map<string, string>();
const placeholders = new Map<string, Placeholder | null>();
export type Placeholder = { source: { blurhash: string; width: number; height: number }; aspect: number };

function thumbFrom(entry: ManifestEntry, width: number): string {
  const url = buildThumbUrl(entry, width);
  urlPhotoId.set(url, entry.t ?? entry.o);
  return url;
}

// The blurred stand-in to show while `url` loads (a stable object per URL), or null for a photo with no blurhash: one
// found by a live lookup rather than the manifest, or added since build-blurhashes.py last ran.
export function placeholderFor(url: string | undefined): Placeholder | null {
  if (!url) return null;
  let p = placeholders.get(url);
  if (p !== undefined) return p;
  const id = urlPhotoId.get(url);
  const b = id ? BLURHASHES[id] : undefined;
  // Decoded small: the blurhash only holds 4×3 colours, and expo-image scales the result up to the box.
  p = b ? { source: { blurhash: b[0], width: 32, height: Math.max(1, Math.round(32 / b[1])) }, aspect: b[1] } : null;
  placeholders.set(url, p);
  return p;
}

// Width to request for a full-width header photo, in pixels. The header shows a roughly square crop
// of a (usually 3:2) photo at full screen width, so the photo needs ~1.5× the screen's pixel width to
// fill it without being upscaled — 900px, the old request, was blown up ~2× on a 3× phone.
// The manifest's thumbnail URL for a place, synchronously (null when the manifest has none, or the place is photoless).
// Used to tell whether a photo cached on disk is still the one the place uses.
export function manifestThumbUrl(title: string, width: number, context?: string): string | null {
  if (NO_PHOTO.has(title)) return null;
  const e = MANIFEST[manifestKey(title, context)];
  return e ? thumbFrom(e, width) : null;
}

export const HEADER_PX = Math.min(1920, Math.ceil(Dimensions.get('window').width * PixelRatio.get() * 1.5));

// Full-resolution images (headers/hero photos) — keyed by destination/spot/country id. Only header-sized
// photos go in here: anything smaller uses thumbCache, so a small copy can never be reused for a header.
export const photoCache = new Map<string, string>();

// Small images (map pins, list thumbnails, preview cards) — separate namespace so a pin's
// low-res thumbnail never gets reused for a full-screen header, and vice versa.
export const thumbCache = new Map<string, string>();

/**
 * Fetches a Wikipedia lead image sized to a specific pixel width via the MediaWiki
 * "pageimages" API (which supports an explicit `pithumbsize`, unlike the summary
 * endpoint's two fixed sizes). Requesting only the size actually needed keeps map-pin
 * and list-thumbnail loads small/fast while still allowing full-screen headers to ask
 * for a sharp, appropriately large image — instead of every caller downloading and
 * decoding the same multi-megapixel original.
 *
 * Tries an exact article-title match first (cheap, works for most names), then falls
 * back to full-text search for names that don't exactly match a Wikipedia title — extra
 * or missing words ("Bryggen Wharf" vs "Bryggen"), diacritic mismatches, or names that
 * resolve to a disambiguation page (which has no image of its own, so the first search
 * result that actually has a thumbnail is used instead).
 *
 * `context` (e.g. the parent destination's name) is appended to the search-fallback query
 * only — exact-title lookups ignore it. Many spot names are shared across places ("Grand
 * Canal", "Ribeira") or match an unrelated article more strongly than the intended one;
 * biasing the full-text search toward the right city/country meaningfully improves which
 * result search ranks first.
 */
export async function fetchWikiThumbnail(title: string, width: number, context?: string): Promise<string | null> {
  if (NO_PHOTO.has(title)) return null;   // deliberately photoless: see NO_PHOTO
  const known = MANIFEST[manifestKey(title, context)];
  if (known) return thumbFrom(known, width);

  // A hand-picked photo takes precedence over whatever the article's own lead image is — see
  // WIKI_IMAGE_OVERRIDES for why some places need one. Falls through to the normal lookup if
  // the override can't be resolved (offline, file renamed on Commons).
  const override = WIKI_IMAGE_OVERRIDES[title];
  if (override) {
    const url = await fetchCommonsFileThumbnail(override, width);
    if (url) return url;
  }
  const exact = await fetchExactTitleThumbnail(title, width);
  if (exact) return exact;
  return fetchSearchThumbnail(context ? `${title} ${context}` : title, width);
}

// In-flight requests, keyed the same way as photoCache/thumbCache — lets a prefetch fired at
// pin-tap time and the sheet's own mount-time fetch share one network request instead of
// racing two, when the sheet mounts (as it normally does) before the prefetch has resolved.
const pendingFetches = new Map<string, Promise<string | null>>();

/**
 * Starts (or reuses) a thumbnail fetch for `cacheKey` without waiting on the result — fire
 * this the moment the user taps a pin, so the network round trip overlaps the sheet's
 * slide-up animation instead of only starting once the sheet has already mounted. A no-op if
 * the URL is already cached or a fetch for this key is already in flight (e.g. re-tapping the
 * same pin quickly). Callers that need the eventual result should use `getOrFetchWikiThumbnail`
 * instead, which attaches to this same in-flight promise rather than double-fetching.
 */
export function prefetchWikiThumbnail(
  cacheKey: string, cache: Map<string, string>, title: string, width: number, context?: string,
): void {
  if (cache.has(cacheKey) || pendingFetches.has(cacheKey)) return;
  const promise = fetchWikiThumbnail(title, width, context).then(url => {
    pendingFetches.delete(cacheKey);
    if (url) cache.set(cacheKey, url);
    return url;
  });
  pendingFetches.set(cacheKey, promise);
}

/**
 * Resolves `cacheKey`'s thumbnail, reusing an in-flight fetch (e.g. one kicked off by
 * `prefetchWikiThumbnail` at pin-tap time) instead of starting a duplicate network request.
 */
export function getOrFetchWikiThumbnail(
  cacheKey: string, cache: Map<string, string>, title: string, width: number, context?: string,
): Promise<string | null> {
  if (cache.has(cacheKey)) return Promise.resolve(cache.get(cacheKey)!);
  const pending = pendingFetches.get(cacheKey);
  if (pending) return pending;
  const promise = fetchWikiThumbnail(title, width, context).then(url => {
    pendingFetches.delete(cacheKey);
    if (url) cache.set(cacheKey, url);
    return url;
  });
  pendingFetches.set(cacheKey, promise);
  return promise;
}

/**
 * A specific, hand-picked Commons file (name without the "File:" prefix) — used where the photo
 * has to show something precise (e.g. the Eiffel Tower AT NIGHT), which an article's own lead
 * image can't guarantee. The manifest holds these under "File:<name>", so this is normally a
 * pure local URL build with no network lookup; the live Commons query is only a fallback for a
 * file added since the manifest was last generated.
 */
export async function fetchCommonsPhoto(file: string, width: number): Promise<string | null> {
  const known = MANIFEST['File:' + file];
  if (known) return thumbFrom(known, width);
  return fetchCommonsFileThumbnail(file, width);
}

// Resolves a Wikimedia Commons file (name without the "File:" prefix) to a thumbnail URL of the
// requested width.
async function fetchCommonsFileThumbnail(file: string, width: number): Promise<string | null> {
  try {
    const url =
      `https://commons.wikimedia.org/w/api.php?action=query&titles=${encodeURIComponent('File:' + file)}` +
      `&prop=imageinfo&iiprop=url&iiurlwidth=${width}&format=json&origin=*`;
    const res = await fetch(url);
    const data = await res.json();
    const page = data?.query?.pages ? Object.values(data.query.pages)[0] as any : null;
    return page?.imageinfo?.[0]?.thumburl ?? null;
  } catch {
    return null;
  }
}

async function fetchExactTitleThumbnail(title: string, width: number): Promise<string | null> {
  try {
    const url =
      `https://en.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(title)}` +
      `&prop=pageimages&format=json&pithumbsize=${width}&origin=*`;
    const res = await fetch(url);
    const data = await res.json();
    const pages = data?.query?.pages;
    const page = pages ? Object.values(pages)[0] as any : null;
    return page?.thumbnail?.source ?? null;
  } catch {
    return null;
  }
}

async function fetchSearchThumbnail(title: string, width: number): Promise<string | null> {
  try {
    const url =
      `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(title)}` +
      `&gsrlimit=5&prop=pageimages&format=json&pithumbsize=${width}&origin=*`;
    const res = await fetch(url);
    const data = await res.json();
    const pages = data?.query?.pages;
    if (!pages) return null;
    // Search results come back keyed by pageid, not in relevance order — resort by the
    // API's own `index` field so the closest title match is tried first.
    const ordered = (Object.values(pages) as any[]).sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0));
    for (const page of ordered) {
      if (page?.thumbnail?.source) return page.thumbnail.source;
    }
    return null;
  } catch {
    return null;
  }
}


/**
 * Warms every destination's map-pin thumbnail: its URL goes into thumbCache (the key DestPinImages reads) and the bitmap into
 * the native image cache. A destination pin is drawn into the map's style from a small view; if its photo has not been downloaded when
 * the pin first appears, the pin is drawn with a grey placeholder and the photo pops in when it lands — which is what happened
 * for destinations whose thumbnail nothing else had loaded yet (the Explore cards and the sheets load them for the destinations
 * you open or scroll past). Run once the map is up, most prominent destinations first, a few at a time so it never competes
 * with the map. Safe to call again: anything already cached is skipped.
 */
export function prewarmDestinationPins(dests: { id: string; name: string; rank: number }[], concurrency = 3): void {
  const queue = [...dests].sort((a, b) => a.rank - b.rank).filter(d => !thumbCache.has(d.id));
  const worker = async () => {
    for (let d = queue.shift(); d; d = queue.shift()) {
      try {
        const url = await fetchWikiThumbnail(d.name, 120);
        if (url) {
          thumbCache.set(d.id, url);
          // A refused download (throttled at start-up) is retried a few times, so the pin is not drawn grey for good.
          for (let attempt = 0; attempt < 4; attempt++) {
            if (await Image.prefetch(url).catch(() => false)) break;
            await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
          }
        }
      } catch { /* a failed warm-up just leaves the pin to load its own photo, as before */ }
    }
  };
  for (let i = 0; i < concurrency; i++) void worker();
}
