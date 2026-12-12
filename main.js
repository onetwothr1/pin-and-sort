/* Pin and Sort — personal file-explorer ordering plugin.
 * Each folder = [top pins] + (new·top) + [auto-sorted rest by folder rule] + (new·bottom) + [bottom pins]
 */
"use strict";
const obsidian = require("obsidian");
const { Plugin, PluginSettingTab, Setting, Modal, FuzzySuggestModal, Notice, TFolder, TFile, Platform, debounce } = obsidian;

/* ------------------------------------------------------------------ */
/* Pure logic (no Obsidian dependencies) — kept testable               */
/* ------------------------------------------------------------------ */

const PIN_KEYS = ["pins", "pinsBottom"];

/* Explorer markers (📌 top pin, ⤓ bottom pin, ● new item) — user-customizable. */
const MARKER_KEYS = ["top", "bottom", "new"];
const DEFAULT_MARKERS = {
  // type: none | text | icon ; position: before | after | end ; color: muted | faint | normal | accent | custom
  top: { type: "text", text: "📌", icon: "pin", position: "after", color: "muted", customColor: "#888888", size: 65, opacity: 55 },
  bottom: { type: "text", text: "⤓", icon: "arrow-down-to-line", position: "after", color: "muted", customColor: "#888888", size: 90, opacity: 55 },
  new: { type: "text", text: "●", icon: "circle", position: "before", color: "accent", customColor: "#888888", size: 55, opacity: 100 },
};
const COLOR_VARS = {
  muted: "var(--text-muted)",
  faint: "var(--text-faint)",
  normal: "var(--text-normal)",
  accent: "var(--interactive-accent)",
};
const MARKER_POS_CLASSES = ["before", "after", "end"];
const MARKER_TYPE_CLASSES = ["none", "text", "icon"];

/** CSS custom properties + body classes for one marker config. */
function markerCss(key, cfg, iconSvg) {
  let type = cfg.type;
  if (type === "icon" && !iconSvg) type = "text"; // unknown icon → fall back to text
  if (type === "text" && !cfg.text) type = "none";
  const color = cfg.color === "custom" ? cfg.customColor || "#888888" : COLOR_VARS[cfg.color] || COLOR_VARS.muted;
  const props = {
    [`--ps-${key}-content`]: type === "text" ? JSON.stringify(String(cfg.text)) : type === "icon" ? '""' : "none",
    [`--ps-${key}-mask`]: type === "icon" ? `url("data:image/svg+xml;utf8,${encodeURIComponent(iconSvg)}")` : "none",
    [`--ps-${key}-bg`]: type === "icon" ? color : "transparent",
    [`--ps-${key}-w`]: type === "icon" ? "1em" : "auto",
    [`--ps-${key}-color`]: color,
    [`--ps-${key}-size`]: (Number(cfg.size) || 100) / 100 + "em",
    [`--ps-${key}-opacity`]: String((Number(cfg.opacity) || 100) / 100),
  };
  const classes = [`ps-${key}-${type}`, `ps-${key}-pos-${MARKER_POS_CLASSES.includes(cfg.position) ? cfg.position : "after"}`];
  return { props, classes };
}
const GAP_DWELL_MS = 350;

const AUTO_PIN_FRESH_MS = 10 * 1000;

const UNIT_MS = { m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 };

const DEFAULT_RULE = {
  sortBy: "name", // name | ctime | mtime
  sortDir: "asc", // asc | desc
  folders: "first", // first | last | mixed
  newMode: "off", // off (auto-sort) | aside (keep aside for a while) | pin (pin automatically)
  newPos: "autoBottom", // aside slot, see NEW_SLOTS
  newPinPos: "topEnd", // pin slot, see NEW_PIN_SLOTS
  newDur: 1,
  newUnit: "d", // m | h | d
};

const DEFAULT_SETTINGS = {
  defaultRule: { ...DEFAULT_RULE },
  rules: {}, // folderPath -> rule + { inherit: none | children | recursive }
  pins: {}, // folderPath -> [childPath, ...] top pins (manual order)
  pinsBottom: {}, // folderPath -> [childPath, ...] bottom pins (manual order, top→bottom)
  folderCreated: {}, // folderPath -> ms (folders have no ctime in Obsidian)
  dismissedNew: {}, // path -> true ("Clear new-item marker": leaves the new zone and loses the dot)
  settledNew: {}, // path -> true ("Send to its place": leaves the new zone, keeps the dot)
  showSeparator: true,
  markers: {}, // filled from DEFAULT_MARKERS: top | bottom | new
};

// Where new items wait in "aside" mode, top to bottom.
const NEW_SLOTS = ["veryTop", "topEnd", "autoTop", "autoBottom", "bottomStart", "veryBottom"];
// Where new items are pinned in "pin" mode.
const NEW_PIN_SLOTS = ["veryTop", "topEnd", "bottomStart", "veryBottom"];

/** Brings a stored rule (possibly from 0.1.x: newEnabled + newPos top|bottom) up to date. Mutates and returns it. */
function migrateRule(r) {
  if (!r || typeof r !== "object") return r;
  if ("newEnabled" in r) {
    r.newMode = r.newEnabled ? "aside" : "off"; // only 0.1.x data has newEnabled
    delete r.newEnabled;
  }
  if (r.newPos === "top") r.newPos = "autoTop";
  else if (r.newPos === "bottom") r.newPos = "autoBottom";
  if (r.newPos != null && !NEW_SLOTS.includes(r.newPos)) r.newPos = DEFAULT_RULE.newPos;
  if (r.newPinPos != null && !NEW_PIN_SLOTS.includes(r.newPinPos)) r.newPinPos = DEFAULT_RULE.newPinPos;
  if (r.newMode != null && !["off", "aside", "pin"].includes(r.newMode)) r.newMode = "off";
  return r;
}

/** Pin list after auto-pinning `path` at `slot`: { which: "pins" | "pinsBottom", list }. */
function autoPinPlan(top, bottom, path, slot) {
  if (top.includes(path) || bottom.includes(path)) return null;
  switch (slot) {
    case "veryTop":
      return { which: "pins", list: [path, ...top] };
    case "bottomStart":
      return { which: "pinsBottom", list: [path, ...bottom] };
    case "veryBottom":
      return { which: "pinsBottom", list: [...bottom, path] };
    default:
      return { which: "pins", list: [...top, path] };
  }
}

function parentOf(p) {
  if (p === "/" || p === "" || p == null) return null;
  const i = p.lastIndexOf("/");
  return i < 0 ? "/" : p.slice(0, i);
}

function isUnder(p, base) {
  return p === base || p.startsWith(base + "/");
}

/** Effective rule for a folder: own rule → nearest ancestor that inherits to this depth → default. */
function resolveRule(settings, folderPath) {
  const base = { ...DEFAULT_RULE, ...settings.defaultRule };
  const own = settings.rules[folderPath];
  if (own) return { rule: { ...base, ...own }, source: folderPath, own: true };
  let p = parentOf(folderPath);
  let depth = 1;
  while (p !== null) {
    const r = settings.rules[p];
    if (r && (r.inherit === "recursive" || (r.inherit === "children" && depth === 1))) {
      return { rule: { ...base, ...r }, source: p, own: false };
    }
    p = parentOf(p);
    depth++;
  }
  return { rule: base, source: null, own: false };
}

function makeCollator(lang) {
  try {
    return new Intl.Collator(lang || undefined, { numeric: true, sensitivity: "base" });
  } catch (e) {
    return new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  }
}

function folderGroup(rule, a, b) {
  if (rule.folders === "first") return (b.isFolder ? 1 : 0) - (a.isFolder ? 1 : 0);
  if (rule.folders === "last") return (a.isFolder ? 1 : 0) - (b.isFolder ? 1 : 0);
  return 0;
}

function nameCmp(collator, a, b) {
  return collator.compare(a.sortName, b.sortName) || collator.compare(a.name, b.name);
}

function newDurationMs(rule) {
  const n = Number(rule.newDur);
  return (isFinite(n) && n > 0 ? n : 1) * (UNIT_MS[rule.newUnit] || UNIT_MS.d);
}

function isNewNode(settings, rule, node, now) {
  if (rule.newMode !== "aside") return false;
  if (settings.dismissedNew[node.path]) return false;
  if (node.created == null) return false;
  return now - node.created < newDurationMs(rule);
}

/**
 * nodes: [{ path, name, sortName, isFolder, ctime, mtime, created }]
 * returns { ordered, topPaths, bottomPaths, topZone, bottomZone, zoneNewPaths, newPaths, rule }
 * topZone / bottomZone: how many leading / trailing rows sit on the pin side of the separators
 * (pins plus new items waiting in a pin-area slot).
 */
