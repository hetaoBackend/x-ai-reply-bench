#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");
const PY_DETECTOR = path.join(ROOT, "detector", "detector.py");
const JS_DETECTOR = path.join(ROOT, "extension", "detector.js");
const PAGE_HOOK = path.join(ROOT, "extension", "page-hook.js");
const TOL = 1e-12;

const require = createRequire(import.meta.url);
const XAIDetector = require(JS_DETECTOR);

function findPython() {
  const candidates = [];
  if (process.env.PYTHON) candidates.push(process.env.PYTHON);
  candidates.push("python3", "python");
  for (const cmd of candidates) {
    const res = spawnSync(cmd, ["-c", "import sys; print(sys.version_info[0])"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    });
    if (!res.error && res.status === 0 && res.stdout.trim() === "3") {
      return cmd;
    }
  }
  throw new Error("Python 3 interpreter not found (tried python3, python).");
}

function runPythonDetector(pythonCmd, rows, { unescapeRaw = false } = {}) {
  const pyCode = [
    "import html, importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('detector', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "unescape_raw = sys.argv[2] == '1'",
    "rows = json.loads(sys.stdin.buffer.read().decode('utf-8'))",
    "if unescape_raw:",
    "    for r in rows:",
    "        for k in ('reply_text', 'parent_post_text', 'author_description'):",
    "            if isinstance(r.get(k), str):",
    "                r[k] = html.unescape(r[k])",
    "single = [mod.detect(r) for r in rows]",
    "batched = [mod.detect(r) for r in mod.prepare_batch(rows)]",
    "sys.stdout.buffer.write(json.dumps({'single': single, 'batched': batched}).encode('utf-8'))",
  ].join("\n");

  const res = spawnSync(pythonCmd, ["-c", pyCode, PY_DETECTOR, unescapeRaw ? "1" : "0"], {
    input: JSON.stringify(rows),
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" },
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Python detector failed (exit ${res.status}):\n${res.stderr}`);
  }
  return JSON.parse(res.stdout);
}

function makeRow(overrides = {}) {
  return {
    reply_text: "",
    parent_post_text: "Launching a new open benchmark for evaluating reply quality across threads.",
    seconds_since_parent_post: 1200,
    author_description: "",
    author_verified_type: "none",
    author_followers: 150,
    author_following: 120,
    author_tweet_count: 300,
    author_listed_count: 2,
    author_account_age_days: 400,
    ...overrides,
  };
}

function buildSyntheticBatch() {
  const sharedPeerBio = "Sharing daily product notes and thoughtful commentary.";
  const formalAcadReply =
    "Governance architecture optimization scalability framework integration paradigm.";
  return [
    {
      name: "regression_multi_mention_offtopic_acad_060",
      // Without /g on RE_URL_OR_MENTION, only @alpha is stripped; the remaining 6 mentions
      // (all 5+ letters) inflate rw.size from 1 to 7 and trigger offtopic (+0.35) + acad (+0.25) = +0.60 drift.
      row: makeRow({
        reply_text: "Governance @alpha @bravo @charlie @delta @epsilon @foxtrot @gamma",
        parent_post_text: "Building reliable compilers requires careful testing.",
        seconds_since_parent_post: 86400,
      }),
    },
    {
      name: "regression_multi_url_parent_offtopic_acad_060",
      // Without /g on RE_URL_OR_MENTION, 2nd & 3rd URLs in parent_post_text remain in pw,
      // inflating pw.size >= 3 and triggering offtopic (+0.35) + acad (+0.25) = +0.60 drift.
      row: makeRow({
        reply_text: formalAcadReply,
        parent_post_text:
          "Check https://alpha.example/first https://bravo.example/second https://charlie.example/third",
        seconds_since_parent_post: 86400,
      }),
    },
    {
      name: "regression_unicode_word_combining_mark_060",
      // Python \w excludes combining marks (\p{M}); @\w+ stops before \u0301 leaving 'bravo' in pw.
      row: makeRow({
        reply_text: formalAcadReply,
        parent_post_text: "Check first @a\u0301bravo",
        seconds_since_parent_post: 86400,
      }),
    },
    {
      name: "regression_unicode_ws_nel_060",
      // Python \s includes U+0085 (NEL); \S+ stops before \u0085 leaving 'bravo' in pw.
      row: makeRow({
        reply_text: formalAcadReply,
        parent_post_text: "Check first https://x\u0085bravo",
        seconds_since_parent_post: 86400,
      }),
    },
    {
      name: "regression_unicode_ws_bom_060",
      // Python \s excludes U+FEFF (BOM); \S+ consumes across \ufeff so 'bravo' is stripped.
      row: makeRow({
        reply_text: formalAcadReply,
        parent_post_text: "Check first https://x\ufeffbravo",
        seconds_since_parent_post: 86400,
      }),
    },
    {
      name: "multi_url_and_mention_in_reply",
      row: makeRow({
        reply_text:
          "Useful reference @alice @bob https://example.com/one https://example.org/two for readers.",
        parent_post_text: "Sharing documentation links for the release.",
        seconds_since_parent_post: 50000,
      }),
    },
    {
      name: "leading_mentions_stripped_and_lowercase",
      row: makeRow({
        reply_text: "  @alice @bob_123   actually this looks pretty clean to ship",
        parent_post_text: "Shipping the patch tonight.",
      }),
    },
    {
      name: "unicode_whitespace_strip_and_peer_boundary",
      row: makeRow({
        reply_text: "\u0085\u001c  @alice \t\u00a0Thoughtful progress across modern systems.\u001f\u0085",
        author_description: "\u0085\u001cAI & Tech creator\u001f\u0085",
        author_followers: 8000,
        author_listed_count: 45,
        seconds_since_parent_post: 9000,
      }),
    },
    {
      name: "assist_self_declared_ai",
      row: makeRow({
        reply_text: "Happy to help!",
        author_description: "Hi, I'm an AI assistant built for customer support.",
      }),
    },
    {
      name: "assist_grok_mention_in_bio",
      row: makeRow({
        reply_text: "Here is the summary.",
        author_description: "  @grok helper account",
      }),
    },
    {
      name: "assist_business_high_volume_bot",
      row: makeRow({
        reply_text: "Thanks for reaching out.",
        author_verified_type: "business",
        author_followers: 250000,
        author_following: 12,
        author_tweet_count: 150000,
      }),
    },
    {
      name: "zh_persona_new_account",
      row: makeRow({
        reply_text:
          "这是一段非常规整的中文产品体验分析，整体思路清晰明确，适合用来测试中文人设号规则触发条件。",
        author_description: "我是小智酱，每天分享前沿科技与效率工具",
        author_account_age_days: 7,
        author_followers: 1,
      }),
    },
    {
      name: "zh_news_formal_long",
      row: makeRow({
        reply_text:
          "本次模型架构更新在推理吞吐量与显存占用方面实现了显著优化，团队通过重构注意力缓存机制降低了长上下文场景下的延迟开销，并在多项公开基准测试中保持了稳定的准确率表现，为后续企业级部署提供了更加可靠的技术底座与工程参考路径。",
        author_description: "每天3条AI早报，专注大模型与工程实践",
        author_account_age_days: 120,
        author_followers: 5000,
      }),
    },
    {
      name: "zh_news_colloquial_exempt",
      row: makeRow({
        reply_text:
          "本次模型架构更新在推理吞吐量与显存占用方面实现了显著优化，团队通过重构注意力缓存机制降低了长上下文场景下的延迟开销，并在多项公开基准测试中保持了稳定的准确率表现，真的太强了吧！",
        author_description: "每天3条AI早报，专注大模型与工程实践",
        author_account_age_days: 120,
        author_followers: 5000,
      }),
    },
    {
      name: "offtopic_plus_acad_late_reply",
      row: makeRow({
        reply_text:
          "Strong governance constraints ensure measurable architecture integration across distributed ecosystems.",
        parent_post_text: "Cooking homemade pasta with fresh basil tonight.",
        seconds_since_parent_post: 90000,
      }),
    },
    {
      name: "ontopic_overlap_prevents_offtopic",
      row: makeRow({
        reply_text:
          "Strong governance constraints ensure measurable architecture integration across pasta ecosystems.",
        parent_post_text: "Cooking homemade pasta with fresh basil tonight.",
        seconds_since_parent_post: 90000,
      }),
    },
    {
      name: "high_velocity_new_account",
      row: makeRow({
        reply_text:
          "Detailed commentary explaining operational benchmarks, latency numbers, memory budgets, hardware utilization, compiler pipelines, and throughput characteristics.",
        parent_post_text: "Posting quarterly engineering updates for everyone.",
        author_account_age_days: 15,
        author_tweet_count: 3000,
        seconds_since_parent_post: 1800,
      }),
    },
    {
      name: "casual_lowercase_slang_human",
      row: makeRow({
        reply_text: "can't wait to try this out tbh, thanks bro!",
        author_description: "SWE and OSS contributor",
        author_followers: 400,
      }),
    },
    {
      name: "bio_cues_positive_and_negative_clamping",
      row: makeRow({
        reply_text: "Truly impressive and thoughtful innovation that deserves recognition.",
        author_description:
          "AI & Tech influencer | DM for collab | brand partner | contact@gmail.com | founder",
        author_followers: 60000,
        author_listed_count: 250,
        seconds_since_parent_post: 20000,
      }),
    },
    {
      name: "peer_batch_high_scorer_textbook",
      row: makeRow({
        reply_text:
          "Organizations adopting these systems face operational tradeoffs and must focus on measurable outcomes.",
        author_description: sharedPeerBio,
        author_verified_type: "blue",
        author_followers: 5000,
      }),
    },
    {
      name: "peer_batch_boosted_same_bio_same_verified",
      row: makeRow({
        reply_text: "Exciting progress across the entire developer community today.",
        author_description: `  ${sharedPeerBio}\u0085`,
        author_verified_type: "blue",
        author_followers: 500,
      }),
    },
    {
      name: "peer_batch_not_boosted_diff_verified",
      row: makeRow({
        reply_text: "Exciting progress across the entire developer community today.",
        author_description: sharedPeerBio,
        author_verified_type: "none",
        author_followers: 500,
      }),
    },
    {
      name: "peer_batch_short_bio_ignored",
      row: makeRow({
        reply_text: "Exciting progress across the entire developer community today.",
        author_description: "Short bio 123",
        author_verified_type: "blue",
      }),
    },
  ];
}

async function testPageHookAndEndToEnd(pythonCmd) {
  const hookSource = fs.readFileSync(PAGE_HOOK, "utf8");
  const posted = [];

  const rawTweet1Text =
    "Governance &amp; architecture &lt;v2&gt; &quot;ok&quot; &#39;yes&#39; &#x27;no&#x27; &nbsp; &amp;lt;raw&amp;gt; &#65; &#x42; &#128640; &#x1F680; &#55296; &#xD800; &#xDFFF; &#1114112; &#x110000;";
  const rawUser1Bio =
    "AI &amp; Tech creator &lt;dev&gt; &quot;pro&quot; &#39;x&#39; &#x27;y&#x27; &nbsp; &amp;lt;literal&amp;gt; &#128640; &#x1F680; &#xD800; &#x110000;";
  const rawTweet2Text =
    "Thoughtful innovation in AI &amp; tooling&nbsp;for modern engineering teams.";
  const rawUser2Bio = "AI &amp; Tech";

  const graphqlPayload = {
    data: {
      threaded_conversation_with_injections_v2: {
        instructions: [
          {
            entries: [
              {
                content: {
                  itemContent: {
                    tweet_results: {
                      result: {
                        rest_id: "1001",
                        legacy: {
                          full_text: rawTweet1Text,
                          created_at: "Thu Dec 31 10:00:00 +0000 2026",
                          conversation_id_str: "1000",
                          in_reply_to_status_id_str: "1000",
                        },
                        core: {
                          user_results: {
                            result: {
                              __typename: "User",
                              is_blue_verified: true,
                              legacy: {
                                screen_name: "EntityTester",
                                description: rawUser1Bio,
                                followers_count: 12000,
                                friends_count: 300,
                                statuses_count: 1400,
                                listed_count: 55,
                                created_at: "Mon Jan 01 00:00:00 +0000 2024",
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
              {
                content: {
                  itemContent: {
                    tweet_results: {
                      result: {
                        rest_id: "1002",
                        note_tweet: {
                          note_tweet_results: {
                            result: {
                              text: rawTweet2Text,
                            },
                          },
                        },
                        legacy: {
                          full_text: "Truncated...",
                          created_at: "Thu Dec 31 10:05:00 +0000 2026",
                          conversation_id_str: "1000",
                          in_reply_to_status_id_str: "1000",
                        },
                        core: {
                          user_results: {
                            result: {
                              __typename: "User",
                              is_blue_verified: false,
                              legacy: {
                                screen_name: "BioCueUser",
                                description: rawUser2Bio,
                                followers_count: 200,
                                friends_count: 100,
                                statuses_count: 500,
                                listed_count: 5,
                                created_at: "Mon Jan 01 00:00:00 +0000 2024",
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            ],
          },
        ],
      },
    },
  };

  function FakeXHR() {}
  FakeXHR.prototype.open = function () {};
  FakeXHR.prototype.send = function () {};

  const mockWindow = {
    location: { origin: "https://x.com" },
    postMessage(msg, targetOrigin) {
      posted.push({ msg, targetOrigin });
    },
    fetch: async () => {
      const body = JSON.stringify(graphqlPayload);
      return {
        headers: {
          get: (k) => (k.toLowerCase() === "content-type" ? "application/json; charset=utf-8" : null),
        },
        clone() {
          return { text: async () => body };
        },
      };
    },
    XMLHttpRequest: FakeXHR,
  };

  const sandbox = { window: mockWindow };
  const beforeKeys = new Set(Object.keys(mockWindow));
  vm.runInNewContext(hookSource, sandbox, { filename: PAGE_HOOK });

  const addedKeys = Object.keys(mockWindow).filter((k) => !beforeKeys.has(k));
  assert.deepEqual(
    addedKeys,
    ["__xaiReplyHookInstalled"],
    `page-hook.js must not leak extra window globals, got: ${addedKeys.join(", ")}`
  );

  await mockWindow.fetch("https://x.com/i/api/graphql/abc123/TweetDetail");
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(posted.length, 1, "Expected exactly one postMessage from page-hook.js");
  assert.equal(posted[0].targetOrigin, "https://x.com");
  const { tweets } = posted[0].msg;
  const t1 = tweets.find((t) => t.id === "1001");
  const t2 = tweets.find((t) => t.id === "1002");
  assert.ok(t1 && t2, "Expected both mocked tweets to be extracted");

  assert.equal(
    t1.text,
    "Governance & architecture <v2> \"ok\" 'yes' 'no' \u00a0 &lt;raw&gt; A B \u{1F680} \u{1F680} &#55296; &#xD800; &#xDFFF; &#1114112; &#x110000;",
    "Tweet text HTML entity unescaping mismatch"
  );
  assert.equal(
    t1.user.description,
    "AI & Tech creator <dev> \"pro\" 'x' 'y' \u00a0 &lt;literal&gt; \u{1F680} \u{1F680} &#xD800; &#x110000;",
    "User description HTML entity unescaping mismatch"
  );
  assert.equal(
    t2.text,
    "Thoughtful innovation in AI & tooling\u00a0for modern engineering teams.",
    "note_tweet HTML entity unescaping mismatch"
  );
  assert.equal(t2.user.description, "AI & Tech", "Bio HTML entity unescaping mismatch");

  // Independent E2E comparison:
  // - JS side scores the output decoded by page-hook.js
  // - Python side receives the RAW GraphQL strings and decodes them with html.unescape()
  const jsE2eRows = [t1, t2].map((t) =>
    makeRow({
      reply_text: t.text,
      parent_post_text: "Sharing updates on open benchmarks and evaluation.",
      seconds_since_parent_post: 3600,
      author_description: t.user.description,
      author_verified_type: t.user.verified_type,
      author_followers: t.user.followers,
      author_following: t.user.following,
      author_tweet_count: t.user.tweet_count,
      author_listed_count: t.user.listed_count,
      author_account_age_days: 730,
    })
  );

  const rawPyE2eRows = [
    { rawText: rawTweet1Text, rawBio: rawUser1Bio, t: t1 },
    { rawText: rawTweet2Text, rawBio: rawUser2Bio, t: t2 },
  ].map(({ rawText, rawBio, t }) =>
    makeRow({
      reply_text: rawText,
      parent_post_text: "Sharing updates on open benchmarks and evaluation.",
      seconds_since_parent_post: 3600,
      author_description: rawBio,
      author_verified_type: t.user.verified_type,
      author_followers: t.user.followers,
      author_following: t.user.following,
      author_tweet_count: t.user.tweet_count,
      author_listed_count: t.user.listed_count,
      author_account_age_days: 730,
    })
  );

  // Verify bio cue actually fires on t2 ("AI &amp; Tech" -> "AI & Tech")
  const ex2 = XAIDetector.detectExplain(jsE2eRows[1]);
  assert.ok(
    ex2.signals.some((s) => s.key === "bio" && Math.abs(s.delta - 0.14) <= TOL),
    `Expected AI & Tech bio cue (+0.14) to fire after unescaping, got signals: ${JSON.stringify(ex2.signals)}`
  );

  const pyRes = runPythonDetector(pythonCmd, rawPyE2eRows, { unescapeRaw: true });
  const jsSingle = jsE2eRows.map((r) => XAIDetector.detect(r));
  const jsBatched = XAIDetector.prepareBatch(jsE2eRows).map((r) => XAIDetector.detect(r));

  for (let i = 0; i < jsE2eRows.length; i++) {
    assert.ok(
      Math.abs(jsSingle[i] - pyRes.single[i]) <= TOL,
      `E2E single parity mismatch at #${i}: js=${jsSingle[i]} py=${pyRes.single[i]}`
    );
    assert.ok(
      Math.abs(jsBatched[i] - pyRes.batched[i]) <= TOL,
      `E2E batched parity mismatch at #${i}: js=${jsBatched[i]} py=${pyRes.batched[i]}`
    );
  }
}

