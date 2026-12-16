import { memo, ReactNode, useCallback, useState, useSyncExternalStore } from "react";
import { ArtworkSize, resolveArtworkFallbackUrl, resolveArtworkUrl, resolveCorsArtworkUrl } from "../api/bridge";

let activeArtworkProxyBase = "";
const proxyListeners = new Set<() => void>();

export function setArtworkProxyBase(proxyBase: string): void {
  const clean = proxyBase.trim();
  if (clean === activeArtworkProxyBase) return;
  activeArtworkProxyBase = clean;
  proxyListeners.forEach((fn) => fn());
}

function subscribeProxyBase(cb: () => void): () => void {
  proxyListeners.add(cb);
  return () => proxyListeners.delete(cb);
}

const getArtworkProxyBase = () => activeArtworkProxyBase;

interface ArtworkImgProps {
  rawUrl?: string | null;
  size?: ArtworkSize;
  alt?: string;
  fallback: ReactNode;
  eager?: boolean;
  proxyBase?: string;
}

export const ArtworkImg = memo(function ArtworkImg({
  rawUrl,
  size = "thumb",
  alt = "",
  fallback,
  eager = false,
  proxyBase,
}: ArtworkImgProps) {
  const globalProxyBase = useSyncExternalStore(subscribeProxyBase, getArtworkProxyBase, getArtworkProxyBase);
  const effectiveProxy = proxyBase ?? globalProxyBase;
  const primary = resolveArtworkUrl(rawUrl || "", effectiveProxy, size);
  const [prevKey, setPrevKey] = useState(`${primary}|${effectiveProxy}`);
  const [src, setSrc] = useState(primary);
  const [stage, setStage] = useState<0 | 1 | 2 | 3>(primary ? 0 : 3);
  const currentKey = `${primary}|${effectiveProxy}`;
  if (prevKey !== currentKey) {
    setPrevKey(currentKey);
    setSrc(primary);
    setStage(primary ? 0 : 3);
  }

  const handleError = useCallback(() => {
    if (stage < 2) {
      const retry = resolveArtworkFallbackUrl(src, rawUrl || "");
      if (retry && retry !== src) {
        setSrc(retry);
        setStage((stage + 1) as 1 | 2);
        return;
      }
      if (effectiveProxy && rawUrl && !src.startsWith(effectiveProxy) && !src.startsWith("data:")) {
        const proxied = resolveCorsArtworkUrl(rawUrl, effectiveProxy);
        if (proxied && proxied !== src) {
          setSrc(proxied);
          setStage(2);
          return;
        }
      }
    }
    setStage(3);
  }, [stage, src, rawUrl, effectiveProxy]);

  if (!src || stage === 3) return <span className="artwork-fallback" aria-hidden="true">{fallback}</span>;
  return <img src={src} alt={alt} loading={eager ? "eager" : "lazy"} decoding="async" referrerPolicy="no-referrer" onError={handleError} />;
});
