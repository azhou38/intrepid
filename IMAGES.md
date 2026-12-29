# Choosing images

How to pick the photos the app shows for places. All photos come from Wikimedia Commons (or the place's Wikipedia article), resolved ahead of time into `src/data/imageManifest.json` so the app builds URLs locally. What to put in the data files is in `WRITING.md`; this file is about the photos.

There are three kinds of photo, each with its own rule:

| Photo | Where it shows | How it's chosen |
|---|---|---|
| **Header** | Top of a destination's sheet; the destination's map pin | Hand-picked, always |
| **Why visit** | The three cards in a destination's About tab | Hand-picked, one per reason |
| **Spot** | A spot's hero, carousel and list cards, map pin | Wikipedia's lead image by default; override only when it's wrong |

## Every photo

- **A current colour photograph.** Not archival, historical, black-and-white or sepia, however sharp: a 1913 view of the Government Gardens or a National Library glass-plate of Blue Lake is the wrong picture for a place visitors see today. The exception is a photo whose subject is itself the history (a spot about an old ship or a heritage museum), and even then a modern photo is preferred. Rotorua's Government Gardens and Blue Lake shipped with exactly this mistake.
- **Real, ground-level, in focus, well lit.** A photograph of the place as a visitor sees it. Not a drawing, painting, engraving, lithograph, postcard scan, rendering or collage.
- **Never** a map, satellite or orbital image, flag, logo, coat of arms, diagram, chart, floor plan, poster, signage, banknote, coin, icon or a heavily cropped detail.
- **Never** a different place with a similar name. Check the file's page, not just its name.
- **Pass the four checks below.** They are the mistakes that have actually shipped.
- **People and animals may be in the frame, but never the main focus.** A visitor on the boardwalk, swimmers in a pool, a crowd at a wharf or a bird in the foreground are fine when the place is what the photo is about; a portrait, a close-up of a person, a crowd or an animal that fills the frame is not (it shows the person or animal, not the place). Judge by what the eye goes to first: if you would caption the photo with the person or animal, it fails. No watermarks, no text overlaid, no extreme filters or HDR.
- **Bright enough to read** at card size: see "Brightness" below. A dark photo is brightened, not shipped dark.
- **A licence the app can use.** Accepted: CC0, public domain, CC BY, CC BY-SA and **CC BY-ND**, plus official photos from tourism and parks organisations, which the owner has permission to use (see "When Commons has no suitable photo"). Not accepted: any NC (non-commercial) licence, and all-rights-reserved photos other than those official ones. **The app's crop, `zoom`, subject point and brightening count as display, not as an edit**: they don't make a derivative, so an ND photo may be cropped, zoomed and brightened like any other. Nothing else is done to an ND photo: no retouching, compositing, text or overlays. Record the author and licence in every case; the build keeps them in the manifest. (The app doesn't display credits yet; keep them so they can be shown later.)
- **Sharp at the size it's shown.** The app requests photos at about 1.5× the screen's pixel width (up to 1920px) for headers and 960px for cards, so a file narrower than the minimum below looks soft.

## The four checks

**Applies to every photo, including those of newly added spots.** A photo an earlier step (the enumerator, skeptic or proposer) picked is only a candidate until the image-judge has accepted it; nothing is applied on a search ranking, a file name or a contact-sheet glance.

Run all four on every photo: headers, why-visit photos and spot overrides alike. **One failure rejects the photo.** Look at the image itself by opening the file's Commons page. A file name, a search ranking or a matching Wikipedia title proves nothing.

1. **It is the right place.** If the name is vague, shared, or also a person, film, band, ship or a place in another country (Clyde, Hanmer, Blue Lake, and so on), the photo must be proven to be the local place.
   - **Every search is the place's name followed by its country** ("Horsham, Australia", "Clyde, Central Otago, New Zealand"), never the bare name: on Commons, Google, Wikipedia and in Commons category searches alike. The scripts enforce it (`gather-photo-candidates.py`, `photo-picker.ts`, `build-spot-galleries.ts`; `commons-candidates.py` refuses to run without the country and appends it to every query), and so must any search an agent types by hand.
   - **A Wikipedia article is used only when it is about the place itself.** The bare title is often a namesake: "Horsham" is the English town, "Lorne" a TV producer, "Portland" Oregon, "Ararat" the mountain in Turkey, and all four shipped as Victorian headers' fallbacks. An article counts only when its coordinates are within 200 km of the place's pin, or, with no coordinates, its introduction names the country; otherwise the first hit for "<name>, <country>" that passes is used, and with none the place gets no Wikipedia photo. A search hit must also be titled for the place itself: every distinctive word of the name in its title, or the article the name redirects to ("Cathedral Cave" never takes "Nick Cave", nor "Auckland Point" "Auckland FC"), and a lead image that is a map, flag, logo or other `.svg` drawing is never taken. `build-image-manifest.ts` applies this to every lead-image lookup and lists the titles it rejected; `gather-photo-candidates.py` and `build-spot-galleries.ts` apply it before taking a lead image or a Commons category.
   - Confirm on the file's page that its description, categories or coordinates are the local place. Reject anything categorised under people, films, ships or another country.
   - **The pre-filter cannot catch this.** It reads dates, categories, colour and size, not what a photo shows, so a wrong subject sails through. Real cases: *Nelson Market* shipped with a photo of the singer Willie Nelson, *Mason Bay* with the American-football player Mason Crosby, *Lake Waikareiti* with Lake Waikaremoana, and *Clyde* with Bonnie and Clyde. A judge must look at every photo and its file page, and for any place whose name is also a person, band, film or another place, confirm it.
   - A high name-match score is **not** evidence for an ambiguous name: the search rewards a file literally named after the string, which is how this happens. *Clyde used a photo of Bonnie and Clyde.*

2. **It shows the named thing itself.** The subject is the lake, the hot pool, the peak, the bridge: not the township, car park, sign, jetty or building beside it. The name on the card is the subject.
   - Test: shown this photo with no caption, would a visitor say "that's the X" and recognise what they came for?
   - If the file is mainly of a settlement that shares the name, it fails. *"Blue Lake, St Bathans" used a photo of the St Bathans township, not the blue lake.*

3. **It is spectacular and wide.** Headers and why-visit cards sell the place: a sweeping scenic view, a dramatic landscape, a skyline or waterfront with its setting around it, a striking moment.
   - Fails: a house, shopfront, street corner, garden, car park, ordinary building or close-up, even a genuine photo taken in the town, unless that building is the very attraction the card is about.
   - A town header is the town in its landscape (lake, mountains, coast), never a single house in it. *The Wanaka and Hanmer Springs headers were each just a house.*
   - If no spectacular photo exists on Commons, say so rather than shipping a flat one.

4. **It is a photograph of the real place, not a representation.** No drawings, paintings, engravings, lithographs, illustrations, maps (including relief and tourist maps), satellite or orbital imagery, 3D renders, diagrams, collages, or photos of a map or a sign.
   - This applies to why-visit photos exactly as it does to headers. *All three Hanmer Springs why-visit photos were drawings, maps or similar.*
   - Files in Commons categories such as "Maps of", "Satellite images of", "Drawings of" and "Lithographs of" often have photo-like file names, so judge the image, not the name.
   - If you cannot tell whether it is a photograph, it fails.

**A photo shows the place itself, or the place has no photo.** The picture must be of the named place (or venue, animal at that venue, building, beach, walk): not a nearby view, not another place's version of the same thing, not a stand-in (a wild platypus for a platypus house, a UK seahorse for a seahorse farm, a generic devil photo for a zoo, a beach photo for a town, a bay seen from a lookout for the isthmus it is named for). An animal or person is a stand-in only when it IS the photo (a close-up of an eagle for a wildlife park); the same animal or visitors seen in the park's grounds, enclosure, boardwalk or entrance, with the place recognisable around them, show the place and pass. If no photo of the place itself passes in any tier, the spot is `NO_PHOTO` (the placeholder), never a nearby or stand-in image; a why-visit card the same (a grey card, or the reason is reworded or dropped). Judges reject a stand-in as a failure of check 2, and `Photos still missing` lists the slot. (Tasmania: Eaglehawk Neck, Swansea, Seahorse World, Platypus House and Tasmania Zoo were shipped with stand-ins and pulled.)

### Automatic pre-filter

Before anyone (or any model) looks at a candidate, reject it by metadata and pixels. This is cheap, so run it on **every** photo in the app, including each spot's default Wikipedia lead image, not only the ones someone hand-picked:

- date taken before about 2000, or no date and an archive source (national libraries, museums, Library of Congress, "The Commons" uploads);
- Commons categories such as "Historical images", "Black and white photographs", "Photographs by [archive]", "Maps of", "Drawings of";
- low colour saturation (a black-and-white or sepia scan);
- under the minimum size, outside the aspect range, or already used for a different destination's place (one destination's header, why-visit photos and spots may share a file).

What survives goes on to the four checks.

Each why-visit photo (one per reason, two to four) is checked on its own: a destination is not done until every one passes. When one bad photo turns up, **audit the rest of that destination and its neighbours**: bad picks come from the same batch and share the same mistake.

## Headers

The first impression of the place, so a hand-picked photo is always preferred over whatever leads its Wikipedia article. A destination's header (also used for its map pin) is hand-picked where a photo passes; **when none does, it falls back to its Wikipedia article's lead image** (never a placeholder), and the destination is listed under "Photos still missing" so the owner can supply a better one.

- **Cities and towns:** a spectacular cityscape or panorama of the place itself, such as a skyline, a waterfront, or a sweeping view over the rooftops. Never a single building, monument or attraction, and never a high aerial or satellite view.
- **Nature destinations (parks, lakes, coasts, mountains, islands, regions):** the landscape the place is known for, shown wide.
- **Shape:** the header is cropped to roughly a **square** on a phone. Use a roughly 3:2, 4:3 or portrait file with the subject **near the centre**. Avoid very wide panorama strips: anything wider than 2:1 loses most of its view. The manifest build flags anything outside an aspect of 0.6–2.0.
- **Size:** at least **960px wide**.
- Register it in `WIKI_IMAGE_OVERRIDES` (`src/data/imageOverrides.ts`) keyed by the destination's exact `name`.

### Adding a header (the procedure)

1. Pick a Wikimedia Commons file that meets the rules above. Open it and check it visually. `npx tsx scripts/photo-picker.ts` does the searching (and `--auto` the choosing; see "Choosing" below).
2. Add it to `WIKI_IMAGE_OVERRIDES` in `src/data/imageOverrides.ts`, keyed by the destination's exact `name`.
3. Run `npx tsx scripts/check-destination-headers.ts`, which works offline.
4. Regenerate the manifest with `npx tsx scripts/build-image-manifest.ts`. It refuses to run if any destination lacks a hand-picked header, and lists headers that are too small or too wide.

`HEADER_REVIEW_BACKLOG` in `scripts/destination-header-policy.ts` lists the older destinations that still need a curated header. Never add new destinations to it; remove each entry once its header has been curated.

## "Why visit" photos

One photo per reason, three per destination, in the same order as `whyVisit`.

- **Search by the reason's subject, not its wording.** Each reason is tied to what it is about (`whySubjects`, `scripts/curation/why-subjects.json`, written with the copy: spot ids, or the place's name or Wikipedia title). `gather-photo-candidates.py` searches those subjects' Wikipedia lead image, Commons category and sub-categories, geotagged files round their pins and name searches in English and Chinese; a reason's own wording ("Explore Spring and Autumn period ruins") finds almost nothing, its subject (the Yancheng Ruins, about 40 photos) does. A destination with no recorded subjects falls back to the spots whose names and bios share the reason's words, then to a Wikipedia search near the destination; those guesses add candidates but never rank above a recorded subject's. Add the subjects for an older destination in `why-subjects.json` before re-searching its why-visit slots.
- **It must show that reason**, not the place in general. "Punting on the Avon" is a punt on the Avon; "Meet the cheeky kea" is a kea. If no good photo of the reason exists, never settle for a vague one: rewrite the reason (see `WRITING.md`), or, for one of the destination's real draws, keep it as a grey card (next point).
- **A reason with no photo is not shown, and the section needs two.** The app shows only the reasons that have a photo, in their own order, and hides the whole "Why visit" section when fewer than two do (`shownWhyVisit` in `DestinationSheet.tsx`): a single card is not a list of reasons. So a strong reason with no photo keeps its wording in the data, with its slot empty (`""` in `whyVisitPhotos`, applied with `apply-destination.py --allow-missing-why`), and is hidden until a photo is found; the slot goes under "Photos still missing" for the owner. When no photo passes in any tier and the reason is one of the destination's real draws (the Staircase to the Moon, nesting turtles, whales from a headline lookout), keep it as written rather than trade it for a lesser reason. Reword only when the rewording is still a reason visitors come for; never trade a headline draw for a lesser one just because the lesser one has a photo.
- **Different photos** within the card row (one per reason, two to four). A why-visit photo **may also be the destination's header, or a spot's photo in that destination**, when it is the best photo of the thing: the Waitomo "Float through glowworm caves by boat" photo is the Waitomo header, a why-visit photo and the Waitomo Glowworm Caves spot's photo, because it beats the alternatives for all three. Do not pick a worse photo to avoid a repeat. (The same file for two different destinations is still a failure.)
- **Shape:** the cards are about 1.6:1 landscape, centre-cropped. Prefer a landscape file with the subject near the centre. If the default crop cuts off the subject (a tall statue, a bird high in the frame), give the file a subject point in `PHOTO_SUBJECT` (see "Keeping the subject in the crop").
- **Size:** at least **960px wide**. A ground-level view is preferred; an aerial is acceptable here only when the reason is itself about the view from above.
- Store the three Commons file names in `whyVisitPhotos`, in order.

