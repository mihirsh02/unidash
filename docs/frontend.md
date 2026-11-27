# Refresh, last known data, theme and the board

Part of the UniDash documentation; the index is in the [README](../README.md#documentation).

## Refresh model

Every panel shares one clock (`RefreshProvider` in
[`src/hooks/prometheus/refresh.js`](../src/hooks/prometheus/refresh.js)), so all queries use
the same evaluation timestamp and the fleet grid agrees with the right edge of
every chart. The range and interval are set in the top bar.

The time window is derived from that clock rather than from `Date.now()` at
render time: a window that changes every render re-fires the effect that depends
on it, which fetches, sets state, and renders again.

## Last known data

A server that stops answering does not vanish from the dashboard - it keeps
what it knew. The fleet card shows the scrape error, then **the CPU, memory
and disk meters as they stood at the last successful scrape**, drawn muted and
captioned with how long ago that was, and opens to a detail page where every
stat card, the specifications, the temperatures and every chart are evaluated
at that same moment - the charts ending at the outage rather than flat-lining
past it. A banner at the top says so, once, for the whole page.

Nothing is cached in the browser or the API to do this. Prometheus already
holds the history; the page asks the same queries with `time=` set to the
host's last `up == 1` sample instead of now. The lookback is seven days
(`LAST_SEEN_LOOKBACK` in [`src/hooks/prometheus/fleet.js`](../src/hooks/prometheus/fleet.js)):
past that, a card says there is nothing to show rather than presenting a
week-old snapshot as the machine.

## Theme

One palette, **Aurora Glass**: deep navy lit from three corners, frosted
panels, 20px radii. There used to be a picker with five; the others went, and
so did the picker, because a palette only one person had chosen was one more
thing every screenshot, bug report and contrast measurement had to say which
of.

It is `data-ud-theme="aurora"` on `<html>` in `index.html` - in the markup,
not set by a script, so the first paint is already right and the
Content-Security-Policy (no inline scripts) has nothing to allow.
[`src/index.css`](../src/index.css) holds the design tokens and
[`src/themes.css`](../src/themes.css) the palette laid over them. The status hues
mean the same thing everywhere (green fine, amber warning, red fault) and
`--accent` is deliberately *not* one of them, so a primary button can never be
mistaken for a verdict.

Typefaces are system ones on purpose: the site is served under a
Content-Security-Policy with `font-src 'self'`, so a web font would work on
the dev server and be silently blocked on the wall.

### The sandbox

The current UI started life on a `playground/` page inside this repo and was
promoted into the dashboard once it was settled. The scratch page it came
from now lives **outside this repo**, at `../unidash-sandbox` (`npm run dev`
there), and nothing here refers to it. The container stack does not serve it.
It imports `App` from this `src/` and layers one stylesheet over it, and it
sets `window.__UNIDASH_NS__` so its stored settings live under
`unidash.sandbox.*` rather than the dashboard's. Because it imports from
`src/`, deleting or renaming a module here can break it.

## The board

Every panel of the overview is an item on one six-column board that can be
reordered, resized and hidden (**Edit layout**, behind the three dots at the
foot of the rail, then **Widgets** on the edit bar), and each carries its own view picker -
hover a panel's heading. The Servers panel draws cards (grid, compact, list
or table); Alerts, Targets, Services and Updates draw rows (rows, dense or
summary). `?view=table` forces a view for one load without saving it. The
catalogues are data in `src/lib/views.js`; the layout arithmetic is
`src/lib/board.js`.

A server's page has a board of its own, with the same menu: Availability,
Addresses, Alert thresholds, Alert history, Databases and Top processes can
be hidden, moved and set to half or full width. It is one layout for every
server's page, stored apart from the overview's (`unidash.serverLayout`
against `unidash.layout`). The header, the stat cards, the findings row,
Interfaces and the charts are not widgets and do not move: the widgets fill
the six places the page draws them in by default (`SERVER_SLOTS` in
`src/lib/board.js`), so a layout nobody has touched is the page as it was,
and moving Top processes first puts it where Availability was.

The network side's overview is a third board (`NETWORK` in
`src/lib/board.js`), stored apart again (`unidash.networkLayout`), with its
own Board or Stacked and Align (`unidash.networkBoard`,
`unidash.networkAlign`), so arranging one side never moves the other. Devices
and Active alerts are its always-shown panels; Devices, Active alerts and
Targets keep their view pickers, and the port and type tables have one way to
draw.

**Edit layout** puts a bar across the top of the page (`EditBar.jsx`,
loaded on demand with `src/editmode.css`) and a strip inside each panel.
The bar holds only what arranges the page on screen - Widgets, Board or
Stacked and Align on the overview; Widgets and the charts' arrangement
(Auto-fit, Stacked, Three up, Focus) on a server's page - and Undo, which
steps back through this editing session's changes (in memory only), Reset,
which asks in the bar and then puts the page's defaults back, and Done;
Escape is Done, unless a picker is open, which it closes first. The strip
reads Drag, Width (⅓ ½ ⅔ Full on the overview, ½ Full on a server's page),
the view picker and Hide; the always-shown panels, Active alerts and
Servers, have no Hide. A panel is dragged by its heading, with a line where
it will land; from the keyboard, focus Drag and use the arrow keys (the new
place is announced). A touch screen gets earlier and later buttons instead.

Two decisions worth knowing before changing it:

- **The wrappers are flattened.** The Servers panel is rendered inside
  `.fleet`, a *sibling* of `.overview-bottom`, so a grid built on either
  alone could never hold every panel. The wrapping containers get
  `display: contents` (`src/fleet.css`), so every panel inside them joins the
  same grid.
- **A panel is identified by a fixed key** (`BOARD_PANELS` in
  `src/lib/board.js`), never by its heading text: the Servers heading holds a
  live tally ("Servers 5 of 12" under a filter), so a text key changed
  whenever the fleet did and the saved width and position went with it.

Every stored preference goes through `src/lib/storage.js`, the single place
the `unidash.` prefix is decided. A page served beside the dashboard can set
`window.__UNIDASH_NS__` before the bundle loads and keep its settings
somewhere else: `localStorage` is shared per origin, not per path.
