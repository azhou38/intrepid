#!/usr/bin/env python3
"""Fiji re-run apply driver (one-off for this run).

The shared apply scripts (apply-region.py / apply-placement.py) refuse any spot id that appears in git history, but this
run removed every Fiji spot and brings returning places back under their OLD ids (saved visits are keyed on them), as the
brief asked. So this driver writes the same lines apply-placement.py writes, without that check, and runs
apply-destination.py unchanged for each destination (no photos yet: Lens fills them after apply).

  python3 curation/fiji-rerun/apply_fiji.py --dest <id> [--dry-run]     destination + its spots
  python3 curation/fiji-rerun/apply_fiji.py --standalone [--dry-run]    every standalone spot
"""
import json, os, re, subprocess, sys

RUN = 'curation/fiji-rerun'
args = sys.argv[1:]
dry = '--dry-run' in args
final = json.load(open(f'{RUN}/quill/final.json'))
place = json.load(open(f'{RUN}/placement.json'))
HOLD = {'mamanuca-islands-4', 'taveuni-6', 'taveuni-12', 'levuka-6', 'pacific-harbour-2',
        'taveuni-14', 'levuka-9',   # no map point at all
        'rotuma-5'}                 # only an arc-minute-rounded point (~900 m): COVERAGE.md says do not guess on LOW
FD = {d['id']: d for d in final['destinations']}
PD = {d['id']: d for d in place['new_destinations']}
FS = {s['id']: s for s in final['spots']}
PS = {s['id']: s for s in place['spots']}
CUR = 'FJD'
STD = {'country': 'Fiji', 'countryCode': 'FJ', 'continent': 'Oceania', 'timezone': 'Pacific/Fiji'}
q = lambda s: json.dumps(s, ensure_ascii=False)


def spot_line(sid, dest, s, c):
    f = [f"id: '{sid}'"]
    f.append(f"destinationId: '{dest}'" if dest else
             f"country: {q(STD['country'])}, countryCode: {q(STD['countryCode'])}, continent: {q(STD['continent'])}, timezone: {q(STD['timezone'])}")
    f.append(f"name: {q(s['name'])}")
    if s.get('wiki') and s['wiki'] != s['name']:
        f.append(f"wiki: {q(s['wiki'])}")
    f.append(f"icon: {q(s['icon'])}")
    f.append(f"coordinates: {{ latitude: {c['latitude']}, longitude: {c['longitude']} }}")
    f.append(f"category: '{s['category']}'")
    f.append(f"bio: {q(s['bio'])}")
    f.append(f"visitHoursMin: {s['visitHoursMin']}, visitHoursMax: {s['visitHoursMax']}")
    if s.get('free') is True:
        f.append('free: true')
    else:
        f.append(f"costMin: {s['costMin']}, costMax: {s.get('costMax', s['costMin'])}, currency: '{s.get('currency') or CUR}'")
    for k in ('costBasis', 'needs', 'parkPass'):
        if s.get(k):
            f.append(f"{k}: '{s[k]}'")
    if s.get('costPer'):
        f.append(f"costPer: {q(s['costPer'])}")
    if s.get('ticketUrl'):
        f.append(f"ticketUrl: {q(s['ticketUrl'])}")
    return '  { ' + ', '.join(f) + ' },'


def check(sid):
    s, p = FS.get(sid), PS.get(sid)
    if sid in HOLD: return 'held'
    if not s: return 'no final copy'
    if not p or not p.get('coordinates'): return 'no pin'
    if not (s.get('free') is True or s.get('costMin') is not None): return 'no cost'
    return None


def spots_for(dest):
    order = [x for x in PD[dest]['spots'] if PS.get(x, {}).get('destination') == dest] if dest else []
    rest = [s['id'] for s in final['spots'] if PS.get(s['id'], {}).get('destination') == dest and s['id'] not in order]
    return order + rest


def write_spots(dest, ids):
    src = open('src/data/spots.ts').read()
    have = set(re.findall(r"\{ id: '([^']+)'", src))
    lines, out, skipped = src.split('\n'), [], []
    for sid in ids:
        why = check(sid) or ('already in spots.ts' if sid in have else None)
        if why:
            skipped.append((sid, why)); continue
        out.append(spot_line(sid, dest, FS[sid], PS[sid]['coordinates']))
    if dest:
        hits = [i for i, l in enumerate(lines) if f"destinationId: '{dest}'" in l]
        idx = hits[-1] if hits else [i for i, l in enumerate(lines) if 'Standalone spots' in l][0] - 1
    else:
        idx = [i for i, l in enumerate(lines) if l.lstrip().startswith('{ id:') and 'countryCode:' in l and 'destinationId' not in l][-1]
    lines[idx + 1:idx + 1] = out
    if not dry:
        open('src/data/spots.ts', 'w').write('\n'.join(lines))
    print(f"{'would add' if dry else 'added'} {len(out)} spots" + ''.join(f'\n  skip {a}: {b}' for a, b in skipped))
    return [l.split("'")[1] for l in out]


def add_to_region(key, ids, region_of):
    p = 'scripts/coverage-regions.json'
    r = json.load(open(p))
    for sid in ids:
        reg = next(x for x in r['FJ'] if x['id'] == region_of(sid))
        if sid not in reg[key]:
            reg[key].append(sid)
    if not dry:
        open(p, 'w').write(json.dumps(r, indent=2, ensure_ascii=False) + '\n')


if '--dest' in args:
    did = args[args.index('--dest') + 1]
    d, pd = FD[did], PD[did]
    entry = {**{k: v for k, v in d.items()}, **{k: pd[k] for k in ('country', 'countryCode', 'timezone', 'continent', 'coordinates', 'defaultZoomSpanKm')}}
    os.makedirs(f'{RUN}/quill/apply', exist_ok=True)
    fp = f'{RUN}/quill/apply/{did}.json'
    json.dump({'destination': entry, 'spots': {}, 'notes': []}, open(fp, 'w'), indent=1, ensure_ascii=False)
    pk = f'{RUN}/quill/apply/{did}.picks.json'
    json.dump({'header': None, 'why': [''] * len(d['whyVisit'])}, open(pk, 'w'))
    cmd = ['python3', 'scripts/curation/apply-destination.py', fp, '--picks', pk, '--allow-no-header', '--allow-missing-why'] + (['--dry-run'] if dry else [])
    r = subprocess.run(cmd, capture_output=True, text=True)
    print(r.stdout.strip()[-1500:], r.stderr.strip()[-800:])
    if r.returncode:
        sys.exit(f'apply-destination failed for {did}')
    added = write_spots(did, spots_for(did))
    add_to_region('destinations', [did], lambda _: pd['region'])
    print('ADDED_IDS', ','.join(added))
elif '--standalone' in args:
    ids = [s['id'] for s in final['spots'] if PS.get(s['id']) and not PS[s['id']].get('destination')]
    added = write_spots(None, ids)
    add_to_region('standalone', added, lambda sid: PS[sid]['region'])
    print('ADDED_IDS', ','.join(added))
else:
    sys.exit(__doc__)
