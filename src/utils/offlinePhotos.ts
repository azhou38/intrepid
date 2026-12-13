import { useEffect } from 'react';
import * as FileSystem from 'expo-file-system/legacy';
import { DESTINATIONS } from '../data/destinations';
import { SPOTS, spotPhotoTitle } from '../data/spots';
import { ALL_COUNTRIES } from '../data/countries';
import { useStore, useVisitIndex } from '../store';
import { manifestThumbUrl, HEADER_PX } from './photoCache';

// The photos of every place the user has visited, kept on the phone for good, so the profile page (and a visited
// destination's sheet) shows them at once on a slow network and with none at all.
//
//   offlineUri(url)                  → the local file:// copy of a remote photo URL, if it is kept (synchronous)
//   useKeepVisitedPhotosOffline()    → mounted once at the app's root: downloads what visited places need, deletes the
//                                      copies of places no longer visited
//
// The files live in the documents directory, which iOS never clears (expo-image's own disk cache, like the cache
// directory, can be purged when space runs low, and drops photos unread for a week). A file is named for a hash of its
// URL, so a place whose photo is replaced gets the new one downloaded and the old one deleted.

const DIR = FileSystem.documentDirectory ? `${FileSystem.documentDirectory}offline-photos/` : null;
const MAX_PARALLEL = 3;

// Two independent 32-bit hashes: a name collision between two photo URLs would show one place's photo for another.
const hash = (str: string) => {
  let a = 5381, b = 52711;
  for (let i = 0; i < str.length; i++) { const c = str.charCodeAt(i); a = ((a * 33) ^ c) >>> 0; b = ((b * 31) + c) >>> 0; }
  return a.toString(36) + b.toString(36);
};
const fileName = (url: string) => `${hash(url)}.jpg`;

let names: Set<string> | null = null;     // files on disk; null until read
let ready: Promise<void> | null = null;

function init(): Promise<void> {
  if (ready) return ready;
  ready = (async () => {
    if (!DIR) { names = new Set(); return; }
    try {
      const info = await FileSystem.getInfoAsync(DIR);
      if (!info.exists) await FileSystem.makeDirectoryAsync(DIR, { intermediates: true });
      names = new Set((await FileSystem.readDirectoryAsync(DIR)).filter(n => !n.endsWith('.part')));
    } catch { names = new Set(); }
  })();
  return ready;
}
init();

export function offlineUri(url: string | undefined): string | undefined {
  if (!url || !DIR || !names || url.startsWith('file:')) return undefined;
  return names.has(fileName(url)) ? `${DIR}${fileName(url)}` : undefined;
}

// The remote URLs visited places show: each visited destination's and spot's tile photo (the profile's grid and list,
// 300 px), each visited destination's header, and each visited country's photo (its top destination's, as CountryPhoto
// asks for it). Only photos the manifest knows: the URL of any other one is only learned by a live lookup.
function wantedUrls(destIds: string[], spotIds: Set<string>, countryCodes: Set<string>): string[] {
  const urls: string[] = [];
  const add = (u: string | null) => { if (u) urls.push(u); };
  for (const d of DESTINATIONS) {
    if (!destIds.includes(d.id)) continue;
    add(manifestThumbUrl(d.name, 300));
    add(manifestThumbUrl(d.name, HEADER_PX));
  }
  for (const sp of SPOTS) if (spotIds.has(sp.id)) add(manifestThumbUrl(spotPhotoTitle(sp), 300));
  for (const code of countryCodes) {
    const name = ALL_COUNTRIES.find(c => c.code === code)?.name;
    if (!name) continue;
    const top = DESTINATIONS.filter(d => d.countryCode === code).sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name))[0];
    add(top ? manifestThumbUrl(top.name, HEADER_PX, name) : manifestThumbUrl(name, HEADER_PX));
  }
  return [...new Set(urls)];
}

let generation = 0;

async function sync(urls: string[]): Promise<void> {
  const gen = ++generation;
  await init();
  if (!DIR || !names) return;
  const keep = new Set(urls.map(fileName));
  // Copies of places no longer visited go.
  for (const n of [...names]) {
    if (keep.has(n)) continue;
    names.delete(n);
    FileSystem.deleteAsync(`${DIR}${n}`, { idempotent: true }).catch(() => {});
  }
  const todo = urls.filter(u => !names!.has(fileName(u)));
  const worker = async () => {
    for (let url = todo.shift(); url; url = todo.shift()) {
      if (gen !== generation) return;   // a newer visit list took over
      const name = fileName(url), part = `${DIR}${name}.part`;
      try {
        // Downloaded beside its final name and moved into place, so a download cut off never leaves half a photo.
        const res = await FileSystem.downloadAsync(url, part);
        if (res.status >= 200 && res.status < 300) {
          await FileSystem.moveAsync({ from: part, to: `${DIR}${name}` });
          names!.add(name);
        } else {
          await FileSystem.deleteAsync(part, { idempotent: true });
        }
      } catch {
        // Offline or refused: tried again at the next launch or the next visit change.
        FileSystem.deleteAsync(part, { idempotent: true }).catch(() => {});
      }
    }
  };
  await Promise.all(Array.from({ length: MAX_PARALLEL }, worker));
}

export function useKeepVisitedPhotosOffline(): void {
  const index = useVisitIndex();
  useEffect(() => {
    // Never before the saved visits have loaded: the empty list before then would delete every kept photo. Loading them
    // replaces the saved records, which builds a new index and runs this again.
    if (!useStore.persist.hasHydrated()) return;
    const destIds = DESTINATIONS.filter(d => index.isDestVisited(d.id)).map(d => d.id);
    // After the app's first busy seconds (the map, its pins), so these downloads never compete with them.
    const t = setTimeout(() => { void sync(wantedUrls(destIds, index.visitedSpotIds, index.visitedCountryCodes)); }, 4000);
    return () => clearTimeout(t);
  }, [index]);
}
