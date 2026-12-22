import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

// Status pills — fully rounded, tinted background with its own darker
// foreground, per the design system's badge scale.
const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full border px-3 py-1 text-2xs font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2",
  {
    variants: {
      variant: {
        // Ink, not the accent: a badge says what something is, it is not a button.
        default: "border-transparent bg-foreground/[0.08] text-foreground",
        secondary: "border-transparent bg-secondary text-secondary-foreground",
        destructive: "border-transparent bg-destructive text-destructive-foreground",
        outline: "border-border text-foreground",
        success: "border-transparent bg-success-muted text-success",
        warning: "border-transparent bg-warning-muted text-warning",
        danger: "border-transparent bg-destructive-muted text-destructive",
        muted: "border-transparent bg-muted text-muted-foreground",
        brand: "border-transparent bg-brand/10 text-brand-ink",
        amber: "border-transparent bg-amber/20 text-amber-foreground",
      },
    },
    defaultVariants: { variant: "default" },
  }
);

export interface BadgeProps extends React.HTMLAttributes<HTMLDivElement>, VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return <div className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge, badgeVariants };
