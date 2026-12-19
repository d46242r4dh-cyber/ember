/**
 * Text normalisation shared by exercise search and photo matching: both sides
 * of every comparison go through `tokenize`, so "Pull-Ups", "pull up" and
 * "pullups" all become the same token.
 */

/** Spellings and plurals a simple "strip the s" rule gets wrong, and gym shorthand. */
const CANON = new Map(Object.entries({
  flyes: 'fly',
  flye: 'fly',
  flies: 'fly',
  flys: 'fly',
  calves: 'calf',
  abs: 'ab',
  abdominal: 'ab',
  abdominals: 'ab',
  ups: 'up',
  db: 'dumbbell',
  dbs: 'dumbbell',
  bb: 'barbell',
  kb: 'kettlebell',
  kbs: 'kettlebell',
  bw: 'bodyweight',
  biceps: 'bicep',
  triceps: 'tricep',
  delts: 'delt',
  deltoid: 'delt',
  deltoids: 'delt',
  pecs: 'pec',
  pectoral: 'pec',
  pectorals: 'pec',
  quads: 'quad',
  quadriceps: 'quad',
  gluteus: 'glute',
  gluteal: 'glute',
  latissimus: 'lat',
  trapezius: 'trap',
  abduction: 'abductor',
  adduction: 'adductor',
  dec: 'deck',
  pressdown: 'pushdown',
  woodchopper: 'woodchop',
  selectorised: 'selectorized',
  stairmill: 'stepmill',
  crosstrainer: 'elliptical',
  and: '',
}))

/** Two-word spellings of what is really one word. */
const JOIN = new Map(Object.entries({
  'pull up': 'pullup',
  'push up': 'pushup',
  'press up': 'pushup',
  'chin up': 'chinup',
  'sit up': 'situp',
  'step up': 'stepup',
  'get up': 'getup',
  'pull down': 'pulldown',
  'push down': 'pushdown',
  'press down': 'pushdown',
  'pull over': 'pullover',
  'cross over': 'crossover',
  'kick back': 'kickback',
  'dead lift': 'deadlift',
  'skull crusher': 'skullcrusher',
  'roll out': 'rollout',
  'dumb bell': 'dumbbell',
  'bar bell': 'barbell',
  'kettle bell': 'kettlebell',
  'e z': 'ez',
  't bar': 'tbar',
  'v bar': 'vbar',
  'body weight': 'bodyweight',
  'stair master': 'stairmaster',
  'step mill': 'stepmill',
  'stair mill': 'stepmill',
  'ski erg': 'skierg',
  'wood chop': 'woodchop',
  'cross trainer': 'elliptical',
  'tread mill': 'treadmill',
  'hyper extension': 'hyperextension',
}))

/** Singular form of a token: "curls" -> "curl", "crunches" -> "crunch", "press" stays. */
function singular(token: string): string {
  if (token.length <= 3) return token
  if (/(ch|sh|ss|x)es$/.test(token)) return token.slice(0, -2)
  if (token.endsWith('s') && !/(ss|us|is)$/.test(token)) return token.slice(0, -1)
  return token
}

function canon(token: string): string {
  const direct = CANON.get(token)
  if (direct !== undefined) return direct
  const single = singular(token)
  return CANON.get(single) ?? single
}

/** Lower-case, without diacritics or punctuation, single spaces. */
export function normalizeText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/** Comparable tokens of a name or query: normalised, singular, with split compounds joined. */
export function tokenize(text: string): string[] {
  const raw = normalizeText(text).split(' ').filter(Boolean).map(canon).filter(Boolean)
  const out: string[] = []
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i] ?? ''
    const b = raw[i + 1]
    const joined = b === undefined ? undefined : JOIN.get(`${a} ${b}`)
    if (joined !== undefined) {
      out.push(joined)
      i++
    } else {
      out.push(a)
    }
  }
  return out
}

/**
 * True when the two strings differ by at most one typo: one letter substituted,
 * inserted or deleted, or two neighbouring letters swapped (Damerau-Levenshtein
 * distance of 1 or less).
 */
export function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true
  const la = a.length
  const lb = b.length
  if (Math.abs(la - lb) > 1) return false
  let i = 0
  while (i < la && i < lb && a[i] === b[i]) i++
  if (la === lb) {
    // Substitution, or a swap of the two letters at i and i + 1.
    if (a.slice(i + 1) === b.slice(i + 1)) return true
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2)
  }
  // One side has an extra letter at i.
  return la > lb ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1)
}

/** Shortest token length at which a typo is forgiven; shorter words are too easy to confuse. */
export const FUZZY_MIN_LENGTH = 5
