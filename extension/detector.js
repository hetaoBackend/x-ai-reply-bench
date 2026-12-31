/*
 * X AI-reply detector — JavaScript port of detector_v2/detector.py (heuristic learning v2).
 * Pure functions, no DOM, no network. Works as a classic content script (sets globalThis.XAIDetector)
 * and as a Node CommonJS module (module.exports) for the parity test.
 *
 * Input row (same keys as the Python detector):
 *   reply_text, parent_post_text, seconds_since_parent_post,
 *   author_description, author_verified_type ("blue" | "business" | "none"),
 *   author_followers, author_following, author_tweet_count, author_listed_count,
 *   author_account_age_days
 * Optional: _peer (set by prepareBatch).
 */
(function (root) {
  "use strict";

  // Python \w (str patterns) = Unicode alphanumeric or underscore ([\p{L}\p{N}_], excludes \p{M}).
  // Python \s == str.isspace() (includes U+001C..U+001F, U+0085; excludes JS-only U+FEFF).
  var W = "[\\p{L}\\p{N}_]";
  var NW = "[^\\p{L}\\p{N}_]";
  var S = "[\\t\\n\\v\\f\\r\\u001c-\\u0020\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
  var NS = "[^\\t\\n\\v\\f\\r\\u001c-\\u0020\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
  // Python \b: boundary between a \w and a non-\w char (or string edge).
  var BS = "(?:(?<!WW)(?=WW)|(?<=WW)(?!WW))".replace(/WW/g, W);
  var BE = BS;

  function py(src, flags) {
    var s = src
      .replace(/\\b/g, BS)
      .replace(/\\B/g, "(?:(?<=WW)(?=WW)|(?<!WW)(?!WW))".replace(/WW/g, W))
      .replace(/\\w/g, W)
      .replace(/\\W/g, NW)
      .replace(/\\s/g, S)
      .replace(/\\S/g, NS);
    return new RegExp(s, (flags === undefined ? "iu" : flags + "u"));
  }

  var ASSIST = py("^\\s*@(grok|bot|chatgpt|gpt|claude|gemini|ask\\w*)\\b|\\b(is|i'm|am|,)\\s+(the|an?)\\s+ai\\s+(agent|assistant|teammate|employee|bot|terminal)\\b|^\\s*ai\\s+(teammates?|employees?|assistants?)\\b|\\b(my ai (works|runs|posts|replies)|automated (by|with) ai|ai[- ]powered (bot|agent|assistant))\\b");
  var BIO_CUES = [
    [py("influencer"), 0.34], [py("collab|brand partner|dm (for|me|us)|paid"), 0.20],
    [py("gmail\\.com"), 0.12],
    [py("ai\\s*(tools?|&\\s*tech|creator|enthusiast|educator)|saas|exploring (the )?future|future of (ai|tech)"), 0.14],
    [py("\\b(founder|swe|engineer|phd|undergrad|intern|ugc|oss contributor)\\b"), -0.14],
  ];
  var CASUAL = py("\\b(i|i'm|i've|my|me|we|our|thanks|lol|lmao|bro|cooking|congrats|haha|tbh|plz)\\b|[?？]|https?://");
  var SLANG = py("\\b(can['’]t wait|looking forward|let['’]s go|thank u|wen)\\b");
  var PRAISE = py("\\b(great|exciting|thoughtful|impressive|brilliant|amazing|wonderful|promising|fascinating|inspiring|effortless|reliable|accessible|collaboration|innovation|such an?|love (seeing|that|this|the)|feels? (like|so|truly|welcoming|thoughtful)|crucial step|meaningful step|changes everything|matters most|hard work|deserves)\\b");
  var TEXTBOOK = py("requires comparing|alternative approaches|realistic constraints|depend on governance|responsible innovation|measurable outcomes|clearly defined problems|broader strategic goals|real-world applications|emerging ecosystems|long-term impact of|practical value of|organizations adopting|operational tradeoffs|lowers the barrier");
  var ACAD = py("\\b(governance|constraints|outcomes|ecosystems|tradeoffs|framework|integration|paradigm|scalability|optimization|reproduc\\w*|architecture)\\b");
  var PERSONA = py("每天(讲|追踪|刷|分享)|我是.{1,4}酱|用人话讲", "");
  var ZH_NEWS = py("每天(\\d+条)?\\s*(AI|讲|追踪|刷|分享)|早报|晚间深度");
  var ZH_COL = py("[啊呀呢吧吗哦啦哈嘛😂😭👍🙏🔥?？!！]", "");
  var CJK = py("[\\u4e00-\\u9fff\\u3040-\\u30ff\\uac00-\\ud7af]", "");

  var RE_LEAD_MENTIONS = py("^(\\s*@\\w+)+", "");
  var RE_URL_OR_MENTION = py("https?://\\S+|@\\w+", "g");
  var RE_LONG_WORDS = py("[a-z]{5,}", "g");
  var RE_LATIN_LETTERS = py("[A-Za-z]", "g");
  var RE_LATIN_WORDS = py("[A-Za-z]+", "g");
  var RE_HAN = py("[\\u4e00-\\u9fff]", "g");

  function count(re, s) { var m = s.match(re); return m ? m.length : 0; }

  // Python str.strip(): whitespace = chars where str.isspace() is true.
  var PY_WS = S;
  var RE_STRIP = new RegExp("^" + PY_WS + "+|" + PY_WS + "+$", "g");
  function strip(s) { return (s || "").replace(RE_STRIP, ""); }

  function _strip(t) { return strip((t || "").replace(RE_LEAD_MENTIONS, "")); }
  function _words(t) {
    var s = (t || "").replace(RE_URL_OR_MENTION, "").toLowerCase();
    var m = s.match(RE_LONG_WORDS);
    return new Set(m || []);
  }
  function _clip(x, lo, hi) { lo = lo === undefined ? 0 : lo; hi = hi === undefined ? 1 : hi; return x < lo ? lo : hi < x ? hi : x; }
  function _eng(t) { return !CJK.test(t) && count(RE_LATIN_LETTERS, t) >= 8 && count(RE_LATIN_WORDS, t) >= 3; }

  function get(r, k) { var v = r[k]; return v === undefined ? null : v; }
  function or0(v) { return v ? v : 0; }

  function _assist(r) {
    if (ASSIST.test(get(r, "author_description") || "")) return true;
    return get(r, "author_verified_type") === "business" && or0(get(r, "author_followers")) >= 1e5 &&
      or0(get(r, "author_following")) <= 20 && or0(get(r, "author_tweet_count")) >= 1e5;
  }

  function _persona(r, t) {
    var b = get(r, "author_description") || ""; var zh = count(RE_HAN, t);
    var age = get(r, "author_account_age_days"), fol = or0(get(r, "author_followers"));
    if (age !== null && age <= 14 && fol <= 1 && zh >= 30 && PERSONA.test(b)) return true;
    return zh >= 80 && ZH_NEWS.test(b) && !ZH_COL.test(t);
  }

  // Returns {score, signals:[{key, label, delta}]} — score identical to Python _score.
  function _scoreExplain(r) {
    var sig = [];
    var t = _strip(get(r, "reply_text"));
    if (_assist(r)) return { score: 0.96, signals: [{ key: "assist", label: "账号自称 AI / AI 助手，或企业认证的超大自动化账号", delta: 0.96 }] };
    if (_persona(r, t)) return { score: 0.90, signals: [{ key: "persona", label: "中文人设号 / 每日 AI 早报号的工整长文", delta: 0.90 }] };
    var b = get(r, "author_description") || "", fol = or0(get(r, "author_followers"));
    var s = 0;
    if (_eng(t)) {
      s += 0.18;
      var bs = 0;
      for (var i = 0; i < BIO_CUES.length; i++) if (BIO_CUES[i][0].test(b)) bs += BIO_CUES[i][1];
      bs = _clip(bs, 0, 0.52);
      if (bs > 0) { s += bs; sig.push({ key: "bio", label: "简介带网红 / 推广 / AI 博主特征", delta: bs }); }
      var fs = _clip((Math.log10(Math.max(1, fol)) - 3.3) / 1.5);
      if (fs > 0) { s += 0.30 * fs; sig.push({ key: "followers", label: "粉丝数较多（英文回复）", delta: 0.30 * fs }); }
      var lst = or0(get(r, "author_listed_count"));
      if (lst >= 10) { var l2 = 0.05 * _clip((Math.log10(lst) - 1.0) / 1.5); s += l2; if (l2 > 0) sig.push({ key: "listed", label: "被较多列表收录", delta: l2 }); }
      if (PRAISE.test(t)) { s += 0.08; sig.push({ key: "praise", label: "泛泛的英文夸奖", delta: 0.08 }); }
      var lat = or0(get(r, "seconds_since_parent_post"));
      var ls = _clip((Math.log10(Math.max(60, lat)) - 3.5) / 1.5);
      if (ls > 0) { s += 0.07 * ls; sig.push({ key: "latency", label: "发帖较久之后才回复", delta: 0.07 * ls }); }
      if (TEXTBOOK.test(t)) { s += 0.72; sig.push({ key: "textbook", label: "教科书式的套话", delta: 0.72 }); }
      var rw = _words(t), pw = _words(get(r, "parent_post_text")), cas = CASUAL.test(t);
      var overlap = false;
      rw.forEach(function (w) { if (pw.has(w)) overlap = true; });
      if (rw.size >= 7 && pw.size >= 3 && !overlap && lat >= 43200 && !cas) {
        s += 0.35; sig.push({ key: "offtopic", label: "与原帖无关的正式英文，且回复很晚", delta: 0.35 });
        if (ACAD.test(t)) { s += 0.25; sig.push({ key: "acad", label: "抽象的学术 / 商业名词", delta: 0.25 }); }
      }
      var age = get(r, "author_account_age_days"), tw = or0(get(r, "author_tweet_count"));
      var tpd = tw / Math.max(1, age || 1);
      if (age !== null && age <= 60 && tw >= 500 && tpd >= 80 && rw.size >= 10 && !cas) {
        var vs = _clip(Math.log10(tpd) - 1.5); s += 0.58 * vs;
        if (vs > 0) sig.push({ key: "velocity", label: "新账号但发帖极频繁", delta: 0.58 * vs });
      }
      if (cas) { s -= 0.18; sig.push({ key: "casual", label: "口语 / 第一人称 / 提问 / 链接（偏真人）", delta: -0.18 }); }
      var lower = false;
      if (t) { var c0 = String.fromCodePoint(t.codePointAt(0)); lower = c0.toLowerCase() === c0 && c0.toUpperCase() !== c0; }
      if (lower || SLANG.test(t)) { s -= 0.12; sig.push({ key: "slang", label: "小写开头或网络俚语（偏真人）", delta: -0.12 }); }
    }
    return { score: _clip(s), signals: sig };
  }

  function _score(r) { return _scoreExplain(r).score; }

  // Batch-local peer signal: same bio (>=15 chars) + same verified type, max pre-boost score.
  function prepareBatch(batch) {
    var out = batch.map(function (r) { return Object.assign({}, r); });
    var hi = new Map();
    out.forEach(function (r) {
      var b = strip(get(r, "author_description") || "");
      if (Array.from(b).length >= 15) {
        var k = JSON.stringify([b, get(r, "author_verified_type") === undefined ? null : get(r, "author_verified_type")]);
        var sc = _score(r);
        if (sc > (hi.has(k) ? hi.get(k) : 0)) hi.set(k, sc);
      }
    });
    out.forEach(function (r) {
      var b = strip(get(r, "author_description") || "");
      if (Array.from(b).length >= 15) {
        var k = JSON.stringify([b, get(r, "author_verified_type") === undefined ? null : get(r, "author_verified_type")]);
        r._peer = hi.has(k) ? hi.get(k) : 0;
      }
    });
    return out;
  }

  function detectExplain(reply) {
    var ex = _scoreExplain(reply);
    var s = ex.score;
    var peer = or0(reply._peer);
    if (peer >= 0.85 && _eng(_strip(get(reply, "reply_text"))) && s < 0.85) {
      var before = s;
      s = _clip(s + 0.22);
      ex.signals.push({ key: "peer", label: "同批回复里有简介完全相同的账号被判为 AI", delta: s - before });
    }
    ex.signals.sort(function (a, b) { return Math.abs(b.delta) - Math.abs(a.delta); });
    return { score: s, signals: ex.signals };
  }

  function detect(reply) { return detectExplain(reply).score; }

  var api = {
    THRESHOLD: 0.8103,
    detect: detect,
    detectExplain: detectExplain,
    prepareBatch: prepareBatch,
    isEnglish: function (t) { return _eng(_strip(t)); },
    _internal: { pyStrip: strip },
  };
  root.XAIDetector = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
