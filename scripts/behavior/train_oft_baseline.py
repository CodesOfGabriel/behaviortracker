"""Model A: supervised Random Forest, using only the training partition."""
import argparse
import json
from pathlib import Path
import numpy as np
from common import load_dataset, target, write_json, dataset_provenance, saved_shape_only
from behavior.contracts import CACHED_SCHEMA, DECODER, SCHEMA, vector
from behavior.event_decoder import score_episodes
from behavior.normalization import fit_training


def train(dataset, output, seed=42, silhouette_only=False):
    import joblib
    from sklearn.ensemble import RandomForestClassifier
    root, rows = load_dataset(dataset)
    manifest = json.loads((root/'dataset_manifest.json').read_text(encoding='utf-8'))
    schema = manifest.get('featureSchema', SCHEMA)
    cached = schema == CACHED_SCHEMA
    pose_hash = None if silhouette_only else manifest.get('poseModelSha256') if cached else None
    if cached and not pose_hash:
        for row in rows:
            row['values'] = saved_shape_only(row['values'])
    train_rows = [r for r in rows if r['split']=='train' and
                  (r['label'] != 'UNKNOWN' and r['observation'] == 'OBSERVED' if cached else target(r)[1][0])]
    if {r['label'].startswith('REARING_') for r in train_rows}!={False,True}:
        raise ValueError('Human rearing and hard-negative labels are required in train')
    if pose_hash and not any(r['values'] != saved_shape_only(r['values']) for r in train_rows):
        raise ValueError('Training partition has no accepted landmarks from the pinned pose model')
    normalization=fit_training([r['values'] for r in train_rows], schema)
    x=np.asarray([vector(r['values'],normalization) for r in train_rows],np.float32)
    y=np.asarray([target(r)[0][0] for r in train_rows],np.int64)
    classifier=RandomForestClassifier(n_estimators=200,min_samples_leaf=3,max_depth=14,class_weight='balanced',random_state=seed,n_jobs=2).fit(x,y)
    sub_rows=[] if cached else [r for r in train_rows if target(r)[1][1]]
    subtype=None
    if {r['label'] for r in sub_rows}=={'REARING_SUPPORTED','REARING_UNSUPPORTED'}:
        subtype=RandomForestClassifier(n_estimators=150,min_samples_leaf=3,max_depth=12,class_weight='balanced',random_state=seed,n_jobs=2).fit(
            np.asarray([vector(r['values'],normalization) for r in sub_rows],np.float32),np.asarray([r['label']=='REARING_SUPPORTED' for r in sub_rows],np.int64))
    decoder, selection = tune_cached_decoder(root, rows, classifier, normalization) if cached else (DECODER, None)
    output=Path(output);output.mkdir(parents=True,exist_ok=False)
    joblib.dump(dict(rearing=classifier,subtype=subtype),output/'baseline.joblib')
    write_json(output/'normalization.json',normalization)
    write_json(output/'decoder_config.json', decoder)
    if cached:
        indices = np.linspace(0, len(x)-1, min(256, len(x)), dtype=int)
        np.save(output/'parity.npy', x[indices], allow_pickle=False)
    write_json(output/'training.json',dict(architecture='random_forest',seed=seed,sampleRateHz=manifest['sampleRateHz'],
        featureSchema=schema, poseFeatures=bool(pose_hash), poseModelSha256=pose_hash, decoderSelection=selection,
        subtypeTrained=subtype is not None,sourceDataset=str(root.resolve()),trainSamples=len(train_rows),
        datasetProvenance=dataset_provenance(root,rows)))


def tune_cached_decoder(root, rows, classifier, normalization):
    from validate_oft_behavior import event_metrics, human_intervals, reviewable_events
    validation = [row for row in rows if row['split'] == 'validation']
    if not validation:
        raise ValueError('A disjoint validation partition is required to select episode thresholds')
    labels = human_intervals(root)
    by_video = {}
    for row in validation:
        by_video.setdefault(row['videoId'], []).append(row)
    sessions = []
    for video, sequence in by_video.items():
        reviewed, positives = labels.get(video, ([], []))
        if reviewed:
            matrix = np.asarray([vector(row['values'], normalization) for row in sequence], np.float32)
            scores = np.column_stack((classifier.predict_proba(matrix)[:, 1], np.full(len(matrix), .5)))
            sessions.append((sequence, scores, reviewed, positives))
    if not any(positives for _, _, _, positives in sessions):
        raise ValueError('Validation requires human rearing episodes')
    best = None
    for onset in (.45, .55, .65, .75, .85):
        decoder = dict(DECODER, onsetThreshold=onset, offsetThreshold=onset-.20, maximumUnobservedGapSec=0.)
        true_positive = false_positive = false_negative = 0
        for sequence, scores, reviewed, positives in sessions:
            _, predicted = score_episodes(sequence, scores, decoder)
            result = event_metrics(reviewable_events(predicted, reviewed), positives)
            true_positive += result['tp']
            false_positive += result['fp']
            false_negative += result['fn']
        f1 = 2*true_positive/(2*true_positive+false_positive+false_negative)
        rank = (f1, -false_positive, onset)
        if best is None or rank > best[0]:
            best = rank, decoder, dict(split='validation', eventF1=f1, tp=true_positive, fp=false_positive, fn=false_negative)
    return best[1], best[2]


if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('dataset');p.add_argument('output');p.add_argument('--seed',type=int,default=42)
    p.add_argument('--silhouette-only', action='store_true', help='Ablate ResNet-50 D features from the same saved-tracking dataset')
    a=p.parse_args();train(a.dataset,a.output,a.seed,a.silhouette_only)
