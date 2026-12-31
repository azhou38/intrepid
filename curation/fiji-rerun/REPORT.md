# Fiji re-run: final report

All earlier Fiji content was removed: 9 destinations and 57 spots, with their photo overrides, external photos, why-visit subjects and district rows. Fiji was then covered again from scratch, across all 9 regions in `scripts/coverage-regions.json`. Fiji's country entries were left as they were.

**Added:** 12 destinations and 97 spots. 82 of the spots belong to a destination and 15 stand alone.

## Why-visit photos missing (`npx tsx scripts/curation/top-why-missing.ts --country FJ`)

```
Top destinations missing why-visit photos (1):
- Coral Coast (FJ, rank 2): 3 of 4 photographed
    #4 "Walk through rainforest to village waterfalls" — no photo in any tier
```

All why-visit slots with no photo. Each reason keeps its wording, and its slot is empty and hidden in the app.

| Destination (rank) | Reason | Photographed | Why there is no photo |
|---|---|---|---|
| Coral Coast (2) | #4 Walk through rainforest to village waterfalls | 3 of 4 | The previous run's Biausevu photo is unproven. fiji.travel only has an 8-falls list photo. |
| Nadi (3) | #2 Soak in warm mud and geothermal pools | 2 of 3 | The only find was a green pond with a number sign: no mud, steam or bathers. |
| Vanua Levu (3) | #3 Look for spinner dolphins | 2 of 3 | The only find shows children at a boat rail; the people are the focus. |
| Pacific Harbour (4) | #3 Visit Beqa's island villages by boat | 2 of 3 | The only find was a floating lounge platform, not a village or a boat trip. |
| Kadavu (4) | #3 Hike rainforest to waterfalls | 2 of 3 | Nothing found in any tier. |
| **Rotuma (5)** | #1 Swim off quiet white-sand beaches; #2 Climb volcanic heights for ocean views | **0 of 2** | The only candidates are a 7:1 banner and photos of other islands. **Rotuma's whole Why visit section is hidden.** |

## Photos still missing

Every tier was tried for each slot below: Commons by name and by location, the previous run's owner photos, official and operator pages from research (7 searchers), and the in-app browser on fiji.travel, which blocks scripts. **Google Images was skipped this run at the owner's request.**

**Destination headers (6).** These fall back to their Wikipedia lead image:
- Coral Coast: the current photo is an aerial of one resort. Both fiji.travel finds are 1280×530 banners.
- Suva: the current photo is one building. No candidate was found.
- Vanua Levu: the current photo is blurred. The finds are 2.4:1 banners.
- Nadi: the only find is a 2.4:1 banner.
- Kadavu: the only find is an aerial banner.
- Suncoast: two banners, plus a 1024 px sunrise with a washed-out sky.

Rotuma's header has only a 7:1 strip.

**Spots (46).** These show the placeholder:
- **Coral Coast:** Tavuni Hill Fort (the only photo was an uncaptioned cross), Cuvu Beach
- **Nadi:** Garden of the Sleeping Giant, Sabeto Hot Springs and Mud Pool, Viseisei Village
- **Suva:** Nasilai Beach
- **Pacific Harbour:** Frigates Passage
- **Suncoast:** Church of St Francis Xavier (only cut-out reproductions of its murals)
- **Kadavu:** Ono Island, Dravuni, Vuro Island, Kavala Bay, Daku Beach
- **Taveuni:** Waitabu Marine Park, Beverley Beach
- **Vanua Levu:** Savusavu, Labasa, Vuadomo Waterfall, Split Rock, Naag Mandir (the only photo is about 500 px), J. Hunter Pearl Farm (people are the focus)
- **Rotuma:** Sisilo Hill, Solroroa Bluff, Losa Beach, Mount Suelhof
- **Standalone:**
  - Vai'oa Beach, Oinafa Beach (Rotuma)
  - Fulaga, Lakeba (only a lobster close-up), Vanua Balavu (its photo was the Bay of Islands, a neighbouring spot) (Lau)
  - Lovoni, Caqalai Island, Naigani Island, Makogai, Ovalau (Lomaiviti)
  - Navua (no view of the town)

