// The site's hover hints, drawn as the theme's cloud rather than the
// browser's grey box, which a page cannot style, and following the pointer. Every `title` in the app
// keeps working as written: under the pointer the attribute is lifted off
// (so the browser does not draw its own as well) and shown in the cloud, and
// it is put back when the pointer leaves. A keyboard or screen reader never
// sees the swap - it only happens under a pointer.

const DELAY_MS = 350
const GAP = 8
// Where the cloud sits from the pointer: below and to the right, clear of
// the arrow's own shape.
const OFFSET_X = 12
const OFFSET_Y = 20

export function watchTitles(doc = document) {
  let tip = null
  let owner = null
  let timer = null
  let x = 0
  let y = 0
  // React may write a new title while the pointer is still on the element
  // (a toggle's hint after its click): lifted as well, or the browser's box
  // would show it after all.
  const watcher = new MutationObserver(() => {
    if (!owner?.getAttribute('title')) return
    owner.dataset.udTitle = owner.getAttribute('title')
    owner.removeAttribute('title')
    if (tip && !tip.hidden) tip.textContent = owner.dataset.udTitle
  })

  const cloud = () => {
    if (!tip) {
      tip = doc.createElement('div')
      tip.className = 'info-cloud ud-tip'
      tip.setAttribute('role', 'tooltip')
      tip.hidden = true
    }
    if (!tip.isConnected) doc.body.appendChild(tip)
    return tip
  }

  // At the pointer, kept on screen: flipped to its left near the right edge,
  // and above it near the bottom.
  const place = () => {
    const t = cloud()
    t.hidden = false
    const w = t.offsetWidth
    const h = t.offsetHeight
    const vw = doc.documentElement.clientWidth
    const left = x + OFFSET_X + w + GAP <= vw ? x + OFFSET_X : Math.max(GAP, x - OFFSET_X - w)
    const top = y + OFFSET_Y + h + GAP <= window.innerHeight ? y + OFFSET_Y : Math.max(GAP, y - GAP - h)
    t.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`
  }

  const release = () => {
    clearTimeout(timer)
    watcher.disconnect()
    if (owner && !owner.hasAttribute('title')) owner.setAttribute('title', owner.dataset.udTitle)
    if (owner) delete owner.dataset.udTitle
    owner = null
    if (tip) tip.hidden = true
  }

  doc.addEventListener('pointermove', (e) => {
    x = e.clientX
    y = e.clientY
    if (owner && tip && !tip.hidden) place()
  })
  doc.addEventListener('pointerover', (e) => {
    x = e.clientX ?? x
    y = e.clientY ?? y
    const el = e.target.closest?.('[title]')
    if (!el || el === owner || !el.getAttribute('title')) return
    release()
    owner = el
    el.dataset.udTitle = el.getAttribute('title')
    el.removeAttribute('title')
    watcher.observe(el, { attributes: true, attributeFilter: ['title'] })
    timer = setTimeout(() => {
      if (owner !== el) return
      cloud().textContent = el.dataset.udTitle
      place()
    }, DELAY_MS)
  })
  doc.addEventListener('pointerout', (e) => {
    if (owner && !owner.contains(e.relatedTarget)) release()
  })
  // A press, a scroll or a key moves things out from under the cloud. The
  // title stays lifted until the pointer leaves, or the browser's own box
  // would turn up after all.
  const hide = () => {
    clearTimeout(timer)
    if (tip) tip.hidden = true
  }
  for (const type of ['pointerdown', 'keydown']) doc.addEventListener(type, hide)
  window.addEventListener('scroll', hide, true)
  return release
}
