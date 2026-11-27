/**
 * Whatever just opened, scrolled into full view.
 *
 * A menu, a filter tray, a partition list or a "+3 more" that unfolds near
 * the bottom of the screen used to open half below the fold, and the reader
 * had to notice that and scroll. Now anything that announces itself as
 * expanded - `aria-expanded` turning "true", which every expandable control
 * in the app already sets for screen readers - is followed by a scroll just
 * large enough to show all of it: the least movement, never more.
 *
 * One listener for the whole app rather than a call in each component, so a
 * control added later is covered by setting the attribute it needs anyway:
 * a click (which is also what Enter and Space on a button produce) on
 * something carrying aria-expanded is noted, and two frames later, if it
 * went from closed to open, what it opened is revealed. A window that opens
 * on hover rather than on a click asks for it itself (revealSoon).
 *
 * What is shown: the element the control names in `aria-controls`; failing
 * that, the control's parent, which for the inline expanders is the block
 * that grows.
 *
 * How: each scrolling box between it and the page first (a list inside a
 * panel, the rail), then the page itself, keeping clear of the sticky top
 * bar. A region taller than the room it has is aligned by its top: its
 * beginning is what the reader looks for. Nothing inside a fixed or sticky
 * container moves the page - scrolling the page cannot move a fixed menu, it
 * would only shift everything under it.
 *
 * Not a MutationObserver. The first version watched aria-expanded on the
 * whole document, and the sign-in page - which has no expanders at all, but
 * redraws its heartbeat line every frame - went from a 0.6s to an 8s Speed
 * Index: Edge's screenshots of the page stayed blank for fourteen seconds
 * under a subtree attribute observer, filter or no filter. A click listener
 * costs nothing until somebody clicks.
 */

// Space left between the region and the edge it is scrolled to, so it does
// not end flush against the window's border or tuck under the top bar's
// shadow.
const MARGIN = 12

// How long after a reveal a hover-opened window should ignore the pointer
// "leaving": the content moved, the pointer did not.
const SETTLE_MS = 600
let revealedAt = 0

/** True just after a reveal scrolled something - see SETTLE_MS. */
export function isRevealing(now = Date.now()) {
  return now - revealedAt < SETTLE_MS
}

const SCROLLS = /(auto|scroll|overlay)/

function isScrollBox(el, style) {
  return SCROLLS.test(style.overflowY) && el.scrollHeight > el.clientHeight + 1
}

/**
 * How far to scroll a box whose visible band is [top, bottom] so that the
 * region [rTop, rBottom] fits in it. Positive scrolls down. Pure - tested.
 */
export function scrollDelta(rTop, rBottom, top, bottom, margin = MARGIN) {
  const room = bottom - top - 2 * margin
  if (rBottom - rTop > room) return rTop - (top + margin)
  if (rBottom > bottom - margin) return rBottom - (bottom - margin)
  if (rTop < top + margin) return rTop - (top + margin)
  return 0
}

function topBarBottom(win) {
  const bar = win.document.querySelector('.topbar')
  if (!bar) return 0
  const style = win.getComputedStyle(bar)
  if (style.position !== 'sticky' && style.position !== 'fixed') return 0
  return Math.max(0, bar.getBoundingClientRect().bottom)
}

/**
 * How much of a scroll box's top is covered, where `region` is, by headings
 * that stick there: the sticky elements that come before the region's own
 * branch, at each level between it and the box - the Servers panel's group
 * title, over the cards of its group. Without this, a card scrolled up "into
 * view" stopped under its group's heading, its top still hidden (the owner:
 * "whole card is not visible in up direction" with grouping on).
 */
function stickyCover(region, box, win) {
  let cover = 0
  for (let branch = region; branch && branch.parentElement && branch !== box; branch = branch.parentElement) {
    for (let sib = branch.previousElementSibling; sib; sib = sib.previousElementSibling) {
      const style = win.getComputedStyle(sib)
      if (style.position !== 'sticky') continue
      const top = Number.parseFloat(style.top)
      cover = Math.max(cover, (Number.isFinite(top) ? top : 0) + sib.getBoundingClientRect().height)
    }
  }
  return cover
}

