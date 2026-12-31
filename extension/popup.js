(function () {
  var DEFAULTS = { enabled: true, threshold: 0.8103, onlyAI: false, showHuman: true };
  var $ = function (id) { return document.getElementById(id); };
  function show(s) {
    $("enabled").checked = !!s.enabled;
    $("onlyAI").checked = !!s.onlyAI;
    $("showHuman").checked = !!s.showHuman;
    $("threshold").value = Number(s.threshold).toFixed(2);
    $("thrVal").textContent = Number(s.threshold).toFixed(2);
  }
  chrome.storage.local.get(DEFAULTS, show);
  function save(k, v) { var o = {}; o[k] = v; chrome.storage.local.set(o); }
  $("enabled").addEventListener("change", function (e) { save("enabled", e.target.checked); });
  $("onlyAI").addEventListener("change", function (e) { save("onlyAI", e.target.checked); });
  $("showHuman").addEventListener("change", function (e) { save("showHuman", e.target.checked); });
  $("threshold").addEventListener("input", function (e) {
    var v = Number(e.target.value);
    $("thrVal").textContent = v.toFixed(2);
    save("threshold", v);
  });
  $("reset").addEventListener("click", function () { save("threshold", DEFAULTS.threshold); show(Object.assign({}, DEFAULTS, { threshold: DEFAULTS.threshold })); chrome.storage.local.get(DEFAULTS, show); });

  chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
    var tab = tabs && tabs[0];
    if (!tab) return;
    chrome.tabs.sendMessage(tab.id, { kind: "xai-status" }, function (r) {
      if (chrome.runtime.lastError || !r) { $("status").textContent = "请在 x.com 的帖子详情页使用。"; return; }
      if (!r.detail) { $("status").textContent = "当前不是帖子详情页，打开一条帖子后才会打标。"; return; }
      var c = r.counts || {};
      $("status").textContent = "本页已加载的评论：AI " + (c.ai || 0) + " · 可疑 " + (c.suspicious || 0) + " · Human " + (c.human || 0) +
        (c.low ? "（其中 " + c.low + " 条低置信）" : "") + "。账号资料：" + (r.graphqlSeen ? "已读取 " + r.profiles + " 个账号" : "尚未读取到，暂按页面文字判断");
    });
  });
})();
