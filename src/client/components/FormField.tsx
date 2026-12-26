import { useId, type ReactElement } from "react";

export interface FormFieldRenderProps {
  readonly id: string;
  readonly describedById: string | undefined;
}

export interface FormFieldProps {
  readonly id?: string;
  readonly label: string;
  readonly visuallyHidden?: boolean;
  readonly hint?: string;
  readonly className?: string;
  readonly children: (fieldProps: FormFieldRenderProps) => ReactElement;
}

/**
 * Reusable form field wrapper that binds a native `<label htmlFor>` to its
 * associated control via React `useId()`, satisfying WCAG 2.2 SC 1.3.1,
 * SC 3.3.2, and SC 4.1.2 (Technique H44).
 *
 * Example:
 * ```tsx
 * <FormField label="Provider API key">
 *   {({ id }) => <input id={id} type="password" className="text-input" />}
 * </FormField>
 * ```
 */
export function FormField({
  id: explicitId,
  label,
  visuallyHidden = false,
  hint,
  className,
  children,
}: FormFieldProps): ReactElement {
  const generatedId = useId();
  const id = explicitId ?? generatedId;
  const describedById = hint !== undefined ? `${id}-hint` : undefined;
  const wrapperClass = className !== undefined ? `form-field ${className}` : "form-field";

  return (
    <div className={wrapperClass}>
      <label htmlFor={id} className={visuallyHidden ? "sr-only" : "field-label"}>
        {label}
      </label>
      {children({ id, describedById })}
      {hint !== undefined && (
        <span id={describedById} className="starter-meta">
          {hint}
        </span>
      )}
    </div>
  );
}