function computeOrder(settings, folderPath, nodes, now, collator) {
  const { rule } = resolveRule(settings, folderPath);
  const byPath = new Map(nodes.map((n) => [n.path, n]));
  const topPaths = (settings.pins[folderPath] || []).filter((p) => byPath.has(p));
  const topSet = new Set(topPaths);
  const bottomPaths = ((settings.pinsBottom || {})[folderPath] || []).filter((p) => byPath.has(p) && !topSet.has(p));
  const pinned = topPaths.map((p) => byPath.get(p));
  const pinnedBottom = bottomPaths.map((p) => byPath.get(p));
  const pinnedSet = new Set([...topPaths, ...bottomPaths]);
  const rest = nodes.filter((n) => !pinnedSet.has(n.path));

  const newOnes = [];
  const auto = [];
  const newPaths = new Set(); // shows the "new" dot (settled items included)
  const settled = settings.settledNew || {};
  for (const n of rest) {
    const isNew = isNewNode(settings, rule, n, now);
    if (isNew) newPaths.add(n.path);
    (isNew && !settled[n.path] ? newOnes : auto).push(n);
  }

  auto.sort((a, b) => {
    const g = folderGroup(rule, a, b);
    if (g) return g;
    let r = rule.sortBy === "name" ? nameCmp(collator, a, b) : (a[rule.sortBy] || 0) - (b[rule.sortBy] || 0);
    if (rule.sortDir === "desc") r = -r;
    return r || nameCmp(collator, a, b);
  });

  const slot = NEW_SLOTS.includes(rule.newPos) ? rule.newPos : DEFAULT_RULE.newPos;
  const upper = NEW_SLOTS.indexOf(slot) < 3;
  // slots in the upper half: newest first; lower half: newest last (newest sits nearest the edge it hangs from)
  newOnes.sort((a, b) => {
    const g = folderGroup(rule, a, b);
    if (g) return g;
    const r = (a.created || 0) - (b.created || 0);
    return (upper ? -r : r) || nameCmp(collator, a, b);
  });

  const parts = {
    veryTop: [newOnes, pinned, auto, pinnedBottom],
    topEnd: [pinned, newOnes, auto, pinnedBottom],
    autoTop: [pinned, newOnes, auto, pinnedBottom],
    autoBottom: [pinned, auto, newOnes, pinnedBottom],
    bottomStart: [pinned, auto, newOnes, pinnedBottom],
    veryBottom: [pinned, auto, pinnedBottom, newOnes],
  }[slot];
  const ordered = [].concat(...parts);
  const newInTop = slot === "veryTop" || slot === "topEnd";
  const newInBottom = slot === "bottomStart" || slot === "veryBottom";
  return {
    ordered,
    topPaths,
    bottomPaths,
    topZone: pinned.length + (newInTop ? newOnes.length : 0),
    bottomZone: pinnedBottom.length + (newInBottom ? newOnes.length : 0),
    // new items waiting on the pin side of a separator: drag & drop ignores them
    zoneNewPaths: new Set(newInTop || newInBottom ? newOnes.map((x) => x.path) : []),
    newPaths,
    rule,
  };
}

/**
 * What can dropping `dragPath` at a given spot mean?
 * display: displayed child paths; top/bottom: current pin lists.
 * Returns { options: [plan...], plan: default plan, ambiguous, idx } where
 * plan = { action: top|bottom|unpin|none, top: [...], bottom: [...] }.
 * "ambiguous" = this spot is a zone boundary and there is no in-between spot
 * for "auto" (fewer than 2 unpinned items), so the UI should offer an expander.
 */
function dropOptions(display, top, bottom, dragPath, targetPath, pos) {
  const L = display.filter((p) => p !== dragPath);
  const T = top.filter((p) => p !== dragPath && display.includes(p));
  const B = bottom.filter((p) => p !== dragPath && display.includes(p) && !T.includes(p));
  const self = targetPath === dragPath; // hovering the dragged item itself = its current spot
  const ti = self ? display.indexOf(dragPath) : L.indexOf(targetPath);
  if (ti < 0) return { options: [], plan: { action: "none" }, ambiguous: false, idx: -1 };
  const idx = ti + (!self && pos === "after" ? 1 : 0);
  const autoStart = T.length;
  const autoEnd = L.length - B.length;
  const wasPinned = top.includes(dragPath) || bottom.includes(dragPath);

  const topPlan = () => ({ action: "top", top: [...T.slice(0, idx), dragPath, ...T.slice(idx)], bottom: B });
  const bottomPlan = () => {
    const j = idx - autoEnd;
    return { action: "bottom", top: T, bottom: [...B.slice(0, j), dragPath, ...B.slice(j)] };
  };
  const autoPlan = () => ({ action: wasPinned ? "unpin" : "none", top: T, bottom: B });

  const options = [];
  if (idx <= autoStart) options.push(topPlan());
  if (idx >= autoStart && idx <= autoEnd) options.push(autoPlan());
  if (idx >= autoEnd) options.push(bottomPlan());

  let plan;
  if (self) plan = { action: "none" };
  else if (idx <= autoStart) plan = topPlan();
  else if (idx >= autoEnd) plan = bottomPlan();
  else plan = autoPlan();

  const ambiguous = options.length > 1 && autoEnd - autoStart < 2;
  return { options, plan, ambiguous, idx };
}

function computeDrop(display, top, bottom, dragPath, targetPath, pos) {
  return dropOptions(display, top, bottom, dragPath, targetPath, pos).plan;
}

function planLabel(plan) {
  switch (plan.action) {
    case "top":
      return tr("plan.top");
    case "bottom":
      return tr("plan.bottom");
    case "unpin":
      return tr("plan.unpin");
    default:
      return tr("plan.none");
  }
}

/** Rewrites every stored path after a rename/move of `oldPath` → `newPath`. */
function remapSettings(settings, oldPath, newPath) {
  const re = (p) => (isUnder(p, oldPath) ? newPath + p.slice(oldPath.length) : p);
  const remapKeys = (obj) => {
    const out = {};
    for (const [k, v] of Object.entries(obj)) out[re(k)] = v;
    return out;
  };
  for (const key of PIN_KEYS) {
    const pins = {};
    for (const [k, list] of Object.entries(settings[key] || {})) pins[re(k)] = list.map(re);
    settings[key] = pins;
  }
  settings.rules = remapKeys(settings.rules);
  settings.folderCreated = remapKeys(settings.folderCreated);
  settings.dismissedNew = remapKeys(settings.dismissedNew);
  settings.settledNew = remapKeys(settings.settledNew || {});
  normalizePins(settings);
}

/** A pin only lives in its own parent's list (moving to another folder drops it). */
function normalizePins(settings) {
  settings.pinsBottom = settings.pinsBottom || {};
  for (const key of PIN_KEYS) {
    for (const [k, list] of Object.entries(settings[key])) {
      let clean = [...new Set(list.filter((p) => parentOf(p) === k))];
      if (key === "pinsBottom") clean = clean.filter((p) => !(settings.pins[k] || []).includes(p));
      if (clean.length) settings[key][k] = clean;
      else delete settings[key][k];
    }
  }
}

function removeFromSettings(settings, path) {
  const keep = (k) => !isUnder(k, path);
  const filterKeys = (obj) => Object.fromEntries(Object.entries(obj).filter(([k]) => keep(k)));
  for (const key of PIN_KEYS) {
    const pins = {};
    for (const [k, list] of Object.entries(settings[key] || {})) if (keep(k)) pins[k] = list.filter(keep);
    settings[key] = pins;
  }
  settings.rules = filterKeys(settings.rules);
  settings.folderCreated = filterKeys(settings.folderCreated);
  settings.dismissedNew = filterKeys(settings.dismissedNew);
  settings.settledNew = filterKeys(settings.settledNew || {});
  normalizePins(settings);
}

/* ------------------------------------------------------------------ */
/* i18n — English by default, Korean when Obsidian's language is ko   */
/* ------------------------------------------------------------------ */

