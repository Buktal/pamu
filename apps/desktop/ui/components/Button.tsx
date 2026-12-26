/**
 * Pamu design-system Button and Pressable compositions directly over `@base-ui/react/button`.
 * Centralizes semantic-token CTA button variants/sizing and unstyled interactive triggers (rows, cards,
 * disclosures) without layered `dark:*` overrides so caller semantic utility overrides always win cleanly.
 */

import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";

export const appButtonVariants = cva(
  "group/button inline-flex shrink-0 cursor-pointer items-center justify-center border border-transparent bg-clip-padding font-medium whitespace-nowrap transition-colors outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:cursor-default disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 [&_svg]:pointer-events-none [&_svg]:shrink-0 text-base",
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground hover:bg-primary-hover disabled:bg-surface-hover disabled:text-subtle-foreground disabled:opacity-100",
        outline:
          "border-border bg-transparent text-foreground hover:border-border-hover hover:bg-hover aria-expanded:bg-hover",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary-hover aria-expanded:bg-secondary-hover",
        ghost:
          "hover:bg-hover hover:text-foreground aria-expanded:bg-hover aria-expanded:text-foreground",
        destructive:
          "bg-destructive-solid text-destructive-foreground hover:bg-destructive-solid-hover focus-visible:border-ring focus-visible:ring-ring/50 disabled:bg-surface-hover disabled:text-subtle-foreground disabled:opacity-100",
        "destructive-outline":
          "border-destructive/40 bg-transparent text-destructive-surface-foreground hover:border-destructive/60 hover:bg-destructive-surface aria-expanded:bg-destructive-surface",
        link: "text-primary-surface-foreground underline-offset-4 hover:underline",
      },
      size: {
        default:
          "min-h-7 gap-1.5 rounded-md px-2.5 py-1 text-base has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-4",
        xs: "relative min-h-5 gap-1 rounded-md px-1.5 py-0.5 text-sm after:absolute after:-inset-1 has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "min-h-6 gap-1 rounded-md px-2 py-0.5 text-sm has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "min-h-8 gap-1.5 rounded-lg px-3 py-1 text-base has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-4",
        icon: "size-7 rounded-md [&_svg:not([class*='size-'])]:size-4",
        "icon-xs":
          "relative size-5 rounded-md after:absolute after:-inset-1 [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-6 rounded-md [&_svg:not([class*='size-'])]:size-3.5",
        "icon-md": "size-7 rounded-lg [&_svg:not([class*='size-'])]:size-4",
        "icon-lg": "size-8 rounded-lg [&_svg:not([class*='size-'])]:size-4",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export type AppButtonVariant = NonNullable<
  VariantProps<typeof appButtonVariants>["variant"]
>;
export type AppButtonSize = NonNullable<
  VariantProps<typeof appButtonVariants>["size"]
>;

export const BUTTON_VARIANT_DATA_ATTR = "data-variant";

export interface ButtonProps extends ButtonPrimitive.Props {
  variant?: AppButtonVariant;
  size?: AppButtonSize;
}

// Renders a DESIGN.md-aligned button directly over Base UI Button with pure semantic tokens.
export function Button({
  variant = "default",
  size = "default",
  className,
  ...props
}: ButtonProps) {
  const resolvedClassName =
    typeof className === "function"
      ? (state: ButtonPrimitive.State) =>
          cn(appButtonVariants({ variant, size }), className(state))
      : cn(appButtonVariants({ variant, size }), className);

  return (
    <ButtonPrimitive
      data-slot="button"
      data-variant={variant}
      className={resolvedClassName}
      {...props}
    />
  );
}

const PRESSABLE_BASE_CLASS =
  "cursor-pointer outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default";

export type PressableProps = ButtonPrimitive.Props;

// Renders an unstyled, accessible design-system button primitive for rows, cards, disclosures, and custom triggers.
export function Pressable({ className, ...props }: PressableProps) {
  const resolvedClassName =
    typeof className === "function"
      ? (state: ButtonPrimitive.State) =>
          cn(PRESSABLE_BASE_CLASS, className(state))
      : cn(PRESSABLE_BASE_CLASS, className);

  return (
    <ButtonPrimitive
      data-slot="pressable"
      className={resolvedClassName}
      {...props}
    />
  );
}
