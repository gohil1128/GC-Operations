import NextAuth from "next-auth";
import { NextResponse } from "next/server";
import { authConfig } from "@/lib/auth.config";
import { hubInsteadOfLogin, hubOpen } from "@/modules/hub/links";

// The manifest and service-worker script MUST be publicly readable: a manifest
// is fetched with credentials omitted (so an auth redirect yields login HTML and
// the app becomes uninstallable), and a SW script request is redirect:"error"
// (so a 307 fails registration). Neither contains private data.
//
// Matched EXACTLY. A prefix test would make any future route starting with
// "/offline" or "/login" (e.g. /offline-report) silently public.
const PUBLIC_EXACT = new Set([
  "/login",
  // Creating an account cannot require an account.
  "/signup",
  "/forgot-password",
  // Reached by someone who cannot sign in, so it cannot require a session.
  // The token in the query string is the credential.
  "/reset-password",
  "/manifest.webmanifest",
  "/sw.js",
  "/offline",
  "/api/auth",
  // Called by the scheduler, which has no login. It authenticates itself with
  // a bearer secret (CRON_SECRET) and fails closed without one — see the route.
  "/api/cron/scan-invoices",
  "/api/cron/sync-square",
  // The Approve / Decline buttons on a push notification. A service worker may
  // have no session; the signed, expiring ticket in the body is the credential.
  "/api/push/decision",
  // God's Chai Hub. It has no session here: a signed, one-minute pass is the
  // credential, and both refuse everything when HUB_PUBLIC_KEY is not set.
  "/api/hub/signin",
  "/api/hub/summary",
]);
// Only NextAuth's own handler legitimately needs a subtree.
const PUBLIC_PREFIXES = ["/api/auth/"];

export default NextAuth(authConfig).auth((req) => {
  const { pathname, search, searchParams } = req.nextUrl;
  // Only page visits: a form post to /login is the form itself being used.
  const visit = req.method === "GET" && !pathname.startsWith("/api/");
  if (visit && pathname === "/login") {
    const hub = hubInsteadOfLogin(searchParams);
    if (hub) return NextResponse.redirect(hub);
  }
  if (PUBLIC_EXACT.has(pathname) || PUBLIC_PREFIXES.some((p) => pathname.startsWith(p))) {
    return NextResponse.next();
  }
  if (!req.auth) {
    const hub = visit ? hubOpen(pathname + search) : null;
    if (hub) return NextResponse.redirect(hub);
    const url = new URL("/login", req.url);
    url.searchParams.set("next", pathname);
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
});

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|manifest\\.webmanifest$|sw\\.js$|offline$|.*\\.(?:png|jpg|jpeg|svg|gif|webp|ico|mp4|webm)$).*)"],
};