## Spot photos

Every spot photo in the app is checked, not only the ones given an override: the default (the lead photo of the spot's Wikipedia article) is accepted only if it passes the pre-filter above and the four checks. A default that fails gets an override in `WIKI_IMAGE_OVERRIDES`, keyed by `spotPhotoTitle` (the spot's `wiki` title, else its `name`).

- **Default:** the lead photo of the spot's Wikipedia article, found by the spot's `name` (which is why a spot's `wiki` title, when it has one, must match its article exactly; see `WRITING.md`). Most spots need nothing more.
- **Override when the default is wrong:** the name is ambiguous or shared with another place (a common lake, park or street name), the article's lead image is a map, logo, plan, drawing, an interior when visitors come for the exterior, or the wrong attraction, or the article has no image. Add the spot's name to `WIKI_IMAGE_OVERRIDES` with a better file.
- **What a good spot photo is:** the attraction itself, recognisable at a small size (it's shown in square thumbnails and map pins), subject centred. Landmarks and viewpoints: the view or the structure; trails: a characteristic stretch; museums: the building; wildlife: the animal.
- **Size:** at least **960px wide**.
- **No two spots share a photo or a subject.** Every spot has its own image, and the image shows that spot's own subject, never another spot's. A park's photo is not its famous waterfall when the waterfall is a spot of its own (Carrington Falls and Budderoo National Park shared one file); a town's photo is not its bridge (Kangaroo Valley and Hampden Bridge showed the same bridge in two files); a walk's photo is not its start-point landmark. Two spots at one place that really are the same place are one spot (Whites Bay was listed twice). **How to fix a pair:** the spot that IS the subject keeps the photo; the other (usually the broader place: the park, the town, the valley, the walk) gets a photo of something else about it (the landscape, a different feature, the main street), searched through the usual tiers; if no honest different photo exists it is marked `NO_PHOTO` and the app shows its placeholder. A spot is never left on its neighbour's photo.
  - **Checked by:** `lint-entries.ts` flags a spot whose photo file is another spot's (`photo-shared`). Same subject in different files cannot be found by a script: the image judge checks it by eye for every new spot photo, looking at the photos of the spot's neighbours (spots within about 10 km whose name or bio mentions it, or that it mentions) before accepting.
  - A photo may still be shared between a destination's header, its why-visit photos and spots (see "Why visit photos"); that is the only allowed sharing.
- A standalone spot (one with no destination) follows the same rules.

## Keeping the subject in the crop

Every photo is shown cropped, never whole: a spot's full-screen hero and a destination header are nearly square, the carousel and list cards are square, the map pins are circles, and the why-visit cards are about 1.6:1. A landscape photo in a square crop shows only a middle slice of its width (16:9 → 53%, 3:2 → 63%, 2:1 → 48%, 3:1 → 32%), and a portrait one a middle slice of its height. **The named object must be inside every crop, recognisable, and as near the middle as the photo allows**: not cut by an edge, not a sliver at one side, not lost in sky or ground. Wentworth Falls shipped as a wide cliff panorama with the falls a thin ribbon at the far left; Siding Spring Observatory's dome sat outside the crop, which showed blue sky; Big Ben, the Eiffel Tower and several lighthouses lost their tops.

- **Look at it, don't assume.** `python3 scripts/curation/hero-crop.py <960 px thumbnail URL or file> [--x X --y Y]` writes the crop the app shows and prints the slice; `--sheet out.jpg` puts several side by side (Read the image). Check every photo whose aspect is outside 0.8–1.25 (outside 1.3–2.0 for a why-visit photo), and any photo whose subject is not clearly central.
- **A landscape photo in a square only slides sideways.** The app scales a photo to cover the frame, so a 4:3 or 3:2 landscape photo shows its *full height* in a near-square hero, header or card, and `y` alone changes nothing. A subject low or high in such a photo (a bay under a big sky: Tapotupotu Bay shipped as 75% sky; a summit near the top edge) is fixed with `zoom`, which magnifies the photo about the subject so `y` can then move it toward the middle. Check every landscape photo for this: if more than about half of the square crop is sky, ground or empty water above or below the named subject, give it a `zoom` (typically 1.4–2, never so much that the 960 px thumbnail turns soft) with `y` near the subject, and look at the result with `hero-crop.py --zoom`.
- **An off-centre subject is fixed, not rejected**, with a subject point: where the subject sits in the photo, `x` (0 = left edge … 1 = right edge), `y` (0 = top … 1 = bottom) and, for a subject that is small or low/high in a landscape photo, `zoom` (1 = plain cover fit). Record it in `PHOTO_SUBJECT` in `src/data/imageOverrides.ts` (`{ x, y, zoom }`, any of the three), keyed like the manifest: a destination's name for its header, a spot's photo key (`spotPhotoTitle`: its `wiki` title, else its name) for a spot, `File:<name>` for a why-visit photo. Every crop of that photo (hero, cards, pins, why-visit card) is then placed so that point is as near the middle as the photo allows (`src/utils/subjectCrop.ts`). Check it with `hero-crop.py --x/--y`. A tall subject (a tower, a lighthouse, a statue) usually needs `y` near its top so the top is not cut.
- **When no subject point can fix it, choose another photo**: the subject is a thin sliver of a wide panorama (Wentworth Falls), or wider than the crop's slice, or the photo shows something else altogether (a boat for an island, a street for a museum, a collage). A photo that is the wrong subject fails check 2 whatever its crop.
- Judges record the verdict and any subject point in their output (`hero_crop: "ok" | {x, y, zoom?} | "fail: <why>"`; a crop that is mostly empty sky or ground is not `ok`: give it a `zoom`, or reject it if no zoom keeps the subject sharp), and the reconciler writes the `PHOTO_SUBJECT` entries.

## Brightness

Every header, why-visit and spot photo must be bright enough that its subject reads at card size, under the cards' dark text scrim. A photo can be too dark even when its average looks fine: Mount Solitary's bright sky hid a near-black mountain and forest, the very subject.

- **It applies to every photo, why-visit photos included** (they are keyed `File:<name>` in the manifest and measured, brightened and linked exactly like headers and spot photos). After any photo change, run `python3 scripts/curation/photo-brightness.py` with no arguments: it measures all of them against the floor and lists the ones below it, not counting `scripts/curation/dark-on-purpose.json` (night, dusk, caves, glow-worms, auroras, flags: add a key there only after looking at the photo).
- **The floor:** in the centre square the app shows, the 40th-percentile luminance is at least **0.22** and the mean at least **0.30** (0–1). The 40th percentile is what catches a dark subject under a bright sky. `python3 scripts/curation/photo-brightness.py` measures every photo in the manifest, darkest first.
- **Below the floor, brighten it** rather than ship it dark or reject an otherwise right photo: `scripts/curation/brighten.py` applies a gamma lift that raises shadows and mid-tones and leaves highlights (the sky) nearly where they were, aiming for a 40th percentile of 0.26 and a mean of 0.36. Look at the result next to the original before keeping it.
- **Dark on purpose stays dark:** night skylines, glow-worm caves and other caves, sunsets and dusk, the Milky Way, auroras. Brightening those turns black sky grey and shows noise. Leave them, and say so in the run's report.
- **How a brightened photo is served:** `python3 scripts/curation/brighten-apply.py make keys.json` writes the lifted copy at every width the app requests (`assets/photos/thumbs/bright-<slug>-<w>.jpg`, up to 1920 px for a destination header and 1280 otherwise). Commit and push those files, then `brighten-apply.py link keys.json` points `src/data/externalPhotos.json` at that commit (the original credit, marked "brightened for the app", which CC BY-SA requires), and `build-image-manifest.ts` picks them up.
- **Replacing a brightened photo:** its `externalPhotos.json` entry wins over any override, so remove that entry when the slot gets a new photo, then measure the new one.

## Choosing

1. **Search Commons** for the place or reason, preferring featured, quality or valued images and files named for the subject. Open each candidate and look at it.
2. **Check it against the rules above** (type, shape, size, subject, free licence).
3. **Record it** in `imageOverrides.ts` (headers and spot overrides) or `destinations.ts` (`whyVisitPhotos`).

`npx tsx scripts/photo-picker.ts [--country XX]` does steps 1–3 for everything missing, in two ways:

- **Contact sheet (default):** searches Commons, keeps only files that meet the size and shape rules, and writes `photo-picker.html`. Open it, choose by eye, press "Download picks.json", then `npx tsx scripts/photo-picker.ts --apply picks.json`. Prefer this for headers.
- **`--auto`:** chooses for you: it drops files that fail the rules, scores the rest (how well the file name matches the place or reason, Commons' own ranking, resolution, and for headers a 1.2–1.6 aspect), avoids repeating a file, writes the winners in, and prints each choice. It never picks a map, logo or diagram, and never an aerial or satellite view for a header. A score is not an eye: **read the printed list and open anything doubtful** before keeping it. Spots are skipped unless you add `--spots`.
  - `--auto` cannot enforce the four checks. It matches names, so it favours a file literally called "Clyde" (check 1), cannot tell the lake from the village beside it (check 2), cannot tell a scenic view from a house (check 3), and can pick a drawing or map with a photo-like name (check 4).
  - Always treat these as doubtful and open the file: any vague or shared name, any town or region header (the "just a house" risk), and any file whose name or categories mention map, satellite, drawing, plan, lithograph, engraving or illustration.
  - For vague names, don't use `--auto` at all: use the contact sheet.

Without network access (this applies to some sessions) you cannot see Commons: do not invent file names. Either leave the photos for the user to run `--auto` or the contact sheet, or say plainly that they are unverified.

## After choosing

```bash
npx tsx scripts/check-destination-headers.ts   # offline: every destination has a hand-picked header
npx tsx scripts/build-image-manifest.ts        # needs Commons; refuses to run if a header is missing
python3 scripts/build-blurhashes.py            # needs network; blurred placeholders for any photo new to the manifest
```

**Blurhash placeholders.** While a photo loads, the app shows its blurhash: a short code for a blurred version of it, so the card shows the photo's colours and shape at once instead of an empty box. `scripts/build-blurhashes.py` computes them from each photo's 120 px thumbnail into `src/data/blurhashes.json`, keyed by the manifest entry's thumbnail template (or original URL). It is incremental, so run it after every manifest rebuild and commit the JSON with the manifest. A photo with no hash just shows the plain grey box while it loads.

The manifest build resolves every file, records its size and credit, and lists headers that are too small or too wide: fix those and re-run. Commit the rebuilt `src/data/imageManifest.json`.

**The build is incremental.** It keeps every entry already in the manifest and only looks up what is new or changed (a destination, spot or photo override added, changed or removed), so a normal run takes seconds. It records what decided each entry in `scripts/image-manifest.sigs.json`, which is committed with the manifest. It cannot see a Wikipedia article's own lead image changing under an unchanged entry, so run `npx tsx scripts/build-image-manifest.ts --full` (every lookup and URL check from scratch, about 30–40 minutes) now and then, roughly monthly; `--verify` re-checks every image URL without redoing the lookups.

`HEADER_REVIEW_BACKLOG` in `scripts/destination-header-policy.ts` lists older destinations still waiting for a curated header. Never add a new destination to it; remove an entry once its header is curated.

## Spot galleries (the sliding photo row on a spot's About tab)

A gallery is **extra information about the place**, not more of the same photo, and it must still **show the place itself**. Choose it as a small set with a job for each photo:

1. **The thing itself, in its setting** (always include one). The monument, building, beach or trail as a visitor sees it, with enough around it to place it. Not a tight close-up; not the same shot as the spot's own photo.
2. **The view from it**, where the spot has one: what you see when you are standing there (a lookout's panorama, the bay from a headland).
3. **The approach or access**: the entrance, the path, the sign at the trailhead, how you get there.
4. **An interior or a different part**, where it has one (the nave, a gallery room, a different end of the beach).
5. **A detail that tells you something**: a plaque, a sign, an exhibit, a distinctive feature, with its meaning readable, not a texture.
6. Optionally a different season or time of day, if it shows something the others do not.

Every photo must show something the others and the spot's own photo do not. Reject near-duplicates (five angles of the same facade), close-ups that tell the visitor nothing, and anything that fails the four checks. A gallery that is all views and no sight of the place itself is as wrong as one that is all close-ups of the place and no view: check both are covered. If only two or three photos pass, the gallery has two or three; length is never padded.

- **Count (0–10):** set by `scripts/build-spot-galleries.ts` from how popular the spot is (a year of English Wikipedia page views for its article, capped at 4 when the title is only a redirect to a broader article, so it borrows that article's views) and by how many distinct photos were picked. Where a spot has no article, or the set needs more slots to cover the roles above (the Centre of New Zealand needs five: the monument, two views, the approach sign, the plaque), set the count by hand in `scripts/spot-gallery-counts.json`. Fewer than two photos means no gallery.
- **Picks are made by eye**, from contact sheets of the spot's Commons category **and** of geotagged files near it (a category search returns a politician's visit or a crab; the geotag search is what finds the views and the approach), and written, best first, to `scripts/spot-gallery-picks.json`. The builder never adds a photo itself. Put the photo that most shows the place first.
- Same licence, size (≥ 1280 px wide), date and colour rules as every other photo.

## When Commons has no suitable photo

**Default to non-Commons imagery whenever Commons cannot give a spot or destination enough good photos.** "Enough" means the spot has a photo, or a destination has a header and a why-visit photo for each of its reasons (two to four) or a spot photo, and for a gallery at least two photos that pass every rule below. A spot with no good Commons photo is never dropped, left with a wrong or archive photo, or left without a gallery for want of a Commons file. Use these in order:

The gather script searches Commons first and Google Images for every slot Commons does not prove (PIPELINES.md → Pipeline B step 2); its hits are sorted into these tiers by their source page, and the licence is never assumed from Google.

1. **Openly licensed** (CC0, public domain, CC BY, CC BY-SA, CC BY-ND): DOC images that DOC labels "Creative Commons", Unsplash, Pexels. Keep the credit.
2. **Official photos from tourism and parks organisations.** The owner has permission to use them. These are national, state and regional tourism boards and their listings (Tourism Australia, the state tourism commissions, regional tourism brands, the Australian Tourism Data Warehouse photos on their sites) and parks agencies (DOC, Parks Australia, the state national-parks services, and park and trail bodies such as Walking SA). Record the owner and source page in the credit, with the licence "official photo, used with permission". A photo from **any other** official source (an operator, a council, a business's own site) keeps the licence "official photo, permission not confirmed" and is flagged in the pull request, as before.
3. Blogs, travel sites and stock agencies last, and only when nothing better exists.
4. **A real browser, when the sites above block scripts (a standard step, not a last resort).** Tourism boards, operators and resorts often answer a script with a Cloudflare or bot wall (403, "Just a moment…") but load normally in the in-app browser. Whenever tiers 1-3 find nothing suitable for a slot and any official, operator or tourism page for it was BLOCKED or unreadable to scripts, open those pages in the in-app browser before calling the slot missing. How: open the site's province, destination or attractions page; from inside the page, `fetch()` the sibling pages of the same site and read each `<img>` with its alt text (the alt is usually the place's name), then derive the original by dropping the `-768x576`-style size suffix; download the originals with `curl -A "Mozilla/5.0"` (the image CDN is rarely protected), check the real pixel size, and contact-sheet them for the judges. Match by caption to the missing slots. Credit them exactly as in tier 2: "official photo, used with permission" for a tourism or parks organisation, "official photo, permission not confirmed" (flagged) for any other owner. Scheduled cloud routines have no browser: they list every such slot under "needs a browser" in the report so the next local run does it.

**This is a standing rule, not a suggestion (Lens, every run):**

- **Every slot that fails or has no suitable Commons photo is searched again outside Commons, and the passing photo is applied in the same run.** A slot whose current photo was rejected, or that is empty, is never left as it was because Commons had nothing: the searcher works the three tiers above in order, the judge and the blind second judge check the candidate against the four checks, crop, brightness and size rules, and the reconciler downloads it, commits it, adds the `externalPhotos.json` entry and rebuilds the manifest. Do not stop at "the second judge accepted a non-Commons photo": an accepted photo that is not yet committed and registered has changed nothing in the app.
- **Every empty or rejected slot, with no cutoff.** Never limit a search to "headline" slots (the first spots of each destination) to save tokens: the gather script makes covering every slot cheap. That includes a `confirm` slot whose current photo the judge rejected, which gets the full search (Commons by name and by location) like any empty slot.
- **Triage every rejected slot, not only the groups that finished first.** Build the search queue from *all* judge rejects and every empty `search` slot before the searchers start (`scripts/curation/build-search-queue.py`, which also gives each slot its leads and splits the queue into shards of about 10), and run it again after any late judge finishes. A reject that was never queued is a process failure, not a photo shortage (Dawson Falls, Pouakai and Tawhai Falls shipped rejected for exactly that reason).
- **The browser step (tier 4) is part of "every tier":** a slot is not reported under "Photos still missing" until it has been tried, or the report says why it could not be (no browser in this run). The Papua New Guinea run found 11 photos this way that two script passes had called missing.
- **Only when no passing photo exists in any tier** is a slot left as it is, and the spot or destination is **still added**: a missing photo, header included, never disqualifies or holds back a spot or destination. The run ends by asking the owner to supply a photo: the final report has its own section "Photos still missing", listing each slot (spot, destination header or why-visit number) with why the current photo fails and what was tried at each tier, and asks the owner to provide a suitable photo for each. **A destination header with no passing photo is not left as a placeholder:** it falls back to its Wikipedia article's lead image (never a `NO_PHOTO` entry: `check-destination-headers.ts` and the manifest build refuse a destination name in `NO_PHOTO`), and is still listed here so the owner can supply a better one. Spots and why-visit cards have no such fallback. Nothing is silently held. **Why-visit photos are raised on their own:** every why-visit slot without a photo (an empty slot, hidden in the app, or a reason reworded or dropped for want of one; say when it leaves the destination with fewer than two photographed reasons, which hides its whole section) is listed first, by destination with the reason's wording, and the run's closing message (not only the report) alerts the owner to them and asks for a photo for each.

The photo still has to pass the four checks and the size rules (960 px wide for a spot, a why-visit photo and a header alike): travel blogs usually shrink images to 750 px, which fails. A web photo that is mainly a sign, a map, a person or a different place fails like any other.

**How a non-Commons photo is added:** download the original, resize to at most 1920 px, save it as `assets/photos/<name>.jpg`, commit it, then add an entry to `src/data/externalPhotos.json` keyed by the place's photo key (the spot's name, or `wiki` title; a destination's name for a header; `File:<name>` for a why-visit photo, using a name like `ext-<slug>.jpg` in `whyVisitPhotos`). The entry is `{ t: null, o: <raw.githubusercontent.com URL pinned to the FULL 40-character SHA of the commit that added the file>, ow, credit: { by, license, page } }`. A **gallery** photo is added the same way, as a pick in `scripts/spot-gallery-picks.json`: `{ "local": "assets/photos/<name>.jpg", "w": <width>, "credit": { by, license, page } }` (the builder links it to the commit that added the file). Pin to the full commit SHA, not `main` and not a 7-character short hash (a fresh push is cached as a 404 for minutes, and a short hash can be served a 404 that sticks), and push before expecting the photo to load. Then run `scripts/build-image-manifest.ts`; it merges the file and a rebuild keeps it. The pre-filter does not check these photos, so look at them yourself.

