# Fiji re-run — shared Quill brief

Run dir: `curation/fiji-rerun/`. Placement (the spot drafts, with id, name, destination, region, coordinates, reason, any drafted bio): `curation/fiji-rerun/placement.json` → `spots` (find yours by id; never print the whole file — use python/jq to pull your ids). Evidence bundles: `curation/fiji-rerun/evidence/<id>.json`. Tourism Fiji pages (fiji.travel blocks scripts; already read in a browser): `curation/fiji-rerun/fiji-travel-pages.md`.

Country facts: Fiji, currency `FJD`, timezone `Pacific/Fiji`, southern hemisphere (wet/cyclone season Nov–Apr, dry season May–Oct).

Rules: `WRITING.md` → "Writing a spot" (cost, costBasis, costPer, needs, ticketUrl, visitHours, bio) and "Voice"; destinations: "Writing a destination". **No opening hours**, ever.

Fiji specifics:
- National Trust of Fiji sites (nationaltrust.org.fj: Sigatoka Sand Dunes NP, Levuka, Waisali, Momi Battery, Yadua Taba, Koroyanitu, etc.) charge their own gate fees: `costBasis: 'park'` or `'entry'` with the Trust's page as `ticketUrl` and source. There is no multi-park pass in Fiji; never use `needs: 'park-pass'`.
- Village-run sights (Bouma/Tavoro, Lavena, Navala, Biausevu, Waitabu) usually charge a village or conservation fee: that is `'entry'` (adult price), with the village/heritage park's own page as `ticketUrl` if one exists. A sevusevu (kava gift) custom goes in the destination's `goodToKnow`, not the spot's price.
- An island reached only by boat transfer or day cruise: the island is the spot; if visitors can only go by a paid day trip sold by many operators, set `free: true` with `costBasis: 'open'` only if the island itself charges nothing, and say in the bio how people get there. If one operator owns the only day trip (Bounty, Treasure, South Sea Island day trips), it is that operator's day-trip price as `'tour'` with its site as `ticketUrl`.
- Dive sites, reefs and surf breaks sold by many operators: no `ticketUrl`; free/open unless a marine-reserve fee exists (Namena, Waitabu charge one: `'entry'`).
- A site that blocks scripts: report it `BLOCKED` with its URL (the orchestrator opens it in a browser). Never guess a URL; load and check every `ticketUrl` with `npx tsx scripts/curation/fetch.ts <url>`.
- Fetch pages only with `npx tsx scripts/curation/fetch.ts <url>` (cached, paced).

Lean-run contract: read only your inputs and the guide sections you need; write only your output file; final reply at most 8 lines (what you wrote, counts, every UNRESOLVED or BLOCKED item).
