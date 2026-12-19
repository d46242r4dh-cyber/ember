/**
 * Moving the person straight to a field: scroll an exercise card into view
 * and focus its first weight field, with the keypad up where the browser
 * allows it.
 *
 * iOS only opens the keyboard for a focus() that happens inside a tap. Adding
 * an exercise involves a database write and a new screen between the tap and
 * the field existing, so the tap first focuses a tiny off-screen input (which
 * opens the keypad), and focus is moved to the real field once it is on
 * screen; moving focus between inputs keeps the keypad up. This is a best
 * effort: when it does not work the field is still focused and one tap away.
 */

let holder: HTMLInputElement | null = null
let holderTimer: number | undefined
let onFocusIn: ((event: FocusEvent) => void) | null = null

/** How long the off-screen input may hold the keypad before giving up. */
const HOLD_MS = 4000

/** Call synchronously from the tap that will lead to a field being focused. */
export function holdKeyboard(): void {
  if (typeof document === 'undefined') return
  releaseKeyboard()
  const input = document.createElement('input')
  input.type = 'text'
  input.inputMode = 'decimal'
  input.tabIndex = -1
  input.setAttribute('aria-hidden', 'true')
  // 16 px keeps iOS from zooming the page; off-screen but not display:none, which could not take focus.
  input.style.cssText = 'position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0;font-size:16px;border:0;padding:0;pointer-events:none;'
  document.body.appendChild(input)
  holder = input
  input.focus({ preventScroll: true })
  // A closing sheet hands focus back to the button that opened it; take it back while we wait for the field.
  onFocusIn = (event) => {
    const target = event.target
    if (!holder || target === holder) return
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return
    holder.focus({ preventScroll: true })
  }
  document.addEventListener('focusin', onFocusIn)
  holderTimer = window.setTimeout(releaseKeyboard, HOLD_MS)
}

/** Stop holding the keypad (the field took over, or the action failed). */
export function releaseKeyboard(): void {
  window.clearTimeout(holderTimer)
  holderTimer = undefined
  if (onFocusIn) document.removeEventListener('focusin', onFocusIn)
  onFocusIn = null
  if (holder) {
    const wasFocused = document.activeElement === holder
    holder.remove()
    holder = null
    if (wasFocused && document.activeElement instanceof HTMLElement) document.activeElement.blur()
  }
}

/**
 * Scroll the card of one exercise entry into view and focus its first number
 * field. Returns false when the card is not on screen yet.
 */
export function focusEntryField(entryId: string): boolean {
  const card = Array.from(document.querySelectorAll<HTMLElement>('[data-entry]')).find((el) => el.dataset.entry === entryId)
  if (!card) return false
  card.scrollIntoView({ block: 'start' })
  const field = card.querySelector<HTMLInputElement>('.train-set input')
  if (field) {
    // Stop listening first, so the hand-over itself is not bounced back.
    if (onFocusIn) document.removeEventListener('focusin', onFocusIn)
    onFocusIn = null
    field.focus({ preventScroll: true })
    field.select()
  }
  releaseKeyboard()
  return true
}
