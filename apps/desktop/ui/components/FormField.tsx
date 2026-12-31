/**
 * DESIGN.md-aligned form field, select, checkbox, search input group, and keyboard-shortcut keycap wrappers
 * over CLI-owned `@/components/ui/*` primitives.
 */

import { cn } from "cn";
import { Check } from "lucide-react";
import {
  type AriaAttributes,
  Children,
  type ComponentProps,
  isValidElement,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
} from "react";
import { FloatingOverlayScope } from "@/components/floating-overlay";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Kbd } from "@/components/ui/kbd";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  FormFieldContext,
  FormFieldRegistryContext,
  useFormFieldA11y,
  useFormFieldContext,
  useFormFieldRegistry,
} from "@/lib/formFieldContext";
import { SegmentedControl } from "./SegmentedControl";
import { ToggleSwitch } from "./ToggleSwitch";

// Renders a FieldGroup with consistent vertical spacing for forms and settings sections.
export function FormFieldGroup({
  className,
  ...props
}: ComponentProps<typeof FieldGroup>) {
  return <FieldGroup className={cn("gap-4", className)} {...props} />;
}

// Returns whether a FormFieldError element will render visible error content.
function hasRenderableFieldError(props: {
  children?: ReactNode;
  errors?: Array<{ message?: string } | undefined>;
}): boolean {
  if (props.children) return true;
  return Boolean(props.errors?.some((error) => Boolean(error?.message)));
}

// Checks whether a React element type directly binds `useFormFieldA11y` for SSR detection.
function isKnownFormFieldControlType(type: unknown): boolean {
  return (
    type === Input ||
    type === AppInputGroupInput ||
    type === AppTextarea ||
    type === AppCheckbox ||
    type === AppSelect ||
    type === ToggleSwitch ||
    type === "input" ||
    type === "textarea" ||
    type === "select"
  );
}

// Inspects FormField children for active descriptions, errors, and known bound controls during SSR.
function collectFormFieldMetadata(
  nodes: ReactNode,
  descriptionId: string,
  errorId: string,
): {
  describedByIds: string[];
  hasError: boolean;
  staticControlCount: number;
  staticExplicitId: string | undefined;
} {
  const descriptionIds: string[] = [];
  const errorIds: string[] = [];
  let staticControlCount = 0;
  let staticExplicitId: string | undefined;

  const visit = (node: ReactNode): void => {
    Children.forEach(node, (child) => {
      if (
        !isValidElement<{
          id?: string;
          children?: ReactNode;
          errors?: Array<{ message?: string } | undefined>;
        }>(child)
      ) {
        return;
      }
      if (child.type === FormField || child.type === SegmentedControl) return;
      if (isKnownFormFieldControlType(child.type)) {
        staticControlCount += 1;
        if (staticControlCount === 1) {
          staticExplicitId = child.props.id;
        }
      }
      if (child.type === FormFieldDescription) {
        if (child.props.children) {
          descriptionIds.push(child.props.id ?? descriptionId);
        }
        return;
      }
      if (child.type === FormFieldError) {
        if (hasRenderableFieldError(child.props)) {
          errorIds.push(child.props.id ?? errorId);
        }
        return;
      }
      if (child.props.children) {
        visit(child.props.children);
      }
    });
  };

  visit(nodes);
  return {
    describedByIds: [...descriptionIds, ...errorIds],
    hasError: errorIds.length > 0,
    staticControlCount,
    staticExplicitId,
  };
}

interface TokenRegistryEntry {
  token: symbol;
  value: string | undefined;
}

interface FormFieldRegistryState {
  controls: ReadonlyArray<TokenRegistryEntry>;
  descriptions: ReadonlyArray<TokenRegistryEntry>;
  errors: ReadonlyArray<TokenRegistryEntry>;
}

type FormFieldRegistrySlice = keyof FormFieldRegistryState;

type FormFieldRegistryAction =
  | {
      type: "upsert";
      slice: FormFieldRegistrySlice;
      token: symbol;
      value: string | undefined;
    }
  | { type: "remove"; slice: FormFieldRegistrySlice; token: symbol };

const INITIAL_FORM_FIELD_REGISTRY: FormFieldRegistryState = {
  controls: [],
  descriptions: [],
  errors: [],
};

