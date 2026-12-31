import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { useMemo } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { SavedDestination, SavedCountry, PhotoEntry, Continent, AvatarCrop } from '../types';
import { DESTINATIONS } from '../data/destinations';
import {
  buildVisitIndex, withoutAutoLogs, withoutCountry, withoutDestination, withoutDestinationRecord,
  type VisitIndex,
} from '../utils/visitStatus';

// A place opened from search, by id — resolved back to the live data when shown, so a renamed or removed
// place can never resurface stale.
export type RecentSearch =
  | { type: 'country';     countryCode: string }
  | { type: 'destination'; id: string }
  // A spot searched for in the version of the app with spots: kept in storage, never shown here.
  | { type: 'spot';        id: string };
const MAX_RECENT_SEARCHES = 5;
const recentKey = (r: RecentSearch) => r.type === 'country' ? `country:${r.countryCode}` : `${r.type}:${r.id}`;

function uid() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

interface AppState {
  savedDestinations: Record<string, SavedDestination>;
  // Spot visits logged in the version of the app with spots. This version has no spots: the records are kept
  // in storage exactly as they were, never read or changed, so going back to that version shows them again.
  savedSpots: Record<string, unknown>;
  savedCountries: Record<string, SavedCountry>;
  selectedDestinationId: string | null;
  userName: string;
  // The profile's username (without the @; '' until set) and its photo (a file in the app's documents, or null).
  userHandle: string;
  userAvatarUri: string | null;
  // Where the round avatar sits on that photo (see AvatarCrop); null draws it centred, filling the circle.
  userAvatarCrop?: AvatarCrop | null;
  // When the profile was first created on this device (ISO date), shown as "Joined …".
  joinedAt?: string;

  saveDestination: (id: string, type: 'visited', extra?: Partial<Omit<SavedDestination, 'destinationId' | 'type'>>) => void;
  unsaveDestination: (id: string) => void;
  updateSaved: (id: string, update: Partial<SavedDestination>) => void;
  // Whole-country visited tracking — independent of any individual destination's own status.
  saveCountryVisited: (countryCode: string, extra?: Partial<Omit<SavedCountry, 'countryCode'>>) => void;
  unsaveCountry: (countryCode: string) => void;
  updateSavedCountry: (countryCode: string, update: Partial<SavedCountry>) => void;
  // Un-visit a place entirely: everything logged for it and beneath it, and its ticks in the trips above.
  unvisitDestination: (destinationId: string) => void;
  unvisitCountry: (countryCode: string) => void;
  selectDestination: (id: string | null) => void;
  setUserName: (name: string) => void;
  setProfile: (p: { name: string; handle: string; avatarUri: string | null; avatarCrop: AvatarCrop | null }) => void;
  // Places opened from search, most recent first (see RecentSearch) — shown as the search bar's
  // "Recent" suggestions.
  recentSearches: RecentSearch[];
  addRecentSearch: (r: RecentSearch) => void;
  removeRecentSearch: (r: RecentSearch) => void;
  clearRecentSearches: () => void;
}

const DEFAULT_VISITED_IDS = [
  'nyc', 'grand-canyon', 'yosemite', 'paris', 'london', 'rome',
  'barcelona', 'amsterdam', 'prague', 'tokyo', 'kyoto', 'bali',
  'sydney', 'bangkok', 'rio', 'cape-town', 'dubai', 'machu-picchu',
  'santorini', 'singapore',
];

function buildDefaultSaved(): Record<string, SavedDestination> {
  const result: Record<string, SavedDestination> = {};
  for (const id of DEFAULT_VISITED_IDS) {
    result[id] = { destinationId: id, type: 'visited' };
  }
  return result;
}

