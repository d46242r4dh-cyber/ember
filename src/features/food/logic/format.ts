/** Small text helpers for amounts. Pure, and free of the database so every logic module can use them. */
import { formatNumber } from '@/lib/units'

const COUNTED = new Set([
  'serving', 'slice', 'piece', 'cup', 'egg', 'bar', 'biscuit', 'cookie', 'can', 'bottle', 'glass', 'bowl', 'plate', 'scoop', 'packet', 'pack', 'portion',
  'fillet', 'strip', 'handful', 'stick', 'wedge', 'clove', 'link', 'patty', 'tortilla', 'wrap', 'sandwich', 'bun', 'roll', 'bagel', 'pancake', 'waffle',
  'cracker', 'nugget', 'wing', 'drumstick', 'thigh', 'breast', 'shot', 'pint', 'square', 'ball', 'container', 'tub', 'pot', 'jar', 'bag', 'sachet', 'item',
  'meatball', 'sausage', 'rasher', 'burger', 'taco', 'muffin', 'cake', 'pie', 'pizza', 'apple', 'banana', 'orange', 'carrot', 'date', 'olive', 'almond',
])

/** "180 g", "2 slices", "1.5 cups": an amount as it is written in a list. Only plain counted words take a plural. */
export function formatAmount(quantity: number, unit: string): string {
  const q = Number.isFinite(quantity) && quantity >= 0 ? quantity : 0
  const text = unit.trim()
  const plural = q !== 1 && COUNTED.has(text.toLowerCase()) ? `${text}s` : text
  return `${formatNumber(q, q < 10 ? 2 : 1)} ${plural}`.trim()
}
