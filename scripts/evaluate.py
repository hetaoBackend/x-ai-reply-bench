#!/usr/bin/env python3
"""Run the frozen detector on rehydrated replies and report metrics."""
import argparse
import json
import os
import sys

sys.dont_write_bytecode = True
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "detector"))
from detector import detect, prepare_batch  # noqa: E402

THRESHOLD = 0.8103036945851521  # Fixed on the development set.


def average_precision(scores, labels):
    pairs = sorted(zip(scores, labels), key=lambda x: -x[0])
    positives = sum(1 for _, l in pairs if l == "AI")
    if not positives:
        return 0.0
    tp = fp = i = 0
    ap = 0.0
    while i < len(pairs):
        j = i
        while j < len(pairs) and pairs[j][0] == pairs[i][0]:
            if pairs[j][1] == "AI":
                tp += 1
            else:
                fp += 1
            j += 1
        added = sum(1 for k in range(i, j) if pairs[k][1] == "AI")
        ap += added / positives * tp / (tp + fp)
        i = j
    return ap


def evaluate(rows, threshold=THRESHOLD):
    rows = sorted(rows, key=lambda r: int(r["reply_id"]))
    predictions = []
    report = {}
    for split in ("train", "test"):
        batch = [r for r in rows if r["split"] == split]
        if not batch:
            continue
        scores = [detect(r) for r in prepare_batch(batch)]
        tp = fp = fn = tn = 0
        binary_scores, binary_labels = [], []
        other = {}
        for r, s in zip(batch, scores):
            pred = s >= threshold
            predictions.append({
                "reply_id": r["reply_id"], "split": split, "score": round(s, 4),
                "prediction": "AI" if pred else "human",
            })
            label = r["label"]
            if label == "AI":
                tp += int(pred)
                fn += int(not pred)
            elif label == "human":
                fp += int(pred)
                tn += int(not pred)
            else:
                o = other.setdefault(label, {"n": 0, "flagged_ai": 0})
                o["n"] += 1
                o["flagged_ai"] += int(pred)
                continue
            binary_scores.append(s)
            binary_labels.append(label)
        precision = tp / (tp + fp) if tp + fp else 0.0
        recall = tp / (tp + fn) if tp + fn else 0.0
        report[split] = {
            "rows": len(batch), "threshold": threshold,
            "tp": tp, "fp": fp, "fn": fn, "tn": tn,
            "precision": precision, "recall": recall,
            "f1": 2 * precision * recall / (precision + recall) if precision + recall else 0.0,
            "fpr": fp / (fp + tn) if fp + tn else 0.0,
            "pr_auc": average_precision(binary_scores, binary_labels),
            "excluded_from_binary_metrics": other,
        }
    return report, predictions


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--input", default=os.path.join(ROOT, "hydrated", "replies.jsonl"))
    ap.add_argument("--split", choices=["all", "train", "test"], default="test")
    ap.add_argument("--predictions", help="Optional JSONL output with scores and predictions.")
    args = ap.parse_args()
    with open(args.input, encoding="utf-8") as f:
        rows = [json.loads(line) for line in f if line.strip()]
    if args.split != "all":
        rows = [r for r in rows if r["split"] == args.split]
    report, predictions = evaluate(rows)
    print(json.dumps(report, indent=2))
    if args.predictions:
        directory = os.path.dirname(os.path.abspath(args.predictions))
        os.makedirs(directory, exist_ok=True)
        with open(args.predictions, "w", encoding="utf-8") as f:
            for p in predictions:
                f.write(json.dumps(p) + "\n")


if __name__ == "__main__":
    main()