Please send a photo for any of these you have. A why-visit photo fills a hidden reason card. Rotuma needs two before its section shows.

## Brightened

Ten dark photos were lifted with brighten-apply.py and checked by eye: Great Astrolabe Reef (spot and why-visit), Namena Marine Reserve (spot and Vanua Levu why-visit), Lavena Coastal Walk (spot and why-visit), Navua River, Upper Navua Ramsar Site, Biausevu Waterfalls, Savulelele Waterfall.

## Approved photos blocked from download

None. Every photo that passed both judges was downloaded and committed. That includes 16 non-Commons photos, pinned at commit 35e97af9.

## Photos used: where they came from and permission

- **Official photos, used with permission:** Tourism Fiji (fiji.travel), 22 slots, harvested in the in-app browser because the site answers scripts with 403.
- **Permission not confirmed (flagged):** Oneta Resort (the Kadavu manta photo), suncoastfiji.org, southseacruisesfiji.com, saltdiverfiji.com, Fiji Times, and the operator pages behind the Taveuni and Vanua Levu web picks.
- **Reused from the previous run:** 13 photos the owner supplied earlier. Each is reused only where the same reason or place returns, at its original commit (eed2f8ae or 08337771 on main).

## New destinations (added by the run; change or remove any)

| Destination | Rank | Span | Spots | Evidence for the name |
|---|---|---|---|---|
| Mamanuca Islands | 1 | 60 km | 10 | Tourism Fiji area; Wikivoyage page |
| Coral Coast | 2 | 70 km | 8 | Tourism Fiji area; Rough Guides, Lonely Planet |
| Yasawa Islands | 2 | 100 km | 7 | Tourism Fiji area; Wikivoyage page |
| Nadi | 3 | 45 km | 7 | Tourism Fiji area; Wikivoyage page. The skeptic reranked it from 2 to 3. |
| Suva | 3 | 50 km | 6 | Tourism Fiji "Suva and Surrounds"; Wikivoyage page |
| Taveuni | 3 | 50 km | 9 | Tourism Fiji area; Wikivoyage page. Owner: 3 or 2? |
| Vanua Levu | 3 | 100 km | 8 | Tourism Fiji area; Wikivoyage page |
| Levuka | 3 | 20 km | 4 | Tourism Fiji UNESCO site page; Wikivoyage page |
| Pacific Harbour | 4 | 50 km | 5 | Tourism Fiji area |
| Suncoast | 4 | 80 km | 6 | Tourism Fiji area "Suncoast". Wikivoyage uses "Rakiraki". |
| Kadavu | 4 | 90 km | 6 | Tourism Fiji area; Wikivoyage page |
| Rotuma | 5 | 20 km | 6 | Wikivoyage page; Lonely Planet chapter |

## Saved visits lost

- Saved visits on removed ids are lost wherever a place did not return under the same id. The list is in `curation/fiji-rerun/removed-fiji.json`.
- The old `rakiraki` destination id is retired, because the area is now named Suncoast. Its spots keep their ids.
- Places that returned keep their old ids, for example coral-coast-3 Beqa Island and coral-coast-5 Navua River, now under Pacific Harbour.

## Needs the owner

- **Held, not added:**
  - Treasure Island: no day-trip price; day visits may have stopped in 2016.
  - Lake Tagimaucia: no sourced price.
  - Vidawa Rainforest Hike: the price comes from one unreliable page.
  - Levuka Museum: reopening is not confirmed, and the fee is unknown.
  - Pacific Harbour Beach: a "small entry fee" with no amount.
  - Civa Pearl Farm and Levuka Peak Trail: no pin could be resolved.
  - Mamfiri volcanic vent: the only pin is to the arc-minute, about 900 m.
