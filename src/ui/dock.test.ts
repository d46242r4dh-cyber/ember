import { describe, expect, it } from 'vitest'
import { dockClearance, type DockRect } from './dock'

const H = 844

/** A bar `height` tall whose bottom edge is `fromBottom` above the bottom of the screen. */
function bar(height: number, fromBottom = 0, width = 390): DockRect {
  const bottom = H - fromBottom
  return { top: bottom - height, bottom, width, height }
}

describe('toasts clear what is docked at the bottom', () => {
  it('needs no room when nothing is docked', () => {
    expect(dockClearance([], H)).toBe(0)
  })

  it('sits above a sheet’s footer, even when it is taller than the tab bar', () => {
    const tabbar = bar(60)
    const footer = bar(132)
    expect(dockClearance([tabbar, footer], H)).toBe(132)
  })

  it('sits above a footer lifted by the keyboard', () => {
    // The sheet keeps its footer above a 336 px keyboard (margin-bottom: --kb).
    expect(dockClearance([bar(60), bar(76, 336)], H)).toBe(336 + 76)
  })

  it('sits above the Log button, which stands higher than the tab bar', () => {
    expect(dockClearance([bar(60), bar(60, 76, 60)], H)).toBe(136)
  })

  it('ignores bars that are hidden, below the screen, or not near the bottom', () => {
    const hidden: DockRect = { top: 0, bottom: 0, width: 0, height: 0 }
    const below: DockRect = { top: H + 10, bottom: H + 90, width: 390, height: 80 }
    const scrolledUp: DockRect = { top: 200, bottom: 300, width: 390, height: 100 }
    expect(dockClearance([hidden, below, scrolledUp, bar(60)], H)).toBe(60)
  })

  it('rounds up, so a toast never overlaps by a fraction of a pixel', () => {
    expect(dockClearance([{ top: H - 76.4, bottom: H, width: 390, height: 76.4 }], H)).toBe(77)
  })
})
