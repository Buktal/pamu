import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

const buttonVariants = cva(
  "group/button inline-flex shrink-0 cursor-pointer items-center justify-center border border-transparent bg-clip-padding text-base font-medium whitespace-nowrap transition-colors outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:cursor-default disabled:opacity-50 aria-disabled:cursor-default aria-disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground hover:bg-primary-hover disabled:bg-surface-hover disabled:text-subtle-foreground disabled:opacity-100 aria-disabled:bg-surface-hover aria-disabled:text-subtle-foreground aria-disabled:opacity-100 aria-disabled:hover:bg-surface-hover",
        outline:
          "border-border bg-transparent text-foreground hover:border-border-hover hover:bg-hover aria-expanded:bg-hover aria-disabled:hover:border-border aria-disabled:hover:bg-transparent",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary-hover aria-expanded:bg-secondary-hover aria-disabled:hover:bg-secondary",
        ghost:
          "hover:bg-hover hover:text-foreground aria-expanded:bg-hover aria-expanded:text-foreground aria-disabled:hover:bg-transparent aria-disabled:hover:text-inherit",
        destructive:
          "bg-destructive-solid text-destructive-solid-foreground hover:bg-destructive-solid-hover focus-visible:border-ring focus-visible:ring-ring/50 disabled:bg-surface-hover disabled:text-subtle-foreground disabled:opacity-100 aria-disabled:bg-surface-hover aria-disabled:text-subtle-foreground aria-disabled:opacity-100 aria-disabled:hover:bg-surface-hover",
        "destructive-outline":
          "border-destructive/40 bg-transparent text-destructive-surface-foreground hover:border-destructive/60 hover:bg-destructive-surface aria-expanded:bg-destructive-surface aria-disabled:hover:border-destructive/40 aria-disabled:hover:bg-transparent",
        link: "text-primary-surface-foreground underline-offset-4 hover:underline aria-disabled:hover:no-underline",
      },
      size: {
        default:
          "min-h-7 gap-1.5 rounded-md px-2.5 py-1 text-base has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-4",
        xs: "relative min-h-5 gap-1 rounded-md px-1.5 py-0.5 text-sm after:absolute after:-inset-1 has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "min-h-6 gap-1 rounded-md px-2 py-0.5 text-sm has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "min-h-8 gap-1.5 rounded-lg px-3 py-1 text-base has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-4",
        "icon-xs":
          "relative size-5 rounded-md after:absolute after:-inset-1 [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-6 rounded-md [&_svg:not([class*='size-'])]:size-3.5",
        "icon-md": "size-7 rounded-md [&_svg:not([class*='size-'])]:size-4",
        "icon-lg": "size-8 rounded-lg [&_svg:not([class*='size-'])]:size-4",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

type ButtonPrimitiveProps = ButtonPrimitive.Props
type ButtonPrimitiveState = ButtonPrimitive.State

function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  const resolvedClassName =
    typeof className === "function"
      ? (state: ButtonPrimitive.State) =>
          cn(buttonVariants({ variant, size }), className(state))
      : cn(buttonVariants({ variant, size }), className)
  return (
    <ButtonPrimitive
      data-slot="button"
      data-variant={variant}
      className={resolvedClassName}
      {...props}
    />
  )
}

export {
  Button,
  ButtonPrimitive,
  buttonVariants,
  type ButtonPrimitiveProps,
  type ButtonPrimitiveState,
}
