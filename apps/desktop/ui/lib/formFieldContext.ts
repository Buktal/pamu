/**
 * Shared React context and ARIA wiring hook for `FormField` and its nested controls.
 * Kept in `ui/lib/` so both `components/FormField.tsx` and CLI-owned `components/ui/input.tsx`
 * consume the same context without circular imports or top-level hooks in `*.tsx`.
 */

import {
  type AriaAttributes,
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
} from "react";

const useIsomorphicLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

export interface FormFieldRegistryValue {
  registerControl: (token: symbol, explicitId?: string) => () => void;
  registerDescription: (token: symbol, id: string) => () => void;
  registerError: (token: symbol, id: string) => () => void;
}

export interface FormFieldContextValue {
  controlId: string;
  boundControlId: string;
  descriptionId: string;
  errorId: string;
  describedByIds: readonly string[];
  invalid: boolean;
  hasBoundControl: boolean;
  primaryControlToken: symbol | null;
  singleStaticControl: boolean;
}

export interface FormFieldA11yInput {
  id?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: AriaAttributes["aria-invalid"];
}

export interface FormFieldA11yProps {
  id: string | undefined;
  "aria-describedby": string | undefined;
  "aria-invalid": AriaAttributes["aria-invalid"];
}

export const FormFieldRegistryContext =
  createContext<FormFieldRegistryValue | null>(null);

export const FormFieldContext = createContext<FormFieldContextValue | null>(
  null,
);

// Merges space-delimited ARIA ID reference lists while preserving order and removing duplicates.
export function mergeAriaDescribedBy(
  ...values: ReadonlyArray<string | undefined | null>
): string | undefined {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const value of values) {
    if (!value) continue;
    for (const token of value.trim().split(/\s+/)) {
      if (!token || seen.has(token)) continue;
      seen.add(token);
      tokens.push(token);
    }
  }
  return tokens.length > 0 ? tokens.join(" ") : undefined;
}

// Reads the nearest enclosing FormFieldRegistryContext, or null when rendered standalone.
export function useFormFieldRegistry(): FormFieldRegistryValue | null {
  return useContext(FormFieldRegistryContext);
}

// Reads the nearest enclosing FormFieldContext, or null when rendered standalone.
export function useFormFieldContext(): FormFieldContextValue | null {
  return useContext(FormFieldContext);
}

// Resolves control id, aria-describedby, and aria-invalid from FormFieldContext with caller overrides.
export function useFormFieldA11y(
  props: FormFieldA11yInput = {},
): FormFieldA11yProps {
  const ctx = useContext(FormFieldContext);
  const registry = useContext(FormFieldRegistryContext);
  const fallbackId = useId();
  const tokenRef = useRef<symbol | null>(null);
  if (tokenRef.current === null) {
    tokenRef.current = Symbol("form-field-control");
  }
  const token = tokenRef.current;

  useIsomorphicLayoutEffect(() => {
    if (!registry) return;
    return registry.registerControl(token, props.id);
  }, [registry, token, props.id]);

  const ownsControlId = ctx
    ? ctx.primaryControlToken !== null
      ? ctx.primaryControlToken === token
      : ctx.singleStaticControl
    : false;
  const id =
    props.id !== undefined
      ? props.id
      : ctx
        ? ownsControlId
          ? ctx.controlId
          : fallbackId
        : undefined;
  const ariaDescribedBy = mergeAriaDescribedBy(
    ...(ctx?.describedByIds ?? []),
    props["aria-describedby"],
  );
  const ariaInvalid =
    props["aria-invalid"] !== undefined
      ? props["aria-invalid"]
      : ctx?.invalid
        ? true
        : undefined;

  return {
    id,
    "aria-describedby": ariaDescribedBy,
    "aria-invalid": ariaInvalid,
  };
}
