/*
 * Runs in the page's MAIN world at document_start.
 * Passively observes JSON responses that X's own web app already fetches (GraphQL TweetDetail,
 * TweetResultByRestId, UserByScreenName, hover cards, ...) and forwards the tweet/user objects
 * to the isolated-world content script via window.postMessage. It never issues requests itself,
 * never modifies responses, and nothing leaves the browser.
 */
(function () {
  "use strict";
  if (window.__xaiReplyHookInstalled) return;
  window.__xaiReplyHookInstalled = true;
  var TAG = "x-ai-reply-detector";

  var HTML_ENTITIES = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&apos;": "'",
    "&nbsp;": "\u00a0",
  };

  function unescapeHtml(s) {
    if (typeof s !== "string" || s.indexOf("&") === -1) return s;
    return s.replace(/&(?:amp|lt|gt|quot|apos|nbsp|#(\d+)|#[xX]([0-9a-fA-F]+));/g, function (m, dec, hex) {
      if (dec !== undefined || hex !== undefined) {
        var cp = parseInt(dec !== undefined ? dec : hex, dec !== undefined ? 10 : 16);
        if (!isFinite(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return m;
        return String.fromCodePoint(cp);
      }
      return HTML_ENTITIES[m] || m;
    });
  }

  function unwrap(res) {
    var seen = 0;
    while (res && typeof res === "object" && seen++ < 4) {
      if (res.__typename === "TweetWithVisibilityResults" && res.tweet) { res = res.tweet; continue; }
      if (res.tweet_results && res.tweet_results.result) { res = res.tweet_results.result; continue; }
      if (res.result && !res.legacy && !res.rest_id) { res = res.result; continue; }
      break;
    }
    return res;
  }

  function userInfo(u) {
    if (!u || typeof u !== "object") return null;
    if (u.__typename === "UserUnavailable") return null;
    var lg = u.legacy || {};
    var core = u.core || {};
    var screen = lg.screen_name || core.screen_name;
    if (!screen) return null;
    var vt = (u.verification && u.verification.verified_type) || lg.verified_type || u.verified_type || "";
    var verifiedType = "none";
    if (/^(business|government)$/i.test(vt)) verifiedType = "business";
    else if (u.is_blue_verified || lg.verified) verifiedType = "blue";
    var bio = lg.description;
    if (bio == null && u.profile_bio && typeof u.profile_bio.description === "string") bio = u.profile_bio.description;
    var num = function (a, b) { return typeof a === "number" ? a : (typeof b === "number" ? b : null); };
    return {
      screen_name: String(screen).toLowerCase(),
      description: typeof bio === "string" ? unescapeHtml(bio) : null,
      followers: num(lg.followers_count, u.followers_count),
      following: num(lg.friends_count, u.friends_count),
      tweet_count: num(lg.statuses_count, u.statuses_count),
      listed_count: num(lg.listed_count, u.listed_count),
      created_at: lg.created_at || core.created_at || u.created_at || null,
      verified_type: verifiedType,
    };
  }

  function tweetInfo(t) {
    t = unwrap(t);
    if (!t || typeof t !== "object" || !t.rest_id) return null;
    var lg = t.legacy || {};
    var text = null;
    try {
      var nt = t.note_tweet && t.note_tweet.note_tweet_results && t.note_tweet.note_tweet_results.result;
      if (nt && typeof nt.text === "string") text = nt.text;
    } catch (e) {}
    if (text == null && typeof lg.full_text === "string") text = lg.full_text;
    var user = null;
    try {
      var ur = t.core && t.core.user_results && t.core.user_results.result;
      if (ur && ur.__typename === "UserUnavailable" && ur.unavailable_user_results) ur = null;
      user = userInfo(ur);
    } catch (e) {}
    if (text == null && !lg.created_at) return null;
    return {
      id: String(t.rest_id),
      text: typeof text === "string" ? unescapeHtml(text) : text,
      created_at: lg.created_at || null,
      conversation_id: lg.conversation_id_str || null,
      in_reply_to: lg.in_reply_to_status_id_str || null,
      user: user,
    };
  }

  function collect(obj, tweets, users, depth, budget) {
    if (!obj || typeof obj !== "object" || depth > 40 || budget.n++ > 200000) return;
    if (Array.isArray(obj)) {
      for (var i = 0; i < obj.length; i++) collect(obj[i], tweets, users, depth + 1, budget);
      return;
    }
    if (obj.tweet_results && obj.tweet_results.result) {
      var ti = tweetInfo(obj.tweet_results.result);
      if (ti) tweets.push(ti);
    } else if (obj.rest_id && obj.legacy && (obj.legacy.full_text !== undefined || obj.legacy.conversation_id_str !== undefined)) {
      var ti2 = tweetInfo(obj);
      if (ti2) tweets.push(ti2);
    }
    if ((obj.__typename === "User" || (obj.legacy && obj.legacy.screen_name && obj.legacy.followers_count !== undefined)) && !obj.legacy.full_text) {
      var ui = userInfo(obj);
      if (ui) users.push(ui);
    }
    for (var k in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
      var v = obj[k];
      if (v && typeof v === "object") collect(v, tweets, users, depth + 1, budget);
    }
  }

  function handleText(url, text) {
    if (!text || text.length < 2 || (text[0] !== "{" && text[0] !== "[")) return;
    var data;
    try { data = JSON.parse(text); } catch (e) { return; }
    var tweets = [], users = [];
    try { collect(data, tweets, users, 0, { n: 0 }); } catch (e) { return; }
    if (!tweets.length && !users.length) return;
    try {
      window.postMessage({ source: TAG, kind: "graphql", url: String(url || ""), tweets: tweets, users: users }, window.location.origin);
    } catch (e) {}
  }

  function interesting(url) {
    url = String(url || "");
    return /\/(graphql|graphql\/)/.test(url) || /\/i\/api\//.test(url) || /api\.x\.com|api\.twitter\.com/.test(url);
  }

  var origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function () {
      var args = arguments;
      var p = origFetch.apply(this, args);
      try {
        var req = args[0];
        var url = typeof req === "string" ? req : (req && req.url) || "";
        if (interesting(url)) {
          p.then(function (res) {
            try {
              var ct = res.headers && res.headers.get && res.headers.get("content-type");
              if (ct && ct.indexOf("json") === -1) return;
              res.clone().text().then(function (t) { handleText(url, t); }, function () {});
            } catch (e) {}
          }, function () {});
        }
      } catch (e) {}
      return p;
    };
  }

  var XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    var origOpen = XHR.prototype.open;
    var origSend = XHR.prototype.send;
    XHR.prototype.open = function (method, url) {
      try { this.__xaiUrl = url; } catch (e) {}
      return origOpen.apply(this, arguments);
    };
    XHR.prototype.send = function () {
      try {
        var xhr = this;
        if (interesting(xhr.__xaiUrl)) {
          xhr.addEventListener("load", function () {
            try {
              if (xhr.responseType === "" || xhr.responseType === "text") handleText(xhr.__xaiUrl, xhr.responseText);
              else if (xhr.responseType === "json" && xhr.response) handleText(xhr.__xaiUrl, JSON.stringify(xhr.response));
            } catch (e) {}
          });
        }
      } catch (e) {}
      return origSend.apply(this, arguments);
    };
  }
})();
