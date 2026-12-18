import { useEffect, useState, type CSSProperties } from 'react'
import { db } from '@/lib/db'

/** Object URL for a stored photo, revoked when the component unmounts or the id changes. */
export function usePhotoUrl(photoId: string | undefined): string | undefined {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    if (!photoId) {
      setUrl(undefined)
      return
    }
    let cancelled = false
    let created: string | undefined
    db.photos.get(photoId).then((record) => {
      if (cancelled || !record) return
      created = URL.createObjectURL(new Blob([record.data], { type: record.mime }))
      setUrl(created)
    }).catch(() => {})
    return () => {
      cancelled = true
      if (created) URL.revokeObjectURL(created)
      setUrl(undefined)
    }
  }, [photoId])
  return url
}

export interface PhotoProps {
  photoId?: string
  alt: string
  /** Square edge in px, or give width/height through style. */
  size?: number
  style?: CSSProperties
  className?: string
}

/** A stored photo. Shows a neutral box while loading or when there is none. */
export function Photo({ photoId, alt, size, style, className }: PhotoProps) {
  const url = usePhotoUrl(photoId)
  const box: CSSProperties = { ...(size ? { width: size, height: size } : {}), ...style }
  return (
    <span className={`photo-box${className ? ` ${className}` : ''}`} style={{ display: 'block', ...box }}>
      {url ? <img className="photo" src={url} alt={alt} loading="lazy" decoding="async" /> : <span className="photo" style={{ display: 'block' }} role="img" aria-label={alt} />}
    </span>
  )
}
