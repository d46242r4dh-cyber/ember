/**
 * The rest timer's end signal: a short two-note tone through Web Audio and,
 * where the browser has it, a vibration. Browsers only let a page make sound
 * after the person has tapped something, so the logger calls unlockSound()
 * from the tap that ticks a set; the tone played later then goes through.
 */

type AudioContextCtor = typeof AudioContext

let context: AudioContext | null = null

function audioContext(): AudioContext | null {
  if (context) return context
  if (typeof window === 'undefined') return null
  const Ctor: AudioContextCtor | undefined = window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioContextCtor }).webkitAudioContext
  if (!Ctor) return null
  try {
    context = new Ctor()
  } catch {
    context = null
  }
  return context
}

/** Call from a tap or click handler: creates the audio context and wakes it. Safe to call on every tap. */
export function unlockSound(): void {
  const ctx = audioContext()
  if (ctx && ctx.state === 'suspended') void ctx.resume().catch(() => undefined)
}

/** Two short, soft beeps. Does nothing when sound is unavailable or was never unlocked. */
export function playRestTone(): void {
  const ctx = audioContext()
  if (!ctx || ctx.state !== 'running') return
  try {
    const start = ctx.currentTime + 0.02
    for (const [offset, frequency] of [[0, 880], [0.22, 1174.66]] as const) {
      const oscillator = ctx.createOscillator()
      const gain = ctx.createGain()
      oscillator.type = 'sine'
      oscillator.frequency.value = frequency
      // A quick fade in and out, so the beep does not click.
      gain.gain.setValueAtTime(0.0001, start + offset)
      gain.gain.exponentialRampToValueAtTime(0.22, start + offset + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.18)
      oscillator.connect(gain)
      gain.connect(ctx.destination)
      oscillator.start(start + offset)
      oscillator.stop(start + offset + 0.2)
    }
  } catch {
    // Sound is a nicety; the bar on screen still says the rest is over.
  }
}

/** A short double buzz, on phones that support it (iPhones do not). */
export function buzz(): void {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') navigator.vibrate([180, 90, 180])
  } catch {
    // Not allowed here; ignore.
  }
}
