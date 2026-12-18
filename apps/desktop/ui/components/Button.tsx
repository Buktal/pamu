/**
 * Pamu design-system Button and Pressable compositions over CLI-owned `@/components/ui/button`
 * and `@base-ui/react/button`.
 * Centralizes CTA button variants/sizing and unstyled interactive triggers (rows, cards, disclosures)
 * so feature code never writes raw `<button>` elements or duplicates focus-ring and transition chrome.
 */

import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import type * as React from "react";
import { Button as UiButton } from "@/components/ui/button";

export const appButtonVariants = cva(
  "transition-colors active:not-aria-[haspopup]:translate-y-0 text-base",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary-hover",
        outline:
          "border-border bg-background text-foreground hover:border-border-hover hover:bg-input/50 aria-expanded:bg-input/50 dark:border-border dark:bg-background dark:hover:border-border-hover dark:hover:bg-input/50",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary/80 aria-expanded:bg-secondary",
        ghost:
          "hover:bg-hover hover:text-foreground aria-expanded:bg-hover aria-expanded:text-foreground dark:hover:bg-hover",
        destructive:
          "bg-destructive text-destructive-foreground hover:bg-destructive-hover focus-visible:border-destructive focus-visible:ring-ring dark:bg-destructive dark:text-destructive-foreground dark:hover:bg-destructive-hover",
        "destructive-outline":
          "border-destructive bg-destructive-surface text-destructive-surface-foreground hover:bg-destructive-surface/80 dark:border-destructive dark:bg-destructive-surface dark:text-destructive-surface-foreground dark:hover:bg-destructive-surface/80",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default:
          "h-7 rounded-md px-2.5 text-base [&_svg:not([class*='size-'])]:size-4",
        xs: "h-5 rounded-md px-1.5 text-sm [&_svg:not([class*='size-'])]:size-3",
        sm: "h-6 rounded-md px-2 text-sm [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-8 rounded-lg px-3 text-base [&_svg:not([class*='size-'])]:size-4",
        icon: "size-7 rounded-md [&_svg:not([class*='size-'])]:size-4",
        "icon-xs": "size-5 rounded-md [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-6 rounded-md [&_svg:not([class*='size-'])]:size-3.5",
        "icon-lg": "size-8 rounded-lg [&_svg:not([class*='size-'])]:size-4",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

type UiButtonProps = React.ComponentProps<typeof UiButton>;
export type AppButtonVariant = NonNullable<
  VariantProps<typeof appButtonVariants>["variant"]
>;
export type AppButtonSize = NonNullable<
  VariantProps<typeof appButtonVariants>["size"]
>;

export interface ButtonProps extends Omit<UiButtonProps, "variant" | "size"> {
  variant?: AppButtonVariant;
  size?: AppButtonSize;
}

// Maps Pamu semantic button variants to their closest CLI-owned primitive variant.
function mapToPrimitiveVariant(
  variant: AppButtonVariant,
): UiButtonProps["variant"] {
  if (variant === "destructive-outline") return "outline";
  return variant;
}

// Renders a DESIGN.md-aligned button with consistent UI font scale and icon sizing.
export function Button({
  variant = "default",
  size = "default",
  className,
  ...props
}: ButtonProps) {
  return (
    <UiButton
      variant={mapToPrimitiveVariant(variant)}
      size={size}
      className={cn(appButtonVariants({ variant, size }), className)}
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