const STRINGS = {
  en: {
    "plan.top": "📌 Pin to top",
    "plan.bottom": "⤓ Pin to bottom",
    "plan.unpin": "↕ Unpin (auto sort)",
    "plan.none": "↕ Auto sort",
    "plan.pauseHint": "  · pause for options",
    "plan.atEnd": " (at end)",
    "plan.atTop": " (at top)",

    "sortBy.name": "Name",
    "sortBy.ctime": "Created time",
    "sortBy.mtime": "Modified time",
    "sortDir.asc": "Ascending",
    "sortDir.desc": "Descending",
    "folders.first": "Folders first",
    "folders.last": "Files first",
    "folders.mixed": "Mixed",
    "inherit.none": "This folder only",
    "inherit.children": "Direct subfolders",
    "inherit.recursive": "All subfolders (recursive)",
    "newMode.off": "Auto-sort",
    "newMode.aside": "Keep aside for a while",
    "newMode.pin": "Pin automatically",
    "newPos.veryTop": "Very top",
    "newPos.topEnd": "Bottom of top pins",
    "newPos.autoTop": "Top of sorted items",
    "newPos.autoBottom": "Bottom of sorted items",
    "newPos.bottomStart": "Top of bottom pins",
    "newPos.veryBottom": "Very bottom",
    "newPosSub.veryTop": "Above top pins",
    "newPosSub.topEnd": "Above the separator",
    "newPosSub.autoTop": "Below the separator",
    "newPosSub.autoBottom": "Above the separator",
    "newPosSub.bottomStart": "Below the separator",
    "newPosSub.veryBottom": "Below bottom pins",
    "newPinSub.veryTop": "First of the top pins",
    "newPinSub.topEnd": "Last of the top pins",
    "newPinSub.bottomStart": "First of the bottom pins",
    "newPinSub.veryBottom": "Last of the bottom pins",
    "zone.top": "Top pins",
    "zone.auto": "Auto-sorted",
    "zone.bottom": "Bottom pins",
    "unit.m": "minutes",
    "unit.h": "hours",
    "unit.d": "days",
    "unitOne.m": "minute",
    "unitOne.h": "hour",
    "unitOne.d": "day",

    "summary.newAside": ", new items: {pos} for {dur}, then auto-sorted",
    "summary.newPin": ", new items pinned automatically: {pos}",
    "summary.newOff": ", new items auto-sorted too",
    "summary.inherit": ", inherit: {v}",
    "fmt.dur": "{n} {u}",
    "fmt.count": " ({n})",

    "folder.root": "(vault root)",
    "folder.rootShort": "root",

    "rule.sortBy": "Sort by",
    "rule.sortByDesc": "How unpinned items are sorted",
    "rule.sortDir": "Sort direction",
    "rule.folders": "Folder position",
    "rule.inherit": "Apply to subfolders",
    "rule.inheritDesc": "A subfolder's own rule takes precedence",
    "rule.newMode": "New items",
    "rule.newModeDesc": "Where newly created files and folders go",
    "rule.newPos": "Position",
    "rule.newPosDescAside": "Where new items wait for a while before moving to their auto-sorted place",
    "rule.newPosDescPin": "New items are pinned automatically to the spot you pick",
    "rule.newPosPick": "Pick a spot",
    "rule.newPinWarn": "This applies to every folder without its own rule, so pins can pile up quickly. To use it only in the vault's top folder, set it in the vault root rule; for a single folder, set it in that folder's rule.",
    "rule.newPinWarnRecursive": "This applies to every subfolder too, so pins can pile up quickly.",
    "rule.newDur": "Keep new items aside for",
    "rule.newDurDesc": "After this, they move to their auto-sorted place. To move one sooner, use 'Right-click > Send to its place'",

    "common.none": "None",
    "common.up": "Move up",
    "common.down": "Move down",
    "common.unpin": "Unpin",
    "common.cancel": "Cancel",
    "common.save": "Save",
    "common.edit": "Edit",

    "modal.title": "Sorting: {folder}",
    "modal.inherited": 'Currently inherits the rule of "{folder}" — {summary}',
    "modal.default": "Currently uses the default rule — {summary}",
    "modal.useOwn": "Use a rule for this folder",
    "modal.topPins": "📌 Pinned to top",
    "modal.topPinsDesc": "Shown at the top of the folder in this order",
    "modal.toBottom": "Move to bottom pins (first)",
    "modal.bottomPins": "⤓ Pinned to bottom",
    "modal.bottomPinsDesc": "Shown at the bottom of the folder in this order",
    "modal.toTop": "Move to top pins (last)",

    "icon.placeholder": "Search icons by name (e.g. pin, star, bookmark, flag)",

    "preview.title": "Preview",
    "preview.new": "New note",
    "preview.a": "Apples",
    "preview.b": "Bananas",

    "marker.type": "Type",
    "marker.type.none": "Hidden",
    "marker.type.text": "Emoji / text",
    "marker.type.icon": "Icon (built-in)",
    "marker.pos": "Position",
    "marker.pos.before": "Before name",
    "marker.pos.after": "After name",
    "marker.pos.end": "Right edge",
    "marker.color": "Color",
    "marker.color.muted": "Muted text",
    "marker.color.faint": "Faint text",
    "marker.color.normal": "Normal text",
    "marker.color.accent": "Accent",
    "marker.color.custom": "Custom",
    "marker.reset": "Reset to default",
    "marker.resetTip": "Reset",
    "marker.text": "Text",
    "marker.textDesc": "An emoji or a few characters (e.g. 📌 ⭐ ▲ ★ #). Emoji have their own colors, so Color doesn't apply to them.",
    "marker.icon": "Icon",
    "marker.choose": "Choose…",
    "marker.size": "Size",
    "marker.opacity": "Opacity",

    "settings.defaultRule": "Default rule",
    "settings.defaultRuleDesc": "Applies to every folder that has neither its own nor an inherited rule",
    "settings.settleAll": "Send all new items to their place (whole vault)",
    "settings.settleAllDesc": "Moves the {n} item(s) now in a new-items zone to their sorted place (● marker stays)",
    "settings.settleNone": "No items are in a new-items zone right now",
    "settings.settleBtn": "Send to place",
    "settings.display": "Display",
    "settings.separator": "Pin separators",
    "settings.separatorDesc": "Show a line between the pinned zones and the rest",
    "settings.markerTop": "📌 Top pin marker",
    "settings.markerBottom": "⤓ Bottom pin marker",
    "settings.markerNew": "● New item marker",
    "settings.folderRules": "Folder rules",
    "settings.rootRule": "Edit vault root rule",
    "settings.noRules": "None — right-click a folder → “Sort settings for this folder…”",
    "settings.deleteRule": "Delete rule",
    "settings.pinLists": "Pinned items",
    "settings.clearPins": "Unpin everything in this folder",

    "menu.pinTop": "📌 Pin to top",
    "menu.pinTopEnd": "📌 Pin to end of top pins",
    "menu.pinBottom": "⤓ Pin to bottom",
    "menu.orderUp": "Pin order: move up",
    "menu.orderDown": "Pin order: move down",
    "menu.toBottom": "⤓ Move to bottom pins",
    "menu.toTop": "📌 Move to top pins",
    "menu.unpin": "Unpin",
    "menu.settle": "Send to its place (keep new marker)",
    "menu.dismissNew": "Clear new-item marker",
    "menu.settleFolder": "Send all new items in this folder to their place{count}",
    "menu.folderSettings": "Sort settings for this folder…",
    "menu.parentSettings": "Sort settings for parent folder… ({name})",

    "notice.conflict": "Pin and Sort: {names} also reorders the file explorer. Disable it to avoid conflicting orders.",
  },
  ko: {
    "plan.top": "📌 위 고정",
    "plan.bottom": "⤓ 아래 고정",
    "plan.unpin": "↕ 고정 해제 (자동 정렬)",
    "plan.none": "↕ 자동 정렬",
    "plan.pauseHint": "  · 멈추면 선택지",
    "plan.atEnd": " (끝에)",
    "plan.atTop": " (맨 위에)",

    "sortBy.name": "이름",
    "sortBy.ctime": "생성일",
    "sortBy.mtime": "수정일",
    "sortDir.asc": "오름차순",
    "sortDir.desc": "내림차순",
    "folders.first": "폴더 먼저",
    "folders.last": "파일 먼저",
    "folders.mixed": "섞어서",
    "inherit.none": "이 폴더만",
    "inherit.children": "직계 하위 폴더까지",
    "inherit.recursive": "모든 하위 폴더 (재귀)",
    "newMode.off": "자동 정렬",
    "newMode.aside": "잠시 따로 두기",
    "newMode.pin": "자동으로 고정",
    "newPos.veryTop": "맨 위",
    "newPos.topEnd": "위 고정 맨 아래",
    "newPos.autoTop": "정렬 목록 맨 위",
    "newPos.autoBottom": "정렬 목록 맨 아래",
    "newPos.bottomStart": "아래 고정 맨 위",
    "newPos.veryBottom": "맨 아래",
    "newPosSub.veryTop": "위 고정 항목보다 위",
    "newPosSub.topEnd": "구분선 위",
    "newPosSub.autoTop": "구분선 아래",
    "newPosSub.autoBottom": "구분선 위",
    "newPosSub.bottomStart": "구분선 아래",
    "newPosSub.veryBottom": "아래 고정 항목보다 아래",
    "newPinSub.veryTop": "위 고정 항목 중 첫 번째",
    "newPinSub.topEnd": "위 고정 항목 중 마지막",
    "newPinSub.bottomStart": "아래 고정 항목 중 첫 번째",
    "newPinSub.veryBottom": "아래 고정 항목 중 마지막",
    "zone.top": "위 고정",
    "zone.auto": "자동 정렬",
    "zone.bottom": "아래 고정",
    "unit.m": "분",
    "unit.h": "시간",
    "unit.d": "일",
    "unitOne.m": "분",
    "unitOne.h": "시간",
    "unitOne.d": "일",

    "summary.newAside": ", 새 파일: {pos}에 {dur}, 이후 자동 정렬",
    "summary.newPin": ", 새 파일 자동 고정: {pos}",
    "summary.newOff": ", 새 파일도 자동 정렬",
    "summary.inherit": ", 상속: {v}",
    "fmt.dur": "{n}{u}",
    "fmt.count": " ({n}개)",

    "folder.root": "(볼트 루트)",
    "folder.rootShort": "루트",

    "rule.sortBy": "정렬 기준",
    "rule.sortByDesc": "고정되지 않은 항목의 자동 정렬 기준",
    "rule.sortDir": "정렬 방향",
    "rule.folders": "폴더 위치",
    "rule.inherit": "하위 폴더 상속",
    "rule.inheritDesc": "하위 폴더에 자체 규칙이 있으면 그 규칙이 우선",
    "rule.newMode": "새 파일",
    "rule.newModeDesc": "새로 만든 파일과 폴더를 어디에 둘지",
    "rule.newPos": "위치",
    "rule.newPosDescAside": "자동 정렬 자리로 가기 전 새 파일이 잠시 머무를 곳",
    "rule.newPosDescPin": "새로 만든 파일을 고른 자리에 자동으로 고정합니다",
    "rule.newPosPick": "자리 고르기",
    "rule.newPinWarn": "자체 규칙이 없는 모든 폴더에 적용되어 고정 항목이 빠르게 늘어날 수 있습니다. 볼트 맨 위 폴더에만 쓰려면 '볼트 루트 규칙'에서, 특정 폴더에만 쓰려면 그 폴더의 규칙에서 설정하세요.",
    "rule.newPinWarnRecursive": "모든 하위 폴더에도 적용되어 고정 항목이 빠르게 늘어날 수 있습니다.",
    "rule.newDur": "새 파일 유지 기간",
    "rule.newDurDesc": "이 기간이 지나면 자동 정렬 자리로 옮겨집니다. 더 일찍 옮기려면 '파일 우클릭 > 제자리로 보내기'",

    "common.none": "없음",
    "common.up": "위로",
    "common.down": "아래로",
    "common.unpin": "고정 해제",
    "common.cancel": "취소",
    "common.save": "저장",
    "common.edit": "편집",

    "modal.title": "정렬 설정: {folder}",
    "modal.inherited": '현재: "{folder}" 규칙 상속 — {summary}',
    "modal.default": "현재: 기본 규칙 — {summary}",
    "modal.useOwn": "이 폴더 전용 규칙 사용",
    "modal.topPins": "📌 위 고정",
    "modal.topPinsDesc": "폴더 맨 위에 이 순서대로 표시",
    "modal.toBottom": "아래 고정으로 옮기기 (맨 위에)",
    "modal.bottomPins": "⤓ 아래 고정",
    "modal.bottomPinsDesc": "폴더 맨 아래에 이 순서대로 표시",
    "modal.toTop": "위 고정으로 옮기기 (맨 끝에)",

    "icon.placeholder": "아이콘 이름으로 검색 (예: pin, star, bookmark, flag)",

    "preview.title": "미리보기",
    "preview.new": "새로 만든 노트",
    "preview.a": "가나다",
    "preview.b": "하나둘셋",

    "marker.type": "종류",
    "marker.type.none": "표시 안 함",
    "marker.type.text": "이모지·문자",
    "marker.type.icon": "아이콘 (Obsidian 내장)",
    "marker.pos": "위치",
    "marker.pos.before": "이름 앞",
    "marker.pos.after": "이름 뒤",
    "marker.pos.end": "오른쪽 끝",
    "marker.color": "색",
    "marker.color.muted": "흐린 글자색",
    "marker.color.faint": "더 흐린 글자색",
    "marker.color.normal": "기본 글자색",
    "marker.color.accent": "강조색",
    "marker.color.custom": "직접 지정",
    "marker.reset": "기본값으로 되돌리기",
    "marker.resetTip": "기본값으로",
    "marker.text": "문자",
    "marker.textDesc": "이모지나 글자 몇 개 (예: 📌 ⭐ ▲ ★ #). 이모지는 자체 색이 있어 '색' 설정이 적용되지 않음",
    "marker.icon": "아이콘",
    "marker.choose": "고르기…",
    "marker.size": "크기",
    "marker.opacity": "불투명도",

    "settings.defaultRule": "기본 규칙",
    "settings.defaultRuleDesc": "자체 규칙도, 상속받는 규칙도 없는 모든 폴더에 적용",
    "settings.settleAll": "볼트 전체 새 파일 제자리로 보내기",
    "settings.settleAllDesc": "지금 '새 파일' 자리에 있는 {n}개를 정렬 규칙상 원래 자리로 보냄 (● 표시는 유지)",
    "settings.settleNone": "지금 '새 파일' 자리에 있는 항목 없음",
    "settings.settleBtn": "제자리로 보내기",
    "settings.display": "표시",
    "settings.separator": "고정 구분선",
    "settings.separatorDesc": "고정 구역과 나머지 사이에 선 표시",
    "settings.markerTop": "📌 위 고정 표시",
    "settings.markerBottom": "⤓ 아래 고정 표시",
    "settings.markerNew": "● 새 파일 표시",
    "settings.folderRules": "폴더별 규칙",
    "settings.rootRule": "볼트 루트 규칙 편집",
    "settings.noRules": "없음 — 탐색기에서 폴더 우클릭 → '이 폴더 정렬 설정…'",
    "settings.deleteRule": "규칙 삭제",
    "settings.pinLists": "고정 목록",
    "settings.clearPins": "이 폴더 고정 전부 해제",

    "menu.pinTop": "📌 맨 위에 고정",
    "menu.pinTopEnd": "📌 위 고정 목록 끝에 고정",
    "menu.pinBottom": "⤓ 맨 아래에 고정",
    "menu.orderUp": "고정 순서: 위로",
    "menu.orderDown": "고정 순서: 아래로",
    "menu.toBottom": "⤓ 아래 고정으로 옮기기",
    "menu.toTop": "📌 위 고정으로 옮기기",
    "menu.unpin": "고정 해제",
    "menu.settle": "제자리로 보내기 (새 파일 표시는 유지)",
    "menu.dismissNew": "새 파일 표시 해제",
    "menu.settleFolder": "이 폴더의 새 파일 모두 제자리로 보내기{count}",
    "menu.folderSettings": "이 폴더 정렬 설정…",
    "menu.parentSettings": "상위 폴더 정렬 설정… ({name})",

    "notice.conflict": "Pin and Sort: {names}도 파일 탐색기 순서를 바꿉니다. 순서가 충돌하지 않게 꺼주세요.",
  },
};

