import type { ReactElement, ReactNode, Ref, UIEventHandler } from "react";

interface ScrollableRegionBaseProps {
  readonly label: string;
  readonly role?: "region" | "log";
  readonly ariaLive?: "polite" | "assertive" | "off";
  readonly ariaBusy?: boolean;
  readonly lang?: string | undefined;
  readonly className?: string;
  readonly children?: ReactNode;
}

export interface ScrollableDivRegionProps extends ScrollableRegionBaseProps {
  readonly as?: "div";
  readonly ref?: Ref<HTMLDivElement>;
  readonly onScroll?: UIEventHandler<HTMLDivElement>;
}

export interface ScrollablePreRegionProps extends ScrollableRegionBaseProps {
  readonly as: "pre";
  readonly ref?: Ref<HTMLPreElement>;
  readonly onScroll?: UIEventHandler<HTMLPreElement>;
}

export type ScrollableRegionProps = ScrollableDivRegionProps | ScrollablePreRegionProps;

/**
 * Keyboard-focusable (`tabIndex={0}`) scrollable container with a required
 * accessible region name (WCAG 2.2 SC 2.1.1 Keyboard, Technique G202).
 * Supports both `div` and `pre` elements while forwarding `ref`, `lang`, and `onScroll`.
 */
export function ScrollableRegion(props: ScrollableRegionProps): ReactElement {
  const {
    label,
    role = "region",
    ariaLive,
    ariaBusy,
    lang,
    className,
    children,
  } = props;

  const mergedClass =
    className !== undefined && className.length > 0
      ? `scrollable-region ${className}`
      : "scrollable-region";

  const trimmedLang = lang?.trim();
  const normalizedLang =
    trimmedLang !== undefined && trimmedLang.length > 0 ? trimmedLang : undefined;

  if (props.as === "pre") {
    return (
      <pre
        ref={props.ref}
        className={mergedClass}
        tabIndex={0}
        role={role}
        aria-label={label}
        aria-live={ariaLive}
        aria-busy={ariaBusy ? true : undefined}
        lang={normalizedLang}
        onScroll={props.onScroll}
      >
        {children}
      </pre>
    );
  }

  return (
    <div
      ref={props.ref}
      className={mergedClass}
      tabIndex={0}
      role={role}
      aria-label={label}
      aria-live={ariaLive}
      aria-busy={ariaBusy ? true : undefined}
      lang={normalizedLang}
      onScroll={props.onScroll}
    >
      {children}
    </div>
  );
}