async function main() {
  // 1. Check detector/detector.py size constraint (<= 5120 bytes)
  const pySize = fs.statSync(PY_DETECTOR).size;
  assert.ok(pySize <= 5120, `detector/detector.py size ${pySize} exceeds 5120 bytes`);

  const pythonCmd = findPython();

  // 2. Run synthetic parity & regression batch
  const cases = buildSyntheticBatch();
  const rows = cases.map((c) => c.row);
  const pyRes = runPythonDetector(pythonCmd, rows);

  const jsSingle = rows.map((r) => XAIDetector.detect(r));
  const jsBatched = XAIDetector.prepareBatch(rows).map((r) => XAIDetector.detect(r));

  for (let i = 0; i < cases.length; i++) {
    const { name } = cases[i];
    const diffSingle = Math.abs(jsSingle[i] - pyRes.single[i]);
    const diffBatched = Math.abs(jsBatched[i] - pyRes.batched[i]);
    assert.ok(
      diffSingle <= TOL,
      `Single score mismatch for ${name}: js=${jsSingle[i]} py=${pyRes.single[i]} diff=${diffSingle}`
    );
    assert.ok(
      diffBatched <= TOL,
      `Batched score mismatch for ${name}: js=${jsBatched[i]} py=${pyRes.batched[i]} diff=${diffBatched}`
    );
  }

  // Sanity-check key behavioral expectations on regression & peer-boost cases
  const peerBoostedIdx = cases.findIndex((c) => c.name === "peer_batch_boosted_same_bio_same_verified");
  assert.ok(
    jsBatched[peerBoostedIdx] > jsSingle[peerBoostedIdx] + 0.2,
    "Expected prepareBatch peer boost to increase score"
  );

  // 3. Test page-hook.js GraphQL interception, HTML unescaping, and independent E2E parity
  await testPageHookAndEndToEnd(pythonCmd);

  console.log(
    `PASS: ${cases.length} synthetic parity cases + 2 page-hook E2E cases matched Python (${pythonCmd}) within ${TOL}; detector.py=${pySize} bytes.`
  );
}

main().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