let LOCALE = "en";

/** Picks the UI language from Obsidian's app language (Korean if "ko…", English otherwise). */
function detectLocale() {
  let lang = "";
  try {
    lang = (obsidian.getLanguage && obsidian.getLanguage()) || window.moment?.locale?.() || "";
  } catch (e) {}
  return String(lang).toLowerCase().startsWith("ko") ? "ko" : "en";
}

/** Translate `key`, filling {placeholders} from `vars`. Falls back to English, then to the key. */
function tr(key, vars) {
  let s = (STRINGS[LOCALE] && STRINGS[LOCALE][key]) ?? STRINGS.en[key] ?? key;
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  return s;
}

/** Option labels for a dropdown group, e.g. labels("sortBy", ["name", "ctime", "mtime"]). */
function labels(group, keys) {
  return Object.fromEntries(keys.map((k) => [k, tr(`${group}.${k}`)]));
}

const OPT_KEYS = {
  sortBy: ["name", "ctime", "mtime"],
  sortDir: ["asc", "desc"],
  folders: ["first", "last", "mixed"],
  inherit: ["none", "children", "recursive"],
  unit: ["m", "h", "d"],
};
const L = (group) => labels(group, OPT_KEYS[group]);

function ruleSummary(rule, withInherit) {
  let s = `${tr("sortBy." + rule.sortBy)} ${tr("sortDir." + rule.sortDir)}, ${tr("folders." + rule.folders)}`;
  if (rule.newMode === "aside")
    s += tr("summary.newAside", { pos: lowerFirst(tr("newPos." + rule.newPos)), dur: fmtDur(rule.newDur, rule.newUnit) });
  else if (rule.newMode === "pin") s += tr("summary.newPin", { pos: lowerFirst(tr("newPos." + rule.newPinPos)) });
  else s += tr("summary.newOff");
  if (withInherit) s += tr("summary.inherit", { v: tr("inherit." + (rule.inherit || "none")) });
  return s;
}

function fmtDur(n, unit) {
  const u = UNIT_MS[unit] ? unit : "d";
  return tr("fmt.dur", { n, u: tr((Number(n) === 1 ? "unitOne." : "unit.") + u) });
}

/** English summaries read better mid-sentence ("bottom of top pins"); a no-op for Korean. */
function lowerFirst(t) {
  return LOCALE === "en" ? t.charAt(0).toLowerCase() + t.slice(1) : t;
}

/**
 * Slot picker: zone labels with selectable spots between them.
 * slots: which of NEW_SLOTS to offer; subPrefix: string key prefix for the hint line.
 */
function renderSlotPicker(containerEl, slots, value, subPrefix, onPick) {
  const box = containerEl.createDiv({ cls: "ps-slot-picker" });
  box.createDiv({ cls: "ps-slot-cap", text: tr("rule.newPosPick") });
  const zoneAfter = { veryTop: "top", topEnd: null, autoTop: "auto", autoBottom: null, bottomStart: "bottom", veryBottom: null };
  const sepAfter = { topEnd: true, autoBottom: true };
  const zoneLabel = (z, muted) => box.createDiv({ cls: "ps-slot-zone" + (muted ? " is-muted" : ""), text: tr("zone." + z) });
  for (const slot of NEW_SLOTS) {
    if (slots.includes(slot)) {
      const el = box.createDiv({ cls: "ps-slot" + (slot === value ? " is-selected" : "") });
      el.setAttr("role", "radio");
      el.setAttr("aria-checked", String(slot === value));
      el.setAttr("aria-label", tr("newPos." + slot));
      el.setAttr("tabindex", "0");
      el.createSpan({ cls: "ps-slot-dot" });
      el.createSpan({ text: tr("newPos." + slot) });
      const pick = () => onPick(slot);
      el.addEventListener("click", pick);
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          pick();
        }
      });
    }
    if (zoneAfter[slot]) zoneLabel(zoneAfter[slot], zoneAfter[slot] === "auto" && !slots.includes("autoTop"));
    if (sepAfter[slot]) box.createDiv({ cls: "ps-slot-sep" });
  }
  const cur = box.createDiv({ cls: "ps-slot-current" });
  cur.createSpan({ text: tr("newPos." + value) + " — " });
  cur.createSpan({ cls: "ps-slot-sub", text: tr(subPrefix + value) });
}

function folderLabel(p) {
  return p === "/" ? tr("folder.root") : p;
}

/** Shared form for rule fields. `onChange()` is called after each change; `rerender()` when layout must change. */
function renderRuleFields(containerEl, rule, opts) {
  const { withInherit, onChange, rerender } = opts;
  const dd = (name, map, key, desc, relayout) =>
    new Setting(containerEl)
      .setName(name)
      .setDesc(desc || "")
      .addDropdown((d) => {
        for (const [k, v] of Object.entries(map)) d.addOption(k, v);
        d.setValue(rule[key] || Object.keys(map)[0]).onChange((v) => {
          rule[key] = v;
          onChange();
          if (relayout) rerender();
        });
      });
  dd(tr("rule.sortBy"), L("sortBy"), "sortBy", tr("rule.sortByDesc"));
  dd(tr("rule.sortDir"), L("sortDir"), "sortDir");
  dd(tr("rule.folders"), L("folders"), "folders");
  if (withInherit) dd(tr("rule.inherit"), L("inherit"), "inherit", tr("rule.inheritDesc"), true);
  const mode = ["off", "aside", "pin"].includes(rule.newMode) ? rule.newMode : "off";
  const modeSetting = new Setting(containerEl).setName(tr("rule.newMode")).setDesc(tr("rule.newModeDesc"));
  const seg = modeSetting.controlEl.createDiv({ cls: "ps-seg" });
  seg.setAttr("role", "radiogroup");
  for (const m of ["off", "aside", "pin"]) {
    const b = seg.createEl("button", { text: tr("newMode." + m), cls: m === mode ? "is-active" : "" });
    b.setAttr("role", "radio");
    b.setAttr("aria-checked", String(m === mode));
    b.addEventListener("click", () => {
      if (rule.newMode === m) return;
      rule.newMode = m;
      onChange();
      rerender();
    });
  }
  if (mode === "off") return;

  const aside = mode === "aside";
  const posSetting = new Setting(containerEl)
    .setName(tr("rule.newPos"))
    .setDesc(tr(aside ? "rule.newPosDescAside" : "rule.newPosDescPin"));
  posSetting.settingEl.addClass("ps-slot-setting");
  const key = aside ? "newPos" : "newPinPos";
  const slots = aside ? NEW_SLOTS : NEW_PIN_SLOTS;
  if (!slots.includes(rule[key])) rule[key] = DEFAULT_RULE[key];
  renderSlotPicker(posSetting.infoEl, slots, rule[key], aside ? "newPosSub." : "newPinSub.", (slot) => {
    if (rule[key] === slot) return;
    rule[key] = slot;
    onChange();
    rerender();
  });
  if (!aside && (opts.isDefault || rule.inherit === "recursive"))
    posSetting.infoEl.createDiv({ cls: "ps-warn", text: tr(opts.isDefault ? "rule.newPinWarn" : "rule.newPinWarnRecursive") });

  if (aside) {
    new Setting(containerEl)
      .setName(tr("rule.newDur"))
      .setDesc(tr("rule.newDurDesc"))
      .addText((t) => {
        t.inputEl.type = "number";
        t.inputEl.min = "1";
        t.inputEl.addClass("ps-dur-input");
        t.setValue(String(rule.newDur)).onChange((v) => {
          const n = parseInt(v, 10);
          if (n > 0) {
            rule.newDur = n;
            onChange();
          }
        });
      })
      .addDropdown((d) => {
        for (const [k, v] of Object.entries(L("unit"))) d.addOption(k, v);
        d.setValue(rule.newUnit).onChange((v) => {
          rule.newUnit = v;
          onChange();
        });
      });
  }
}

