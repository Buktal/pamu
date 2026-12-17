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
  InputGroup,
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

// Renders a DESIGN.md InputGroup surface for search fields and inputs with inline icons or buttons.
export function AppInputGroup({
  className,
  ...props
}: React.ComponentProps<typeof InputGroup>) {
  return (
    <InputGroup
      className={cn(
        "h-8 rounded-lg border-input-border bg-input text-base text-foreground hover:border-border-hover focus-within:border-border-hover",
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
