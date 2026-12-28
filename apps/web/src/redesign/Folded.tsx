import { useState, type ReactNode } from "react";

/**
 * A field most people leave as it is (issue #1386): its value in one line, and
 * "Alterar" to open it. Once open it stays open.
 */
export function Folded({
  text,
  action,
  needed = false,
  children,
}: {
  text: ReactNode;
  /** What "Alterar" changes, for whoever only hears the button. */
  action: string;
  /** The value cannot stay as it is, so the field is shown. */
  needed?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(needed);
  if (needed && !open) setOpen(true);
  if (open) return children;
  return (
    <p className="dialog-folded">
      <span>{text}</span>{" "}
      <button
        type="button"
        className="dialog-link"
        aria-label={action}
        onClick={() => setOpen(true)}
      >
        Alterar
      </button>
    </p>
  );
}
