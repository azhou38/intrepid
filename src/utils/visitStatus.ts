// Visited status for destinations and countries, derived from what the user actually logged.
//
// Only what the user logs is stored: trips (Visit) and per-place records (SavedDestination / SavedCountry).
// Whether a place counts as visited is worked out from those, here, so every surface (pins, pills, borders,
// sheets, stats) reads the same answer and nothing can fall out of sync — deleting a trip un-visits whatever
// it alone covered, with no clean-up code anywhere.
//
// Visited rolls UP, never down:
//   • a destination is visited if it has its own record, or a country trip ticked it under
//     "Destinations Visited";
//   • a country is visited if it has a record of its own, or any of its destinations is visited.
// Visiting a country never marks its destinations.
//
// Un-visiting goes the other way: it rolls DOWN, never up. Un-visiting a country un-visits its
// destinations, but a country stays visited after one of its destinations is un-visited (see keepVisited).
//
// Spot records (`savedSpots`, from the version of the app with spots) are kept in storage untouched, so
// going back to that version shows them again; nothing here reads or changes them.

import { DESTINATIONS } from '../data/destinations';
import type { SavedCountry, SavedDestination, Visit } from '../types';

// Records are always looked up by their key (the place's id), never by the id fields inside them — a
// record written by a field update before the place was saved can lack those fields.
const DEST_COUNTRY = new Map(DESTINATIONS.map(d => [d.id, d.countryCode]));

export interface VisitIndex {
  visitedDestIds: Set<string>;
  visitedCountryCodes: Set<string>;
  isDestVisited: (id: string) => boolean;
  isCountryVisited: (countryCode: string) => boolean;
}

export function buildVisitIndex(
  savedDestinations: Record<string, SavedDestination>,
  savedCountries: Record<string, SavedCountry>,
): VisitIndex {
  const visitedDestIds = new Set<string>();
  for (const destId of Object.keys(savedDestinations)) {
    if (DEST_COUNTRY.has(destId)) visitedDestIds.add(destId);
  }
  for (const [code, rec] of Object.entries(savedCountries)) {
    for (const visit of rec.visits ?? []) {
      for (const destId of visit.spotIds ?? []) {        // a country trip's selector items are destinations
        if (DEST_COUNTRY.get(destId) === code) visitedDestIds.add(destId);
      }
    }
  }

  const visitedCountryCodes = new Set<string>();
  for (const code of Object.keys(savedCountries)) {
    visitedCountryCodes.add(code);   // a country record is only ever made for a visit
  }
  for (const destId of visitedDestIds) {
    const code = DEST_COUNTRY.get(destId);
    if (code) visitedCountryCodes.add(code);
  }

  return {
    visitedDestIds, visitedCountryCodes,
    isDestVisited: id => visitedDestIds.has(id),
    isCountryVisited: code => visitedCountryCodes.has(code),
  };
}

// ── Each level's own trips ─────────────────────────────────────────────────────────────────────
// A My Visit tab lists only that place's own trips — nothing is grouped in from the levels around it.

// A destination record's own trips — the pre-redesign single-visit fields as one 'legacy' trip.
export function destinationTripsOf(rec: SavedDestination | undefined): Visit[] {
  if (!rec) return [];
  if (rec.visits) return rec.visits;
  if (!rec.visitDate) return [];
  return [{ id: 'legacy', startDate: rec.visitDate, photos: rec.photos, notes: rec.notes }];
}

// A country record's own trips — the pre-redesign single-visit fields as one 'legacy' trip.
export function countryTripsOf(rec: SavedCountry | undefined): Visit[] {
  if (!rec) return [];
  return rec.visits ?? (rec.visitDate ? [{ id: 'legacy', startDate: rec.visitDate, notes: rec.notes }] : []);
}

// ── Clean-up: logs ticking used to create ────────────────────────────────────────────────────────
// For a while, ticking a destination in a country trip gave it a log of its own ('auto:<trip id>', titled
// "{Destination} Trip"). Ticking now only marks it visited, so the ones still exactly as created are
// removed — along with a record left with nothing else in it (the tick still counts it as visited).

const DEST_NAME = new Map(DESTINATIONS.map(d => [d.id, d.name]));
const isUntouchedAuto = (v: Visit, title: string) =>
  v.id.startsWith('auto:') && !v.startDate && !v.endDate && !v.notes && !v.photos?.length
  && !v.spotIds?.length && (!v.title || v.title === title);

