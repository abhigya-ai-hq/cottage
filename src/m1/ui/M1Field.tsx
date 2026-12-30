import * as React from "react";

import { cn } from "@/utils/utils";

export interface M1FieldProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "size"> {
  label: React.ReactNode;
  /** Quiet helper text shown below the field when there is no error. */
  hint?: React.ReactNode;
  /** Error text shown above the field; also sets `aria-invalid`. */
  error?: React.ReactNode;
  /** `md` is the 40px field (44px on a phone); `sm` is the compact 32px field. */
  size?: "sm" | "md";
  /**
   * `boxed` is the default outline field. `rule` is the printed paper form:
   * a single bottom rule, no box, uppercase micro label, and the rule itself
   * as the focus indicator. Used by the auth gate.
   */
  variant?: "boxed" | "rule";
  containerClassName?: string;
  /**
   * Rendered inside the field, left-aligned, as a sibling of the input — for
   * example a search glyph. The input reserves the leading space.
   */
  leading?: React.ReactNode;
  /**
   * Rendered inside the field, right-aligned, as a sibling of the input — for
   * example a password reveal. The input reserves the trailing space.
   */
  trailing?: React.ReactNode;
  /** Rendered on the label row, right-aligned — for example a character count. */
  labelTrailing?: React.ReactNode;
}

export interface M1TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  label: React.ReactNode;
  /** Quiet helper text shown below the field when there is no error. */
  hint?: React.ReactNode;
  /** Error text shown above the field; also sets `aria-invalid`. */
  error?: React.ReactNode;
  containerClassName?: string;
  /** Rendered on the label row, right-aligned — for example a character count. */
  labelTrailing?: React.ReactNode;
}

interface FieldChromeProps {
  fieldId: string;
  label: React.ReactNode;
  labelTrailing?: React.ReactNode;
  hint?: React.ReactNode;
  hintId?: string;
  error?: React.ReactNode;
  errorId?: string;
  containerClassName?: string;
  variant?: "boxed" | "rule";
  children: React.ReactNode;
}

/**
 * Label, optional error, the control, and the hint. Shared by the single-line
 * and multi-line fields so the label markup, the id wiring, and the scale live
 * in one place.
 */
function FieldChrome({
  fieldId,
  label,
  labelTrailing,
  hint,
  hintId,
  error,
  errorId,
  containerClassName,
  variant = "boxed",
  children
}: FieldChromeProps) {
  const labelMarkup = (
    <label
      htmlFor={fieldId}
      className={`mb-1.5 block font-medium ${
        variant === "rule" ? "text-m1-2xs uppercase text-m1-ink-3" : "text-m1-xs text-m1-ink-2"
      }`}
    >
      {label}
    </label>
  );

  return (
    <div data-m1-field="" className={cn("flex flex-col", containerClassName)}>
      {labelTrailing ? (
        <div className="flex items-baseline justify-between gap-3">
          {labelMarkup}
          {labelTrailing}
        </div>
      ) : (
        labelMarkup
      )}
      {error ? (
        <p
          id={errorId}
          role="alert"
          className="mb-1.5 text-m1-sm font-medium leading-[1.1875rem] text-m1-danger"
        >
          {error}
        </p>
      ) : null}
      {children}
      {hintId ? (
        <p
          id={hintId}
          className={`mt-1.5 text-m1-ink-3 ${variant === "rule" ? "text-m1-2xs" : "text-m1-xs"}`}
        >
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Label, optional error or hint, and a single-line input. Focus is the same
 * 2px treatment as the global `:focus-visible` rule, offset outside the
 * border, so the indicator keeps at least 3:1 against the surface in both
 * themes; invalid fields use the danger ring.
 *
 * `trailing` is deliberately outside the `<label>`: a reveal button inside a
 * label would toggle the input when clicked and would be announced as part of
 * the label text.
 */
export const M1Field = React.forwardRef<HTMLInputElement, M1FieldProps>(
  (
    {
      className,
      containerClassName,
      label,
      labelTrailing,
      hint,
      error,
      size = "md",
      variant = "boxed",
      leading,
      trailing,
      id,
      "aria-describedby": ariaDescribedBy,
      "aria-invalid": ariaInvalid,
      ...props
    },
    ref
  ) => {
    const generatedId = React.useId();
    const inputId = id ?? `m1-field-${generatedId}`;
    const hasError = Boolean(error);
    const showHint = !hasError && hint !== undefined && hint !== null && hint !== "";
    const errorId = hasError ? `${inputId}-error` : undefined;
    const hintId = showHint ? `${inputId}-hint` : undefined;
    const describedBy = [ariaDescribedBy, errorId, hintId].filter(Boolean).join(" ") || undefined;

    return (
      <FieldChrome
        fieldId={inputId}
        label={label}
        labelTrailing={labelTrailing}
        hint={hint}
        hintId={hintId}
        error={error}
        errorId={errorId}
        containerClassName={containerClassName}
        variant={variant}
      >
        <div className="relative">
          <input
            ref={ref}
            id={inputId}
            className={cn(
              "m1-field-input",
              variant === "rule"
                ? ["m1-field-rule", trailing ? "m1-field-rule-trailing" : undefined]
                : [
                    size === "sm" ? "h-8" : "h-11 sm:h-10",
                    leading ? "m1-field-leading" : undefined,
                    trailing ? "m1-field-trailing" : undefined
                  ],
              className
            )}
            aria-invalid={hasError ? true : ariaInvalid}
            aria-describedby={describedBy}
            {...props}
          />
          {leading ? (
            <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3 text-m1-ink-3">
              {leading}
            </div>
          ) : null}
          {trailing ? (
            <div className="absolute inset-y-0 right-0 flex items-center pr-1">{trailing}</div>
          ) : null}
        </div>
      </FieldChrome>
    );
  }
);

M1Field.displayName = "M1Field";

/**
 * The multi-line member of the same field: identical label, error, hint, and
 * id wiring, with a resizable textarea as the control. Vertical padding and a
 * minimum height come from the `.m1-field-input` textarea rule, so the control
 * keeps the one field style rather than a local copy.
 */
export const M1Textarea = React.forwardRef<HTMLTextAreaElement, M1TextareaProps>(
  (
    {
      className,
      containerClassName,
      label,
      labelTrailing,
      hint,
      error,
      id,
      rows = 4,
      "aria-describedby": ariaDescribedBy,
      "aria-invalid": ariaInvalid,
      ...props
    },
    ref
  ) => {
    const generatedId = React.useId();
    const textareaId = id ?? `m1-field-${generatedId}`;
    const hasError = Boolean(error);
    const showHint = !hasError && hint !== undefined && hint !== null && hint !== "";
    const errorId = hasError ? `${textareaId}-error` : undefined;
    const hintId = showHint ? `${textareaId}-hint` : undefined;
    const describedBy = [ariaDescribedBy, errorId, hintId].filter(Boolean).join(" ") || undefined;

    return (
      <FieldChrome
        fieldId={textareaId}
        label={label}
        labelTrailing={labelTrailing}
        hint={hint}
        hintId={hintId}
        error={error}
        errorId={errorId}
        containerClassName={containerClassName}
      >
        <textarea
          ref={ref}
          id={textareaId}
          rows={rows}
          className={cn("m1-field-input", className)}
          aria-invalid={hasError ? true : ariaInvalid}
          aria-describedby={describedBy}
          {...props}
        />
      </FieldChrome>
    );
  }
);

M1Textarea.displayName = "M1Textarea";
