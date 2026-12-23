import { useEffect, useState } from "react";

import type { WhatsNewMedia } from "./editions";

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia(REDUCED_MOTION).matches;
}

/** Follows the system setting live, so turning it on stops a playing loop. */
function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(prefersReducedMotion);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(REDUCED_MOTION);
    const update = () => setReduced(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return reduced;
}

/**
 * One item's picture (issue #1362): an image or GIF as is, or a short muted
 * loop. With reduced motion requested, a loop is replaced by its still poster —
 * nothing on this stage moves unless the person allows it.
 */
export function WhatsNewMediaStage({ media }: { media: WhatsNewMedia }) {
  const reduced = useReducedMotion();
  if (media.kind === "image") {
    return <img className="whats-new__media" src={media.src} alt={media.alt} decoding="async" />;
  }
  if (reduced) {
    return <img className="whats-new__media" src={media.poster} alt={media.alt} decoding="async" />;
  }
  return (
    <video
      className="whats-new__media"
      poster={media.poster}
      aria-label={media.alt}
      autoPlay
      muted
      loop
      playsInline
      preload="auto"
      disablePictureInPicture
    >
      {media.sources.map((source) => (
        <source key={source.src} src={source.src} type={source.type} />
      ))}
    </video>
  );
}
