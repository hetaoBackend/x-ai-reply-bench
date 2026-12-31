import math, re
R = lambda p, f=re.I: re.compile(p, f)
ASSIST = R(r"^\s*@(grok|bot|chatgpt|gpt|claude|gemini|ask\w*)\b|\b(is|i'm|am|,)\s+(the|an?)\s+ai\s+(agent|assistant|teammate|employee|bot|terminal)\b|^\s*ai\s+(teammates?|employees?|assistants?)\b|\b(my ai (works|runs|posts|replies)|automated (by|with) ai|ai[- ]powered (bot|agent|assistant))\b")
BIO_CUES = [
 (R(r"influencer"), .34), (R(r"collab|brand partner|dm (for|me|us)|paid"), .20),
 (R(r"gmail\.com"), .12),
 (R(r"ai\s*(tools?|&\s*tech|creator|enthusiast|educator)|saas|exploring (the )?future|future of (ai|tech)"), .14),
 (R(r"\b(founder|swe|engineer|phd|undergrad|intern|ugc|oss contributor)\b"), -.14),
]
CASUAL = R(r"\b(i|i'm|i've|my|me|we|our|thanks|lol|lmao|bro|cooking|congrats|haha|tbh|plz)\b|[?？]|https?://")
SLANG = R(r"\b(can['’]t wait|looking forward|let['’]s go|thank u|wen)\b")
PRAISE = R(r"\b(great|exciting|thoughtful|impressive|brilliant|amazing|wonderful|promising|fascinating|inspiring|effortless|reliable|accessible|collaboration|innovation|such an?|love (seeing|that|this|the)|feels? (like|so|truly|welcoming|thoughtful)|crucial step|meaningful step|changes everything|matters most|hard work|deserves)\b")
TEXTBOOK = R(r"requires comparing|alternative approaches|realistic constraints|depend on governance|responsible innovation|measurable outcomes|clearly defined problems|broader strategic goals|real-world applications|emerging ecosystems|long-term impact of|practical value of|organizations adopting|operational tradeoffs|lowers the barrier")
ACAD = R(r"\b(governance|constraints|outcomes|ecosystems|tradeoffs|framework|integration|paradigm|scalability|optimization|reproduc\w*|architecture)\b")
PERSONA = R(r"每天(讲|追踪|刷|分享)|我是.{1,4}酱|用人话讲", 0)
ZH_NEWS = R(r"每天(\d+条)?\s*(AI|讲|追踪|刷|分享)|早报|晚间深度")
ZH_COL = R(r"[啊呀呢吧吗哦啦哈嘛😂😭👍🙏🔥?？!！]", 0)
CJK = R(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]", 0)

def _strip(t): return re.sub(r"^(\s*@\w+)+", "", t or "").strip()
def _words(t): return set(re.findall(r"[a-z]{5,}", re.sub(r"https?://\S+|@\w+", "", t or "").lower()))
def _clip(x, lo=0., hi=1.): return lo if x < lo else hi if x > hi else x
def _eng(t): return not CJK.search(t) and len(re.findall(r"[A-Za-z]", t)) >= 8 and len(re.findall(r"[A-Za-z]+", t)) >= 3

def _assist(g):
    if ASSIST.search(g("author_description") or ""): return True
    return g("author_verified_type") == "business" and (g("author_followers") or 0) >= 1e5 and (g("author_following") or 0) <= 20 and (g("author_tweet_count") or 0) >= 1e5

def _persona(g, t):
    b = g("author_description") or ""; zh = len(re.findall(r"[\u4e00-\u9fff]", t))
    age, fol = g("author_account_age_days"), g("author_followers") or 0
    if age is not None and age <= 14 and fol <= 1 and zh >= 30 and PERSONA.search(b): return True
    return zh >= 80 and bool(ZH_NEWS.search(b)) and not ZH_COL.search(t)

def _score(r):
    g = r.get; t = _strip(g("reply_text"))
    if _assist(g): return .96
    if _persona(g, t): return .90
    b, fol = g("author_description") or "", g("author_followers") or 0
    s = 0.
    if _eng(t):
        s += .18
        bs = _clip(sum(w for p, w in BIO_CUES if p.search(b)), 0., .52)
        if bs > 0: s += bs
        fs = _clip((math.log10(max(1, fol)) - 3.3) / 1.5)
        if fs > 0: s += .30 * fs
        lst = g("author_listed_count") or 0
        if lst >= 10: s += .05 * _clip((math.log10(lst) - 1.) / 1.5)
        if PRAISE.search(t): s += .08
        lat = g("seconds_since_parent_post") or 0
        ls = _clip((math.log10(max(60, lat)) - 3.5) / 1.5)
        if ls > 0: s += .07 * ls
        if TEXTBOOK.search(t): s += .72
        rw, pw, cas = _words(t), _words(g("parent_post_text")), bool(CASUAL.search(t))
        if len(rw) >= 7 and len(pw) >= 3 and not (rw & pw) and lat >= 43200 and not cas:
            s += .35
            if ACAD.search(t): s += .25
        age, tw = g("author_account_age_days"), g("author_tweet_count") or 0
        tpd = tw / max(1, age or 1)
        if age is not None and age <= 60 and tw >= 500 and tpd >= 80 and len(rw) >= 10 and not cas:
            vs = _clip((math.log10(tpd) - 1.5)); s += .58 * vs
        if cas: s -= .18
        if (t and t[0].islower()) or SLANG.search(t): s -= .12
    return _clip(s)

def prepare_batch(batch):
    out, hi = [dict(r) for r in batch], {}
    for r in out:
        b = (r.get("author_description") or "").strip()
        if len(b) >= 15:
            k = (b, r.get("author_verified_type")); sc = _score(r)
            if sc > hi.get(k, 0.): hi[k] = sc
    for r in out:
        b = (r.get("author_description") or "").strip()
        if len(b) >= 15: r["_peer"] = hi.get((b, r.get("author_verified_type")), 0.)
    return out

def detect(reply):
    s = _score(reply)
    if reply.get("_peer", 0.) >= .85 and _eng(_strip(reply.get("reply_text"))) and s < .85:
        s = _clip(s + .22)
    return s
