# Upstream: Open Claude in Chrome

The browser automation engine in this directory is forked from
[noemica-io/open-claude-in-chrome](https://github.com/noemica-io/open-claude-in-chrome) at commit
`aa9c8802d74ba2614e6a96cfdd62a4283741ba2c` (2026-07-22, "Windows support: register native host +
make the codemode/hybrid server run").

## License basis

At that commit the repository had no LICENSE file; its README stated the license as **MIT**
("## License — MIT", and "Open source (MIT)"), built by Sebastian Sosa (Noemica). `LICENSE` here is
the standard MIT text with that attribution.

The very next upstream commit (`23bef41`, 2026-07-22) added a **PolyForm Noncommercial 1.0.0**
LICENSE, and every later version is under that license. **Do not merge or copy anything from
upstream after `aa9c880`.** Using this fork in a commercial product rests on the README's MIT grant
at `aa9c880`; get legal sign-off before shipping.

## What came from upstream

| Here | Upstream |
| --- | --- |
| `content.js` | `extension/content.js` (accessibility tree, refs, find, form input, page text) |
| `engine.js` | `extension/background.js`, the tool handlers and CDP helpers |
| `tool-schemas.js` | `host/tool-definitions.js`, converted from zod to JSON Schema with upstream's own `toolInputJsonSchema` |

Not taken: the imitation-learning recorder, the code-mode/hybrid servers, the multi-browser
`switch_browser` handoff, the TCP-on-localhost host (replaced by `bridge/`, a user-only socket), and
the stub tools that do nothing (`gif_creator`, `shortcuts_*`, `upload_image`, `update_plan`).

## Adral changes

Every change to upstream code is marked `Adral:` in a comment. In short:

- Tab-group state moved from globals into a `Session`, so side-panel tasks, scheduled tasks, and
  local MCP clients each work in their own group at the same time. Sessions detach the debugger
  from their tabs when they end.
- The debugger's device-metrics override no longer forces the layout width to the window's
  (with the side panel open, that pushed the page off-screen); it only pins the pixel ratio.
- `read_page` masks password values; clicking a ref scrolls it into view first; the `key` action
  sends real key codes (Enter now submits); network requests are recorded once per request; and
  uncaught page exceptions reach the console tool, not only `console.*` calls.
- A click whose target is covered by an overlay reports it, and `read_page` descends into custom
  elements whose content is only in a shadow root.
- JavaScript dialogs are answered (alert accepted, confirm/prompt dismissed and reported) rather
  than left to block the tab, and tabs the page opens join the session's group.
- Typing sends real key events per character rather than `Input.insertText`, so keystroke-driven
  widgets react; a session's tabs are kept from being discarded while it works.
- Agent sessions refuse to type into password or payment fields and only navigate to http(s).
- Content scripts inject into all frames; iframe element refs are namespaced `f{frameId}:ref_N` and
  click coordinates are mapped into the top-level viewport.
