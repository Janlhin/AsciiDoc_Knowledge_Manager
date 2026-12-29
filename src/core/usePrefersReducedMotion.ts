import { useEffect, useState } from "react";
import { prefersReducedMotion } from "./motion";

const QUERY = "(prefers-reduced-motion: reduce)";

/**
 * Subscribe to the OS reduced-motion preference. The initial value comes from
 * the shared pure reader; the hook flips live when the OS setting changes
 * (mirrors the graph views' existing behaviour). Falls back to `false` where
 * `matchMedia` is unavailable.
 */
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => prefersReducedMotion());

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(QUERY);
    const onChange = () => setReduced(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  return reduced;
}
