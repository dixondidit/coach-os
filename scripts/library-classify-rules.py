import json,re,sys,collections
S=sys.argv[1]; s=json.load(open(f'{S}/snapshot-classify.json'))
act=[e for e in s['exercises'] if e['isActive']]
need=[e for e in act if not e['modalities'] or not e['tags']]
MOD=[(r'\bdowel\b|mobility stick','Dowel','high'),(r'\bbosu\b','Bosu','high'),(r'\btrx\b','TRX','high'),(r'\bkb\b|kettlebell|kettelbell','Kettlebell','high'),(r'\bdb\b|dumbbell','Dumbbell','high'),(r'swissball|swiss ball','Swissball','high'),(r'barbell','Barbell','high'),(r'slider','Slider','high'),(r'yoga ?strap','Yoga Strap','high'),(r'\bblock\b|\byb\b','Yoga Blocks','high'),(r'\bbench\b','Bench','high'),(r'\bwall\b','Wall','high'),(r'\bbox squat','Box','high'),(r'curl machine|captains chair','Machine','high'),(r'\brack\b','Rack','high'),(r'\bbanded?\b|from band|side strap','Powerband','review'),(r'\bweighted\b|floor press|\blat pull$|deadlift','Dumbbell','review')]
LOADED=r'curl|row|press|pull\b|pull overs|fl(y|ies)|raise|extension|dips|lock offs|crunch|swing|shutters|uppercut|lift offs|snow angel|tricep'
NOT_LOADED=r'push ?up|wall|floor|hover|bridge|cat|lumbar|hip|hamstring|calf|squat|lunge|march|stretch|cars|pails|neck|head|wrist|scap|iso|set\b|breathwork|skater|twist|rollup|roll up|plank|crawl|tucks|pulses|wrist'
UPPER=r'shoulder|\bgh\b|glenohumeral|overhead|\ber\b|\bir reach|snow|angel|delt|press|row|pull|fl(y|ies)|raise|extension rotation'
LOWER=r'hip|hamstring|leg|calf|rdl|\bdl\b|squat|lunge|lumbar|tibial|knee|skater|hinge|deadlift|ankle|toe'
TAG=[(r'shoulder|\bgh\b|glenohumeral|delt|snow angel|half angel|lift offs|overhead|pull over|reach backs|shutters|uppercut|alligator|reverse fl','Shoulders'),
     (r'\bir\b|\ber\b|internal rotation|external rotation|rotations?\b|twist|wipers|groovin','Rotational'),
     (r'external rotation|\ber\b|\bir\b','Shoulder Rotation'),(r'scap','Scaps'),(r'\blat\b|lats|pulldown|pull ?ups|paddle|pull overs','Lats'),(r'\brows?\b','Back'),(r'reverse fl','Upper Back'),
     (r'\bhip','Hips'),(r'hip flexion','Hip Flexion'),(r'hamstring|rdl|\bdl\b|deadlift|kickback|hinge','Hamstrings'),(r'hinge|rdl|\bdl\b|deadlift','Hinge'),
     (r'bridge|hip thrust|glute|kickback','Glutes'),(r'bridge|hip thrust|hip extension','Hip Extension'),(r'squat|knee extension|leg extension|lunge|skater','Quads'),(r'calf','Calves'),
     (r'ankle|dorsiflex|plantar','Ankle Dorsiflexion'),(r'big toe','Big Toe'),(r'thoracic|t-spine|cat cow|cats\b','T-Spine'),(r'lumbar','Lower Back'),(r'neck|cervical|head (cocked|tilted)','Cervical'),
     (r'wrist|forearm','Forearms'),(r'bicep|^(?!.*(hamstring|leg|wrist)).*curl','Biceps'),(r'tricep|(?<!hip )dips?\b|push ?ups?|press\b','Triceps'),(r'chest|(?<!reverse )fl(y|ies)\b|push ?ups?|press\b','Chest'),
     (r'crunch|plank|rollups?|roll ups|deadbug|breathwork|twist|core|hollow|hover','Core'),(r'side bend|oblique|wipers','Obliques'),(r'adduct|groin','Adductors'),(r'hip.*abduct|hipabd','Hip Abduction'),
     (r'cars?\b','CARs'),(r'pails|rails','PAILs-RAILs'),(r'stretch|strecth|opener','Stretch'),(r'\biso\b|isometric|hold\b|set\b|pulses?\b|lactic|hover','Isometrics'),
     (r'kneeling|quad\b|on knees|knees on','Kneeling'),(r'side ?lying|sidelying|lying|prone|supine','Side Lying'),(r'\bsl\b|single leg|kickstand|offset|skater','Single Leg'),
     (r'marches|crawl|skaters|patterning','Patterning'),(r'balanc','Balance'),(r'braced|stability','Stability'),(r'\(instruct\)|captioned','Instructional'),(r'flexion','Shoulder Flexion'),(r'extension','Shoulder Extension')]
