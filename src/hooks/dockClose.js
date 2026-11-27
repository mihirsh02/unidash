import { createContext } from 'react'

/**
 * `close(refocus)` of the ActionDock a control sits in (components/ActionDock.jsx),
 * for an action that has to close the panel itself - one that opens a dialog
 * over it, say. Outside a dock it does nothing.
 */
export const DockClose = createContext(() => {})