// Upserts a token-keyed entry in mount order, returning the prior array when unchanged.
function upsertTokenEntry(
  prev: ReadonlyArray<TokenRegistryEntry>,
  token: symbol,
  value: string | undefined,
): ReadonlyArray<TokenRegistryEntry> {
  const existing = prev.find((item) => item.token === token);
  if (!existing) return [...prev, { token, value }];
  if (existing.value === value) return prev;
  return prev.map((item) => (item.token === token ? { token, value } : item));
}

// Removes a token-keyed entry, returning the prior array when absent.
function removeTokenEntry(
  prev: ReadonlyArray<TokenRegistryEntry>,
  token: symbol,
): ReadonlyArray<TokenRegistryEntry> {
  const next = prev.filter((item) => item.token !== token);
  return next.length === prev.length ? prev : next;
}

// Reduces control, description, and error token registrations without redundant re-renders.
function formFieldRegistryReducer(
  state: FormFieldRegistryState,
  action: FormFieldRegistryAction,
): FormFieldRegistryState {
  const current = state[action.slice];
  const updated =
    action.type === "upsert"
      ? upsertTokenEntry(current, action.token, action.value)
      : removeTokenEntry(current, action.token);
  if (updated === current) return state;
  return { ...state, [action.slice]: updated };
}

// Renders a Field container with shared React context for automatic label, description, and error ARIA wiring.
export function FormField({
  className,
  children,
  ...props
}: React.ComponentProps<typeof Field>) {
  const baseId = useId();
  const controlId = `${baseId}-control`;
  const descriptionId = `${baseId}-description`;
  const errorId = `${baseId}-error`;
  const dataInvalid = (props as Record<string, unknown>)["data-invalid"];
  const explicitInvalid = dataInvalid === true || dataInvalid === "true";

  // Tracks committed control, description, and error tokens in mount order inside one reducer.
  const [registry, dispatch] = useReducer(
    formFieldRegistryReducer,
    INITIAL_FORM_FIELD_REGISTRY,
  );

  const registerControl = useCallback((token: symbol, explicitId?: string) => {
    dispatch({ type: "upsert", slice: "controls", token, value: explicitId });
    return () => dispatch({ type: "remove", slice: "controls", token });
  }, []);

  const registerDescription = useCallback((token: symbol, id: string) => {
    dispatch({ type: "upsert", slice: "descriptions", token, value: id });
    return () => dispatch({ type: "remove", slice: "descriptions", token });
  }, []);

  const registerError = useCallback((token: symbol, id: string) => {
    dispatch({ type: "upsert", slice: "errors", token, value: id });
    return () => dispatch({ type: "remove", slice: "errors", token });
  }, []);

  const { describedByIds, hasError, staticControlCount, staticExplicitId } =
    collectFormFieldMetadata(children, descriptionId, errorId);
  const mergedDescribedBy = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const id of [
      ...describedByIds,
      ...registry.descriptions.map((item) => item.value ?? ""),
      ...registry.errors.map((item) => item.value ?? ""),
    ]) {
      if (id && !seen.has(id)) {
        seen.add(id);
        list.push(id);
      }
    }
    return list;
  }, [describedByIds, registry.descriptions, registry.errors]);

  const invalid = explicitInvalid || hasError || registry.errors.length > 0;
  const hasBoundControl =
    staticControlCount > 0 || registry.controls.length > 0;
  const primaryControlToken = registry.controls[0]?.token ?? null;
  const boundControlId =
    registry.controls[0]?.value ??
    (staticControlCount === 1 ? staticExplicitId : undefined) ??
    controlId;
  const singleStaticControl = staticControlCount === 1;
  const describedByKey = mergedDescribedBy.join(" ");

  const registryValue = useMemo(
    () => ({ registerControl, registerDescription, registerError }),
    [registerControl, registerDescription, registerError],
  );

  const contextValue = useMemo(
    () => ({
      controlId,
      boundControlId,
      descriptionId,
      errorId,
      describedByIds: describedByKey ? describedByKey.split(" ") : [],
      invalid,
      hasBoundControl,
      primaryControlToken,
      singleStaticControl,
    }),
    [
      controlId,
      boundControlId,
      descriptionId,
      errorId,
      describedByKey,
      invalid,
      hasBoundControl,
      primaryControlToken,
      singleStaticControl,
    ],
  );

  return (
    <FormFieldRegistryContext.Provider value={registryValue}>
      <FormFieldContext.Provider value={contextValue}>
        <Field className={cn("gap-1.5", className)} {...props}>
          {children}
        </Field>
      </FormFieldContext.Provider>
    </FormFieldRegistryContext.Provider>
  );
}