/* ------------------------------------------------------------------ */
/* Folder rule modal                                                   */
/* ------------------------------------------------------------------ */

class FolderRuleModal extends Modal {
  constructor(plugin, folderPath) {
    super(plugin.app);
    this.plugin = plugin;
    this.folderPath = folderPath;
    const s = plugin.settings;
    const eff = resolveRule(s, folderPath);
    this.useOwn = !!s.rules[folderPath];
    this.draft = { inherit: "none", ...eff.rule, ...(s.rules[folderPath] || {}) };
    if (!s.rules[folderPath]) this.draft.inherit = "none";
    this.pins = [...plugin.getPins(folderPath, "pins")];
    this.pinsBottom = [...plugin.getPins(folderPath, "pinsBottom")];
  }

  renderPinList(el, list, other, heading, desc, moveIcon, moveTip) {
    new Setting(el).setName(heading).setDesc(desc).setHeading();
    if (!list.length) {
      el.createEl("p", { text: tr("common.none"), cls: "setting-item-description" });
    }
    list.forEach((p, i) => {
      new Setting(el)
        .setName(p.split("/").pop())
        .addExtraButton((b) =>
          b
            .setIcon("arrow-up")
            .setTooltip(tr("common.up"))
            .setDisabled(i === 0)
            .onClick(() => {
              if (i === 0) return;
              [list[i - 1], list[i]] = [list[i], list[i - 1]];
              this.render();
            })
        )
        .addExtraButton((b) =>
          b
            .setIcon("arrow-down")
            .setTooltip(tr("common.down"))
            .setDisabled(i === list.length - 1)
            .onClick(() => {
              if (i === list.length - 1) return;
              [list[i + 1], list[i]] = [list[i], list[i + 1]];
              this.render();
            })
        )
        .addExtraButton((b) =>
          b
            .setIcon(moveIcon)
            .setTooltip(moveTip)
            .onClick(() => {
              list.splice(i, 1);
              // top → bottom: becomes first bottom pin; bottom → top: becomes last top pin
              if (moveIcon === "arrow-down-to-line") other.unshift(p);
              else other.push(p);
              this.render();
            })
        )
        .addExtraButton((b) =>
          b
            .setIcon("x")
            .setTooltip(tr("common.unpin"))
            .onClick(() => {
              list.splice(i, 1);
              this.render();
            })
        );
    });
  }

  onOpen() {
    this.render();
  }

  render() {
    const { contentEl } = this;
    const s = this.plugin.settings;
    contentEl.empty();
    this.titleEl.setText(tr("modal.title", { folder: folderLabel(this.folderPath) }));

    const eff = resolveRule(s, this.folderPath);
    const inheritedDesc = eff.own
      ? ""
      : eff.source
        ? tr("modal.inherited", { folder: folderLabel(eff.source), summary: ruleSummary(eff.rule) })
        : tr("modal.default", { summary: ruleSummary(eff.rule) });

    new Setting(contentEl)
      .setName(tr("modal.useOwn"))
      .setDesc(this.useOwn ? "" : inheritedDesc)
      .addToggle((t) =>
        t.setValue(this.useOwn).onChange((v) => {
          this.useOwn = v;
          this.render();
        })
      );

    if (this.useOwn) {
      renderRuleFields(contentEl, this.draft, {
        withInherit: true,
        onChange: () => {},
        rerender: () => this.render(),
      });
    }

    this.renderPinList(
      contentEl,
      this.pins,
      this.pinsBottom,
      tr("modal.topPins"),
      tr("modal.topPinsDesc"),
      "arrow-down-to-line",
      tr("modal.toBottom")
    );
    this.renderPinList(
      contentEl,
      this.pinsBottom,
      this.pins,
      tr("modal.bottomPins"),
      tr("modal.bottomPinsDesc"),
      "arrow-up-to-line",
      tr("modal.toTop")
    );

    new Setting(contentEl)
      .addButton((b) => b.setButtonText(tr("common.cancel")).onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText(tr("common.save"))
          .setCta()
          .onClick(async () => {
            if (this.useOwn) s.rules[this.folderPath] = { ...this.draft };
            else delete s.rules[this.folderPath];
            this.plugin.setPins(this.folderPath, this.pins, "pins");
            this.plugin.setPins(this.folderPath, this.pinsBottom, "pinsBottom");
            await this.plugin.saveSettings();
            this.plugin.resort();
            this.close();
          })
      );
  }

  onClose() {
    this.contentEl.empty();
  }
}

/* ------------------------------------------------------------------ */
/* Settings tab                                                        */
/* ------------------------------------------------------------------ */

/* ---------- marker customization UI ---------- */

class IconSuggestModal extends FuzzySuggestModal {
  constructor(app, onChoose) {
    super(app);
    this.onChoose = onChoose;
    this.setPlaceholder(tr("icon.placeholder"));
  }
  getItems() {
    return (obsidian.getIconIds ? obsidian.getIconIds() : []).map((id) => id.replace(/^lucide-/, "")).sort();
  }
  getItemText(item) {
    return item;
  }
  renderSuggestion(match, el) {
    el.addClass("ps-icon-suggestion");
    const ic = el.createSpan({ cls: "ps-icon-suggestion-icon" });
    obsidian.setIcon(ic, match.item);
    el.createSpan({ text: match.item });
  }
  onChooseItem(item) {
    this.onChoose(item);
  }
}

/** A fake explorer snippet using the real classes, so it renders exactly like the explorer. */
function renderMarkerPreview(containerEl) {
  const wrap = containerEl.createDiv({ cls: "ps-preview" });
  wrap.createDiv({ cls: "ps-preview-title", text: tr("preview.title") });
  const list = wrap.createDiv({ cls: "nav-files-container ps-preview-list" });
  const row = (name, opts = {}) => {
    const item = list.createDiv({ cls: "tree-item nav-file" + (opts.itemCls ? " " + opts.itemCls : "") });
    const self = item.createDiv({ cls: "tree-item-self nav-file-title" + (opts.selfCls ? " " + opts.selfCls : "") });
    self.createDiv({ cls: "tree-item-inner nav-file-title-content", text: name });
  };
  row("TODO", { selfCls: "ps-pinned" });
  row("1. Projects", { selfCls: "ps-pinned", itemCls: "ps-pin-last" });
  row(tr("preview.new"), { selfCls: "ps-new" });
  row(tr("preview.a"));
  row(tr("preview.b"));
  row("System", { selfCls: "ps-pinned-bottom", itemCls: "ps-pin-first-bottom" });
}

const L_MARKER_TYPE = () => labels("marker.type", ["none", "text", "icon"]);
const L_MARKER_POS = () => labels("marker.pos", ["before", "after", "end"]);
const L_MARKER_COLOR = () => labels("marker.color", ["muted", "faint", "normal", "accent", "custom"]);

function renderMarkerSettings(parentEl, plugin, key, title, rerender) {
  const cfg = plugin.settings.markers[key];
  const apply = () => {
    plugin.applyBodyClasses();
    plugin.saveSoon();
  };
  // collapsible section (collapsed by default; open state survives re-renders until settings close)
  if (!plugin.openMarkerSections) plugin.openMarkerSections = new Set();
  const details = parentEl.createEl("details", { cls: "ps-marker-section" });
  details.open = plugin.openMarkerSections.has(key);
  details.addEventListener("toggle", () => {
    if (details.open) plugin.openMarkerSections.add(key);
    else plugin.openMarkerSections.delete(key);
  });
  details.createEl("summary", { cls: "ps-marker-summary", text: title });
  const containerEl = details.createDiv({ cls: "ps-marker-body" });
  new Setting(containerEl)
    .setName(tr("marker.reset"))
    .addExtraButton((b) =>
      b
        .setIcon("rotate-ccw")
        .setTooltip(tr("marker.resetTip"))
        .onClick(() => {
          plugin.settings.markers[key] = { ...DEFAULT_MARKERS[key] };
          apply();
          rerender();
        })
    );
  new Setting(containerEl).setName(tr("marker.type")).addDropdown((d) => {
    for (const [k, v] of Object.entries(L_MARKER_TYPE())) d.addOption(k, v);
    d.setValue(cfg.type).onChange((v) => {
      cfg.type = v;
      apply();
      rerender();
    });
  });
  if (cfg.type === "none") return;

  if (cfg.type === "text") {
    new Setting(containerEl)
      .setName(tr("marker.text"))
      .setDesc(tr("marker.textDesc"))
      .addText((t) => {
        t.inputEl.addClass("ps-marker-text-input");
        t.setValue(cfg.text).onChange((v) => {
          cfg.text = v;
          apply();
        });
      });
  } else {
    const setting = new Setting(containerEl).setName(tr("marker.icon")).setDesc(cfg.icon);
    const prev = setting.controlEl.createSpan({ cls: "ps-icon-current" });
    obsidian.setIcon(prev, cfg.icon);
    setting.addButton((b) =>
      b.setButtonText(tr("marker.choose")).onClick(() =>
        new IconSuggestModal(plugin.app, (id) => {
          cfg.icon = id;
          apply();
          rerender();
        }).open()
      )
    );
  }

  new Setting(containerEl).setName(tr("marker.pos")).addDropdown((d) => {
    for (const [k, v] of Object.entries(L_MARKER_POS())) d.addOption(k, v);
    d.setValue(cfg.position).onChange((v) => {
      cfg.position = v;
      apply();
    });
  });

  const colorSetting = new Setting(containerEl).setName(tr("marker.color")).addDropdown((d) => {
    for (const [k, v] of Object.entries(L_MARKER_COLOR())) d.addOption(k, v);
    d.setValue(cfg.color).onChange((v) => {
      cfg.color = v;
      apply();
      rerender();
    });
  });
  if (cfg.color === "custom")
    colorSetting.addColorPicker((c) =>
      c.setValue(cfg.customColor).onChange((v) => {
        cfg.customColor = v;
        apply();
      })
    );

  new Setting(containerEl).setName(tr("marker.size")).addSlider((sl) =>
    sl
      .setLimits(40, 150, 5)
      .setValue(cfg.size)
      .setDynamicTooltip()
      .onChange((v) => {
        cfg.size = v;
        apply();
      })
  );
  new Setting(containerEl).setName(tr("marker.opacity")).addSlider((sl) =>
    sl
      .setLimits(20, 100, 5)
      .setValue(cfg.opacity)
      .setDynamicTooltip()
      .onChange((v) => {
        cfg.opacity = v;
        apply();
      })
  );
}

class PinSortSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const p = this.plugin;
    const s = p.settings;
    containerEl.empty();

    new Setting(containerEl).setName(tr("settings.defaultRule")).setDesc(tr("settings.defaultRuleDesc")).setHeading();
    renderRuleFields(containerEl, s.defaultRule, {
      withInherit: false,
      isDefault: true,
      onChange: () => p.saveAndResort(),
      rerender: () => this.display(),
    });

    const pendingAll = p.unsettledNewUnder("/");
    new Setting(containerEl)
      .setName(tr("settings.settleAll"))
      .setDesc(
        pendingAll.length
          ? tr("settings.settleAllDesc", { n: pendingAll.length })
          : tr("settings.settleNone")
      )
      .addButton((b) =>
        b
          .setButtonText(tr("settings.settleBtn"))
          .setDisabled(!pendingAll.length)
          .onClick(async () => {
            await p.settleNew(p.unsettledNewUnder("/"));
            this.display();
          })
      );

    new Setting(containerEl).setName(tr("settings.display")).setHeading();
    renderMarkerPreview(containerEl);
    new Setting(containerEl)
      .setName(tr("settings.separator"))
      .setDesc(tr("settings.separatorDesc"))
      .addToggle((t) =>
        t.setValue(s.showSeparator).onChange(async (v) => {
          s.showSeparator = v;
          p.applyBodyClasses();
          await p.saveSettings();
        })
      );

    renderMarkerSettings(containerEl, p, "top", tr("settings.markerTop"), () => this.display());
    renderMarkerSettings(containerEl, p, "bottom", tr("settings.markerBottom"), () => this.display());
    renderMarkerSettings(containerEl, p, "new", tr("settings.markerNew"), () => this.display());

    new Setting(containerEl).setName(tr("settings.folderRules")).setHeading();
    new Setting(containerEl)
      .setName(tr("settings.rootRule"))
      .addButton((b) => b.setButtonText(tr("common.edit")).onClick(() => new FolderRuleModal(p, "/").open()));
    const rulePaths = Object.keys(s.rules).sort();
    if (!rulePaths.length)
      containerEl.createEl("p", { text: tr("settings.noRules"), cls: "setting-item-description" });
    for (const fp of rulePaths) {
      new Setting(containerEl)
        .setName(folderLabel(fp))
        .setDesc(ruleSummary({ ...DEFAULT_RULE, ...s.defaultRule, ...s.rules[fp] }, true))
        .addExtraButton((b) => b.setIcon("pencil").setTooltip(tr("common.edit")).onClick(() => new FolderRuleModal(p, fp).open()))
        .addExtraButton((b) =>
          b
            .setIcon("trash")
            .setTooltip(tr("settings.deleteRule"))
            .onClick(async () => {
              delete s.rules[fp];
              await p.saveAndResort();
              this.display();
            })
        );
    }

    new Setting(containerEl).setName(tr("settings.pinLists")).setHeading();
    const pinPaths = [...new Set([...Object.keys(s.pins), ...Object.keys(s.pinsBottom || {})])].sort();
    if (!pinPaths.length) containerEl.createEl("p", { text: tr("common.none"), cls: "setting-item-description" });
    const names = (l) => (l || []).map((x) => x.split("/").pop()).join(" → ");
    for (const fp of pinPaths) {
      const parts = [];
      if ((s.pins[fp] || []).length) parts.push("📌 " + names(s.pins[fp]));
      if ((s.pinsBottom[fp] || []).length) parts.push("⤓ " + names(s.pinsBottom[fp]));
      new Setting(containerEl)
        .setName(folderLabel(fp))
        .setDesc(parts.join("   ·   "))
        .addExtraButton((b) => b.setIcon("pencil").setTooltip(tr("common.edit")).onClick(() => new FolderRuleModal(p, fp).open()))
        .addExtraButton((b) =>
          b
            .setIcon("trash")
            .setTooltip(tr("settings.clearPins"))
            .onClick(async () => {
              delete s.pins[fp];
              delete s.pinsBottom[fp];
              await p.saveAndResort();
              this.display();
            })
        );
    }
  }
}

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

