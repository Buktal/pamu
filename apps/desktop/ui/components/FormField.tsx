/**
 * DESIGN.md-aligned form field, search input group, and keyboard-shortcut keycap wrappers
 * over CLI-owned `@/components/ui/field`, `@/components/ui/input-group`, and `@/components/ui/kbd`.
 */

import { cn } from "cn";
import type * as React from "react";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldSet,
  FieldTitle,
} from "@/components/ui/field";
import {
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Kbd, KbdGroup } from "@/components/ui/kbd";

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

// Renders a FieldTitle sized with DESIGN.md base/control typography.
export function FormFieldTitle({
  className,
  ...props
}: React.ComponentProps<typeof FieldTitle>) {
  return (
    <FieldTitle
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

// Renders an accessible FieldError sized with DESIGN.md small error typography.
export function FormFieldError({
  className,
  ...props
}: React.ComponentProps<typeof FieldError>) {
  return (
    <FieldError
      className={cn("text-xs text-destructive", className)}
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

// Renders a compact monospace keycap indicator using DESIGN.md border and surface tokens.
export function ShortcutKbd({
  className,
  ...props
}: React.ComponentProps<typeof Kbd>) {
  return (
    <Kbd
      className={cn(
        "border border-border-subtle bg-surface font-mono text-sm text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

export { FieldContent, FieldSet, InputGroupAddon, InputGroupButton, KbdGroup };
