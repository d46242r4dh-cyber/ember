/**
 * Reading retail barcodes from camera frames.
 *
 * createDetector() gives one `detect(source)` whatever the browser: the native
 * BarcodeDetector where it exists and reads all four retail formats (Chrome on
 * Android, some desktop builds), otherwise the "barcode-detector" ponyfill,
 * which runs ZXing compiled to WebAssembly (the path iPhone Safari takes).
 *
 * The ponyfill would by default download its .wasm from a public CDN. This app
 * is offline-first and ships everything itself, so the file is imported from
 * node_modules/zxing-wasm with Vite's `?url` (Vite copies it into the build and
 * returns its hashed URL) and handed to the library through
 * prepareZXingModule({ overrides: { locateFile } }). Both imports are dynamic,
 * so the roughly 1 MB of WebAssembly is fetched only when the scanner opens on
 * a browser that needs it.
 */
import { isValidGtin, normalizeBarcode } from './gtin'

/** The formats printed on food: nothing else is looked for, which keeps detection fast and avoids misreads. */
export const SCAN_FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e'] as const
export type ScanFormat = (typeof SCAN_FORMATS)[number]

/** What a frame can be handed over as. */
export type ScanSource = HTMLVideoElement | HTMLCanvasElement | HTMLImageElement | ImageBitmap | ImageData | Blob

export interface Detector {
  /** "native" for the browser's own BarcodeDetector, "wasm" for the bundled ZXing build. */
  readonly engine: 'native' | 'wasm'
  /** Raw text of every retail barcode found in the frame; an empty array when there is none. */
  detect(source: ScanSource): Promise<string[]>
}

interface RawDetector {
  detect(source: ScanSource): Promise<readonly { rawValue: string }[]>
}

interface NativeDetectorConstructor {
  new (options?: { formats?: string[] }): RawDetector
  getSupportedFormats(): Promise<readonly string[]>
}

function wrap(raw: RawDetector, engine: Detector['engine']): Detector {
  return {
    engine,
    async detect(source) {
      const found = await raw.detect(source)
      const values: string[] = []
      for (const barcode of found) {
        const value = typeof barcode.rawValue === 'string' ? barcode.rawValue.trim() : ''
        if (value !== '' && !values.includes(value)) values.push(value)
      }
      return values
    },
  }
}

async function nativeDetector(): Promise<Detector | null> {
  const Native = (globalThis as { BarcodeDetector?: NativeDetectorConstructor }).BarcodeDetector
  if (typeof Native !== 'function' || typeof Native.getSupportedFormats !== 'function') return null
  try {
    const supported = await Native.getSupportedFormats()
    if (!SCAN_FORMATS.every((format) => supported.includes(format))) return null
    return wrap(new Native({ formats: [...SCAN_FORMATS] }), 'native')
  } catch {
    // Present but unusable (some desktop builds expose the class without a backing service).
    return null
  }
}

let wasmDetector: Promise<Detector> | null = null

/**
 * The ZXing WebAssembly detector, loaded once. `wasmBinary` supplies the
 * module's bytes directly instead of fetching the bundled file (used by tests
 * under Node, where there is no page to fetch from).
 */
export function createWasmDetector(options: { wasmBinary?: ArrayBuffer } = {}): Promise<Detector> {
  if (wasmDetector) return wasmDetector
  const attempt = (async () => {
    const ponyfill = await import('barcode-detector/ponyfill')
    if (options.wasmBinary) {
      ponyfill.prepareZXingModule({ overrides: { wasmBinary: options.wasmBinary } })
    } else {
      const wasm = await import('zxing-wasm/reader/zxing_reader.wasm?url')
      const wasmUrl: string = wasm.default
      // Emscripten asks where each of its files lives; only the .wasm is ours to place.
      ponyfill.prepareZXingModule({ overrides: { locateFile: (path: string, prefix: string) => (path.endsWith('.wasm') ? wasmUrl : prefix + path) } })
    }
    return wrap(new ponyfill.BarcodeDetector({ formats: [...SCAN_FORMATS] }), 'wasm')
  })()
  wasmDetector = attempt
  attempt.catch(() => {
    // Let a later call try again, e.g. once the network is back.
    if (wasmDetector === attempt) wasmDetector = null
  })
  return attempt
}

/**
 * A barcode detector limited to EAN-13, EAN-8, UPC-A and UPC-E: the browser's
 * own when it supports all four, otherwise the bundled ZXing build. Rejects
 * only when neither can be had (the WebAssembly file failed to load).
 */
export async function createDetector(): Promise<Detector> {
  return (await nativeDetector()) ?? createWasmDetector()
}

export interface ReadConfirmer {
  /**
   * Feed the codes found in one frame with the time of the frame. Returns a
   * barcode number once it is confirmed, otherwise null.
   */
  push(codes: readonly string[], now: number): string | null
  /** Forget everything seen so far. */
  reset(): void
}

/**
 * Guards against misreads: a number is confirmed only when the same valid GTIN
 * (right length, correct check digit) is read in two successive successful
 * reads no more than `windowMs` apart. A linear barcode read from a blurred
 * frame can decode to a wrong number whose check digit happens to fit about one
 * time in ten; two identical reads make that negligible. A confirmed code is
 * not reported again for `holdMs`, so holding the pack in view does not fire
 * repeatedly. Time is passed in, which keeps this pure.
 */
export function createReadConfirmer(options: { windowMs?: number; holdMs?: number } = {}): ReadConfirmer {
  const windowMs = options.windowMs ?? 1500
  const holdMs = options.holdMs ?? 3000
  let last: { code: string; at: number } | null = null
  let reported: { code: string; at: number } | null = null
  return {
    push(codes, now) {
      let code: string | null = null
      for (const raw of codes) {
        const normalized = normalizeBarcode(raw)
        if (normalized !== null && isValidGtin(normalized)) {
          code = normalized
          break
        }
      }
      if (code === null) return null
      const repeat = last !== null && last.code === code && now - last.at <= windowMs && now >= last.at
      last = { code, at: now }
      if (!repeat) return null
      if (reported !== null && reported.code === code && now - reported.at < holdMs) {
        reported = { code, at: now }
        return null
      }
      reported = { code, at: now }
      return code
    },
    reset() {
      last = null
      reported = null
    },
  }
}