def tags_for(name):
    n=name.lower(); out=[]
    lower=re.search(LOWER,n) and not re.search(r'shoulder|overhead|snow|angel|delt|\bgh\b',n)
    for rx,t in TAG:
        if not re.search(rx,n): continue
        if t in ('Shoulder Flexion','Shoulder Extension','Shoulder Rotation') and (lower or not re.search(UPPER,n)): continue
        if t=='Shoulders' and lower: continue
        if t=='Core' and re.search(r'hover',n) and re.search(r'bridge|push',n): continue
        if t not in out: out.append(t)
    if 'Core' in out and re.search(r'hover push',n): out.remove('Core')
    return out
existing_mods={t['name'] for t in s['vocabulary'] if t['type']=='modality' and t['governanceStatus'] in ('canonical','provisional')}
rows=[]; new_terms=set()
for e in sorted(need,key=lambda e:e['canonicalName'].lower()):
    n=e['canonicalName'].lower(); mods=[]; conf='high'; reasons=[]
    if not e['modalities']:
        for rx,m,c in MOD:
            if re.search(rx,n) and m not in mods:
                mods.append(m); reasons.append(f'name says {m}')
                if c=='review': conf='review'
        if not mods:
            if re.search(LOADED,n) and not re.search(NOT_LOADED,n):
                mods=['Dumbbell']; conf='review'; reasons.append('loaded movement with no equipment named; dumbbell is the usual default')
            else:
                mods=['Bodyweight']; reasons.append('no equipment in the name')
                if re.search(r'lactic|mini wipers|twin twists|offsetdl|uppercut|shutters|lock offs|hamstring setup|legsup|doorway|prayer|lat pull|hamstring curls?\b(?! machine)|knee extensions|flexion hovers|offset dips|horse sqaut|trunk rotation|overhead pulls',n): conf='review'
        for m in mods:
            if m not in existing_mods: new_terms.add(m)
    tags=tags_for(e['canonicalName']) if not e['tags'] else []
    if not e['tags'] and len(tags)<=1: conf='review'
    rows.append({'stableId':e['stableId'],'name':e['canonicalName'],'currentModalities':[t['name'] for t in e['modalities']],'currentTags':[t['name'] for t in e['tags']],'addModalities':mods,'addTags':tags,'confidence':conf,'reasons':reasons})
json.dump({'date':'2026-10-05','baseline':s['version'],'newModalityTerms':sorted(new_terms),'proposals':rows},open('docs/media/classification-proposals-2026-10-05.json','w'),indent=1)
print('proposals',len(rows),collections.Counter(r['confidence'] for r in rows),'new terms',sorted(new_terms))
for r in rows:
    if r['confidence']=='high': print(f"H {r['name'][:46]:<46} | +M {','.join(r['addModalities']):<12} | +T {','.join(r['addTags'])}"[:150])
