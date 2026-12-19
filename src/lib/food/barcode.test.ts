import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createReadConfirmer, createWasmDetector, SCAN_FORMATS } from './barcode'

describe('createReadConfirmer', () => {
  const A = '4006381333931'
  const B = '3017620422003'

  it('confirms a code only on the second identical read', () => {
    const confirmer = createReadConfirmer()
    expect(confirmer.push([A], 0)).toBeNull()
    expect(confirmer.push([A], 250)).toBe(A)
  })

  it('starts again when a different code comes in between', () => {
    const confirmer = createReadConfirmer()
    expect(confirmer.push([A], 0)).toBeNull()
    expect(confirmer.push([B], 250)).toBeNull()
    expect(confirmer.push([A], 500)).toBeNull()
    expect(confirmer.push([A], 750)).toBe(A)
  })

  it('ignores frames with nothing in them but not a long gap', () => {
    const confirmer = createReadConfirmer({ windowMs: 1500 })
    expect(confirmer.push([A], 0)).toBeNull()
    expect(confirmer.push([], 250)).toBeNull()
    expect(confirmer.push([A], 500)).toBe(A)
    confirmer.reset()
    expect(confirmer.push([A], 10_000)).toBeNull()
    expect(confirmer.push([A], 12_000)).toBeNull()
    expect(confirmer.push([A], 12_300)).toBe(A)
  })

  it('never reports a number with a wrong check digit or a wrong length', () => {
    const confirmer = createReadConfirmer()
    for (let t = 0; t < 3000; t += 250) {
      expect(confirmer.push(['4006381333932', '12345', 'hello', ''], t)).toBeNull()
    }
    // The first valid code in a frame is the one considered.
    expect(confirmer.push(['junk', A, B], 4000)).toBeNull()
    expect(confirmer.push([A], 4250)).toBe(A)
  })

  it('normalises what the detector returns and reports a held code once', () => {
    const confirmer = createReadConfirmer({ holdMs: 3000 })
    expect(confirmer.push([' 4006381333931 '], 0)).toBeNull()
    expect(confirmer.push(['4006381333931'], 250)).toBe(A)
    for (let t = 500; t <= 3000; t += 250) expect(confirmer.push([A], t)).toBeNull()
    // Taken away for longer than the hold, then shown again.
    expect(confirmer.push([A], 7000)).toBeNull()
    expect(confirmer.push([A], 7250)).toBe(A)
    // A different product is reported straight away on its second read.
    expect(confirmer.push([B], 7500)).toBeNull()
    expect(confirmer.push([B], 7750)).toBe(B)
  })
})

// ---------------------------------------------------------------- the WebAssembly path, for real

const L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011']
const PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL']

/** The 95 modules of an EAN-13 symbol, "1" for a bar (GS1 General Specifications, section 5.2). */
function ean13Modules(code: string): string {
  const digits = [...code].map(Number)
  const r = (d: number) => [...(L[d] ?? '')].map((b) => (b === '1' ? '0' : '1')).join('')
  const g = (d: number) => [...r(d)].reverse().join('')
  const parity = PARITY[digits[0] ?? 0] ?? ''
  let out = '101'
  for (let i = 1; i <= 6; i++) out += parity[i - 1] === 'L' ? L[digits[i] ?? 0] : g(digits[i] ?? 0)
  out += '01010'
  for (let i = 7; i <= 12; i++) out += r(digits[i] ?? 0)
  return `${out}101`
}

/** A greyscale picture of the barcode as a binary PGM file, which the decoder reads directly. */
function barcodePgm(code: string, scale = 3, height = 90, quiet = 12): Blob {
  const modules = '0'.repeat(quiet) + ean13Modules(code) + '0'.repeat(quiet)
  const width = modules.length * scale
  const rows = height + 2 * quiet
  const pixels = new Uint8Array(width * rows).fill(255)
  for (let y = quiet; y < quiet + height; y++) {
    for (let m = 0; m < modules.length; m++) {
      if (modules[m] === '1') pixels.fill(0, y * width + m * scale, y * width + (m + 1) * scale)
    }
  }
  return new Blob([`P5\n${width} ${rows}\n255\n`, pixels], { type: 'image/x-portable-graymap' })
}

describe('createWasmDetector', () => {
  // Node has no DOM geometry classes; the library only uses this one to report where the barcode was.
  beforeAll(() => {
    vi.stubGlobal('DOMRectReadOnly', class {
      constructor(readonly x = 0, readonly y = 0, readonly width = 0, readonly height = 0) {}
    })
  })
  afterAll(() => vi.unstubAllGlobals())

  it('looks only for retail formats', () => {
    expect([...SCAN_FORMATS]).toEqual(['ean_13', 'ean_8', 'upc_a', 'upc_e'])
  })

  it('decodes an EAN-13 picture with the bundled ZXing build', async () => {
    const wasmPath = createRequire(import.meta.url).resolve('zxing-wasm/reader/zxing_reader.wasm')
    const bytes = readFileSync(wasmPath)
    const detector = await createWasmDetector({ wasmBinary: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) })
    expect(detector.engine).toBe('wasm')
    expect(await detector.detect(barcodePgm('4006381333931'))).toEqual(['4006381333931'])
    expect(await detector.detect(barcodePgm('3017620422003'))).toEqual(['3017620422003'])
    // A blank picture holds no barcode.
    const blank = new Blob(['P5\n60 40\n255\n', new Uint8Array(2400).fill(255)])
    expect(await detector.detect(blank)).toEqual([])
  })
})
