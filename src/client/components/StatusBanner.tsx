import type { ReactElement } from "react";

export type StatusBannerTone = "polite" | "assertive";

export interface StatusBannerProps {
  readonly message: string | null;
  readonly tone?: StatusBannerTone;
  readonly className?: string;
  readonly visuallyHidden?: boolean;
}

/**
 * Dedicated, non-interactive live region for concise status and error
 * announcements (WCAG 2.2 SC 4.1.3, Techniques ARIA22 and ARIA19).
 * Keeps buttons, forms, and long previews outside live regions.
 */
export function StatusBanner({
  message,
  tone = "polite",
  className,
  visuallyHidden = false,
}: StatusBannerProps): ReactElement {
  const isAssertive = tone === "assertive";
  const defaultClass = isAssertive ? "starter-error-detail" : "starter-meta";
  const classes = [
    visuallyHidden ? "sr-only" : (className ?? defaultClass),
    visuallyHidden && className !== undefined ? className : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <p
      className={classes}
      role={isAssertive ? "alert" : "status"}
      aria-live={isAssertive ? "assertive" : "polite"}
      aria-atomic="true"
    >
      {message ?? ""}
    </p>
  );
}
