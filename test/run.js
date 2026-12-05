// Unit tests for the pure ordering logic. Run: `node test/run.js` (no dependencies).
"use strict";
const assert = require("assert");
const path = require("path");
const Module = require("module");

// Minimal stand-in for the `obsidian` module (only needed so main.js can load).
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === "obsidian" ? "obsidian" : origResolve.call(this, req, ...rest);
};
class Stub {}
require.cache.obsidian = {
  id: "obsidian",
  filename: "obsidian",
  loaded: true,
  exports: {
    Plugin: Stub, PluginSettingTab: Stub, Setting: Stub, Modal: Stub, FuzzySuggestModal: Stub,
    Notice: Stub, TFolder: Stub, TFile: Stub, Platform: {}, debounce: (f) => f,
  },
};

const T = require(path.join(__dirname, "..", "main.js")).__test;
const col = T.makeCollator("ko");
const now = Date.now();
const DAY = 86400e3;
const S = () => JSON.parse(JSON.stringify(T.DEFAULT_SETTINGS));
const n = (p, isFolder = false, created = now - 100 * DAY, extra = {}) => {
  const name = p.split("/").pop();
  return { path: p, name, sortName: name.replace(/\.md$/, ""), isFolder, ctime: created, mtime: created, created, ...extra };
};
const names = (r) => r.ordered.map((x) => x.name);
let passed = 0;
const test = (title, fn) => {
  fn();
  passed++;
  console.log("✓ " + title);
};

test("new-items placement is off by default", () => {
  const r = T.computeOrder(S(), "f", [n("f/b.md"), n("f/new.md", false, now - 1000), n("f/a.md")], now, col);
  assert.deepStrictEqual(names(r), ["a.md", "b.md", "new.md"]);
});

test("top pins first, rest by name, new items at bottom", () => {
  const s = S();
  s.defaultRule.newEnabled = true;
  s.pins["m"] = ["m/list.md"];
  const r = T.computeOrder(s, "m", [n("m/z.md"), n("m/a.md"), n("m/list.md"), n("m/new.md", false, now - 3600e3), n("m/b.md")], now, col);
  assert.deepStrictEqual(names(r), ["list.md", "a.md", "b.md", "z.md", "new.md"]);
});

test("new items expire after the configured duration", () => {
  const s = S();
  s.defaultRule.newEnabled = true;
  const r = T.computeOrder(s, "m", [n("m/old-new.md", false, now - 2 * DAY), n("m/a.md")], now, col);
  assert.deepStrictEqual(names(r), ["a.md", "old-new.md"]);
});

test("new items on top sit right below the pins, newest first", () => {
  const s = S();
  s.pins["m"] = ["m/p.md"];
  s.rules["m"] = { newEnabled: true, newPos: "top", inherit: "none" };
  const r = T.computeOrder(s, "m", [n("m/a.md"), n("m/p.md"), n("m/n1.md", false, now - 5000), n("m/n2.md", false, now - 1000)], now, col);
  assert.deepStrictEqual(names(r), ["p.md", "n2.md", "n1.md", "a.md"]);
});

test("bottom pins stay below the new-items zone", () => {
  const s = S();
  s.defaultRule.newEnabled = true;
  s.pins["f"] = ["f/p.md"];
  s.pinsBottom = { f: ["f/z.md"] };
  const r = T.computeOrder(s, "f", [n("f/z.md"), n("f/a.md"), n("f/p.md"), n("f/new.md", false, now - 1000), n("f/b.md")], now, col);
  assert.deepStrictEqual(names(r), ["p.md", "a.md", "b.md", "new.md", "z.md"]);
});

test("settled new items go to their sorted place but keep the marker", () => {
  const s = S();
  s.defaultRule.newEnabled = true;
  s.defaultRule.newPos = "top";
  s.settledNew = { "g/zz.md": true };
  const r = T.computeOrder(s, "g", [n("g/b.md"), n("g/zz.md", false, now - 1000), n("g/a.md")], now, col);
  assert.deepStrictEqual(names(r), ["a.md", "b.md", "zz.md"]);
  assert.ok(r.newPaths.has("g/zz.md"));
});

