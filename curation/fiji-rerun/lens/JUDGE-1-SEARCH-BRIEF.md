# First image judge on the searchers' finds — Fiji re-run

Repo root /Users/alexzhou/Developer/mobile/.claude/worktrees/bold-mclaren-4328f3. Country: Fiji.
For each group named in your prompt: read curation/fiji-rerun/lens/<group>/candidates-search.json (slot → finds, each with `local` image path, `page`, `width`, `height`, `licence`, `by`, `note`) and task.json for what each slot must show (queue.json in the lens dir has `what_to_show` per slot). There are no contact sheets: LOOK at each find's `local` file (Read it), and run hero-crop.py on your pick. Write <group>/judge-1-search.json in the first-judge format (per slot: `choice` = the find's `url` exactly, or "none: <why>"; `candidates` verdicts; `hero_crop`).
Same rules as your agent definition (four checks, crop, size, stand-ins, unique subject).
- Tourism Fiji (fiji.travel) photos are "official photo, used with permission"; their identity comes from the fiji.travel page that shows them for that place. They are often 1280x530 (2.4:1) banners: accept for a spot or why-visit card only if the subject stays inside the crop (square for spots, 1.6:1 for why-visit) with a hero_crop; a header needs aspect 0.6–2.0, so a 2.4:1 banner fails as a header.
- 335x452 thumbnails are under the size floor: reject them.
- Operator/blog photos are "permission not confirmed" (flagged, still allowed); prefer an official one when equally good.
Reply in at most 8 lines: file(s) written, counts (choice / none), anything unresolved.