- **Placement questions:**
  - The standalone Ovalau partly wraps the Levuka destination.
  - Suncoast or Rakiraki as the name.
  - Navua stands alone beside the Navua River spot.
  - Monuriki and the Manta Ray Channels are marked free: many operators sell trips there and none is the steward.
  - Fulaga is free, with its FJD 50 yacht anchorage fee given in the bio.
- **Review list:** the Atlas review candidates (about 100) are in `curation/fiji-rerun/review.fiji.json`, each with its sources and the case for and against. None was added.
- **Destination skeptic:** 10 keeps, 1 rerank (Nadi from 2 to 3) and 1 rename (Rakiraki to Suncoast). There were no merges or demotions of existing destinations, because none remained after the removal.

## Added but weak, and not verified

- **Approximate pins** (LOW, applied with recorded reasons): Nausori Highlands, Biausevu Waterfalls, Maui Bay, Rainbow Reef, Beverley Beach, Nasilai Beach, Nakama Hot Springs, Split Rock, Great Astrolabe Reef, Kavala Bay, Daku Beach, Beqa Lagoon, Frigates Passage, Navatu Rock, Sisilo Hill, Bay of Islands.
- **Coordinate audit:** 51 of 97 spots flagged, and each one was decided.
  - Nananu-i-Ra was moved onto the island.
  - The rest are reefs and lagoons that belong in water, shoreline beaches the coarse water layer catches, or islands and towns pinned at their own OSM feature where Wikipedia's point is rounded.
  - Details are in `tally.md`. Daku Beach's shoreline point and Fulaga's lagoon centroid could use an owner look.
- **Prices that are approximate or from one source:**
  - Tavuni Hill Fort FJD 12 (2018)
  - Biausevu FJD 25 (third-party)
  - Sri Siva temple FJD 5 (third-party; a 2019 guide says it is free with a donation)
  - Namena FJD 30–50
  - Lovoni FJD 70–110
  - Kuata FJD 399–445
  - Navua rafting FJD 439–459 (resellers)
  - Damodar FJD 20–90
  - Sawa-i-Lau FJD 35 (one 2025 blog)
  - Free because no fee was found: Yanuya, Caqalai, Naigani, Makogai, Naag Mandir, the Rotuma spots, Rainbow Reef
  - Cloudbreak's free surf access depends on a decree whose repeal is unconfirmed.
- **Visit hours** the editor estimated without a source: Sigatoka, Nausori, Lautoka, Navua, Solroroa Bluff, Dravuni.
- **Ticket links not found (15 spots):**
  - No official site exists: Tavuni Hill Fort, Biausevu, Sri Siva Subramaniya Temple, Viseisei, Navala, Savulelele, Mount Tomanivi, Sawa-i-Lau Caves, Tavoro Waterfalls, Lavena Coastal Walk, Vuadomo, Lovoni.
  - Sabeto: rival sites each claim to be the operator, and none could be confirmed.
  - forestry.gov.fj (Colo-i-Suva) and namena.org timed out, from scripts and from the in-app browser. They may need a VPN.
  - Colo-i-Suva's reopening after its May 2026 weather closure is known only from search-result titles.
- **Pages blocked to scripts and not opened:** denarau.com, frommers.com, riversfiji.com, damodaryatulauvillage.com.fj, serenityisland.com.fj, theremoteresort.com.

## Process notes

The shared apply scripts refuse ids found in git history. Returning places keep their old ids, so they were applied with `curation/fiji-rerun/apply_fiji.py`.

Lens fixes made during this run:
- lens-triage overwrote the standalone group once per region, so it was rebuilt.
- Judges' picks of a previous-run photo, or of another slot's photo, would have been dropped by second-judge.py. They are now copied into the candidates (`lens/add_picks.py`).
- build-search-queue duplicated standalone slots once per region, so they were deduped.
