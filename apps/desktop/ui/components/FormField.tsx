/**
 * DESIGN.md-aligned form field, select, checkbox, search input group, and keyboard-shortcut keycap wrappers
 * over CLI-owned `@/components/ui/field`, `@/components/ui/input-group`, `@/components/ui/kbd`, and Base UI primitives.
 */

import { Checkbox as CheckboxPrimitive } from "@base-ui/react/checkbox";
import { Select as SelectPrimitive } from "@base-ui/react/select";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import { Check, ChevronDown } from "lucide-react";
import { type ComponentProps, useId } from "react";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Kbd } from "@/components/ui/kbd";
import { useFloatingOverlayScope } from "@/state";
import { Button, type ButtonProps } from "./Button";

// Renders an open Select popup so native child WebViews yield beneath it.
function SelectFloatingOverlayScope() {
  const overlayScopeId = useId();
  useFloatingOverlayScope(`overlay-select:${overlayScopeId}`, true);
  return null;
}

// Renders a FieldGroup with consistent vertical spacing for forms and settings sections.
export function FormFieldGroup({
  className,
  ...props
}: ComponentProps<typeof FieldGroup>) {
  return <FieldGroup className={cn("gap-4", className)} {...props} />;
}

// Renders a Field container supporting vertical form rows and horizontal setting rows.
export function FormField({
  className,
  ...props
}: React.ComponentProps<typeof Field>) {
  return <Field className={cn("gap-1.5", className)} {...props} />;
}

// Renders a FieldLabel sized with DESIGN.md control typography.
export function FormFieldLabel({
  className,
  ...props
}: React.ComponentProps<typeof FieldLabel>) {
  return (
    <FieldLabel
      className={cn("text-base font-medium text-foreground", className)}
      {...props}
    />
  );
}

// Renders a FieldDescription sized with DESIGN.md secondary metadata typography for clear title separation.
export function FormFieldDescription({
  className,
  ...props
}: React.ComponentProps<typeof FieldDescription>) {
  return (
    <FieldDescription
      className={cn("text-sm text-subtle-foreground", className)}
      {...props}
    />
  );
}

// Renders an accessible FieldError sized with DESIGN.md secondary error typography and AA foreground contrast.
export function FormFieldError({
  className,
  ...props
}: React.ComponentProps<typeof FieldError>) {
  return (
    <FieldError
      className={cn("text-sm text-destructive-surface-foreground", className)}
      {...props}
    />
  );
}

// Renders a DESIGN.md InputGroup surface for search fields and inputs without conflicting dark:* overrides.
export function AppInputGroup({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="input-group"
      className={cn(
        "group/input-group relative flex h-8 w-full min-w-0 items-center rounded-lg border border-input-border bg-input text-base text-foreground transition-colors outline-none hover:border-border-hover focus-within:border-border-hover in-data-[slot=combobox-content]:focus-within:border-inherit in-data-[slot=combobox-content]:focus-within:ring-0 has-disabled:bg-input/50 has-disabled:opacity-50 has-[[data-slot=input-group-control]:focus-visible]:border-ring has-[[data-slot=input-group-control]:focus-visible]:ring-3 has-[[data-slot=input-group-control]:focus-visible]:ring-ring/50 has-[[data-slot][aria-invalid=true]]:border-destructive has-[[data-slot][aria-invalid=true]]:ring-3 has-[[data-slot][aria-invalid=true]]:ring-destructive/20 has-[>[data-align=block-end]]:h-auto has-[>[data-align=block-end]]:flex-col has-[>[data-align=block-start]]:h-auto has-[>[data-align=block-start]]:flex-col has-[>textarea]:h-auto has-[>[data-align=block-end]]:[&>input]:pt-3 has-[>[data-align=block-start]]:[&>input]:pb-3 has-[>[data-align=inline-end]]:[&>input]:pr-1.5 has-[>[data-align=inline-start]]:[&>input]:pl-1.5",
        className,
      )}
      {...props}
    />
  );
}

