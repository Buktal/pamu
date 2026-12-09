/**
 * Pamu design-system Button composition over CLI-owned `@/components/ui/button`.
 * Single source for DESIGN.md `text-ui-*` typography, icon sizing, and solid/soft destructive CTA variants
 * so feature modules never override typography or icon sizes per call site.
 */

import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { Button as UiButton } from "@/components/ui/button";
import { cn } from "@/lib/utils";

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
      default: "text-ui-control [&_svg:not([class*='size-'])]:size-3.5",
      xs: "text-ui-xs [&_svg:not([class*='size-'])]:size-3",
      sm: "text-ui-sm [&_svg:not([class*='size-'])]:size-3.5",
      lg: "text-ui-base [&_svg:not([class*='size-'])]:size-4",
      icon: "[&_svg:not([class*='size-'])]:size-4",
      "icon-xs": "[&_svg:not([class*='size-'])]:size-3",
      "icon-sm": "[&_svg:not([class*='size-'])]:size-3.5",
      "icon-lg": "[&_svg:not([class*='size-'])]:size-4",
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
