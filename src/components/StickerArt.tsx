import { useEffect, useRef, useState } from "react";
import { parseTgs, stickerMimeType } from "../lib/stickerPacks";
import { readStickerBytes, stickerDisplayUrl } from "../lib/stickerPackStore";

/**
 * One pack sticker's artwork, wherever it renders (picker grid,
 * pack view, staged chip, the optimistic thread row).
 *
 * WebP (static or animated) and PNG/APNG render through a plain
 * `<img>` — animated WebP/APNG animate natively in the webview
 * (WebKitGTK included; a device check, like GIFs). A `.tgs`
 * (gzipped Lottie) renders through lottie-web's SVG renderer,
 * loaded on demand so the player bundle only loads when a TGS
 * sticker first appears. A missing file (a synced pack whose bytes
 * have not arrived yet) renders the sticker's emoji as the honest
 * placeholder.
 */
export function StickerArt({
  packId,
  file,
  emoji,
  className,
}: {
  packId: string;
  file: string;
  emoji: string;
  className?: string;
}) {
  const isTgs = file.toLowerCase().endsWith(".tgs");
  const [src, setSrc] = useState<string | null>(null);
  const [tgsFailed, setTgsFailed] = useState(false);
  const tgsHostRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (isTgs) return;
    let cancelled = false;
    void stickerDisplayUrl(packId, file, stickerMimeType(file)).then((url) => {
      if (!cancelled) setSrc(url);
    });
    return () => {
      cancelled = true;
    };
  }, [packId, file, isTgs]);

  useEffect(() => {
    if (!isTgs) return;
    let cancelled = false;
    let destroy: (() => void) | null = null;
    void (async () => {
      const bytes = await readStickerBytes(packId, file);
      const parsed = bytes === null ? null : await parseTgs(bytes);
      if (cancelled || parsed === null || tgsHostRef.current === null) {
        if (!cancelled) setTgsFailed(true);
        return;
      }
      try {
        const lottie = (await import("lottie-web")).default;
        if (cancelled || tgsHostRef.current === null) return;
        const animation = lottie.loadAnimation({
          container: tgsHostRef.current,
          renderer: "svg",
          loop: true,
          autoplay: true,
          animationData: parsed.animation,
        });
        destroy = () => animation.destroy();
      } catch {
        if (!cancelled) setTgsFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      destroy?.();
    };
  }, [packId, file, isTgs]);

  if (isTgs) {
    if (tgsFailed) {
      return (
        <span className={className} role="img" aria-label={emoji}>
          {emoji}
        </span>
      );
    }
    return (
      <span
        ref={tgsHostRef}
        className={className}
        role="img"
        aria-label={emoji}
      />
    );
  }
  if (src === null) {
    return (
      <span className={className} role="img" aria-label={emoji}>
        {emoji}
      </span>
    );
  }
  return <img className={className} src={src} alt={emoji} loading="lazy" draggable={false} />;
}

/**
 * A `.tgs` synced attachment's artwork in the thread: the cached
 * file's bytes (read by the caller) through lottie-web. Split from
 * `StickerArt` because a thread attachment is not a pack file.
 */
export function TgsArt({
  bytes,
  label,
  className,
}: {
  bytes: Uint8Array;
  label: string;
  className?: string;
}) {
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let destroy: (() => void) | null = null;
    void (async () => {
      const parsed = await parseTgs(bytes);
      if (cancelled || parsed === null || hostRef.current === null) {
        if (!cancelled) setFailed(true);
        return;
      }
      try {
        const lottie = (await import("lottie-web")).default;
        if (cancelled || hostRef.current === null) return;
        const animation = lottie.loadAnimation({
          container: hostRef.current,
          renderer: "svg",
          loop: true,
          autoplay: true,
          animationData: parsed.animation,
        });
        destroy = () => animation.destroy();
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      destroy?.();
    };
  }, [bytes]);

  if (failed) {
    return (
      <span className={className} role="img" aria-label={label}>
        {label}
      </span>
    );
  }
  return <span ref={hostRef} className={className} role="img" aria-label={label} />;
}
