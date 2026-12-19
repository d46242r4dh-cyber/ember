/** How many toasts show at once; an older one makes room for a newer one. */
export const MAX_TOASTS = 3

/**
 * The toasts on screen once `item` is added: the newest MAX_TOASTS, and of
 * those with the same key as `item`, only `item` (see ToastOptions.key).
 */
export function withToast<T extends { key?: string | undefined }>(list: readonly T[], item: T): T[] {
  const others = item.key === undefined ? list : list.filter((t) => t.key !== item.key)
  return [...others.slice(-(MAX_TOASTS - 1)), item]
}
