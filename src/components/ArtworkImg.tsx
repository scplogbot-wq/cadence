import { memo, ReactNode, useCallback, useState } from "react";
import { ArtworkSize, resolveArtworkFallbackUrl, resolveArtworkUrl } from "../api/bridge";

interface ArtworkImgProps {
  rawUrl?: string | null;
  size?: ArtworkSize;
  alt?: string;
  fallback: ReactNode;
  eager?: boolean;
}

/**
 * Direct-CDN sized artwork loader with automatic low-res fallback retry and
 * refined warm gradient fallback surface so broken image icons never render.
 */
export const ArtworkImg = memo(function ArtworkImg({
  rawUrl,
  size = "thumb",
  alt = "",
  fallback,
  eager = false,
}: ArtworkImgProps) {
  const primary = resolveArtworkUrl(rawUrl || "", "", size);
  const [prevPrimary, setPrevPrimary] = useState(primary);
  const [src, setSrc] = useState(primary);
  const [stage, setStage] = useState<0 | 1 | 2>(primary ? 0 : 2);

  if (prevPrimary !== primary) {
    setPrevPrimary(primary);
    setSrc(primary);
    setStage(primary ? 0 : 2);
  }

  const handleError = useCallback(() => {
    if (stage === 0) {
      const retry = resolveArtworkFallbackUrl(src, rawUrl || "");
      if (retry && retry !== src) {
        setSrc(retry);
        setStage(1);
        return;
      }
    }
    setStage(2);
  }, [stage, src, rawUrl]);

  if (!src || stage === 2) {
    return (
      <span className="artwork-fallback" aria-hidden="true">
        {fallback}
      </span>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      loading={eager ? "eager" : "lazy"}
      decoding="async"
      referrerPolicy="no-referrer"
      onError={handleError}
    />
  );
});
