#!/usr/bin/env python3
"""Rehydrate the benchmark from the X API.

The bearer token is read from the X_BEARER_TOKEN environment variable, or from
stdin with --token-stdin. If neither is set and the script runs in a terminal,
it prompts for the token without echoing it.

The output contains X content. Keep it local and do not redistribute it.
Requires only the Python standard library.
"""
import argparse
import csv
import getpass
import html
import json
import os
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
API = "https://api.x.com/2"
USER_FIELDS = "created_at,description,public_metrics,verified,verified_type,protected"
LEGACY = ("tweet.fields", "created_at,conversation_id,lang,note_tweet")
CURRENT = ("post.fields", "created_at,conversation_id,lang,note_post")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Client:
    def __init__(self, token, max_retries=5):
        self.token = token
        self.max_retries = max_retries
        self.post_field = LEGACY
        self.opener = urllib.request.build_opener(NoRedirect)

    def request(self, path, params):
        url = API + path + "?" + urllib.parse.urlencode(params)
        req = urllib.request.Request(
            url, headers={"Authorization": "Bearer " + self.token, "User-Agent": "x-ai-reply-bench"}
        )
        for attempt in range(self.max_retries + 1):
            last = attempt == self.max_retries
            try:
                with self.opener.open(req, timeout=60) as resp:
                    return json.load(resp)
            except urllib.error.HTTPError as e:
                if e.code == 429 and not last:
                    reset = e.headers.get("x-rate-limit-reset")
                    retry = e.headers.get("retry-after")
                    try:
                        if retry:
                            wait = float(retry)
                        elif reset:
                            wait = float(reset) - time.time() + 1
                        else:
                            wait = 60
                    except ValueError:
                        wait = 60
                    wait = max(1.0, min(wait, 16 * 60))
                    e.close()
                elif 500 <= e.code <= 599 and not last:
                    wait = min(60, 2 ** attempt)
                    e.close()
                else:
                    detail = e.read().decode("utf-8", "replace")[:1000]
                    e.close()
                    raise ApiError(e.code, path, detail) from None
                print(f"HTTP {e.code}; retrying in {wait:.0f}s", file=sys.stderr)
                time.sleep(wait)
            except (urllib.error.URLError, TimeoutError) as e:
                if last:
                    raise SystemExit(f"Network error calling {path}: {e}") from None
                wait = min(60, 2 ** attempt)
                print(f"Network error; retrying in {wait:.0f}s", file=sys.stderr)
                time.sleep(wait)
        raise RuntimeError("unreachable")

    def fetch_posts(self, ids):
        posts = {}
        chunks = list(batched(ids))
        for n, chunk in enumerate(chunks, 1):
            key, fields = self.post_field
            params = {"ids": ",".join(chunk), key: fields}
            try:
                data = self.request("/tweets", params)
            except ApiError as e:
                if e.status == 400 and self.post_field == LEGACY:
                    # Some versions of the API document the newer field names.
                    params = {"ids": ",".join(chunk), CURRENT[0]: CURRENT[1]}
                    try:
                        data = self.request("/tweets", params)
                    except ApiError as e2:
                        raise SystemExit(f"{e}\n{e2}") from None
                    self.post_field = CURRENT
                else:
                    raise SystemExit(str(e)) from None
            for p in data.get("data", []):
                posts[p["id"]] = p
            print(f"Posts: batch {n}/{len(chunks)}", file=sys.stderr)
        return posts

    def fetch_users(self, ids):
        users = {}
        chunks = list(batched(ids))
        for n, chunk in enumerate(chunks, 1):
            try:
                data = self.request("/users", {"ids": ",".join(chunk), "user.fields": USER_FIELDS})
            except ApiError as e:
                raise SystemExit(str(e)) from None
            for u in data.get("data", []):
                users[u["id"]] = u
            print(f"Users: batch {n}/{len(chunks)}", file=sys.stderr)
        return users


class ApiError(Exception):
    def __init__(self, status, path, detail):
        super().__init__(f"X API error {status} on {path}: {detail}")
        self.status = status