// Renders a FieldLabel sized with DESIGN.md control typography and wired only when a control is bound.
export function FormFieldLabel({
  className,
  htmlFor,
  ...props
}: React.ComponentProps<typeof FieldLabel>) {
  const ctx = useFormFieldContext();
  return (
    <FieldLabel
      htmlFor={
        htmlFor ?? (ctx?.hasBoundControl ? ctx.boundControlId : undefined)
      }
      className={cn("text-base font-medium text-foreground", className)}
      {...props}
    />
  );
}

// Renders a FieldDescription sized with DESIGN.md secondary metadata typography and registered in FormFieldContext.
export function FormFieldDescription({
  className,
  id,
  children,
  ...props
}: React.ComponentProps<typeof FieldDescription>) {
  const ctx = useFormFieldContext();
  const registry = useFormFieldRegistry();
  const resolvedId = id ?? ctx?.descriptionId;
  const hasContent = Boolean(children);
  const tokenRef = useRef<symbol | null>(null);
  if (tokenRef.current === null) {
    tokenRef.current = Symbol("form-field-description");
  }
  const token = tokenRef.current;
  const useSyncEffect =
    typeof window === "undefined" ? useEffect : useLayoutEffect;
  useSyncEffect(() => {
    if (!registry || !resolvedId || !hasContent) return;
    return registry.registerDescription(token, resolvedId);
  }, [registry, token, resolvedId, hasContent]);
  return (
    <FieldDescription
      id={resolvedId}
      className={cn("text-sm text-subtle-foreground", className)}
      {...props}
    >
      {children}
    </FieldDescription>
  );
}

// Renders an accessible FieldError wired to FormFieldContext, using a polite live region when bound so focus stays undisturbed while errors announce.
export function FormFieldError({
  className,
  id,
  role,
  "aria-live": ariaLive,
  "aria-atomic": ariaAtomic,
  children,
  errors,
  ...props
}: React.ComponentProps<typeof FieldError>) {
  const ctx = useFormFieldContext();
  const registry = useFormFieldRegistry();
  const resolvedId = id ?? ctx?.errorId;
  const renderable = hasRenderableFieldError({ children, errors });
  const tokenRef = useRef<symbol | null>(null);
  if (tokenRef.current === null) {
    tokenRef.current = Symbol("form-field-error");
  }
  const token = tokenRef.current;
  const useSyncEffect =
    typeof window === "undefined" ? useEffect : useLayoutEffect;
  useSyncEffect(() => {
    if (!registry || !resolvedId || !renderable) return;
    return registry.registerError(token, resolvedId);
  }, [registry, token, resolvedId, renderable]);
  const resolvedRole = role ?? (ctx?.hasBoundControl ? undefined : "alert");
  return (
    <FieldError
      id={resolvedId}
      role={resolvedRole}
      aria-live={
        ariaLive ?? (resolvedRole === undefined ? "polite" : undefined)
      }
      aria-atomic={
        ariaAtomic ?? (resolvedRole === undefined ? true : undefined)
      }
      errors={errors}
      className={cn("text-sm text-destructive-surface-foreground", className)}
      {...props}
    >
      {children}
    </FieldError>
  );
}

// Renders a DESIGN.md InputGroup surface composed over CLI-owned `@/components/ui/input-group`.
export function AppInputGroup({
  className,
  ...props
}: ComponentProps<typeof InputGroup>) {
  return <InputGroup className={className} {...props} />;
}

// Renders an InputGroupInput aligned to DESIGN.md control text, placeholder tokens, and FormField ARIA wiring.
export function AppInputGroupInput({
  className,
  ...props
}: React.ComponentProps<typeof InputGroupInput>) {
  // InputGroupInput -> Input already registers with FormFieldContext once; avoid double registration.
  return (
    <InputGroupInput
      className={cn(
        "text-base text-foreground placeholder:text-placeholder-foreground",
        className,
      )}
      {...props}
    />
  );
}

