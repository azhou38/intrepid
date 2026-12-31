#!/usr/bin/env python3
"""Remove every Samoa (WS) destination and spot, with their photo, subject, district and region rows."""
import json, re
RUN='curation/samoa-destinations'
D=open('src/data/destinations.ts').read()
dest_ids=['apia','savaii']
removed={'destinations':[], 'spots':[], 'dest_blocks':[], 'spot_lines':[], 'override_lines':[], 'external':{}}
names=set(); files=set()
for did in dest_ids:
    m=re.search(r"\n  \{\n    id: '%s',.*?\n  \},"%did, D, re.S)
    blk=m.group(0); removed['dest_blocks'].append(blk)
    nm=re.search(r'name: "([^"]+)"',blk).group(1); names.add(nm)
    removed['destinations'].append({'id':did,'name':nm})
    wp=re.search(r'whyVisitPhotos: \[(.*?)\]',blk).group(1)
    files|={f for f in re.findall(r'"([^"]*)"',wp) if f}
    D=D.replace(blk,'',1)
open('src/data/destinations.ts','w').write(D)
S=open('src/data/spots.ts').read().split('\n'); keep=[]
for l in S:
    m=re.match(r"\s*\{ id: '([^']+)'",l)
    if m and (re.search(r"destinationId: '(apia|savaii)'",l) or 'countryCode: "WS"' in l or "countryCode: 'WS'" in l):
        sid=m.group(1); nm=re.search(r'name: "([^"]+)"',l).group(1); wk=re.search(r'wiki: "([^"]+)"',l)
        names.add(wk.group(1) if wk else nm)
        removed['spots'].append({'id':sid,'name':nm}); removed['spot_lines'].append(l); continue
    keep.append(l)
open('src/data/spots.ts','w').write('\n'.join(keep))
keys=names|{'File:'+f for f in files}
O=open('src/data/imageOverrides.ts').read().split('\n'); keep=[]
for l in O:
    m=re.match(r'\s*"((?:[^"\\]|\\.)*)":',l)
    if m and m.group(1) in keys: removed['override_lines'].append(l); continue
    keep.append(l)
open('src/data/imageOverrides.ts','w').write('\n'.join(keep))
E=json.load(open('src/data/externalPhotos.json'))
for k in list(E):
    if k in keys: removed['external'][k]=E.pop(k)
json.dump(E,open('src/data/externalPhotos.json','w'),indent=1,ensure_ascii=False); open('src/data/externalPhotos.json','a').write('\n')
ids={s['id'] for s in removed['spots']}
SD=json.load(open('src/data/spotDistricts.json')); n=0
for k in list(SD):
    if k in ids: SD.pop(k); n+=1
json.dump(SD,open('src/data/spotDistricts.json','w'),indent=1,ensure_ascii=False); open('src/data/spotDistricts.json','a').write('\n')
for path in ['scripts/curation/why-subjects.json','scripts/curation/destination-verdicts.json']:
    try: J=json.load(open(path))
    except Exception: continue
    if isinstance(J,dict):
        hit=[k for k in J if k in dest_ids]
        for k in hit: J.pop(k)
        if hit: json.dump(J,open(path,'w'),indent=2,ensure_ascii=False); open(path,'a').write('\n'); print(path,hit)
R=json.load(open('scripts/coverage-regions.json'))
for r in R['WS']: r['destinations']=[]; r['standalone']=[]
json.dump(R,open('scripts/coverage-regions.json','w'),indent=2,ensure_ascii=False); open('scripts/coverage-regions.json','a').write('\n')
removed['districts_removed']=n
json.dump(removed,open(f'{RUN}/removed-samoa.json','w'),indent=1,ensure_ascii=False)
print(len(removed['destinations']),'dests',len(removed['spots']),'spots',len(removed['override_lines']),'overrides',len(removed['external']),'external',n,'districts')
