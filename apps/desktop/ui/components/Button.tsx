/**
 * Pamu design-system Button and Pressable facade over CLI-owned `@/components/ui/button`.
 */

import type { VariantProps } from "class-variance-authority";
import { cn } from "cn";
import {
  buttonVariants as appButtonVariants,
  Button,
  ButtonPrimitive,
  type ButtonPrimitiveProps,
  type ButtonPrimitiveState,
} from "@/components/ui/button";

export type AppButtonVariant = NonNullable<
  VariantProps<typeof appButtonVariants>["variant"]
>;
export type AppButtonSize = NonNullable<
  VariantProps<typeof appButtonVariants>["size"]
>;

export const BUTTON_VARIANT_DATA_ATTR = "data-variant";

const PRESSABLE_BASE_CLASS =
  "cursor-pointer outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default";

export interface ButtonProps extends ButtonPrimitiveProps {
  variant?: AppButtonVariant;
  size?: AppButtonSize;
}

export type PressableProps = ButtonPrimitiveProps;

// Unstyled accessible pressable button backed by Base UI `ButtonPrimitive`.
function Pressable({ className, ...props }: ButtonPrimitiveProps) {
  const resolvedClassName =
    typeof className === "function"
      ? (state: ButtonPrimitiveState) =>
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

export { appButtonVariants, Button, Pressable };
