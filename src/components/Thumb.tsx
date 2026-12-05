import { useEffect, useRef, useState } from "react";
import { fileSrc, thumbnail } from "../api";

/** Previews already looked up this session (path, or null for "none"). */
const cache = new Map<string, string | null>();

/**
 * Preview frame of a game or clip. Made by the app on first use, so it's only
 * requested once the row scrolls into view.
 */
export default function Thumb({ id, clip, width = 96 }: { id: string; clip?: string; width?: number }) {
  const key = `${id}/${clip ?? ""}`;
  const [path, setPath] = useState<string | null | undefined>(cache.get(key));
  const el = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    setPath(cache.get(key));
    if (cache.has(key) || !el.current) return;
    let cancelled = false;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      observer.disconnect();
      thumbnail(id, clip)
        .catch(() => null)
        .then((p) => {
          cache.set(key, p);
          if (!cancelled) setPath(p);
        });
    });
    observer.observe(el.current);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [id, clip, key]);

  return (
    <span ref={el} className="thumb" style={{ width, height: Math.round((width * 9) / 16) }}>
      {path && <img src={fileSrc(path)} alt="" loading="lazy" draggable={false} />}
    </span>
  );
}
