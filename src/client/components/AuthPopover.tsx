import { useEffect, useRef, type ReactElement } from "react";

export interface AuthProviderInfo {
  readonly id: string;
  readonly displayName: string;
  readonly iconKey: string;
}

export interface AuthPopoverUser {
  readonly user: {
    readonly id: string;
    readonly displayName: string;
    readonly avatarUrl: string | null;
  };
  readonly actualRole: "admin" | "user";
  readonly effectiveRole: "admin" | "user";
  readonly previewRole: "user" | null;
}

export interface AuthPopoverProps {
  readonly open: boolean;
  readonly onOpenChange: (nextOpen: boolean) => void;
  readonly me: AuthPopoverUser | null;
  readonly providers: readonly AuthProviderInfo[];
  readonly onToggleViewAs: (nextAction: "enter" | "exit") => void;
  readonly onLogout: () => void;
}

export const AUTH_POPOVER_PANEL_ID = "auth-popover-panel";

/**
 * Handles Escape key dismissal for the auth disclosure popover and returns
 * keyboard focus to the trigger button.
 */
export function handleAuthPopoverKeyDown(
  key: string,
  onClose: () => void,
  focusTrigger: () => void,
): boolean {
  if (key !== "Escape") {
    return false;
  }
  onClose();
  focusTrigger();
  return true;
}

/**
 * Determines whether a pointerdown target falls outside the auth popover container.
 */
export function shouldCloseAuthPopoverOnOutsidePointer(
  containerContainsTarget: boolean,
): boolean {
  return !containerContainsTarget;
}

/**
 * Accessible disclosure popover for OAuth sign-in options and signed-in
 * account actions (View as User, Sign out).
 */
export function AuthPopover({
  open,
  onOpenChange,
  me,
  providers,
  onToggleViewAs,
  onLogout,
}: AuthPopoverProps): ReactElement {
  const controlRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      handleAuthPopoverKeyDown(
        event.key,
        () => onOpenChange(false),
        () => triggerRef.current?.focus(),
      );
    };
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      const inside =
        controlRef.current !== null &&
        target instanceof Node &&
        controlRef.current.contains(target);
      if (shouldCloseAuthPopoverOnOutsidePointer(inside)) {
        onOpenChange(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open, onOpenChange]);

  const isSignedOut = me === null;

  return (
    <div className="auth-control" ref={controlRef}>
      <button
        ref={triggerRef}
        type="button"
        className={isSignedOut ? "btn btn-sm btn-primary" : "btn btn-sm"}
        aria-expanded={open}
        aria-controls={AUTH_POPOVER_PANEL_ID}
        onClick={() => onOpenChange(!open)}
      >
        {isSignedOut ? "Sign in" : `${me.user.displayName} (${me.effectiveRole})`}
      </button>
      {open && (
        <div
          id={AUTH_POPOVER_PANEL_ID}
          className="auth-popover"
          role="region"
          aria-label={isSignedOut ? "Sign in options" : "Account actions"}
        >
          {isSignedOut ? (
            providers.length === 0 ? (
              <span className="starter-meta">No OAuth providers configured.</span>
            ) : (
              providers.map((prov) => (
                <a
                  key={prov.id}
                  className="btn btn-sm"
                  href={`/auth/${prov.id}/login`}
                >
                  Continue with {prov.displayName}
                </a>
              ))
            )
          ) : (
            <>
              {me.actualRole === "admin" && me.previewRole === null && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    onOpenChange(false);
                    onToggleViewAs("enter");
                  }}
                >
                  View as User
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onLogout()}
              >
                Sign out
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
