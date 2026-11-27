/**
 * What the keyboard can land on, as a selector: the controls a dialog's Tab
 * goes round (hooks/useDialog.js), a chart's Separate window's
 * (TimeSeriesChart.jsx), and the first one an action ball's panel focuses as
 * it opens (ActionDock.jsx). One list, so a control that one of them could
 * reach is not skipped by another. A disabled control cannot take focus, and
 * tabindex="-1" is focusable by script only, so both are left out.
 */
export const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]),' +
  ' textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
