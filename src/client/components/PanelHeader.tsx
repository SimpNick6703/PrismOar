import type { ReactElement, ReactNode } from "react";

export type PanelHeadingLevel = "h2" | "h3" | "h4";

export interface PanelHeaderProps {
  readonly title: ReactNode;
  readonly as?: PanelHeadingLevel;
  readonly className?: string;
  readonly children?: ReactNode;
}

/**
 * Shared `.panel-head` wrapper that renders a semantic heading (`<h2>` by
 * default) alongside an optional trailing metadata or actions slot
 * (WCAG 2.2 SC 1.3.1, SC 2.4.6).
 */
export function PanelHeader({
  title,
  as = "h2",
  className,
  children,
}: PanelHeaderProps): ReactElement {
  const Heading = as;
  const headerClass = className !== undefined ? `panel-head ${className}` : "panel-head";

  return (
    <div className={headerClass}>
      <Heading>{title}</Heading>
      {children}
    </div>
  );
}
