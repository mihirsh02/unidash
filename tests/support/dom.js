// ---------------------------------------------------------------------------
// A browser for component tests: jsdom, and React rendering into it.
// ---------------------------------------------------------------------------
// Every test file runs in its own process under `node --test`, so the globals
// installed here last for one file and cannot leak into the next.
//
// Components are imported AFTER installDom(), with a dynamic import: React DOM
// decides whether it is in a browser when it is first evaluated, and a
// component module that reads `window` at load time needs one to be there
// already.
// ---------------------------------------------------------------------------

import './jsx.js'
import { JSDOM } from 'jsdom'

/** Put a jsdom window's globals where browser code looks for them. */
export function installDom(html = '<!doctype html><html><body></body></html>') {
  const dom = new JSDOM(html, {
    url: 'http://localhost/',
    // requestAnimationFrame, which the chart hover leans on.
    pretendToBeVisual: true,
  })
  const { window } = dom
  // Everything the window has that Node does not. Node's own versions of the
  // names both have (URL, fetch, ...) are mostly left as they are.
  for (const key of Object.getOwnPropertyNames(window)) {
    if (key in globalThis) continue
    Object.defineProperty(globalThis, key, {
      configurable: true,
      get: () => window[key],
    })
  }
  // Except these, which have to be jsdom's: its addEventListener refuses a
  // signal from Node's AbortController, and dispatches only its own events.
  const shared = ['AbortController', 'AbortSignal', 'Event', 'CustomEvent', 'EventTarget']
  for (const key of ['window', 'document', 'navigator', 'localStorage', 'sessionStorage', ...shared]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] })
  }
  // jsdom has no layout, so nothing ever resizes; an observer that never
  // fires is exactly what it would do.
  window.ResizeObserver = globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  // React's act() warns unless the environment says it is a test.
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  return dom
}

/** Render into a fresh container; returns it with rerender and unmount. */
export async function render(element, container = null) {
  const { act } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const host = container || document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  await act(async () => root.render(element))
  return {
    container: host,
    rerender: (next) => act(async () => root.render(next)),
    unmount: () => act(async () => root.unmount()),
  }
}

/** Run something that updates state, and let React finish with it. */
export async function inAct(fn) {
  const { act } = await import('react')
  await act(async () => {
    await fn()
  })
}

/** A click as a person makes it: bubbling, from the jsdom window. */
export async function click(el) {
  await inAct(() => {
    el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
  })
}

// A note for anyone adding cases: compare DOM nodes with assert.ok(a === b,
// message), not assert.equal. A failing assert.equal prints both sides, and
// printing a jsdom node walks the whole document - the run stalls for most of
// a minute and then dies of memory instead of saying what failed.
