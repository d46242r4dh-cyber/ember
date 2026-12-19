import { db } from './db'
import { newId } from './id'
import type { PhotoRecord } from './types'

export interface PreparedImage {
  blob: Blob
  width: number
  height: number
}

async function decode(file: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; release: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
      return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() }
    } catch {
      // Fall through to <img>, which handles formats createImageBitmap may refuse.
    }
  }
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.decoding = 'async'
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve()
      img.onerror = () => reject(new Error('This file could not be read as an image.'))
      img.src = url
    })
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, release: () => URL.revokeObjectURL(url) }
  } catch (error) {
    URL.revokeObjectURL(url)
    throw error
  }
}

/**
 * Downscale a camera photo to a JPEG no larger than `maxEdge` on its long side.
 * Phone photos are 3-12 MB; the result is ~150-350 kB, which is plenty for
 * food recognition and keeps storage and upload small. EXIF rotation is applied.
 */
export async function prepareImage(file: Blob, maxEdge = 1280, quality = 0.82): Promise<PreparedImage> {
  const decoded = await decode(file)
  try {
    if (decoded.width === 0 || decoded.height === 0) throw new Error('This image is empty.')
    const scale = Math.min(1, maxEdge / Math.max(decoded.width, decoded.height))
    const width = Math.max(1, Math.round(decoded.width * scale))
    const height = Math.max(1, Math.round(decoded.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('This browser could not process the image.')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, width, height)
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(decoded.source, 0, 0, width, height)
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('This browser could not compress the image.'))), 'image/jpeg', quality)
    })
    return { blob, width, height }
  } finally {
    decoded.release()
  }
}

/** A photo as the photo store keeps it, with a new id, ready to write (for writes that go with others in one transaction). */
export async function photoRecord(image: PreparedImage): Promise<PhotoRecord> {
  return {
    id: newId(),
    data: await image.blob.arrayBuffer(),
    mime: image.blob.type || 'image/jpeg',
    width: image.width,
    height: image.height,
    createdAt: Date.now(),
  }
}

export async function savePhoto(image: PreparedImage): Promise<string> {
  const record = await photoRecord(image)
  await db.photos.put(record)
  return record.id
}

/** True while a photo is in the photo store. */
export async function photoStored(photoId: string | undefined): Promise<boolean> {
  if (!photoId) return false
  return (await db.photos.where('id').equals(photoId).count()) > 0
}

export async function deletePhoto(photoId: string | undefined): Promise<void> {
  if (photoId) await db.photos.delete(photoId)
}

/** Base64 (no data: prefix) of a blob, for JSON request bodies. */
export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}
