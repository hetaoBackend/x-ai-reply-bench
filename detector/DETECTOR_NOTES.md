# Detector notes

The frozen detector is `detector.py`, 4,961 bytes, SHA-256 `2fafb7e37cd878d86dca4d3bd5d40b62445eb7fdb3c48fc245d63a77ae2a54f1`. It contains generic detection patterns and no author or reply identifiers.

## Input fields

| Field | Meaning |
| --- | --- |
| `reply_text` | Text of the reply |
| `parent_post_text` | Text of the original post |
| `seconds_since_parent_post` | Seconds between the original post and the reply |
| `author_description` | Author bio |
| `author_account_age_days` | Age of the author's account when the reply was posted |
| `author_followers`, `author_following`, `author_tweet_count`, `author_listed_count` | Author account counts |
| `author_verified_type` | `blue`, `business`, or `none` |

## Rules

1. **Self-declared AI accounts (0.96).** The bio identifies the account as an AI assistant or automated account. A second condition covers very large business-verified accounts that follow few accounts and post very frequently.
2. **Chinese content personas (0.90).** A recently created account with almost no followers and a content-persona bio, writing a longer Chinese reply; or an account whose bio describes regular AI news, writing a long Chinese reply without colloquial markers.
3. **English replies, weighted score.** Patterns for promotional bios, follower and list counts, generic praise, delayed replies, formal boilerplate, delayed replies unrelated to the original post, and high posting rates from young accounts increase the score. First-person or casual language, questions, links, lowercase starts, and slang decrease it.
4. **Other replies.** Replies that are not classified as English receive 0 unless rule 1 or 2 applies.
5. **Batch consistency.** Call `prepare_batch` on a group of replies before `detect`. Replies are grouped by identical bio (at least 15 characters) and verification type. If one reply in such a group scores at least 0.85, other English replies in the group receive an additional 0.22, capped at 1.

Flag a reply as AI when its score is greater than or equal to `0.8103036945851521`.