test("folders first + modified time descending", () => {
  const s = S();
  s.rules["a"] = { sortBy: "mtime", sortDir: "desc", inherit: "none" };
  const r = T.computeOrder(s, "a", [n("a/x.md", false, 1), n("a/F", true, 0, { mtime: 5 }), n("a/y.md", false, 9)], now, col);
  assert.deepStrictEqual(names(r), ["F", "y.md", "x.md"]);
});

test("rule inheritance: none / direct children / recursive", () => {
  const s = S();
  s.rules["a"] = { inherit: "children" };
  assert.strictEqual(T.resolveRule(s, "a/b").source, "a");
  assert.strictEqual(T.resolveRule(s, "a/b/c").source, null);
  s.rules["a"].inherit = "recursive";
  assert.strictEqual(T.resolveRule(s, "a/b/c").source, "a");
  s.rules["a/b"] = { inherit: "none" };
  assert.strictEqual(T.resolveRule(s, "a/b").source, "a/b");
  assert.strictEqual(T.resolveRule(s, "a/b/c").source, "a");
  s.rules["a/b"].inherit = "children";
  assert.strictEqual(T.resolveRule(s, "a/b/c").source, "a/b");
});

test("drop planning between zones", () => {
  const D = T.dropOptions;
  const disp = ["p1", "p2", "a", "b", "c", "q1"];
  assert.deepStrictEqual(D(disp, ["p1", "p2"], ["q1"], "c", "p1", "before").plan, { action: "top", top: ["c", "p1", "p2"], bottom: ["q1"] });
  assert.strictEqual(D(disp, ["p1", "p2"], ["q1"], "c", "a", "after").plan.action, "none");
  assert.deepStrictEqual(D(disp, ["p1", "p2"], ["q1"], "p1", "a", "after").plan.top, ["p2"]);
  assert.deepStrictEqual(D(disp, ["p1", "p2"], ["q1"], "a", "q1", "after").plan.bottom, ["q1", "a"]);
  assert.strictEqual(D(["a", "b", "c"], [], [], "a", "c", "after").plan.action, "bottom");
});

test("ambiguous boundaries offer explicit choices", () => {
  const D = T.dropOptions;
  const o = D(["p1", "x", "q1"], ["p1"], ["q1"], "x", "p1", "after");
  assert.ok(o.ambiguous);
  assert.deepStrictEqual(o.options.map((x) => x.action), ["top", "none", "bottom"]);
  assert.strictEqual(D(["p1", "x", "q1"], ["p1"], ["q1"], "x", "x", "self").plan.action, "none");
  assert.deepStrictEqual(D(["p1", "q1"], ["p1"], ["q1"], "p1", "q1", "before").options.map((x) => x.action), ["top", "unpin", "bottom"]);
});

test("rename, move and delete keep stored paths consistent", () => {
  const s = S();
  s.pins["A"] = ["A/x.md", "A/Sub"];
  s.pins["A/Sub"] = ["A/Sub/y.md"];
  s.pinsBottom = { A: ["A/w.md"] };
  s.rules["A/Sub"] = { inherit: "none" };
  T.remapSettings(s, "A/Sub", "A/Sub2");
  assert.deepStrictEqual(s.pins, { A: ["A/x.md", "A/Sub2"], "A/Sub2": ["A/Sub2/y.md"] });
  assert.ok(s.rules["A/Sub2"]);
  T.remapSettings(s, "A/x.md", "B/x.md"); // moved out → pin dropped
  assert.deepStrictEqual(s.pins["A"], ["A/Sub2"]);
  T.removeFromSettings(s, "A/Sub2");
  assert.deepStrictEqual(s.pins, {});
  assert.deepStrictEqual(s.rules, {});
});

test("an item pinned in both lists stays only at the top", () => {
  const s = S();
  s.pins["f"] = ["f/a"];
  s.pinsBottom = { f: ["f/a", "f/b"] };
  T.normalizePins(s);
  assert.deepStrictEqual(s.pinsBottom, { f: ["f/b"] });
});

test("English and Korean UI strings have the same keys", () => {
  const en = Object.keys(T.STRINGS.en).sort();
  const ko = Object.keys(T.STRINGS.ko).sort();
  assert.deepStrictEqual(en, ko);
  T.setLocale("ko");
  assert.strictEqual(T.tr("common.save"), "저장");
  T.setLocale("en");
  assert.strictEqual(T.tr("common.save"), "Save");
});

console.log(`\n${passed} tests passed`);
