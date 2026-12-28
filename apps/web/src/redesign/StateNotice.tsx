import type { ReactNode } from "react";

import "./states.css";

/** A place with nothing to show, and why: icon, title, what to do next (epic #1382). */
export function StateNotice({
  icon,
  title,
  children,
  action,
  alert = false,
  testId,
}: {
  icon: string;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  /** A failure is announced; an empty place is only read. */
  alert?: boolean;
  testId?: string;
}) {
  return (
    <div className="state-notice" role={alert ? "alert" : undefined} data-testid={testId}>
      <span className="state-notice__icon material-symbols-outlined" aria-hidden="true">
        {icon}
      </span>
      <strong className="state-notice__title">{title}</strong>
      {children && <p className="state-notice__text">{children}</p>}
      {action}
    </div>
  );
}

/** The shape of the messages on their way; `label` is what is announced. */
export function LoadingRows({ label, rows = 4 }: { label: string; rows?: number }) {
  return (
    <div className="loading-rows" role="status">
      <span className="loading-rows__label">{label}</span>
      {Array.from({ length: rows }, (_, row) => (
        <div key={row} className="loading-rows__row" aria-hidden="true">
          <i />
          <b />
          <b />
        </div>
      ))}
    </div>
  );
}
