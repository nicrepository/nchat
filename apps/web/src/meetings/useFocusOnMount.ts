import { useEffect, useRef } from "react";

/**
 * Focus moves to the element once, when it appears — not on every render, so a
 * message arriving inside it does not pull focus back from a control.
 */
export function useFocusOnMount<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return ref;
}