/** Scroll `region` into full view; returns whether anything moved. */
export function reveal(region, win = window) {
  if (!region?.isConnected) return false
  const smooth = !win.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  const behavior = smooth ? 'smooth' : 'auto'
  let moved = false
  let pinned = false

  // The scroll boxes in between, innermost first. Each is measured afresh:
  // an inner box's scroll changes nothing about the outer ones' geometry,
  // but the region's rectangle is what the next box sees.
  let offset = 0
  for (let el = region.parentElement; el && el !== win.document.body; el = el.parentElement) {
    const style = win.getComputedStyle(el)
    if (isScrollBox(el, style)) {
      const box = el.getBoundingClientRect()
      const r = region.getBoundingClientRect()
      const d = scrollDelta(r.top - offset, r.bottom - offset, box.top + stickyCover(region, el, win), box.bottom)
      if (d) {
        el.scrollBy({ top: d, behavior })
        // A smooth scroll has not happened yet when the next box measures,
        // so the region is treated as already where it will be.
        offset += d
        moved = true
      }
    }
    if (style.position === 'fixed' || style.position === 'sticky') {
      pinned = true
      break
    }
  }
  if (!pinned && win.getComputedStyle(region).position !== 'fixed') {
    const r = region.getBoundingClientRect()
    const d = scrollDelta(r.top - offset, r.bottom - offset, topBarBottom(win), win.innerHeight)
    if (d) {
      win.scrollBy({ top: d, behavior })
      moved = true
    }
  }
  if (moved) revealedAt = Date.now()
  return moved
}

/** The region a control that just expanded opened. */
export function regionOf(control, doc = document) {
  const id = control.getAttribute('aria-controls')
  const named = id && doc.getElementById(id)
  return named || control.parentElement
}

/** Reveal `region` once it has been drawn: one frame for React to commit
 *  it, one for layout to size it. A function is called then, for a ref
 *  that is only set once React has committed. */
export function revealSoon(region, win = window) {
  win.requestAnimationFrame(() =>
    win.requestAnimationFrame(() => reveal(typeof region === 'function' ? region() : region, win))
  )
}

/** Start listening. Returns the function that stops it. */
export function watchExpansions(win = window) {
  const doc = win.document
  const ac = new win.AbortController()
  doc.addEventListener(
    'click',
    (e) => {
      const control = e.target?.closest?.('[aria-expanded]')
      if (!control) return
      const was = control.getAttribute('aria-expanded') === 'true'
      win.requestAnimationFrame(() =>
        win.requestAnimationFrame(() => {
          if (was || !control.isConnected || control.getAttribute('aria-expanded') !== 'true') return
          reveal(regionOf(control, doc), win)
        })
      )
    },
    { capture: true, signal: ac.signal }
  )
  return () => ac.abort()
}

// --- Cards that grow on hover ----------------------------------------------

/** The Servers panel's cards, in the views that grow them on hover (fleet.css). */
const HOVER_GROWS = '.fleet-scroll[data-ud-view] .server-card'

// The cards' own transition is 0.3s; a little after it, the card is its full size.
const GROW_MS = 340

// Nothing is revealed until the page has been still this long, so a reveal
// never fights the wheel: a card rested on mid-scroll is revealed once the
// scroll stops.
const SCROLL_QUIET_MS = 400

// How far the pointer has to move over a card a reveal slid under it before
// that counts as choosing it. More than a hand's drift, less than a nudge.
const MOVE_PX = 10

/**
 * A server card grows when the pointer rests on it, in CSS alone, so a card
 * low in the panel or the window grew past the edge and its rings and
 * readings were cut off - and in the grid view, where a card keeps its size,
 * the last one is often cut off by the panel's own edge before it grows at
 * all. This waits for any growth to finish and reveals the card whole: the
 * panel's scroll box first, then the page, like anything opened by a click.
 * A card already in full view needs no scroll, so nothing moves.
 *
 * Keyboard focus grows a card too (:focus-within), and is followed the same
 * way. Returns the function that stops it.
 */
