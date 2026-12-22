"use client";
import * as React from "react";
import Link from "next/link";
import { UtensilsCrossed } from "lucide-react";
import { BrandLogo } from "@/components/brand-logo";

// Logo lockup at the left of the single-row header. Falls back to a mark +
// wordmark if the logo asset is missing.
export function BrandBar({ businessName }: { businessName: string }) {
  const [logoFailed, setLogoFailed] = React.useState(false);
  return (
    <Link href="/dashboard" aria-label={`${businessName}, home`} className="flex shrink-0 items-center gap-2">
      {!logoFailed ? (
        <BrandLogo alt={businessName} className="h-10 w-auto sm:h-11" onError={() => setLogoFailed(true)} />
      ) : (
        <>
          {/* brand-strong for the same reason as the rail avatar: white on the logo
              rust lands at 4.47:1, and the darker step clears 5.5:1. */}
          <div className="flex h-9 w-9 items-center justify-center rounded-full bg-brand-strong text-brand-foreground">
            <UtensilsCrossed className="h-4 w-4" />
          </div>
          <span className="hidden font-display text-sm font-semibold tracking-tight sm:block">
            {businessName}
          </span>
        </>
      )}
    </Link>
  );
}
