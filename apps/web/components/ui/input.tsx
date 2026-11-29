// SPDX-License-Identifier: AGPL-3.0-only
import { ChevronDown, Eye, EyeOff } from 'lucide-react';
import { Children, cloneElement, type ComponentProps, createContext, isValidElement, type LabelHTMLAttributes, type ReactElement, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes, useContext, useEffect, useId, useState } from 'react';
import { cn } from '@/lib/utils';

const field = 'focus-ring w-full rounded-md border border-border-strong bg-surface px-3 text-base text-text shadow-xs transition-colors placeholder:text-text-muted/60 hover:border-text-muted/60 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-danger max-md:min-h-11 max-md:text-[16px]';

/**
 * A text field. It takes a ref, like the input it renders (a file field needs one to be cleared). The browser's own
 * suggestions are off unless the field says what it is (autoComplete="name", "email", "tel", a password): nearly every
 * field here holds a client's, a vet's or the clinic's details, never the staff member's own, which the browser would
 * offer (note 15).
 */
export function Input({ className, autoComplete = 'off', ...props }: ComponentProps<'input'>) {
  return <input className={cn(field, 'h-9', className)} autoComplete={autoComplete} {...props} />;
}

/** A password field with an eye button that shows or hides what was typed. */
export function PasswordInput({ className, ...props }: Omit<ComponentProps<'input'>, 'type'>) {
  const [shown, setShown] = useState(false);
  return (
    <span className="relative block">
      <input type={shown ? 'text' : 'password'} className={cn(field, 'h-9 pr-10', className)} {...props} />
      {/* named by its text, not aria-label, so it is never mistaken for the field's own label */}
      <button type="button" onClick={() => setShown((s) => !s)} aria-pressed={shown}
        className="focus-ring absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-r-md text-text-muted hover:text-text">
        {shown ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
        <span className="sr-only">{shown ? 'Hide password' : 'Show password'}</span>
      </button>
    </span>
  );
}

/** A text area; the browser's suggestions are off, as for Input. */
export function Textarea({ className, autoComplete = 'off', ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cn(field, 'min-h-20 py-2 leading-relaxed', className)} autoComplete={autoComplete} {...props} />;
}

export function Select({ className, children, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    // the wrapper takes the size (h-8 w-48 and so on), the select fills it
    <span className={cn('relative inline-flex h-9 w-full max-md:h-11', className)}>
      <select className={cn(field, 'h-full appearance-none pr-8')} {...props}>{children}</select>
      <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-text-muted" aria-hidden />
    </span>
  );
}

export function Label({ className, ...props }: LabelHTMLAttributes<HTMLLabelElement>) {
  return <label className={cn('block text-sm font-medium text-text', className)} {...props} />;
}

/** What a Field hands its control: the id its label names, and the hint and error a screen reader reads with it. */
export interface FieldControl { id: string; 'aria-describedby'?: string; 'aria-invalid'?: true }

/**
 * A form's refused save, by setting path (Settings: `visitTypes.2.name`): a Field given a `path` shows the server's
 * words for it, and claims the path, so the form lists only the problems no field shows (said once, D2).
 */
export const FormIssues = createContext<{ at: (path: string) => string | undefined; claim: (path: string) => () => void } | null>(null);

/** The control inside a Field that wraps it (a field and a button): its id and aria wiring, read here. */
const FieldContext = createContext<FieldControl | null>(null);
export const useFieldControl = () => useContext(FieldContext);

const joinIds = (...ids: (string | undefined | null)[]) => [...new Set(ids.flatMap((x) => (x ? x.split(/\s+/) : [])).filter(Boolean))].join(' ') || undefined;

/**
 * The one field of the dashboard (batch G, D1): a label, the control, a hint, and the error under it. The control gets
 * its id, aria-describedby (the hint and the error) and aria-invalid from here, so a screen reader reads the label, the
 * hint and the error with it. The control is passed as one element (it is given the wiring), as a function of the
 * wiring, or inside a wrapper with `htmlFor` naming it (the wrapper's control reads useFieldControl()). `error` is the
 * form's own check; `path` shows the server's refusal of that setting (FormIssues).
 */
export function Field({ label, hint, error, path, children, className, id: given, htmlFor }: {
  label: ReactNode; hint?: ReactNode; error?: ReactNode; path?: string; className?: string; id?: string; htmlFor?: string;
  children: ReactNode | ((props: FieldControl) => ReactNode);
}) {
  const auto = useId();
  const issues = useContext(FormIssues);
  const only = typeof children !== 'function' && Children.count(children) === 1 && isValidElement(children)
    ? (children as ReactElement<{ id?: string; 'aria-describedby'?: string; 'aria-invalid'?: boolean | 'true' | 'false' }>) : null;
  const id = given ?? htmlFor ?? only?.props.id ?? auto;
  const shown = error || (path ? issues?.at(path) : undefined);
  const claim = issues?.claim;
  useEffect(() => (path && claim ? claim(path) : undefined), [path, claim]);
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = shown ? `${id}-error` : undefined;
  const control: FieldControl = { id, 'aria-describedby': joinIds(hintId, errorId), ...(shown ? { 'aria-invalid': true as const } : {}) };
  // a wrapper around the control (a field and a button) is left as it is: the input inside has the id the label names
  const wraps = !!only && htmlFor !== undefined && only.props.id !== htmlFor;
  const body = typeof children === 'function' ? children(control)
    : only && !wraps ? cloneElement(only, { id, 'aria-describedby': joinIds(only.props['aria-describedby'], control['aria-describedby']), 'aria-invalid': shown ? true : only.props['aria-invalid'] })
      : children;
  return (
    <FieldContext.Provider value={control}>
      <div className={cn('min-w-0 space-y-1.5', className)}>
        <Label htmlFor={id}>{label}</Label>
        {body}
        {hint && <p id={hintId} className="text-xs text-text-muted">{hint}</p>}
        {shown && <p id={errorId} className="text-xs font-medium text-danger">{shown}</p>}
      </div>
    </FieldContext.Provider>
  );
}
