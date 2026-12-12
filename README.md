# Pin and Sort

<img src="assets/hero.png" alt="A folder in the file explorer: two notes pinned to the top, six items sorted automatically by name, two folders pinned to the bottom. The Meetings folder has its own sorting rule.">

### Pin what matters. Let the rest sort itself.

Most custom-order tools freeze every item in place, so new notes pile up wherever they land and you keep sorting by hand. Pin and Sort fixes only the items you pin. Everything else keeps following a rule, so a folder with hundreds of notes stays tidy without any upkeep.

## Drag to pin

<img src="assets/demo-drag.gif" alt="Dragging a note above the line pins it to the top, dragging one below the line pins it to the bottom, and dragging a pinned note back into the middle unpins it and sends it to its sorted place.">

- **Above the line** → pinned to the top. **Below the line** → pinned to the bottom. **Back into the middle** → unpinned, and the item returns to its sorted place.
- The drop line tells you what will happen before you let go: `📌 Pin to top`, `⤓ Pin to bottom` or `↕ Unpin`.
- If a spot is ambiguous (for example, nothing sits between the two pinned zones), pause for a moment and a small chooser opens with each option.
- Dropping onto the **middle** of a folder still moves the item into that folder, as usual.

## Per-folder rules

<img src="assets/demo-rules.gif" alt="Right-clicking the Meetings folder, opening its sort settings, and switching it to created time, newest first, for all subfolders. The meeting notes re-sort while the pinned agenda template stays on top.">

- Right-click a folder → **Sort settings for this folder…**
- Sort by **name** (natural order, so `2` comes before `10`), **created time** or **modified time**, ascending or descending, with folders first, files first or mixed.
- Choose how far the rule reaches: **this folder only**, **direct subfolders** or **all subfolders**. A subfolder's own rule always wins.
- Folders without a rule use the nearest inherited rule, or the **default rule** in the plugin settings.

## Custom styles

<img src="assets/customize.png" alt="The same folder in three styles: the default markers, Obsidian icons in color, and plain-text markers with the separator lines turned off.">

Choose the marker for top pins, bottom pins and new items: an emoji, any text, or one of Obsidian's built-in icons. Set its position (before the name, after it, or at the right edge), color, size and opacity, and turn the separator lines on or off. A live preview in the settings shows the result as you go.

## More

- **New files (optional, off by default).** Choose what happens to newly created items:
  - **Keep aside for a while:** they wait in a spot you pick (very top, around either pinned area, or the top or bottom of the sorted items) for minutes, hours or days, then move to their auto-sorted place. Send them there early for one file, a whole folder or the whole vault.
  - **Pin automatically:** they're pinned to the top or bottom pins as soon as they're created.
- **Follows your changes.** Renaming keeps a pin. Moving an item to another folder unpins it, and deleting an item removes it from the pin list.
- **Works on mobile.** Every action is in the long-press menu.
- **English and Korean UI.** The plugin follows Obsidian's language setting.

## How to use

| Action | Desktop | Mobile |
|---|---|---|
| Pin to top | Drag above the top line, or right-click → **Pin to top** | Long-press → **Pin to top** |
| Pin to bottom | Drag below the bottom line, or right-click → **Pin to bottom** | Long-press → **Pin to bottom** |
| Reorder pins | Drag within the pinned zone, or right-click → **Pin order: move up/down** | Long-press → **Pin order: move up/down** |
| Unpin | Drag into the middle, or right-click → **Unpin** | Long-press → **Unpin** |
| Folder rule | Right-click a folder → **Sort settings for this folder…** | Long-press a folder → **Sort settings for this folder…** |

The plugin settings hold the **default rule**, the **marker and separator options**, a one-click **"send all new items to their place"** button, and an overview of every **folder rule** and **pinned item** with edit and reset buttons.

## Coming from Manual Sorting or Bartender?

Turn the other plugin off first: two plugins reordering the file explorer at the same time will fight each other, and Pin and Sort shows a notice if it detects one. Then pin the handful of items whose position really matters, and set a rule for the folders that should sort differently. Everything else no longer needs a hand-kept order.

## Installation

From Obsidian: **Settings → Community plugins → Browse**, search for **Pin and Sort**, then install and enable it.

Manual installation: download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/onetwothr1/pin-and-sort/releases/latest) into `<your vault>/.obsidian/plugins/pin-and-sort/`, then enable the plugin in **Settings → Community plugins**.

## Development

The plugin is plain JavaScript with no build step.

```bash
npm test    # unit tests for the ordering logic
```

## License

[MIT](LICENSE)
