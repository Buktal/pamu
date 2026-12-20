/**
 * Pamu design-system Button and Pressable compositions directly over `@base-ui/react/button`.
 * Centralizes semantic-token CTA button variants/sizing and unstyled interactive triggers (rows, cards,
 * disclosures) without layered `dark:*` overrides so caller semantic utility overrides always win cleanly.
 */

import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";

export const appButtonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center border border-transparent bg-clip-padding font-medium whitespace-nowrap transition-colors outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 [&_svg]:pointer-events-none [&_svg]:shrink-0 text-base",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary-hover",
        outline:
          "border-border bg-background text-foreground hover:border-border-hover hover:bg-input/50 aria-expanded:bg-input/50",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary/80 aria-expanded:bg-secondary",
        ghost:
          "hover:bg-hover hover:text-foreground aria-expanded:bg-hover aria-expanded:text-foreground",
        destructive:
          "bg-destructive text-destructive-foreground hover:bg-destructive-hover focus-visible:border-destructive focus-visible:ring-ring",
        "destructive-outline":
          "border-destructive bg-destructive-surface text-destructive-surface-foreground hover:bg-destructive-surface/80",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default:
          "h-7 gap-1.5 rounded-md px-2.5 text-base has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-4",
        xs: "h-5 gap-1 rounded-md px-1.5 text-sm has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-6 gap-1 rounded-md px-2 text-sm has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-8 gap-1.5 rounded-lg px-3 text-base has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-4",
        icon: "size-7 rounded-md [&_svg:not([class*='size-'])]:size-4",
        "icon-xs": "size-5 rounded-md [&_svg:not([class*='size-'])]:size-3",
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
      className={resolvedClassName}
      {...props}
    />
  );
}

const PRESSABLE_BASE_CLASS =
  "outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring";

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