class PinSortPlugin extends Plugin {
  async onload() {
    LOCALE = detectLocale();
    await this.loadSettings();
    this.timeCache = new Map();
    this.attachedEls = new WeakSet();
    this.drag = null;
    this.plan = null;
    this.indEl = null;
    this.lastNewSig = "";
    let lang;
    try {
      lang = (obsidian.getLanguage && obsidian.getLanguage()) || window.moment?.locale?.() || undefined;
    } catch (e) {}
    this.collator = makeCollator(lang);

    this.resort = debounce(() => this.getView()?.sort?.(), 50, true);
    this.saveSoon = debounce(() => this.saveSettings(), 1000, true);
    this.resortSoon = debounce(() => this.getView()?.sort?.(), 1500, true);

    this.applyBodyClasses();
    this.addSettingTab(new PinSortSettingTab(this.app, this));
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => this.onFileMenu(menu, file)));

    this.app.workspace.onLayoutReady(() => {
      this.pruneMissing();
      this.attach();
      this.warnConflicts();
      this.registerEvent(this.app.workspace.on("layout-change", () => this.attach()));
      this.registerVaultEvents();
      this.lastNewSig = this.newSignature();
      this.registerInterval(window.setInterval(() => this.tick(), 60 * 1000));
    });
  }

  onunload() {
    if (this.unpatch) this.unpatch();
    this.clearIndicator();
    this.clearBodyClasses();
    this.getView()?.sort?.();
  }

  /* ---------- settings ---------- */

  async loadSettings() {
    const data = (await this.loadData()) || {};
    this.settings = Object.assign(JSON.parse(JSON.stringify(DEFAULT_SETTINGS)), data);
    this.settings.defaultRule = migrateRule({ ...DEFAULT_RULE, ...(data.defaultRule || {}) });
    for (const r of Object.values(this.settings.rules || {})) migrateRule(r);
    if (!this.settings.pinsBottom) this.settings.pinsBottom = {};
    if (!this.settings.settledNew) this.settings.settledNew = {};
    // markers: defaults + saved values; migrate the old on/off toggles
    const saved = data.markers || {};
    const m = {};
    for (const k of MARKER_KEYS) m[k] = { ...DEFAULT_MARKERS[k], ...(saved[k] || {}) };
    if (!data.markers) {
      if (data.showPinIcon === false) m.top.type = m.bottom.type = "none";
      if (data.showNewDot === false) m.new.type = "none";
    }
    this.settings.markers = m;
    delete this.settings.showPinIcon;
    delete this.settings.showNewDot;
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async saveAndResort() {
    await this.saveSettings();
    this.resort();
  }

  async onExternalSettingsChange() {
    await this.loadSettings();
    this.applyBodyClasses();
    this.resort();
  }

  applyBodyClasses() {
    const body = document.body;
    body.classList.toggle("ps-hide-separator", !this.settings.showSeparator);
    const props = {};
    for (const k of MARKER_KEYS) {
      const cfg = this.settings.markers[k];
      let svg = null;
      if (cfg.type === "icon" && cfg.icon && obsidian.getIcon) {
        const el = obsidian.getIcon(cfg.icon);
        if (el) svg = el.outerHTML;
      }
      const css = markerCss(k, cfg, svg);
      for (const t of MARKER_TYPE_CLASSES) body.classList.remove(`ps-${k}-${t}`);
      for (const pos of MARKER_POS_CLASSES) body.classList.remove(`ps-${k}-pos-${pos}`);
      body.classList.add(...css.classes);
      Object.assign(props, css.props);
    }
    this.markerPropNames = Object.keys(props);
    body.setCssProps(props);
  }

  /** Tell the user once per session if another plugin that also reorders the file explorer is enabled. */
  warnConflicts() {
    const known = { "manual-sorting": "Manual Sorting", "obsidian-bartender": "Bartender", "custom-sort": "Custom File Explorer sorting" };
    const enabled = this.app.plugins?.enabledPlugins;
    if (!enabled) return;
    const names = Object.keys(known).filter((id) => enabled.has(id)).map((id) => known[id]);
    if (names.length) new Notice(tr("notice.conflict", { names: names.join(", ") }), 12000);
  }

  clearBodyClasses() {
    const body = document.body;
    body.classList.remove("ps-hide-separator");
    for (const k of MARKER_KEYS) {
      for (const t of MARKER_TYPE_CLASSES) body.classList.remove(`ps-${k}-${t}`);
      for (const pos of MARKER_POS_CLASSES) body.classList.remove(`ps-${k}-pos-${pos}`);
    }
    body.setCssProps(Object.fromEntries((this.markerPropNames || []).map((n) => [n, ""])));
  }

  getPins(folderPath, which = "pins") {
    return (this.settings[which] || {})[folderPath] || [];
  }

  setPins(folderPath, list, which = "pins") {
    if (!this.settings[which]) this.settings[which] = {};
    if (list && list.length) this.settings[which][folderPath] = [...list];
    else delete this.settings[which][folderPath];
  }

  pruneMissing() {
    const v = this.app.vault;
    const exists = (p) => p === "/" || !!v.getAbstractFileByPath(p);
    const s = this.settings;
    for (const key of PIN_KEYS) {
      for (const k of Object.keys(s[key])) {
        if (!exists(k)) delete s[key][k];
        else s[key][k] = s[key][k].filter(exists);
      }
    }
    normalizePins(s);
    for (const k of Object.keys(s.rules)) if (!exists(k)) delete s.rules[k];
    for (const k of Object.keys(s.folderCreated)) if (!exists(k)) delete s.folderCreated[k];
    for (const k of Object.keys(s.dismissedNew)) if (!exists(k)) delete s.dismissedNew[k];
    for (const k of Object.keys(s.settledNew)) if (!exists(k)) delete s.settledNew[k];
    this.saveSoon();
  }

  /* ---------- explorer patch ---------- */

  getView() {
    const leaf = this.app.workspace.getLeavesOfType("file-explorer")[0];
    return leaf ? leaf.view : null;
  }

  attach() {
    const view = this.getView();
    if (!view) return;
    if (!this.unpatch) {
      const proto = Object.getPrototypeOf(view);
      const orig = proto.getSortedFolderItems;
      if (typeof orig !== "function") {
        console.error("[pin-and-sort] getSortedFolderItems not found — Obsidian internals changed?");
        return;
      }
      const plugin = this;
      const wrapped = function (folder, ...rest) {
        const items = orig.call(this, folder, ...rest);
        try {
          if (!folder || !Array.isArray(items)) return items;
          return plugin.reorder(folder, items);
        } catch (e) {
          console.error("[pin-and-sort]", e);
          return items;
        }
      };
      proto.getSortedFolderItems = wrapped;
      this.unpatch = () => {
        if (proto.getSortedFolderItems === wrapped) proto.getSortedFolderItems = orig;
        this.unpatch = null;
      };
      view.sort?.();
    }
    if (Platform.isDesktop && view.containerEl && !this.attachedEls.has(view.containerEl)) {
      this.attachedEls.add(view.containerEl);
      const el = view.containerEl;
      this.registerDomEvent(el, "dragstart", (e) => this.onDragStart(e), true);
      this.registerDomEvent(el, "dragover", (e) => this.onDragOver(e), true);
      this.registerDomEvent(el, "drop", (e) => this.onDrop(e), true);
      this.registerDomEvent(document, "dragend", () => this.endDrag(), true);
    }
  }

  folderTime(folder, key) {
    const ck = key + "\0" + folder.path;
    if (this.timeCache.has(ck)) return this.timeCache.get(ck);
    let t = 0;
    for (const c of folder.children) {
      const v = c instanceof TFolder ? this.folderTime(c, key) : (c.stat && c.stat[key]) || 0;
      if (v > t) t = v;
    }
    this.timeCache.set(ck, t);
    return t;
  }

  nodeOf(file, needTimes) {
    const isFolder = file instanceof TFolder;
    return {
      path: file.path,
      name: file.name,
      sortName: isFolder ? file.name : file.basename ?? file.name,
      isFolder,
      ctime: isFolder ? (needTimes ? this.folderTime(file, "ctime") : 0) : file.stat?.ctime || 0,
      mtime: isFolder ? (needTimes ? this.folderTime(file, "mtime") : 0) : file.stat?.mtime || 0,
      created: isFolder ? this.settings.folderCreated[file.path] : file.stat?.ctime,
    };
  }

  orderFor(folder, files) {
    const fp = folder.path || "/";
    const { rule } = resolveRule(this.settings, fp);
    const needTimes = rule.sortBy !== "name";
    const nodes = files.map((f) => this.nodeOf(f, needTimes));
    return computeOrder(this.settings, fp, nodes, Date.now(), this.collator);
  }

  reorder(folder, items) {
    const byPath = new Map();
    for (const it of items) if (it && it.file) byPath.set(it.file.path, it);
    if (byPath.size !== items.length) return items;
    const res = this.orderFor(folder, items.map((it) => it.file));
    const out = res.ordered.map((n) => byPath.get(n.path));
    const top = new Set(res.topPaths);
    const bottom = new Set(res.bottomPaths);
    const firstBottom = out.length - res.bottomZone;
    out.forEach((it, i) => {
      const p = it.file.path;
      it.selfEl?.classList.toggle("ps-pinned", top.has(p));
      it.selfEl?.classList.toggle("ps-pinned-bottom", bottom.has(p));
      it.el?.classList.toggle("ps-pin-last", res.topZone > 0 && i === res.topZone - 1);
      it.el?.classList.toggle("ps-pin-first-bottom", res.bottomZone > 0 && i === firstBottom);
      it.selfEl?.classList.toggle("ps-new", res.newPaths.has(it.file.path));
    });
    return out;
  }

  /** Drop-planning view of a folder: display order without pin-area new items, plus how to map hovers on those. */
  dropContext(folderPath) {
    const folder = folderPath === "/" ? this.app.vault.getRoot() : this.app.vault.getAbstractFileByPath(folderPath);
    if (!(folder instanceof TFolder)) return { display: [], zoneNew: new Set(), mapZoneTarget: () => null };
    const res = this.orderFor(folder, folder.children);
    const display = res.ordered.map((n) => n.path).filter((p) => !res.zoneNewPaths.has(p));
    const inTop = res.rule.newPos === "veryTop" || res.rule.newPos === "topEnd";
    const top = res.topPaths;
    const bottom = res.bottomPaths;
    const mapZoneTarget = (dragPath) => {
      const L = display.filter((p) => p !== dragPath);
      if (!L.length) return null;
      const T = top.filter((p) => p !== dragPath);
      const B = bottom.filter((p) => p !== dragPath);
      if (inTop) return T.length ? { target: T[T.length - 1], pos: "after" } : { target: L[0], pos: "before" };
      return B.length ? { target: B[0], pos: "before" } : { target: L[L.length - 1], pos: "after" };
    };
    return { display, zoneNew: res.zoneNewPaths, mapZoneTarget };
  }

  isNewPath(path) {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (!f) return false;
    const { rule } = resolveRule(this.settings, parentOf(path));
    return isNewNode(this.settings, rule, this.nodeOf(f, false), Date.now());
  }

  /* ---------- drag & drop (desktop) ---------- */

  onDragStart(e) {
    this.endDrag();
    const self = e.target && e.target.closest ? e.target.closest(".tree-item-self") : null;
    const path = self && self.dataset ? self.dataset.path : null;
    if (!path) return;
    const sel = this.getView()?.tree?.selectedDoms;
    if (sel && sel.size > 1) return; // multi-selection → native behaviour only
    this.drag = { path, parent: parentOf(path) };
  }

  onDragOver(e) {
    if (!this.drag) return;
    const self = e.target && e.target.closest ? e.target.closest(".tree-item-self") : null;
    const tp = self && self.dataset ? self.dataset.path : null;
    if (!tp || parentOf(tp) !== this.drag.parent) return this.dropOff();

    let pos = "self";
    if (tp !== this.drag.path) {
      const r = self.getBoundingClientRect();
      const y = (e.clientY - r.top) / (r.height || 1);
      if (self.classList.contains("nav-folder-title")) {
        const collapsed = self.parentElement && self.parentElement.classList.contains("is-collapsed");
        if (y < 0.3) pos = "before";
        else if (y > 0.7 && collapsed) pos = "after";
        else return this.dropOff(); // middle of a folder → native "move into folder"
      } else {
        pos = y < 0.5 ? "before" : "after";
      }
    }

    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    this.getView()
      ?.containerEl.querySelectorAll(".is-being-dragged-over")
      .forEach((x) => x.classList.remove("is-being-dragged-over"));

    const parent = this.drag.parent;
    const ctx = this.dropContext(parent);
    let target = tp;
    let tpos = pos;
    if (ctx.zoneNew.has(tp) && tp !== this.drag.path) {
      // a new item waiting in a pin-area slot isn't a pin: treat it as the edge of that pin area
      const m = ctx.mapZoneTarget(this.drag.path);
      if (!m) return this.dropOff();
      target = m.target;
      tpos = m.pos;
    }
    const info = dropOptions(
      ctx.display,
      this.getPins(parent, "pins"),
      this.getPins(parent, "pinsBottom"),
      this.drag.path,
      target,
      tpos
    );
    this.plan = info.plan;

    // Gap expander: at a boundary with no "in-between" spot, dwell → show explicit choices.
    const key = parent + "\0" + info.idx;
    if (info.ambiguous) {
      if (!(this.gap && this.gap.key === key)) {
        this.hideGap();
        if (!this.dwell || this.dwell.key !== key) this.dwell = { key, since: Date.now() };
        else if (Date.now() - this.dwell.since >= GAP_DWELL_MS) {
          this.clearIndicator();
          this.showGap(self, pos, info, key);
          return;
        }
      } else {
        return; // expander already open for this spot
      }
    } else {
      this.hideGap();
      this.dwell = null;
    }

    if (this.indEl && this.indEl !== self) this.clearIndicator();
    this.indEl = self;
    if (pos !== "self" && this.plan.action !== "none") {
      self.dataset.psDrop = pos;
      self.dataset.psMode = this.plan.action;
      self.dataset.psLabel = planLabel(this.plan) + (info.ambiguous ? tr("plan.pauseHint") : "");
    } else {
      delete self.dataset.psDrop;
      delete self.dataset.psMode;
      delete self.dataset.psLabel;
    }
  }

  showGap(anchorEl, pos, info, key) {
    this.hideGap();
    const box = document.createElement("div");
    box.className = "ps-gap";
    const r = anchorEl.getBoundingClientRect();
    const cont = (this.getView()?.containerEl || anchorEl).getBoundingClientRect();
    const y = pos === "before" ? r.top : pos === "after" ? r.bottom : (r.top + r.bottom) / 2;
    const slotH = 28;
    const h = info.options.length * slotH + 10;
    // position is computed at drag time; passed to styles.css through CSS variables
    box.setCssProps({
      "--ps-gap-left": cont.left + 8 + "px",
      "--ps-gap-width": Math.max(120, cont.width - 16) + "px",
      "--ps-gap-top": Math.max(4, Math.min(window.innerHeight - h - 4, y - h / 2)) + "px",
    });
    const parent = this.drag.parent;
    box.addEventListener("dragover", (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    });
    for (const opt of info.options) {
      const slot = document.createElement("div");
      slot.className = "ps-gap-slot ps-gap-" + opt.action;
      const detail = opt.action === "top" ? tr("plan.atEnd") : opt.action === "bottom" ? tr("plan.atTop") : "";
      slot.textContent = planLabel(opt) + detail;
      slot.addEventListener("dragover", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        box.querySelectorAll(".is-active").forEach((x) => x.classList.remove("is-active"));
        slot.classList.add("is-active");
        this.plan = opt;
      });
      slot.addEventListener("drop", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.endDrag();
        this.applyPlan(parent, opt);
      });
      box.appendChild(slot);
    }
    document.body.appendChild(box);
    this.gap = { el: box, key };
  }

  hideGap() {
    if (this.gap) this.gap.el.remove();
    this.gap = null;
  }

  dropOff() {
    this.plan = null;
    this.dwell = null;
    this.clearIndicator();
    this.hideGap();
  }

  async applyPlan(parent, plan) {
    if (!plan || !["top", "bottom", "unpin"].includes(plan.action)) return;
    this.setPins(parent, plan.top, "pins");
    this.setPins(parent, plan.bottom, "pinsBottom");
    await this.saveAndResort();
  }

  async onDrop(e) {
    if (!this.drag || !this.plan) return;
    e.preventDefault();
    e.stopPropagation();
    const { parent } = this.drag;
    const plan = this.plan;
    this.endDrag();
    await this.applyPlan(parent, plan);
  }

  endDrag() {
    this.drag = null;
    this.plan = null;
    this.dwell = null;
    this.clearIndicator();
    this.hideGap();
  }

  clearIndicator() {
    if (this.indEl) {
      delete this.indEl.dataset.psDrop;
      delete this.indEl.dataset.psMode;
      delete this.indEl.dataset.psLabel;
    }
    this.indEl = null;
  }

  /* ---------- context menu ---------- */

  onFileMenu(menu, file) {
    if (!file || file.path === "/" || !(file instanceof TFile || file instanceof TFolder)) return;
    const parent = parentOf(file.path);
    const fp = file.path;
    const top = this.getPins(parent, "pins");
    const bottom = this.getPins(parent, "pinsBottom");
    const ti = top.indexOf(fp);
    const bi = bottom.indexOf(fp);
    const without = (l) => l.filter((p) => p !== fp);
    const update = async (t, b) => {
      this.applyPlan(parent, { action: "top", top: t, bottom: b });
    };
    const swap = (l, a, b) => {
      const c = [...l];
      [c[a], c[b]] = [c[b], c[a]];
      return c;
    };

    menu.addSeparator();
    if (ti < 0 && bi < 0) {
      menu.addItem((i) => i.setTitle(tr("menu.pinTop")).setIcon("pin").onClick(() => update([fp, ...top], bottom)));
      if (top.length)
        menu.addItem((i) => i.setTitle(tr("menu.pinTopEnd")).setIcon("pin").onClick(() => update([...top, fp], bottom)));
      menu.addItem((i) =>
        i.setTitle(tr("menu.pinBottom")).setIcon("arrow-down-to-line").onClick(() => update(top, [...bottom, fp]))
      );
    } else if (ti >= 0) {
      if (ti > 0)
        menu.addItem((i) => i.setTitle(tr("menu.orderUp")).setIcon("arrow-up").onClick(() => update(swap(top, ti, ti - 1), bottom)));
      if (ti < top.length - 1)
        menu.addItem((i) => i.setTitle(tr("menu.orderDown")).setIcon("arrow-down").onClick(() => update(swap(top, ti, ti + 1), bottom)));
      menu.addItem((i) =>
        i.setTitle(tr("menu.toBottom")).setIcon("arrow-down-to-line").onClick(() => update(without(top), [fp, ...bottom]))
      );
      menu.addItem((i) => i.setTitle(tr("menu.unpin")).setIcon("pin-off").onClick(() => update(without(top), bottom)));
    } else {
      if (bi > 0)
        menu.addItem((i) => i.setTitle(tr("menu.orderUp")).setIcon("arrow-up").onClick(() => update(top, swap(bottom, bi, bi - 1))));
      if (bi < bottom.length - 1)
        menu.addItem((i) => i.setTitle(tr("menu.orderDown")).setIcon("arrow-down").onClick(() => update(top, swap(bottom, bi, bi + 1))));
      menu.addItem((i) => i.setTitle(tr("menu.toTop")).setIcon("pin").onClick(() => update([...top, fp], without(bottom))));
      menu.addItem((i) => i.setTitle(tr("menu.unpin")).setIcon("pin-off").onClick(() => update(top, without(bottom))));
    }
    const idx = Math.max(ti, bi);
    if (idx < 0 && this.isNewPath(fp)) {
      if (!this.settings.settledNew[fp])
        menu.addItem((i) =>
          i.setTitle(tr("menu.settle")).setIcon("corner-down-right").onClick(() => this.settleNew([fp]))
        );
      menu.addItem((i) =>
        i.setTitle(tr("menu.dismissNew")).setIcon("sparkles").onClick(async () => {
          this.settings.dismissedNew[file.path] = true;
          await this.saveAndResort();
        })
      );
    }
    if (file instanceof TFolder) {
      const pending = this.unsettledNewUnder(fp);
      if (pending.length)
        menu.addItem((i) =>
          i
            .setTitle(tr("menu.settleFolder", { count: tr("fmt.count", { n: pending.length }) }))
            .setIcon("corner-down-right")
            .onClick(() => this.settleNew(pending))
        );
      menu.addItem((i) => i.setTitle(tr("menu.folderSettings")).setIcon("arrow-up-down").onClick(() => new FolderRuleModal(this, file.path).open()));
    }
    menu.addItem((i) =>
      i
        .setTitle(tr("menu.parentSettings", { name: parent === "/" ? tr("folder.rootShort") : parent.split("/").pop() }))
        .setIcon("arrow-up-down")
        .onClick(() => new FolderRuleModal(this, parent).open())
    );
  }

  /* ---------- vault events ---------- */

  usesMtime() {
    const s = this.settings;
    return s.defaultRule.sortBy === "mtime" || Object.values(s.rules).some((r) => r.sortBy === "mtime");
  }

  registerVaultEvents() {
    const v = this.app.vault;
    this.registerEvent(
      v.on("create", (f) => {
        this.timeCache.clear();
        if (f instanceof TFolder) {
          this.settings.folderCreated[f.path] = Date.now();
          this.saveSoon();
        }
        this.autoPin(f);
        this.resort();
      })
    );
    this.registerEvent(
      v.on("delete", (f) => {
        this.timeCache.clear();
        removeFromSettings(this.settings, f.path);
        this.saveSoon();
        this.resort();
      })
    );
    this.registerEvent(
      v.on("rename", (f, oldPath) => {
        this.timeCache.clear();
        remapSettings(this.settings, oldPath, f.path);
        this.saveSoon();
        this.resort();
      })
    );
    this.registerEvent(
      v.on("modify", () => {
        this.timeCache.clear();
        if (this.usesMtime()) this.resortSoon();
      })
    );
  }

  /** "Pin automatically" rule: put a just-created item into its folder's pin list. */
  autoPin(f) {
    if (!f || f.path === "/" || !(f instanceof TFile || f instanceof TFolder)) return;
    const parent = parentOf(f.path);
    const { rule } = resolveRule(this.settings, parent);
    if (rule.newMode !== "pin") return;
    // skip files that only now show up here (sync, restore, copy-in): their ctime is older
    if (f instanceof TFile && Date.now() - (f.stat?.ctime || 0) > AUTO_PIN_FRESH_MS) return;
    const plan = autoPinPlan(this.getPins(parent, "pins"), this.getPins(parent, "pinsBottom"), f.path, rule.newPinPos);
    if (!plan) return;
    this.setPins(parent, plan.list, plan.which);
    this.saveSoon();
  }

  /** Re-sort when an item enters/leaves the "new" zone (expiry). */
  newSignature() {
    const s = this.settings;
    const now = Date.now();
    const ruleCache = new Map();
    const out = [];
    for (const f of this.app.vault.getAllLoadedFiles()) {
      if (f.path === "/") continue;
      const parent = parentOf(f.path);
      if (!ruleCache.has(parent)) ruleCache.set(parent, resolveRule(s, parent).rule);
      const rule = ruleCache.get(parent);
      if (rule.newMode !== "aside") continue;
      if (isNewNode(s, rule, this.nodeOf(f, false), now)) out.push(f.path);
    }
    return out.sort().join("\n");
  }

  /** Items currently sitting in a "new" zone (new, not pinned, not yet sent to their place) under `base` ("/" = vault). */
  unsettledNewUnder(base) {
    const s = this.settings;
    const now = Date.now();
    const ruleCache = new Map();
    const out = [];
    for (const f of this.app.vault.getAllLoadedFiles()) {
      if (f.path === "/" || (base !== "/" && !f.path.startsWith(base + "/"))) continue;
      if (s.settledNew[f.path]) continue;
      const parent = parentOf(f.path);
      if (this.getPins(parent, "pins").includes(f.path) || this.getPins(parent, "pinsBottom").includes(f.path)) continue;
      if (!ruleCache.has(parent)) ruleCache.set(parent, resolveRule(s, parent).rule);
      if (isNewNode(s, ruleCache.get(parent), this.nodeOf(f, false), now)) out.push(f.path);
    }
    return out;
  }

  async settleNew(paths) {
    for (const p of paths) this.settings.settledNew[p] = true;
    await this.saveAndResort();
  }

  tick() {
    const sig = this.newSignature();
    if (sig !== this.lastNewSig) {
      this.lastNewSig = sig;
      this.resort();
    }
    // forget dismissals of items that are no longer new anyway
    const s = this.settings;
    let changed = false;
    for (const key of ["dismissedNew", "settledNew"]) {
      for (const p of Object.keys(s[key])) {
        const f = this.app.vault.getAbstractFileByPath(p);
        const created = f instanceof TFile ? f.stat.ctime : s.folderCreated[p];
        if (!f || created == null || Date.now() - created > 32 * UNIT_MS.d) {
          delete s[key][p];
          changed = true;
        }
      }
    }
    if (changed) this.saveSoon();
  }
}

module.exports = PinSortPlugin;
module.exports.__test = { STRINGS, tr, renderRuleFields, setLocale: (l) => (LOCALE = l), ruleSummary, parentOf, resolveRule, computeOrder, computeDrop, dropOptions, normalizePins, remapSettings, migrateRule, autoPinPlan, NEW_SLOTS, NEW_PIN_SLOTS, removeFromSettings, makeCollator, DEFAULT_SETTINGS };
