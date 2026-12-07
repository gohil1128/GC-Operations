# God's Chai Operations

Next.js 15 App Router, React 19, Prisma 5 + Postgres, deployed on Vercel. Used
mostly as an installed phone app.

## Design rules (always follow)

Read `docs/DESIGN-RULES.md` before any UI change. In short:

1. **Concentric radius:** inner = outer − border − padding; past half the outer radius, the inner element is independent (~half the outer, or its own shape).
2. **4-point spacing:** padding, margin and gap in multiples of 4px. No half steps or odd pixels.
3. **Three-layer depth:** raised surfaces use `shadow-depth-1/2/3` (ambient + contact + edge highlight).
4. **Surface elevation:** background → card → elevated → overlay, each lighter.
5. **60:30:10 colour:** background 60, cards 30, accent 10, and the accent is for actions only.

Also standing preferences from the owner: minimal and subtle, data first, edge to
edge on phones, no heavy outlines or bulky label/value tables, gains green and
losses red.
