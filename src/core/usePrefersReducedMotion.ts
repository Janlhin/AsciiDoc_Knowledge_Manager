import { useEffect } from "react";
import { reducedMotion, watchReducedMotion } from "./motion";
import { useStore } from "./store";

/**
 * Subscribe to the shared reduced-motion store in `core/motion.ts`, which owns
 * the single platform query and its OS change listener. Falls back to `false`
 * where the platform query is unavailable.
 */
export function usePrefersReducedMotion(): boolean {
  const reduced = useStore(reducedMotion);

  useEffect(() => watchReducedMotion(), []);

  return reduced;
}
