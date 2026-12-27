import { useId, type ReactElement } from "react";

export interface FormFieldRenderProps {
  readonly id: string;
  readonly describedById: string | undefined;
  readonly errorId: string | undefined;
  readonly invalid: boolean;
}

export interface FormFieldProps {
  readonly id?: string;
  readonly label: string;
  readonly visuallyHidden?: boolean;
  readonly hint?: string;
  readonly error?: string | null;
  readonly className?: string;
  readonly children: (fieldProps: FormFieldRenderProps) => ReactElement;
}

/**
 * Reusable form field wrapper that binds a native `<label htmlFor>` to its
 * associated control via React `useId()`, plus optional hint and validation
 * error associations (`aria-describedby` and `invalid`), satisfying WCAG 2.2
 * SC 1.3.1, SC 3.3.1, SC 3.3.2, and SC 4.1.2 (Techniques H44, ARIA1, ARIA21).
 *
 * Example:
 * ```tsx
 * <FormField label="Provider API key" hint="Stored in session only." error={err}>
 *   {({ id, describedById, invalid }) => (
 *     <input
 *       id={id}
 *       type="password"
 *       className="text-input"
 *       aria-describedby={describedById}
 *       aria-invalid={invalid || undefined}
 *     />
 *   )}
 * </FormField>
 * ```
 */
export function FormField({
  id: explicitId,
  label,
  visuallyHidden = false,
  hint,
  error,
  className,
  children,
}: FormFieldProps): ReactElement {
  const generatedId = useId();
  const id = explicitId ?? generatedId;
  const hasHint = hint !== undefined && hint.length > 0;
  const hasError = error !== undefined && error !== null && error.trim().length > 0;
  const hintId = hasHint ? `${id}-hint` : undefined;
  const errorId = hasError ? `${id}-error` : undefined;
  const describedByIds = [hintId, errorId].filter((value): value is string => value !== undefined);
  const describedById = describedByIds.length > 0 ? describedByIds.join(" ") : undefined;
  const wrapperClass = className !== undefined ? `form-field ${className}` : "form-field";

  return (
    <div className={wrapperClass}>
      <label htmlFor={id} className={visuallyHidden ? "sr-only" : "field-label"}>
        {label}
      </label>
      {children({ id, describedById, errorId, invalid: hasError })}
      {hasHint && (
        <span id={hintId} className="starter-meta">
          {hint}
        </span>
      )}
      {hasError && (
        <p id={errorId} className="starter-error-detail" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
