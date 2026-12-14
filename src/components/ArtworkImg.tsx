import { memo, ReactNode, useCallback, useState } from "react";
import { ArtworkSize, resolveArtworkFallbackUrl, resolveArtworkUrl } from "../api/bridge";

interface ArtworkImgProps { rawUrl?: string | null; size?: ArtworkSize; alt?: string; fallback: ReactNode; eager?: boolean; }

export const ArtworkImg = memo(function ArtworkImg({ rawUrl, size = "thumb", alt = "", fallback, eager = false }: ArtworkImgProps) {
  const primary = resolveArtworkUrl(rawUrl || "", "", size);
  const [prevPrimary, setPrevPrimary] = useState(primary);
  const [src, setSrc] = useState(primary);
  const [stage, setStage] = useState<0 | 1 | 2 | 3>(primary ? 0 : 3);
  if (prevPrimary !== primary) { setPrevPrimary(primary); setSrc(primary); setStage(primary ? 0 : 3); }

  const handleError = useCallback(() => {
    if (stage < 2) {
      const retry = resolveArtworkFallbackUrl(src, rawUrl || "");
      if (retry && retry !== src) { setSrc(retry); setStage((stage + 1) as 1 | 2); return; }
    }
    setStage(3);
  }, [stage, src, rawUrl]);

  if (!src || stage === 3) return <span className="artwork-fallback" aria-hidden="true">{fallback}</span>;
  return <img src={src} alt={alt} loading={eager ? "eager" : "lazy"} decoding="async" referrerPolicy="no-referrer" onError={handleError} />;
});
