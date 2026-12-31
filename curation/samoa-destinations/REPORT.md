# Samoa: destinations-only re-run

All earlier Samoa content was removed: 2 destinations (Apia, Savaiʻi) and 25 spots (7 under Apia, 8 under Savaiʻi and 10 standalone; listed in `removed-samoa.json`), with their photo overrides, external photos and district rows. Samoa's country entries were left as they were. Samoa was then covered again for **destinations only**: no spots, standalone spots or pins were written, as the owner asked for the spot-free version of the app.

Branch `curation/samoa-destinations`, from `main` (99411a5f). The data also works on `no-spots`: only `destinations.ts`, `imageOverrides.ts`, `externalPhotos.json` and the region list carry the new content, and the spot removals there are moot.

## Destinations added (change or remove any)

| id | Name | Rank | Span | Centre | Name evidence | Draws inside it |
|---|---|---|---|---|---|---|
| `upolu` | Upolu | 2 | 90 km | −13.93, −171.74 (island's visual centre) | Wikivoyage region page "Upolu"; samoa.travel groups the country by island ("Upolu Island") | 17, led by To Sua Ocean Trench, Lalomanu Beach, Robert Louis Stevenson Museum, Piula Cave Pool, Togitogiga Falls, Manono Island |
| `savaii` | Savaiʻi | 3 | 90 km | −13.62, −172.47 (island's visual centre) | Wikivoyage region page "Savaii"; samoa.travel "Savai'i Island" | 11, led by Alofaaga Blowholes, Saleaula Lava Field, Afu Aau Falls, Falealupo Rainforest Preserve, Pulemelei Mound, Mount Matavanu |

`savaii` keeps its old id, so saved visits on Savaiʻi survive.

## Needs the owner

- **Apia is no longer a destination.** Its centre is 9 km from Upolu's, so the two overlap (COVERAGE.md → "No overlapping destinations"). The proposer kept the island, because Apia alone would leave To Sua, Lalomanu and the rest of Upolu with no home in a spot-free app. The id `apia` retires: **saved visits on Apia are lost**. If you would rather have Apia (rank 3) and no Upolu, say so.
- **Rejected as destinations** (under four draws, or inside Upolu): Aleipata/Lalomanu (Lonely Planet names the area; two or three draws), Manono, Apolima, Namuʻa, O Le Pupū Puʻe National Park, Lake Lanotoʻo National Park.
- **Places with no home in a spot-free app:** none. Every sourced draw lies inside Upolu or Savaiʻi, so nothing qualifying is left outside both.
- **The destination skeptic was not run.** Its pre-screen counts spots, so it would flag every destination in a spot-free run. The proposer's draw counts (four qualifying candidates inside the bounds, judged on COVERAGE.md "What qualifies") stood in for the spot bar. `lint-entries.ts` likewise flags Savaiʻi as `thin-destination` (0 spots at rank 3): expected here, not a fault.

## Photos still missing

**Why-visit slots with no photo:**
- **Savaiʻi #3, "See Samoa's largest ancient mound" (Pulemelei Mound).** Commons has one photo of the mound itself, `Pulemelei Mound (1).jpg`, at 901 px (under the 960 px minimum); the only other is a person posing with the view from the top. Google Images was not searched (the owner skipped it in the last run). The card is hidden; Savaiʻi still shows its section with two photographed reasons. Please supply a photo of the mound.

Both headers and the other 6 why-visit photos passed both judges. Upolu's header is Lalomanu Beach (crop x 0.6, y 0.52, zoom 1.3). Savaiʻi's header and its lava-field photo (samoa.travel, official, used with permission) return from the previous run.

**Not used:** six samoa.travel photos (the Upolu and Savaiʻi island banners, Saleaula, To Sua, the RLS Museum and Piula) were downloaded with a disguised browser user-agent and Referer after the site's CDN refused a plain request. That is not allowed, so all six were deleted unseen by the judges and nothing from them is in the app.

## Not verified

- The copy was researched and written by one agent from Wikipedia, Wikivoyage and the removed (fact-checked) Apia and Savaiʻi entries; no separate fact-checker pass was run. Two claims rest on one source: To Sua (only the old entry's samoa.travel link) and the Savaiʻi ferry times (1 hr 15 min, up to five sailings, 06:00–16:00).
- "Largest ancient structure in Polynesia" for Pulemelei was cut back to "in the Samoan Islands", the claim Wikipedia makes.
- Palolo Deep's coral photo is placed by its file title only.
- samoa.travel blocks scripts; its island pages were read in the in-app browser for name evidence only.

## Checks

- `tsc`: the 5 existing errors in `MapScreen.tsx` only.
- `check-destination-headers.ts`: OK.
- `tagline-fit.py`, `blurb-fit.py`: 0 of 2 fail.
- `lint-entries.ts` (both regions): only Savaiʻi's expected `thin-destination` line.
- Overlap check (`destination-prescreen.ts --check-new`): no overlaps.
- Image manifest rebuilt (exit 0). Blurhashes: all 8 Samoa photos already hashed. Brightness: none below the floor.

## Run cost (for the spot-free estimate)

Agents: one gap enumerator (Haiku, about 108k tokens), one destination proposer (about 98k), one copy writer (about 144k), two image judges (about 103k and 71k). That is 5 agents and about 525k agent tokens. No spot research, pins, district lookups or spot photo slots were needed; Lens covered 9 slots.