def batched(items, size=100):
    items = list(dict.fromkeys(items))
    for i in range(0, len(items), size):
        yield items[i:i + size]


def dt(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def text(p):
    note = p.get("note_tweet") or p.get("note_post") or {}
    return html.unescape(note.get("text") or p.get("text") or "")


def build_rows(labels, posts, users):
    rows, missing = [], []
    for lab in labels:
        rid, pid, uid = lab["reply_id"], lab["parent_post_id"], lab["author_id"]
        reply, parent, user = posts.get(rid), posts.get(pid), users.get(uid)
        absent = [
            name for name, obj in (("reply", reply), ("parent_post", parent), ("author", user))
            if obj is None
        ]
        if user is not None and user.get("protected"):
            absent.append("author_protected")
        if absent:
            missing.append({"reply_id": rid, "split": lab["split"], "missing": ",".join(absent)})
            continue
        pm = user.get("public_metrics") or {}
        created = reply.get("created_at")
        parent_created = parent.get("created_at")
        user_created = user.get("created_at")
        row = dict(lab)
        row["label"] = row.pop("consensus_label")
        row.update(
            reply_text=text(reply),
            parent_post_text=text(parent),
            created_at=created,
            lang=reply.get("lang", ""),
            seconds_since_parent_post=(
                int((dt(created) - dt(parent_created)).total_seconds())
                if created and parent_created else None
            ),
            author_description=user.get("description") or "",
            author_account_age_days=(
                round((dt(created) - dt(user_created)).total_seconds() / 86400)
                if created and user_created else None
            ),
            author_followers=pm.get("followers_count"),
            author_following=pm.get("following_count"),
            author_tweet_count=pm.get("tweet_count", pm.get("post_count")),
            author_listed_count=pm.get("listed_count"),
            author_verified_type=user.get("verified_type") or "none",
        )
        rows.append(row)
    return rows, missing


def write_jsonl(path, rows):
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".hydrate-", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            for r in rows:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def get_token(from_stdin):
    if from_stdin:
        token = sys.stdin.readline().strip()
    else:
        token = os.environ.get("X_BEARER_TOKEN", "").strip()
        if not token and sys.stdin.isatty():
            token = getpass.getpass("X bearer token: ").strip()
    if not token:
        raise SystemExit("Set X_BEARER_TOKEN or pass the token with --token-stdin.")
    return token


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--input", default=os.path.join(ROOT, "data", "labels.csv"))
    ap.add_argument("--output", default=os.path.join(ROOT, "hydrated", "replies.jsonl"))
    ap.add_argument("--split", choices=["all", "train", "test"], default="all")
    ap.add_argument("--limit", type=int, default=None, help="Only fetch the first N rows, for a small test.")
    ap.add_argument("--token-stdin", action="store_true", help="Read the bearer token from stdin.")
    args = ap.parse_args()

    with open(args.input, newline="", encoding="utf-8") as f:
        labels = list(csv.DictReader(f))
    if args.split != "all":
        labels = [r for r in labels if r["split"] == args.split]
    if args.limit is not None:
        if args.limit < 1:
            ap.error("--limit must be positive")
        labels = labels[:args.limit]

    for r in labels:
        for k in ("reply_id", "parent_post_id", "author_id"):
            if not r[k].isdigit():
                raise SystemExit(f"Invalid {k} in input.")

    client = Client(get_token(args.token_stdin))
    post_ids = [r["reply_id"] for r in labels] + [r["parent_post_id"] for r in labels]
    posts = client.fetch_posts(post_ids)
    users = client.fetch_users([r["author_id"] for r in labels])
    rows, missing = build_rows(labels, posts, users)
    write_jsonl(args.output, rows)
    missing_path = os.path.splitext(args.output)[0] + ".missing.jsonl"
    write_jsonl(missing_path, missing)
    print(f"Wrote {len(rows)} replies to {args.output}; {len(missing)} unavailable replies listed in {missing_path}.")


if __name__ == "__main__":
    main()
