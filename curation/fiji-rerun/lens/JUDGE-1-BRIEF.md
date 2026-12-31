# First image judge — Fiji re-run (shared brief)

Repo root: /Users/alexzhou/Developer/mobile/.claude/worktrees/bold-mclaren-4328f3. Country: Fiji.
For each group dir named in your prompt (curation/fiji-rerun/lens/<group>/): read task.json, candidates.json, sheets/*.jpg; write <group>/judge-1.json in the format in your agent definition (first judge).

Fiji specifics:
- Google Images could NOT be searched this pass (the Apify token was rejected, HTTP 401). Every `_unresolved` "google images" line is an open error, not evidence of no photo. Judge what Commons gave.
- **Prior photos.** curation/fiji-rerun/lens/prior-photos.json lists 39 photos from the previous Fiji run (judged and shipped then; official tourism photos "used with permission" or web photos "permission not confirmed"), each with a local 960 px copy (`local`) and, for why-visit ones, the reason it was shown for (`old_reason`). For any slot in your groups whose key matches a prior photo's key (a spot's wiki/name, a destination's name for its header), or whose why-visit reason is the same experience as an old_reason of that destination (file names say which destination: ext-dest-<id>-whyN), LOOK at the prior photo too and judge it with the candidates. It may be your choice: write `choice: "prior:<key in prior-photos.json>"`. This includes slots with no Commons candidates: if a prior photo fits, judge that slot; otherwise leave it for the searcher. Old Rakiraki photos may serve Suncoast; old Coral Coast Beqa/rafting photos may serve Pacific Harbour.
- curation/fiji-rerun/lens/prior-overrides.txt lists the previous run's Commons picks per key: a hint, not a verdict. Judge them if they appear on a sheet.
- Old names: "Sri Siva Subramaniya Temple", "Kadavu Island", "Colo-i-Suva Forest Reserve" etc. may differ from the new keys; match by place.
- Several sheets have "another place" wiki fallbacks (e.g. "Manta Ray Channels" resolved to the Hunga Tonga eruption; "Sawa-i-Lau Caves" to Lutunasobasoba; "Blue Lagoon" to Nanuya Levu): reject such candidates on check 1.
Reply: at most 8 lines: file(s) written, counts (keep-current / reject / choice / prior choice / none), unresolved.
