import * as FileSystem from 'expo-file-system/legacy';
import { DESTINATIONS } from '../data/destinations';
import type { Destination } from '../types';
import { fetchWikiThumbnail, thumbCache, manifestThumbUrl } from './photoCache';

// Destination pin photos kept on disk, so the map's pins show their photos at once on every later launch.
//
//   destPinPhotoUri(dest)      → a local file:// URI when the photo is on disk, else null (synchronous)
//   loadDestPinPhoto(dest)     → resolves to a local URI (downloading it once), or the remote URL if the disk fails
//
// Downloads run MAX_PARALLEL at a time, most prominent destination first.

export const PIN_PHOTO_WIDTH = 120;
const DIR = FileSystem.cacheDirectory ? `${FileSystem.cacheDirectory}pinphotos/` : null;
// Each 120 px photo takes ~0.35 s, nearly all of it waiting on the network, so more at once is what makes a cold start
// quick: a fresh install downloads every destination's pin photo. On the simulator the median pin waited 7.5 s for
// its photo at 6, ~6.5 s at 12 and 4.4 s at 24, with no request refused.
const MAX_PARALLEL = 24;

const destOnDisk = new Map<string, string>();   // destination id -> local file URI
// Waiting downloads, in the order they run: the ones the map shows zoomed out first (most prominent first, see
// destPriority). First come first served, a cold start's destination photos ran in the order their pins mounted, and
// the pins on screen waited behind ones nowhere near it (a median 7.5 s on the simulator).
const destQueue: { prio: number; job: () => void }[] = [];
// A destination's place in the download order: by rank (the map's pin plan shows the best-known destinations from the
// farthest zoom), then by its place in DESTINATIONS (popularity within a rank).
const DEST_INDEX = new Map(DESTINATIONS.map((d, i) => [d.id, i]));
const destPriority = (d: Destination) => d.rank * 100_000 + (DEST_INDEX.get(d.id) ?? 99_999);
let running = 0;
let ready: Promise<void> | null = null;

// A cached file is named for the destination AND the photo it holds (a hash of the photo's URL), so when its photo is
// replaced the old file no longer matches and the new photo is downloaded.
const hash = (str: string) => { let h = 5381; for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0; return h.toString(36); };
const destFileFor = (d: Destination) => {
  const url = manifestThumbUrl(d.name, PIN_PHOTO_WIDTH) ?? d.name;
  return `${DIR}dest__${d.id.replace(/[^a-zA-Z0-9_-]/g, '_')}__${hash(url)}.jpg`;
};

// Read what is already on disk once, at first use.
function init(): Promise<void> {
  if (ready) return ready;
  ready = (async () => {
    if (!DIR) return;
    try {
      const info = await FileSystem.getInfoAsync(DIR);
      if (!info.exists) { await FileSystem.makeDirectoryAsync(DIR, { intermediates: true }); return; }
      const names = new Set(await FileSystem.readDirectoryAsync(DIR));
      const current = new Set<string>();
      for (const d of DESTINATIONS) {
        const f = destFileFor(d);
        current.add(f.slice(DIR.length));
        if (names.has(f.slice(DIR.length))) destOnDisk.set(d.id, f);
      }
      // Files of replaced photos (and any other old files) are deleted in the background.
      for (const n of names) if (!current.has(n)) FileSystem.deleteAsync(`${DIR}${n}`, { idempotent: true }).catch(() => {});
    } catch { /* no disk cache this session: photos load from the network */ }
  })();
  return ready;
}
init();

function runNext() {
  while (running < MAX_PARALLEL) {
    const job = destQueue.shift()?.job;
    if (!job) return;
    running++; job();
  }
}

export const destPinPhotoUri = (d: Destination): string | null => destOnDisk.get(d.id) ?? null;
const destInFlight = new Map<string, Promise<string | null>>();
export function loadDestPinPhoto(d: Destination): Promise<string | null> {
  const have = destOnDisk.get(d.id);
  if (have) return Promise.resolve(have);
  const pending = destInFlight.get(d.id);
  if (pending) return pending;
  const p = (async () => {
    await init();
    const again = destOnDisk.get(d.id);
    if (again) return again;
    const url = await fetchWikiThumbnail(d.name, PIN_PHOTO_WIDTH);
    if (!url) return null;
    if (!thumbCache.has(d.id)) thumbCache.set(d.id, url);
    if (!DIR) return url;
    return new Promise<string | null>(resolve => {
      const prio = destPriority(d);
      let at = destQueue.findIndex(q => q.prio > prio);
      if (at < 0) at = destQueue.length;
      destQueue.splice(at, 0, { prio, job: async () => {
        try {
          const target = destFileFor(d);
          const res = await FileSystem.downloadAsync(url, target);
          if (res.status >= 200 && res.status < 300) { destOnDisk.set(d.id, target); resolve(target); }
          else { await FileSystem.deleteAsync(target, { idempotent: true }); resolve(url); }
        } catch { resolve(url); }
        finally { running--; runNext(); }
      } });
      runNext();
    });
  })().finally(() => destInFlight.delete(d.id));
  destInFlight.set(d.id, p);
  return p;
}
