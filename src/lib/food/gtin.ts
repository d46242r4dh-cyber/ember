/**
 * Retail barcode numbers (GTIN): the digits under an EAN-13, EAN-8, UPC-A or
 * UPC-E symbol. Pure helpers with no imports, shared by the Open Food Facts
 * client (off.ts re-exports them) and the camera scanner.
 */

/** Digits only, and only the lengths a retail barcode can have: 8 (EAN-8, UPC-E), 12 (UPC-A), 13 (EAN-13), 14 (GTIN-14). Otherwise null. */
export function normalizeBarcode(input: string): string | null {
  const digits = String(input).replace(/\D+/g, '')
  return digits.length === 8 || digits.length === 12 || digits.length === 13 || digits.length === 14 ? digits : null
}

/**
 * GS1 check digit for the digits before it: weights 3,1,3,1... from the right,
 * check = (10 - sum mod 10) mod 10. The same rule covers GTIN-8/12/13/14.
 */
export function gtinCheckDigit(body: string): number {
  let sum = 0
  for (let i = 0; i < body.length; i++) {
    const digit = body.charCodeAt(body.length - 1 - i) - 48
    sum += digit * (i % 2 === 0 ? 3 : 1)
  }
  return (10 - (sum % 10)) % 10
}

function checkDigitOk(code: string): boolean {
  return /^\d+$/.test(code) && gtinCheckDigit(code.slice(0, -1)) === Number(code.slice(-1))
}

/**
 * Expand an 8-digit UPC-E code (number system 0 or 1, six digits, check digit)
 * to its 12-digit UPC-A form, or null when it is not a valid UPC-E. The check
 * digit of a UPC-E code is the check digit of the UPC-A code it abbreviates.
 */
export function expandUpcE(code: string): string | null {
  if (!/^[01]\d{7}$/.test(code)) return null
  const system = code.charAt(0)
  const d = code.slice(1, 7)
  const check = code.charAt(7)
  const last = d.charAt(5)
  let body: string
  if (last === '0' || last === '1' || last === '2') body = `${d.slice(0, 2)}${last}0000${d.slice(2, 5)}`
  else if (last === '3') body = `${d.slice(0, 3)}00000${d.slice(3, 5)}`
  else if (last === '4') body = `${d.slice(0, 4)}00000${d.charAt(4)}`
  else body = `${d.slice(0, 5)}0000${last}`
  const upcA = `${system}${body}${check}`
  return checkDigitOk(upcA) ? upcA : null
}

/**
 * True when the text is a barcode number with a correct check digit. Eight
 * digits pass as either EAN-8 or UPC-E, since scanners report both that way.
 */
export function isValidGtin(input: string): boolean {
  const code = normalizeBarcode(input)
  if (code === null || /^0+$/.test(code)) return false
  if (checkDigitOk(code)) return true
  return code.length === 8 && expandUpcE(code) !== null
}

/**
 * The forms under which one product may be filed, the given one first. UPC-A
 * and EAN-13 are the same number with and without a leading zero; a UPC-E code
 * also stands for its expanded UPC-A.
 */
export function gtinCandidates(input: string): string[] {
  const code = normalizeBarcode(input)
  if (code === null) return []
  const out = [code]
  const add = (c: string | null) => {
    if (c !== null && !out.includes(c)) out.push(c)
  }
  if (code.length === 12) add(`0${code}`)
  if (code.length === 13 && code.startsWith('0')) add(code.slice(1))
  if (code.length === 14 && code.startsWith('0')) {
    add(code.slice(1))
    if (code.startsWith('00')) add(code.slice(2))
  }
  if (code.length === 8) {
    const upcA = expandUpcE(code)
    if (upcA !== null) {
      add(`0${upcA}`)
      add(upcA)
    }
  }
  return out
}

/** Do two barcode numbers name the same product (UPC-A against EAN-13, UPC-E against its expansion)? */
export function sameBarcode(a: string, b: string): boolean {
  const canonical = (input: string) => {
    const forms = gtinCandidates(input)
    const longest = forms.find((c) => c.length === 12) ?? forms[0]
    return longest === undefined ? null : longest.padStart(14, '0')
  }
  const x = canonical(a)
  return x !== null && x === canonical(b)
}
