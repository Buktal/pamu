/**
 * DESIGN.md-aligned form field, search input group, and keyboard-shortcut keycap wrappers
 * over CLI-owned `@/components/ui/field`, `@/components/ui/input-group`, and `@/components/ui/kbd`.
 */

import { Checkbox as CheckboxPrimitive } from "@base-ui/react/checkbox";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import { Check } from "lucide-react";
import type * as React from "react";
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
import { Button, type ButtonProps } from "./Button";

// Renders a FieldGroup with consistent vertical spacing for forms and settings sections.
export function FormFieldGroup({
  className,
  ...props
}: React.ComponentProps<typeof FieldGroup>) {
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

// Renders a FieldDescription sized with DESIGN.md secondary metadata typography.
export function FormFieldDescription({
  className,
  ...props
}: React.ComponentProps<typeof FieldDescription>) {
  return (
    <FieldDescription
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  );
}

// Renders an accessible FieldError sized with DESIGN.md small error typography and AA foreground contrast.
export function FormFieldError({
  className,
  ...props
}: React.ComponentProps<typeof FieldError>) {
  return (
    <FieldError
      className={cn("text-xs text-destructive-surface-foreground", className)}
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
        "text-base text-foreground placeholder:text-subtle-foreground",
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

// Renders a compact monospace keycap indicator with readable contrast inside both surfaces and same-theme tooltips.
export function ShortcutKbd({
  className,
  ...props
}: React.ComponentProps<typeof Kbd>) {
  return (
    <Kbd
      className={cn(
        "border border-border-subtle bg-surface font-mono text-sm text-muted-foreground in-data-[slot=tooltip-content]:bg-surface in-data-[slot=tooltip-content]:text-tooltip-foreground dark:in-data-[slot=tooltip-content]:bg-surface",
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
        "peer relative flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-control-border bg-input transition-colors outline-none after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground",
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
        "flex field-sizing-content min-h-16 w-full rounded-lg border border-input-border bg-input px-2.5 py-2 text-base text-foreground transition-colors outline-none placeholder:text-subtle-foreground hover:border-input-border-hover focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20",
        className,
      )}
      {...props}
    />
  );
}

export { FieldContent, InputGroupAddon };