export function withoutAutoLogs<R extends VisitRecords>(r: R): R {
  let changed = false;
  const savedDestinations = { ...r.savedDestinations };
  for (const [id, rec] of Object.entries(r.savedDestinations)) {
    const visits = rec.visits?.filter(v => !isUntouchedAuto(v, `${DEST_NAME.get(id)} Trip`));
    if (!rec.visits || visits!.length === rec.visits.length) continue;
    changed = true;
    if (visits!.length || rec.photos?.length || rec.notes) savedDestinations[id] = { ...rec, visits: visits! };
    else delete savedDestinations[id];
  }
  return changed ? { ...r, savedDestinations } : r;
}

// ── Counting what's logged beneath a place (for the remove-visit warnings) ─────────────────────────

// How many of a country's destinations are visited.
export function visitedDestinationsInCountry(r: VisitRecords, countryCode: string): number {
  const index = buildVisitIndex(r.savedDestinations, r.savedCountries);
  return [...index.visitedDestIds].filter(id => DEST_COUNTRY.get(id) === countryCode).length;
}

const counted = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

// "This will permanently delete everything you logged for France, including 3 destinations."
export function removeCountryMessage(country: string, destinations: number): string {
  const including = destinations ? `, including ${counted(destinations, 'destination')}` : '';
  return `This will permanently delete everything you logged for ${country}${including}.`;
}

// "This will permanently delete everything you logged for Paris."
export function removeDestinationMessage(destination: string): string {
  return `This will permanently delete everything you logged for ${destination}.`;
}

// ── Removing what was logged ───────────────────────────────────────────────────────────────────
// Pure: each takes the saved records and returns them with something removed. Since visited status
// is derived from these, removing the records is all un-visiting takes.

export interface VisitRecords {
  savedDestinations: Record<string, SavedDestination>;
  savedCountries: Record<string, SavedCountry>;
}

function omit<T>(map: Record<string, T>, keys: Iterable<string>): Record<string, T> {
  const next = { ...map };
  for (const k of keys) delete next[k];
  return next;
}

const untick = (rec: { visits?: Visit[] }, id: string) =>
  rec.visits?.some(v => v.spotIds?.includes(id))
    ? { visits: rec.visits.map(v => v.spotIds?.includes(id) ? { ...v, spotIds: v.spotIds.filter(x => x !== id) } : v) }
    : null;

// Removes a destination's record (its last trip went) — without un-visiting its country.
export function withoutDestinationRecord(r: VisitRecords, destinationId: string): VisitRecords {
  return keepVisited(r, { ...r, savedDestinations: omit(r.savedDestinations, [destinationId]) }, DEST_COUNTRY.get(destinationId));
}

// Un-visiting never rolls up: after a removal, a country above it that was visited before and no longer
// is gets a bare record of its own, so it stays visited.
function keepVisited(before: VisitRecords, after: VisitRecords, countryCode?: string): VisitRecords {
  const was = buildVisitIndex(before.savedDestinations, before.savedCountries);
  const now = buildVisitIndex(after.savedDestinations, after.savedCountries);
  if (countryCode && was.isCountryVisited(countryCode) && !now.isCountryVisited(countryCode)) {
    return { ...after, savedCountries: { ...after.savedCountries, [countryCode]: { countryCode } } };
  }
  return after;
}

// Un-visits a destination: its own record goes, and it's unticked from its country's trips. Its country
// stays visited.
export function withoutDestination(r: VisitRecords, destinationId: string): VisitRecords {
  const code = DEST_COUNTRY.get(destinationId);
  const country = code ? r.savedCountries[code] : undefined;
  const unticked = country && untick(country, destinationId);
  return keepVisited(r, {
    savedDestinations: omit(r.savedDestinations, [destinationId]),
    savedCountries: unticked ? { ...r.savedCountries, [code!]: { ...country!, ...unticked } } : r.savedCountries,
  }, code);
}

// Un-visits a country: its own record, and every record of its destinations, go.
export function withoutCountry(r: VisitRecords, countryCode: string): VisitRecords {
  const inCountry = (destId: string | undefined) => !!destId && DEST_COUNTRY.get(destId) === countryCode;
  return {
    savedCountries: omit(r.savedCountries, [countryCode]),
    savedDestinations: omit(r.savedDestinations, Object.keys(r.savedDestinations).filter(inCountry)),
  };
}
