import type { ReactElement, ReactNode } from "react";

export type LiveAnnouncerTone = "polite" | "assertive";

export interface LiveAnnouncerProps {
  readonly message?: string | null;
  readonly tone?: LiveAnnouncerTone;
  readonly visuallyHidden?: boolean;
  readonly className?: string;
  readonly children?: ReactNode;
}

/**
 * Reusable live region primitive for polite status updates (`role="status"`,
 * `aria-live="polite"`) and assertive error alerts (`role="alert"`,
 * `aria-live="assertive"`), with an optional visually hidden (`sr-only`) mode
 * (WCAG 2.2 SC 4.1.3, Techniques ARIA22 and ARIA19).
 */
export function LiveAnnouncer({
  message,
  tone = "polite",
  visuallyHidden = false,
  className,
  children,
}: LiveAnnouncerProps): ReactElement {
  const isAssertive = tone === "assertive";
  const classes = [visuallyHidden ? "sr-only" : "", className ?? ""]
    .filter(Boolean)
    .join(" ");

  return (
    <span
      className={classes.length > 0 ? classes : undefined}
      role={isAssertive ? "alert" : "status"}
      aria-live={isAssertive ? "assertive" : "polite"}
      aria-atomic="true"
    >
      {children ?? message ?? ""}
    </span>
  );
}
