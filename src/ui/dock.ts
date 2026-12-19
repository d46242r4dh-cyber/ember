/**
 * Bars docked at the bottom of the screen that hold buttons: a sheet's footer
 * with its Save, the tab bar, the Log button, Train's "Start workout", the rest
 * timer, setup's Continue. Each carries a data-dock attribute, and toasts sit above
 * the highest one on show, so a toast never covers the button the person is
 * about to tap.
 */
export const DOCK_SELECTOR = '[data-dock]'

export interface DockRect {
  top: number
  bottom: number
  width: number
  height: number
}

/**
 * How far above the bottom of the layout viewport (`viewportHeight` high) toasts
 * must start to clear every docked bar on show, in pixels; 0 when there is none.
 * A bar that is hidden, below the screen, or not near the bottom at all (a footer
 * that scrolled up with short content) does not count.
 */
export function dockClearance(docks: Iterable<DockRect>, viewportHeight: number): number {
  let clear = 0
  for (const dock of docks) {
    if (!(dock.width > 0 && dock.height > 0)) continue
    if (dock.top >= viewportHeight || dock.bottom <= viewportHeight / 2) continue
    clear = Math.max(clear, viewportHeight - dock.top)
  }
  return Math.ceil(clear)
}