export const useStore = create<AppState>()(
  persist(
    (set) => ({
      savedDestinations: buildDefaultSaved(),
      savedSpots: {},
      savedCountries: {},
      selectedDestinationId: null,
      userName: 'Explorer',
      userHandle: '',
      userAvatarUri: null,

      saveDestination: (id, type, extra = {}) =>
        set((s) => ({
          savedDestinations: {
            ...s.savedDestinations,
            [id]: { destinationId: id, type, ...extra },
          },
        })),

      // Never un-visits its country (see withoutDestinationRecord).
      unsaveDestination: (id) => set((s) => withoutDestinationRecord(s, id)),

      updateSaved: (id, update) =>
        set((s) => ({
          savedDestinations: {
            ...s.savedDestinations,
            [id]: { ...s.savedDestinations[id], ...update, destinationId: id, type: 'visited' },
          },
        })),

      // ── Countries ────────────────────────────────────────────────────────
      // Merges with any existing record (e.g. existing notes) rather than replacing it
      // outright — this doubles as the general "create or update a saved country" entry
      // point, not just a "mark visited" action.
      saveCountryVisited: (countryCode, extra = {}) =>
        set((s) => ({
          savedCountries: {
            ...s.savedCountries,
            [countryCode]: { ...s.savedCountries[countryCode], countryCode, ...extra },
          },
        })),

      unsaveCountry: (countryCode) =>
        set((s) => {
          const next = { ...s.savedCountries };
          delete next[countryCode];
          return { savedCountries: next };
        }),

      updateSavedCountry: (countryCode, update) =>
        set((s) => ({
          savedCountries: {
            ...s.savedCountries,
            [countryCode]: { ...s.savedCountries[countryCode], ...update, countryCode },
          },
        })),

      unvisitDestination: (destinationId) => set((s) => withoutDestination(s, destinationId)),
      unvisitCountry: (countryCode) => set((s) => withoutCountry(s, countryCode)),

      selectDestination: (id) => set({ selectedDestinationId: id }),
      setUserName: (name) => set({ userName: name }),
      setProfile: ({ name, handle, avatarUri, avatarCrop }) =>
        set({ userName: name, userHandle: handle, userAvatarUri: avatarUri, userAvatarCrop: avatarUri ? avatarCrop : null }),

      recentSearches: [],
      // Moves an already-listed place back to the top rather than listing it twice.
      addRecentSearch: (r) =>
        set((s) => ({
          recentSearches: [r, ...(s.recentSearches ?? []).filter(x => recentKey(x) !== recentKey(r))]
            .slice(0, MAX_RECENT_SEARCHES),
        })),
      removeRecentSearch: (r) =>
        set((s) => ({ recentSearches: (s.recentSearches ?? []).filter(x => recentKey(x) !== recentKey(r)) })),
      clearRecentSearches: () => set({ recentSearches: [] }),
    }),
    {
      name: 'intrepid-store',
      storage: createJSONStorage(() => AsyncStorage),
      onRehydrateStorage: () => (state) => {
        if (state && Object.keys(state.savedDestinations).length === 0) {
          state.savedDestinations = buildDefaultSaved();
        }
        // The joined date is set once, the first time the store loads without one (saved so it never moves).
        if (state && !state.joinedAt) {
          const joinedAt = new Date().toISOString();
          state.joinedAt = joinedAt;
          setTimeout(() => useStore.setState({ joinedAt }), 0);
        }
        // Backfill for state persisted before savedCountries existed.
        if (state && !state.savedCountries) {
          state.savedCountries = {};
        }
        // Likewise for recentSearches.
        if (state && !state.recentSearches) {
          state.recentSearches = [];
        }
        // Records written by a field update before their place was saved could lack their own ids.
        if (state) {
          for (const [id, rec] of Object.entries(state.savedDestinations)) {
            if (!rec.destinationId || !rec.type) state.savedDestinations[id] = { ...rec, destinationId: id, type: 'visited' };
          }
        }
        // Logs that ticking a place used to create, still untouched, are removed — ticking now only
        // marks the place visited (see withoutAutoLogs).
        if (state) {
          const r = withoutAutoLogs(state);
          state.savedDestinations = r.savedDestinations;
        }
      },
    }
  )
);

/**
 * A destination's own photos (added at destination level). Photos logged on its spots in the version of the
 * app with spots stay on those spot records, untouched, and are not shown here.
 */
export function useDestinationPhotos(destinationId: string): PhotoEntry[] {
  const savedDestinations = useStore((s) => s.savedDestinations);
  return useMemo(() => (savedDestinations[destinationId]?.photos ?? []).filter(p => !p.spotId),
    [savedDestinations, destinationId]);
}

// Visited status for every destination and country, derived from what's logged — the one place
// the app gets it from (see utils/visitStatus.ts). Built once per change to the saved records and
// shared by every caller, so a list of cards each asking for it doesn't each rebuild it.
let visitIndexCache: { inputs: unknown[]; index: VisitIndex } | null = null;
function getVisitIndex(s: AppState): VisitIndex {
  const inputs = [s.savedDestinations, s.savedCountries];
  if (!visitIndexCache || inputs.some((x, i) => x !== visitIndexCache!.inputs[i])) {
    visitIndexCache = { inputs, index: buildVisitIndex(s.savedDestinations, s.savedCountries) };
  }
  return visitIndexCache.index;
}
export function useVisitIndex(): VisitIndex {
  return useStore(getVisitIndex);
}

export function useStats() {
  const savedDestinations = useStore((s) => s.savedDestinations);
  const index = useVisitIndex();

  return useMemo(() => {
    const entries = Object.values(savedDestinations);
    const visitedEntries = entries.filter((e) => e.type === 'visited');

    // Visited destinations/countries per the visit index — including ones visited only through a country
    // trip — rather than only destinations with their own record.
    const visitedDests = DESTINATIONS.filter((d) => index.isDestVisited(d.id));

    const countryCodes = index.visitedCountryCodes;
    const continents = new Set<Continent>(visitedDests.map((d) => d.continent));

    const countryCount: Record<string, number> = {};
    for (const d of visitedDests) {
      countryCount[d.country] = (countryCount[d.country] ?? 0) + 1;
    }
    const mostVisitedCountry =
      Object.entries(countryCount).sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';

    const visitsByYear: Record<string, number> = {};
    for (const e of visitedEntries) {
      if (e.visitDate) {
        const yr = e.visitDate.slice(0, 4);
        visitsByYear[yr] = (visitsByYear[yr] ?? 0) + 1;
      }
    }

    const visitDates = visitedEntries
      .filter((e) => e.visitDate)
      .map((e) => e.visitDate!)
      .sort();

    const continentDestCount: Record<string, number> = {};
    for (const d of visitedDests) {
      continentDestCount[d.continent] = (continentDestCount[d.continent] ?? 0) + 1;
    }

    return {
      totalDestinations: visitedDests.length,
      totalVisited: visitedDests.length,
      totalCountries: countryCodes.size,
      visitedCountryCodes: [...countryCodes],
      continentsVisited: [...continents] as Continent[],
      continentDestCount,
      mostVisitedCountry,
      countryCount,
      visitsByYear,
      firstVisitDate: visitDates[0] ?? '',
      mostRecentVisitDate: visitDates[visitDates.length - 1] ?? '',
    };
  }, [savedDestinations, index]);
}