// Renders an InputGroupInput aligned to DESIGN.md control text and placeholder tokens.
export function AppInputGroupInput({
  className,
  ...props
}: React.ComponentProps<typeof InputGroupInput>) {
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

const inputGroupButtonVariants = cva(
  "flex items-center gap-2 rounded-md text-sm shadow-none",
  {
    variants: {
      size: {
        xs: "min-h-6 gap-1 px-1.5 py-0.5 [&>svg:not([class*='size-'])]:size-3.5",
        sm: "px-2 py-0.5",
        "icon-xs": "size-6 p-0 has-[>svg]:p-0",
        "icon-sm": "size-8 p-0 has-[>svg]:p-0",
      },
    },
    defaultVariants: {
      size: "xs",
    },
  },
);

export type InputGroupButtonProps = Omit<ButtonProps, "size" | "type"> &
  VariantProps<typeof inputGroupButtonVariants> & {
    type?: "button" | "submit" | "reset";
  };

// Renders an InputGroupButton over Pamu's Button primitive with explicit rounded-md corners and fixed geometry.
export function InputGroupButton({
  className,
  type = "button",
  variant = "ghost",
  size = "xs",
  ...props
}: InputGroupButtonProps) {
  const buttonSize =
    size === "icon-xs" ? "icon-sm" : size === "icon-sm" ? "icon-lg" : "sm";
  return (
    <Button
      type={type}
      data-size={size}
      variant={variant}
      size={buttonSize}
      className={cn(inputGroupButtonVariants({ size }), className)}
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

// Renders a DESIGN.md checkbox over Base UI Checkbox with >= 3:1 control borders and no dark:* overrides.
export function AppCheckbox({
  className,
  ...props
}: CheckboxPrimitive.Root.Props) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(
        "peer relative flex size-4 shrink-0 items-center justify-center rounded-sm border border-control-border bg-input transition-colors outline-none after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground",
        className,
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator
        data-slot="checkbox-indicator"
        className="grid place-content-center text-current transition-none [&>svg]:size-3.5"
      >
        <Check />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
}

// Renders a DESIGN.md textarea with semantic surface/border tokens and no conflicting dark:* overrides.
export function AppTextarea({
  className,
  ...props
}: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-16 w-full rounded-lg border border-input-border bg-input px-2.5 py-2 text-base text-foreground transition-colors outline-none placeholder:text-placeholder-foreground hover:border-input-border-hover focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20",
        className,
      )}
      {...props}
    />
  );
}

export interface AppSelectOption<T extends string> {
  value: T;
  label: React.ReactNode;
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
  placeholder?: React.ReactNode;
  disabled?: boolean;
  align?: "start" | "center" | "end";
  triggerClassName?: string;
  popupClassName?: string;
  testId?: string;
}

// Renders a single-select dropdown built on Base UI Select styled to DESIGN.md input and menu tokens.
export function AppSelect<T extends string>({
  id,
  value,
  onValueChange,
  options,
  ariaLabel,
  placeholder,
  disabled = false,
  align = "end",
  triggerClassName,
  popupClassName,
  testId,
}: AppSelectProps<T>) {
  const selected = options.find((opt) => opt.value === value);
  const items = options.map((opt) => ({ value: opt.value, label: opt.label }));

  return (
    <SelectPrimitive.Root
      value={value}
      items={items}
      disabled={disabled}
      onValueChange={(next) => {
        if (typeof next === "string" && next !== value) {
          onValueChange(next as T);
        }
      }}
    >
      <SelectPrimitive.Trigger
        id={id}
        aria-label={ariaLabel}
        data-testid={testId}
        className={cn(
          "flex h-8 w-48 min-w-0 cursor-pointer items-center justify-between gap-2 rounded-lg border border-input-border bg-input px-3 text-base font-normal whitespace-nowrap text-foreground transition-colors outline-none hover:border-input-border-hover focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50",
          triggerClassName,
        )}
      >
        <SelectPrimitive.Value className="flex min-w-0 items-center gap-2 truncate">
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
        </SelectPrimitive.Value>
        <SelectPrimitive.Icon className="inline-flex shrink-0 text-subtle-foreground">
          <ChevronDown className="size-3.5" />
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Positioner
          side="bottom"
          align={align}
          sideOffset={6}
          alignItemWithTrigger={false}
          className="z-50"
        >
          <SelectPrimitive.Popup
            className={cn(
              "max-h-72 min-w-(--anchor-width) overflow-y-auto rounded-lg border border-border bg-menu p-1 text-base text-popover-foreground shadow-md outline-none",
              popupClassName,
            )}
          >
            <SelectFloatingOverlayScope />
            <SelectPrimitive.List className="flex flex-col gap-0.5">
              {options.map((opt) => (
                <SelectPrimitive.Item
                  key={opt.value}
                  value={opt.value}
                  disabled={opt.disabled}
                  data-testid={opt.testId}
                  className="flex min-h-7 cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 whitespace-nowrap text-popover-foreground transition-colors outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-menu-hover data-highlighted:text-foreground"
                >
                  <SelectPrimitive.ItemText className="flex min-w-0 items-center gap-2 truncate">
                    {opt.icon && (
                      <span className="inline-flex shrink-0 items-center text-muted-foreground [&_svg]:size-3.5">
                        {opt.icon}
                      </span>
                    )}
                    <span className={cn("truncate", opt.mono && "font-mono")}>
                      {opt.label}
                    </span>
                  </SelectPrimitive.ItemText>
                  <SelectPrimitive.ItemIndicator className="inline-flex shrink-0 text-foreground">
                    <Check className="size-3.5" />
                  </SelectPrimitive.ItemIndicator>
                </SelectPrimitive.Item>
              ))}
            </SelectPrimitive.List>
          </SelectPrimitive.Popup>
        </SelectPrimitive.Positioner>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}

export { FieldContent, InputGroupAddon };
