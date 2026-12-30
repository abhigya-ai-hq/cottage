import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/utils/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center whitespace-nowrap rounded-md text-m1-sm font-medium ring-offset-background transition-[background-color,border-color,color,opacity,transform] duration-120 ease-m1-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-40 active:scale-[0.96]",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/90 active:bg-primary/80",
        primary:
          "bg-gradient-to-b from-[hsl(var(--cottage-primary))] to-[hsl(var(--cottage-primary-strong))] text-[hsl(var(--cottage-on-primary))]/90 hover:brightness-110",
        destructive:
          "bg-gradient-to-b from-[hsl(var(--cottage-error))] to-[hsl(var(--cottage-error)/0.8)] text-destructive-onFilled hover:brightness-110",
        outline:
          "border border-[hsl(var(--cottage-secondary))]/30 bg-transparent text-foreground hover:border-[hsl(var(--cottage-primary))]/80 hover:bg-[hsl(var(--cottage-primary-container))]/60 dark:border-[hsl(var(--cottage-secondary))]/20 dark:hover:border-[hsl(var(--cottage-primary))]/60",
        secondary:
          "bg-gradient-to-b from-[hsl(var(--cottage-secondary-container))] to-[hsl(var(--cottage-secondary-container)/0.6)] text-[hsl(var(--cottage-secondary-700))] hover:brightness-110 dark:from-[hsl(var(--cottage-secondary-container))] dark:to-[hsl(var(--cottage-secondary-container)/0.4)] dark:text-[hsl(var(--cottage-on-secondary))]",
        ghost:
          "text-foreground hover:bg-[hsl(var(--cottage-secondary-container))] dark:hover:bg-[hsl(var(--cottage-primary))]/15 dark:hover:text-foreground",
        link: "rounded-none text-[hsl(var(--cottage-primary))] underline-offset-4 hover:underline"
      },
      size: {
        default: "h-10 px-4 py-2",
        sm: "h-9 rounded-md px-3",
        lg: "h-11 rounded-md px-8",
        icon: "h-10 w-10"
      }
    },
    defaultVariants: {
      variant: "default",
      size: "default"
    }
  }
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, onClick, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";

    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        onClick={onClick}
        {...props}
      />
    );
  }
);
Button.displayName = "Button";

// eslint-disable-next-line react-refresh/only-export-components
export { Button, buttonVariants };
