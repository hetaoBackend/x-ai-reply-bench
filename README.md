# X AI Reply Benchmark

A benchmark for detecting AI-written replies on X, with labels from three LLM judges and a rule-based baseline detector.

This repository distributes only X Post IDs and User IDs, together with labels and split assignments. Users must rehydrate the content themselves through the X API.

## How the dataset was built

- **Collection.** On December 30, 2026 (UTC+8), replies were collected under 168 original posts by [@Ronny_MiniMax](https://x.com/Ronny_MiniMax), published between July 10 and December 30, 2026 (UTC+8). The first collection covered the 41 most recent posts (December 18–30); a second collection added 127 earlier posts. 50 other earlier posts from this period were not collected.
- **Replies.** 4,254 replies (1,621 + 2,633) from 2,228 accounts, including nested replies. The root posts and replies written by the post owner were excluded. These replies are under 155 of the 168 collected posts; the other 13 had no retained replies. All 168 post IDs are listed in `data/posts.csv`.
- **Labeling.** Three LLM judges labeled each reply as `AI`, `human`, or `unsure` without seeing the other judges' labels. One judge considered both text and account behavior, one focused on the text, and one focused on account behavior. Judges were instructed to be conservative, because flagging a real person as AI is worse than missing an AI reply.
- **Consensus.** A label is assigned when at least two of the three judges agree. If all three disagree, the row is `disputed`.
- **No human labeling.** No labels were created or verified by people.

The posts are mostly about AI and software, and most replies are in Chinese or English.

## Files

| Path | Contents |
| --- | --- |
| `data/labels.csv` | One row per reply: IDs, labels, and split |
| `data/posts.csv` | IDs of the 168 collected original posts |
| `scripts/hydrate.py` | Fetches reply text, parent post text, and author profiles from the X API |
| `scripts/evaluate.py` | Runs the detector on rehydrated data and computes metrics |
| `detector/detector.py` | Frozen baseline detector (4,961 bytes, Python standard library only) |
| `detector/DETECTOR_NOTES.md` | Description of the detector rules |

## Schema of `data/labels.csv`

| Column | Description |
| --- | --- |
| `reply_id` | X Post ID of the reply (primary key) |
| `parent_post_id` | X Post ID of the original post whose conversation contains the reply |
| `author_id` | X User ID of the reply's author |
| `consensus_label` | Majority label: `human`, `AI`, `unsure`, or `disputed` |
| `judge1_label`, `judge2_label`, `judge3_label` | Individual judge labels: `human`, `AI`, or `unsure` |
| `split` | `train` (development set) or `test` |

Read ID columns as strings; X IDs can lose precision if parsed as floating-point numbers.

| Label | Meaning | Count | Share |
| --- | --- | ---: | ---: |
| `human` | No strong evidence that the reply was written by AI. Includes very short replies that cannot be judged from text alone. | 3,840 | 90.3% |
| `AI` | Strong evidence that the reply was written by an AI account or generated as automated engagement. | 216 | 5.1% |
| `unsure` | Possibly AI-assisted, but without enough evidence. | 172 | 4.0% |
| `disputed` | All three judges gave different labels. | 26 | 0.6% |
| **Total** | | **4,254** | **100%** |

All three judges agreed on 3,861 replies (90.8%). The 216 `AI` replies come from 64 accounts.

## Splits

The data is split by author, approximately 75/25, with seed 20261231. The split is stratified by author category (has an `AI` reply; otherwise has an `unsure` or `disputed` reply; otherwise human) and by collection period. No author appears in both splits. The same parent post can appear in both splits because different authors replied to it.

| Split | Replies | Authors | `human` | `AI` | `unsure` | `disputed` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `train` | 3,214 | 1,671 | 2,896 | 161 | 136 | 21 |
| `test` | 1,040 | 557 | 944 | 55 | 36 | 5 |

The `train` split was used as a development set to write and revise the detector. Do not tune on the `test` split.

## Rehydrating the data

X's developer policy restricts redistribution of content obtained through the X API. For that reason this repository contains X content only in the form of Post IDs and User IDs. You need your own X API bearer token to retrieve the replies, posts, and author profiles, and you must follow the [X Developer Agreement and Policy](https://docs.x.com/developer-terms) when using them. Do not redistribute rehydrated content.

```bash
export X_BEARER_TOKEN="your-token"
python3 scripts/hydrate.py                 # writes hydrated/replies.jsonl
python3 scripts/evaluate.py --split test
```

Use `--split train` or `--split test` to fetch one split, or `--limit 20` for a small trial. Python 3.9 or later is required; there are no third-party dependencies.

Deleted or protected posts and unavailable accounts are skipped and listed in `hydrated/replies.missing.jsonl`. Profile data returned by the API is current, whereas the original evaluation used profiles collected on December 30, 2026, so rehydrated results may differ slightly.

## Baseline detector

The detector was developed with Heuristic Learning, the approach described by 翁家翌: the code is the model, and a coding agent improves it by running it, inspecting failures, and editing it. See [翁家翌's post](https://x.com/Trinkle23897/status/2137792253796175998). Development was limited to the development set, with a 5,120-byte size limit and checks against previously correctly classified replies. The code was frozen before the test set was evaluated once.

The detector returns a score between 0 and 1. A reply is flagged as AI when its score is at least **0.8103**, a threshold chosen on the development set.

```python
import sys
sys.path.insert(0, "detector")
from detector import detect, prepare_batch

# Each item is a dict with the fields produced by scripts/hydrate.py.
# Run prepare_batch separately on each group of replies.
batch = prepare_batch(replies)
scores = [detect(r) for r in batch]
```

### Results on the locked test set

Binary metrics use only `AI` and `human` labels (999 replies), with `AI` as the positive class.

| Metric | Second-round detector | First-round detector |
| --- | ---: | ---: |
| Precision | 1.000 (49/49) | 0.978 |
| Recall | 0.891 (49/55) | 0.818 |
| F1 | 0.942 | 0.891 |
| False-positive rate | 0.000 (0/944) | 0.0011 (1/944) |
| PR-AUC (average precision) | 0.989 | 0.935 |

Confidence intervals from bootstrapping test authors (95%): recall 0.711–1.000, F1 0.831–1.000, PR-AUC 0.951–1.000. The test set contains only 17 accounts with `AI` replies. Of the 6 missed `AI` replies, 5 came from a single account whose bio described it as an AI account using wording the detector's patterns did not cover. Among excluded test rows, the detector flagged 1 of 36 `unsure` replies and 0 of 5 `disputed` replies.

The first-round comparison favors the first-round detector: some of its development data is part of this test set. Only the second-round detector is included here.

On the development set, 30 repeated author-grouped resamples gave F1 **0.984 ± 0.020** (worst 0.931). These resamples were used during development and are not an independent evaluation.

## Limitations

- Labels reflect agreement among LLM judges, not verified ground truth. LLM judges may share biases, and a `human` label does not prove that a person wrote the reply.
- All data comes from one account's posts over a limited period. Results may not transfer to other accounts, topics, or languages.
- The detector can be wrong. If it is used to filter replies, prefer reversible actions such as hiding replies from your own view, and do not treat a prediction as proof about a person.

## 中文说明

这个数据集包含 @Ronny_MiniMax 在 2026 年 7 月 10 日至 12 月 30 日（北京时间）发布的 168 条原创帖子下的 4,254 条回复，来自 2,228 个账号。三个大模型分别盲标，至少两票一致才作为最终标签：真人 3,840 条、AI 216 条、不确定 172 条、三方各不相同 26 条。整个过程没有人工标注。数据按作者划分为开发集（`train`，3,214 条）和测试集（1,040 条），同一个作者不会同时出现在两边。

仓库只提供帖子 ID、用户 ID、标签和数据划分，使用时需要自己通过 X API 拉取内容。检测器参考了翁家翌的启发式学习方法。在锁定的测试集上，检测器的精确率为 100%，召回率为 89.1%，F1 为 0.942。这些分数衡量的是检测器与大模型共识标签的一致程度。

## Browser extension

`extension/` is a Chrome (Manifest V3) extension that runs the same detector live on X reply threads and tags each reply as AI / 可疑 / Human. It reads only data X's web app already loads; nothing leaves the browser. Install: `chrome://extensions` → Developer mode → Load unpacked → select `extension/`. The JS port matches the Python detector on all 8,508 eval rows.

![Extension demo (mock thread, synthetic data)](docs/extension-demo.png)
