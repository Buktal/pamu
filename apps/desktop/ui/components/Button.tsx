/**
 * Pamu design-system Button and Pressable compositions over CLI-owned `@/components/ui/button`
 * and `@base-ui/react/button`.
 * Centralizes CTA button variants/sizing and unstyled interactive triggers (rows, cards, disclosures)
 * so feature code never writes raw `<button>` elements or duplicates focus-ring/disabled chrome.
 */

import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import type * as React from "react";
import { Button as UiButton } from "@/components/ui/button";

export const appButtonVariants = cva("", {
  variants: {
    variant: {
      default: "bg-primary text-primary-foreground hover:bg-primary-hover",
      outline:
        "border-border bg-background text-foreground hover:bg-surface-hover",
      secondary:
        "bg-secondary text-secondary-foreground hover:bg-surface-hover",
      ghost: "hover:bg-surface-hover hover:text-foreground",
      destructive:
        "bg-destructive text-destructive-foreground hover:bg-destructive-hover focus-visible:border-destructive focus-visible:ring-ring",
      "destructive-outline":
        "border-destructive bg-destructive-surface text-destructive-surface-foreground hover:bg-surface-hover",
      link: "text-primary underline-offset-4 hover:underline",
    },
    size: {
      default: "[&_svg:not([class*='size-'])]:size-3.5",
      xs: "",
      sm: "text-sm",
      lg: "text-base",
      icon: "",
      "icon-xs": "",
      "icon-sm": "[&_svg:not([class*='size-'])]:size-3.5",
      "icon-lg": "",
    },
  },
  defaultVariants: {
    variant: "default",
    size: "default",
  },
});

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

export const pressableVariants = cva(
  "outline-none transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      variant: {
        plain: "",
        row: "flex w-full items-center text-left",
        card: "flex flex-col rounded-xl border text-left",
      },
    },
    defaultVariants: {
      variant: "plain",
    },
  },
);

export type PressableVariant = NonNullable<
  VariantProps<typeof pressableVariants>["variant"]
>;

export interface PressableProps extends ButtonPrimitive.Props {
  variant?: PressableVariant;
}

// Renders an unstyled, accessible design-system button primitive for rows, cards, disclosures, and custom triggers.
export function Pressable({
  variant = "plain",
  type = "button",
  className,
  ...props
}: PressableProps) {
  return (
    <ButtonPrimitive
      data-slot="pressable"
      type={type}
      className={cn(pressableVariants({ variant }), className)}
      {...props}
    />
  );
}