export function watchHoverGrowth(win = window, selector = HOVER_GROWS) {
  const doc = win.document
  const ac = new win.AbortController()
  const opts = { capture: true, passive: true, signal: ac.signal }
  let scrolledAt = 0
  let current = null
  let timer = null
  // A card a reveal slid under the pointer, and where the pointer was then:
  // it is the reader's only once the pointer has really moved (MOVE_PX).
  let parked = null
  const scrolled = () => {
    scrolledAt = Date.now()
  }
  doc.addEventListener('scroll', scrolled, opts)
  doc.addEventListener('wheel', scrolled, opts)

  // Reveal `card` once it has grown and the page has been still for a
  // moment, while `still(card)` holds. A check that lands mid-scroll waits
  // for the scroll to settle and looks again, rather than giving up: it used
  // to give up, and since resting on the same card is not a new hover, a card
  // reached with the wheel was then never revealed at all - the "works
  // sometimes" the owner saw.
  const follow = (card, still) => {
    win.clearTimeout(timer)
    timer = null
    current = card
    if (!card) return
    const check = () => {
      timer = null
      if (!card.isConnected || card !== current || !still(card)) return
      const wait = SCROLL_QUIET_MS - (Date.now() - scrolledAt)
      if (wait > 0) {
        timer = win.setTimeout(check, wait + 20)
        return
      }
      reveal(card, win)
    }
    timer = win.setTimeout(check, GROW_MS)
  }
  const hovered = (c) => c.matches(':hover')
  const mouse = (e) => !e.pointerType || e.pointerType === 'mouse'

  doc.addEventListener(
    'pointerover',
    (e) => {
      if (!mouse(e)) return
      const card = e.target?.closest?.(selector) || null
      // Moving among a card's own children is not a new hover.
      if (card === current) return
      // A card that arrived under a still pointer because a reveal just
      // scrolled the page was not chosen: revealing it would scroll again,
      // and the next card after it, one after another. It waits for the
      // pointer to move (below).
      if (card && isRevealing()) {
        win.clearTimeout(timer)
        timer = null
        current = card
        parked = { card, x: e.clientX, y: e.clientY }
        return
      }
      follow(card, hovered)
    },
    opts
  )
  // A real move on a card - not the synthetic hover a browser sends when the
  // page scrolls under the pointer, which has no movement - is the reader
  // choosing it. What makes a card that was skipped (it slid under the
  // pointer) or left cut off come right with a nudge of the mouse.
  //
  // Only when nothing is already on its way for that card. This restarted
  // the wait on every move, and a hand on a mouse is never still: it drifts
  // a pixel or two many times a second, so the wait never ended and the card
  // was never revealed - 0 of 16 hovers in a browser driven like a hand,
  // which is the "not working in both directions" the owner saw after the
  // last fix. Once the card is whole a reveal is a no-op, so asking again on
  // a later move costs a measurement and moves nothing.
  doc.addEventListener(
    'pointermove',
    (e) => {
      if (!mouse(e) || (!e.movementX && !e.movementY)) return
      const card = e.target?.closest?.(selector)
      if (!card || (card === current && timer != null)) return
      if (parked?.card === card) {
        // A hand's drift is not a choice: the card that slid under a still
        // pointer waits for a real move, or reveals would chain down the
        // list again, one card after another, on a jittering hand.
        if (Math.hypot(e.clientX - parked.x, e.clientY - parked.y) < MOVE_PX) return
        parked = null
      }
      follow(card, hovered)
    },
    opts
  )
  doc.addEventListener(
    'focusin',
    (e) => {
      const card = e.target?.closest?.(selector)
      if (card && card !== current) follow(card, (c) => c.matches(':focus-within'))
    },
    opts
  )
  return () => {
    ac.abort()
    win.clearTimeout(timer)
  }
}

/**
 * Reveal the first element matching `selector` as soon as it is drawn, for a
 * link into the middle of a page that is still arriving - a row on the
 * network overview opens its device's page at the Interfaces panel, and that
 * page is a chunk of its own whose panels land a moment after the route
 * changes. Looked for once a frame, and given up on after `timeoutMs`: a
 * device whose page never draws the panel is not waited for.
 */
export function revealWhenDrawn(selector, win = window, timeoutMs = 4000) {
  const until = Date.now() + timeoutMs
  const look = () => {
    const el = win.document.querySelector(selector)
    if (el) reveal(el, win)
    else if (Date.now() < until) win.requestAnimationFrame(look)
  }
  win.requestAnimationFrame(look)
}
