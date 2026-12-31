/*
 * Isolated-world content script. Finds replies on X status (tweet detail) pages, builds the
 * detector input from the DOM plus any author profile data captured by page-hook.js, scores
 * each reply with the JS port of detector_v2, and renders a badge next to the username.
 * Everything stays in the page; no network requests are made by the extension.
 */
(function () {
  "use strict";
  var D = globalThis.XAIDetector;
  if (!D) return;

  var DEFAULTS = { enabled: true, threshold: D.THRESHOLD, onlyAI: false, showHuman: true };
  var settings = Object.assign({}, DEFAULTS);
  var SUSPICIOUS_FLOOR = 0.5;

  // Captured data (in memory only).
  var tweetsById = new Map();      // tweet id -> {id, text, created_at, conversation_id, in_reply_to, user}
  var usersByHandle = new Map();   // lower-case handle -> user profile
  var graphqlSeen = false;

  var BADGE_CLASS = "xai-badge";
  var state = new WeakMap();       // article -> {sig, ...}
  var scheduled = false;
  var lastUrl = location.href;

  // ---------- data capture ----------
  window.addEventListener("message", function (ev) {
    if (ev.source !== window || !ev.data || ev.data.source !== "x-ai-reply-detector" || ev.data.kind !== "graphql") return;
    var d = ev.data;
    graphqlSeen = true;
    (d.tweets || []).forEach(function (t) {
      if (!t || !t.id) return;
      var prev = tweetsById.get(t.id) || {};
      var merged = Object.assign({}, prev, t);
      if (t.text == null && prev.text != null) merged.text = prev.text;
      if (!t.user && prev.user) merged.user = prev.user;
      tweetsById.set(t.id, merged);
      if (t.user && t.user.screen_name) mergeUser(t.user);
    });
    (d.users || []).forEach(mergeUser);
    schedule();
  });

  function mergeUser(u) {
    if (!u || !u.screen_name) return;
    var prev = usersByHandle.get(u.screen_name) || {};
    var out = Object.assign({}, prev);
    Object.keys(u).forEach(function (k) { if (u[k] !== null && u[k] !== undefined) out[k] = u[k]; });
    usersByHandle.set(u.screen_name, out);
  }

  // ---------- helpers ----------
  function statusIdFromUrl(href) {
    var m = /\/status(?:es)?\/(\d+)/.exec(href || location.pathname);
    return m ? m[1] : null;
  }
  function isDetailPage() { return !!statusIdFromUrl(location.pathname); }

  function parseTime(s) {
    if (!s) return null;
    var t = Date.parse(s);
    return isNaN(t) ? null : t;
  }

  function nodeText(el) {
    // textContent, but keep line breaks from <br> and use emoji alt text.
    var out = "";
    (function walk(n) {
      for (var c = n.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) out += c.nodeValue;
        else if (c.nodeType === 1) {
          if (c.tagName === "BR") out += "\n";
          else if (c.tagName === "IMG") out += c.getAttribute("alt") || "";
          else walk(c);
        }
      }
    })(el);
    return out;
  }

  function ownTweetTextEl(article) {
    var els = article.querySelectorAll('[data-testid="tweetText"]');
    for (var i = 0; i < els.length; i++) {
      var q = els[i].closest('div[role="link"]');
      if (q && q !== article && article.contains(q) && q.querySelector('[data-testid="User-Name"]')) continue; // quoted tweet
      return els[i];
    }
    return null;
  }

  function articleInfo(article) {
    var timeEl = article.querySelector('a[href*="/status/"] time');
    var id = null, created = null;
    if (timeEl) {
      var a = timeEl.closest("a");
      id = statusIdFromUrl(a && a.getAttribute("href"));
      created = timeEl.getAttribute("datetime");
    }
    if (!id) {
      var links = article.querySelectorAll('a[href*="/status/"]');
      for (var i = 0; i < links.length && !id; i++) id = statusIdFromUrl(links[i].getAttribute("href"));
    }
    var handle = null;
    var userName = article.querySelector('[data-testid="User-Name"]');
    if (userName) {
      var hs = userName.querySelectorAll('a[href^="/"]');
      for (var j = 0; j < hs.length; j++) {
        var m = /^\/([A-Za-z0-9_]{1,20})\/?$/.exec(hs[j].getAttribute("href") || "");
        if (m) { handle = m[1].toLowerCase(); break; }
      }
    }
    var textEl = ownTweetTextEl(article);
    var text = textEl ? nodeText(textEl) : "";
    return { id: id, created: created, handle: handle, text: text, userName: userName, socialContext: !!article.querySelector('[data-testid="socialContext"]') };
  }

  function profileFor(info) {
    var u = null;
    var t = info.id ? tweetsById.get(info.id) : null;
    if (t && t.user) u = t.user;
    if (info.handle && usersByHandle.has(info.handle)) {
      var h = usersByHandle.get(info.handle);
      if (!u) u = h;
      else {
        var m = Object.assign({}, h, u);
        Object.keys(h).forEach(function (k) { if (m[k] === null || m[k] === undefined) m[k] = h[k]; });
        u = m;
      }
    }
    return { profile: u, tweet: t };
  }

  function roundHalfUp(x) { return Math.floor(x + 0.5); }

  // ---------- page scan ----------
  function scan() {
    scheduled = false;
    if (location.href !== lastUrl) { lastUrl = location.href; }
    if (!settings.enabled || !isDetailPage()) { removeAll(); return; }

    var articles = Array.prototype.slice.call(document.querySelectorAll('article[data-testid="tweet"]'));
    if (!articles.length) return;
    var infos = articles.map(articleInfo);
    var focalId = statusIdFromUrl(location.pathname);
    var focalIdx = infos.findIndex(function (x) { return x.id && x.id === focalId; });
    if (focalIdx < 0) focalIdx = 0;

    // Conversation root: captured conversation_id if known, else the first ancestor article, else the focal tweet.
    var focalCaptured = tweetsById.get(focalId);
    var rootId = (focalCaptured && focalCaptured.conversation_id) || (infos[0].id) || focalId;
    var rootIdx = infos.findIndex(function (x) { return x.id && x.id === rootId; });
    if (rootIdx < 0) rootIdx = 0;
    var rootCaptured = tweetsById.get(rootId);
    var rootText = (rootCaptured && rootCaptured.text != null) ? rootCaptured.text : infos[rootIdx].text;
    var rootTime = parseTime(rootCaptured && rootCaptured.created_at) || parseTime(infos[rootIdx].created);

    // Replies: every tweet article except the focal tweet and its ancestors, and except "pinned"/context cards.
    var items = [];
    for (var i = 0; i < articles.length; i++) {
      if (i === focalIdx || i < focalIdx) continue;
      var info = infos[i];
      if (info.id && info.id === rootId) continue;
      items.push({ article: articles[i], info: info });
    }

    var rows = items.map(function (it) {
      var pf = profileFor(it.info);
      var p = pf.profile || {};
      var t = pf.tweet;
      var text = (t && t.text != null) ? t.text : it.info.text;
      var replyTime = parseTime(t && t.created_at) || parseTime(it.info.created);
      var secs = (replyTime != null && rootTime != null) ? Math.trunc((replyTime - rootTime) / 1000) : null;
      var createdUser = parseTime(p.created_at);
      var age = (createdUser != null && replyTime != null) ? roundHalfUp((replyTime - createdUser) / 86400000) : null;
      var hasProfile = !!pf.profile && (p.description != null || p.followers != null);
      it.lowConfidence = !hasProfile;
      it.text = text;
      return {
        reply_text: text,
        parent_post_text: rootText || "",
        seconds_since_parent_post: secs,
        author_description: p.description != null ? p.description : "",
        author_verified_type: p.verified_type || "none",
        author_followers: p.followers != null ? p.followers : 0,
        author_following: p.following != null ? p.following : 0,
        author_tweet_count: p.tweet_count != null ? p.tweet_count : 0,
        author_listed_count: p.listed_count != null ? p.listed_count : 0,
        author_account_age_days: age,
      };
    });

    var prepared = D.prepareBatch(rows);
    var counts = { ai: 0, suspicious: 0, human: 0, low: 0 };
    prepared.forEach(function (row, k) {
      var it = items[k];
      var ex = D.detectExplain(row);
      render(it, ex, row);
      var cls = classify(ex.score);
      counts[cls]++;
      if (it.lowConfidence) counts.low++;
    });
    // Clean badges on non-reply articles (focal / ancestors).
    for (var j = 0; j <= focalIdx && j < articles.length; j++) removeBadges(articles[j]);
    document.documentElement.setAttribute("data-xai-only", settings.onlyAI ? "1" : "0");
    lastCounts = counts;
  }

  var lastCounts = { ai: 0, suspicious: 0, human: 0, low: 0 };

  function classify(score) {
    if (score >= settings.threshold) return "ai";
    if (score >= Math.min(SUSPICIOUS_FLOOR, settings.threshold)) return "suspicious";
    return "human";
  }

  function pct(s) { return Math.round(s * 100) + "%"; }

  function render(it, ex, row) {
    var article = it.article;
    var userName = it.info.userName;
    if (!userName) return;
    var cls = classify(ex.score);
    var sig = ex.signals.slice(0, 4).map(function (s) {
      return (s.delta >= 0 ? "+" : "−") + Math.abs(s.delta).toFixed(2) + " " + s.label;
    }).join("\n");
    var head = (cls === "ai" ? "AI" : cls === "suspicious" ? "可疑" : "Human") + " · AI 概率 " + pct(ex.score) +
      "（阈值 " + pct(settings.threshold) + "）";
    var basis = it.lowConfidence
      ? "仅根据页面文字判断（低置信）：还没拿到这个账号的简介、粉丝数等资料"
      : "依据：评论文字 + 账号资料（来自 X 页面已加载的数据）";
    var title = head + "\n" + basis + (sig ? "\n主要信号：\n" + sig : "\n没有触发明显的 AI 信号");
    var label = cls === "ai" ? "AI " + pct(ex.score) : cls === "suspicious" ? "可疑 " + pct(ex.score) : "Human";
    if (it.lowConfidence) label += " ?";

    var key = [cls, label, title, settings.showHuman ? 1 : 0].join("|");
    // Put the badge inline at the end of the name/handle/time line.
    var host = userName.firstElementChild || userName;
    var badge = host.querySelector(":scope > ." + BADGE_CLASS);
    if (!badge) {
      badge = document.createElement("span");
      badge.className = BADGE_CLASS;
      host.appendChild(badge);
    }
    if (badge.getAttribute("data-xai-key") !== key) {
      badge.setAttribute("data-xai-key", key);
      badge.textContent = label;
      badge.title = title;
      badge.setAttribute("data-xai-class", cls);
      badge.setAttribute("data-xai-low", it.lowConfidence ? "1" : "0");
      badge.style.display = (cls === "human" && !settings.showHuman) ? "none" : "";
    }
    if (article.getAttribute("data-xai-reply") !== cls) article.setAttribute("data-xai-reply", cls);
  }

  function removeBadges(article) {
    article.querySelectorAll("." + BADGE_CLASS).forEach(function (b) { b.remove(); });
    article.removeAttribute("data-xai-reply");
  }
  function removeAll() {
    document.querySelectorAll("." + BADGE_CLASS).forEach(function (b) { b.remove(); });
    document.querySelectorAll("[data-xai-reply]").forEach(function (a) { a.removeAttribute("data-xai-reply"); });
    document.documentElement.setAttribute("data-xai-only", "0");
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(scan, 150);
  }

  // Only react to mutations that add/remove tweet articles or change tweet text, not to our own badges.
  function relevant(muts) {
    for (var i = 0; i < muts.length; i++) {
      var m = muts[i];
      if (m.target && m.target.closest && m.target.closest("." + BADGE_CLASS)) continue;
      var lists = [m.addedNodes, m.removedNodes];
      for (var l = 0; l < 2; l++) {
        for (var j = 0; j < lists[l].length; j++) {
          var n = lists[l][j];
          if (n.nodeType !== 1) { if (m.target.closest && m.target.closest('[data-testid="tweetText"]')) return true; continue; }
          if (n.classList && n.classList.contains(BADGE_CLASS)) continue;
          if ((n.matches && n.matches('article, [data-testid="tweetText"], [data-testid="cellInnerDiv"]')) ||
              (n.querySelector && n.querySelector('article[data-testid="tweet"], [data-testid="tweetText"]'))) return true;
        }
      }
    }
    return false;
  }

  var mo = new MutationObserver(function (muts) {
    if (location.href !== lastUrl || relevant(muts)) schedule();
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });

  // SPA navigation fallback.
  setInterval(function () { if (location.href !== lastUrl) { lastUrl = location.href; schedule(); } }, 800);

  // ---------- settings ----------
  function loadSettings(cb) {
    try {
      chrome.storage.local.get(DEFAULTS, function (s) {
        settings = Object.assign({}, DEFAULTS, s || {});
        cb && cb();
      });
    } catch (e) { cb && cb(); }
  }
  try {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== "local") return;
      Object.keys(changes).forEach(function (k) { if (k in DEFAULTS) settings[k] = changes[k].newValue; });
      schedule();
    });
    chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
      if (msg && msg.kind === "xai-status") {
        sendResponse({ counts: lastCounts, graphqlSeen: graphqlSeen, profiles: usersByHandle.size, detail: isDetailPage(), enabled: settings.enabled });
      }
    });
  } catch (e) {}

  loadSettings(schedule);
})();
