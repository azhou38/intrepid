// "Top destinations missing why-visit photos" for a run's closing report (PIPELINES.md → Report): every rank 1–2 destination
// with a why-visit reason that has no photo, with "n of m" photographed, each missing reason, and whether the app hides its
// whole "Why visit" section (it shows only photographed reasons, and none when fewer than two have one: shownWhyVisit).
//   npx tsx scripts/curation/top-why-missing.ts [--country AU] [--max-rank 2] [--blocked curation/<run>/lens/photos-report.json]
// --blocked marks a slot whose approved photo a bot wall kept from download (needs_browser) as "approved but blocked".
import { existsSync, readFileSync } from 'node:fs';
import { DESTINATIONS } from '../../src/data/destinations';

const arg = (f: string) => { const i = process.argv.indexOf(f); return i >= 0 ? process.argv[i + 1] : undefined; };
const country = arg('--country'), maxRank = Number(arg('--max-rank') ?? 2), blockedPath = arg('--blocked');
const blocked = new Set<string>();
if (blockedPath && existsSync(blockedPath)) {
  for (const b of JSON.parse(readFileSync(blockedPath, 'utf8')).needs_browser ?? []) blocked.add(typeof b === 'string' ? b : b.slot);
}

const rows = DESTINATIONS.filter(d => d.rank <= maxRank && (!country || d.countryCode === country)).flatMap(d => {
  const reasons = d.whyVisit ?? [];
  const missing = reasons.map((r, i) => ({ r, i })).filter(({ i }) => !d.whyVisitPhotos?.[i]);
  if (!missing.length) return [];
  const have = reasons.length - missing.length;
  return [{ d, have, total: reasons.length, missing, hidden: have < 2 }];
}).sort((a, b) => a.d.rank - b.d.rank || Number(b.hidden) - Number(a.hidden));

if (!rows.length) { console.log(`No rank 1–${maxRank} destination is missing a why-visit photo.`); process.exit(0); }
console.log(`Top destinations missing why-visit photos (${rows.length}):`);
for (const { d, have, total, missing, hidden } of rows) {
  console.log(`- ${d.name} (${d.countryCode}, rank ${d.rank}): ${have} of ${total} photographed${hidden ? ' — "Why visit" section hidden' : ''}`);
  for (const { r, i } of missing) {
    const state = blocked.has(`dest:${d.id}:why${i + 1}`) ? 'approved but blocked from download' : 'no photo in any tier';
    console.log(`    #${i + 1} "${r}" — ${state}`);
  }
}