// Renders a tactile monospace keycap indicator that stays flat and quiet inside same-theme tooltips.
export function ShortcutKbd({
  className,
  ...props
}: React.ComponentProps<typeof Kbd>) {
  return (
    <Kbd
      className={cn(
        "pamu-kbd font-mono text-sm text-foreground in-data-[slot=tooltip-content]:text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

// Renders a DESIGN.md checkbox composed over the CLI-owned Checkbox primitive with FormField ARIA wiring.
export function AppCheckbox({
  id,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  ...props
}: ComponentProps<typeof Checkbox>) {
  const fieldA11y = useFormFieldA11y({
    id,
    "aria-describedby": ariaDescribedBy,
    "aria-invalid": ariaInvalid,
  });
  return <Checkbox {...props} {...fieldA11y} />;
}

// Renders a DESIGN.md textarea over CLI-owned `@/components/ui/textarea` with automatic FormField ARIA wiring.
export function AppTextarea({
  className,
  id,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  ...props
}: React.ComponentProps<typeof Textarea>) {
  const fieldA11y = useFormFieldA11y({
    id,
    "aria-describedby": ariaDescribedBy,
    "aria-invalid": ariaInvalid,
  });
  return (
    <Textarea
      className={cn(
        "border-input-border bg-input placeholder:text-placeholder-foreground hover:border-input-border-hover md:text-base",
        className,
      )}
      {...props}
      {...fieldA11y}
    />
  );
}

export interface AppSelectOption<T extends string> {
  value: T;
  label: React.ReactNode;
  trailing?: React.ReactNode;
  icon?: React.ReactNode;
  disabled?: boolean;
  mono?: boolean;
  testId?: string;
}

export interface AppSelectProps<T extends string> {
  id?: string;
  value: T;
  onValueChange: (value: T) => void;
  options: readonly AppSelectOption<T>[];
  ariaLabel: string;
  "aria-describedby"?: string;
  "aria-invalid"?: AriaAttributes["aria-invalid"];
  placeholder?: React.ReactNode;
  disabled?: boolean;
  align?: "start" | "center" | "end";
  triggerClassName?: string;
  popupClassName?: string;
  testId?: string;
}

// Renders a single-select dropdown composed over CLI-owned `@/components/ui/select` primitives.
export function AppSelect<T extends string>({
  id,
  value,
  onValueChange,
  options,
  ariaLabel,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  placeholder,
  disabled = false,
  align = "end",
  triggerClassName,
  popupClassName,
  testId,
}: AppSelectProps<T>) {
  const fieldA11y = useFormFieldA11y({
    id,
    "aria-describedby": ariaDescribedBy,
    "aria-invalid": ariaInvalid,
  });
  const selected = options.find((opt) => opt.value === value);
  const items = options.map((opt) => ({ value: opt.value, label: opt.label }));

  return (
    <Select
      value={value}
      items={items}
      disabled={disabled}
      onValueChange={(next) => {
        if (typeof next === "string" && next !== value) {
          onValueChange(next as T);
        }
      }}
    >
      <SelectTrigger
        aria-label={ariaLabel}
        data-testid={testId}
        className={cn(
          "w-48 max-w-full min-w-0 cursor-pointer font-normal",
          triggerClassName,
        )}
        {...fieldA11y}
      >
        <SelectValue className="flex min-w-0 items-center gap-2 truncate">
          {selected ? (
            <>
              {selected.icon && (
                <span className="inline-flex shrink-0 items-center text-muted-foreground [&_svg]:size-3.5">
                  {selected.icon}
                </span>
              )}
              <span className={cn("truncate", selected.mono && "font-mono")}>
                {selected.label}
              </span>
            </>
          ) : (
            <span className="truncate text-subtle-foreground">
              {placeholder}
            </span>
          )}
        </SelectValue>
      </SelectTrigger>
      <SelectContent
        side="bottom"
        align={align}
        sideOffset={6}
        alignItemWithTrigger={false}
        className={popupClassName}
      >
        <FloatingOverlayScope prefix="overlay-select" />
        {options.map((opt) => (
          <SelectItem
            key={opt.value}
            value={opt.value}
            disabled={opt.disabled}
            data-testid={opt.testId}
          >
            <SelectItemText className="flex min-w-0 items-center gap-2 truncate">
              {opt.icon && (
                <span className="inline-flex shrink-0 items-center text-muted-foreground [&_svg]:size-3.5">
                  {opt.icon}
                </span>
              )}
              <span className={cn("truncate", opt.mono && "font-mono")}>
                {opt.label}
              </span>
            </SelectItemText>
            {opt.trailing}
            <SelectItemIndicator className="inline-flex shrink-0 text-foreground">
              <Check className="size-3.5" />
            </SelectItemIndicator>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export { FieldContent, InputGroupAddon, InputGroupButton, useFormFieldA11y };
