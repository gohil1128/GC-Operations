# Design rules

The fundamentals every screen in this app follows. Source: Shiv (@shiv.remastered),
Instagram reel https://www.instagram.com/reel/DgnCFaVy5Zi/ (Dec 6, 2026), plus Harsh's
nested-corners rule from Nov 29. "Good UI design isn't always about creativity.
Sometimes, it's about getting the fundamentals right." Same components, very
different result.

## 1. Concentric border radius

Inner radius = outer radius − border width − padding, so nested corners stay
parallel. If border + padding is more than half the outer radius, stop
subtracting: the inner element is independent — start around half the outer
radius, then use its own intended radius if space allows (pills and circles keep
their shape). Never reuse the parent's radius on a child that sits in its corner.

- Menus: 24 outer, 1 border, 8 padding → items 15px.
- Selects: 24 / 1 / 4 → items 19px.
- `scripts/radius-audit.cjs` measures every nested pair in the running app.

## 2. 4-point spacing

Padding, margin and gap are multiples of 4px: Tailwind steps 1, 2, 3, 4, 5, 6, 8,
10… (4, 8, 12, 16, 20, 24, 32, 40px). No half steps (`p-1.5`, `gap-2.5`,
`mt-0.5`) and no arbitrary odd pixels (`py-[11px]`) for spacing. Positioning
offsets of absolutely placed decorations (`top-0.5`) are not spacing and are
exempt.

## 3. Three-layer depth

A raised surface gets three shadows together, never one:
ambient (wide, soft, low alpha) + contact (tight, under the edge) + edge
highlight (1px inset top line of light). Tokens: `shadow-depth-1` (cards and
tiles), `shadow-depth-2` (menus, popovers), `shadow-depth-3` (dialogs, the dock,
floating bars). Full-width phone sections are flat by design and carry none.

## 4. Surface elevation

Hierarchy comes from progressively lighter surfaces, not extra shadows:
`background` (base) → `card` (primary) → `elevated` (menus, popovers, tiles that
sit on a card) → `overlay` (dialogs, sheets). In dark mode each step is lighter
than the one below it too.

## 5. 60 : 30 : 10 colour

60% dominant background, 30% secondary (cards, structure), 10% accent — and the
accent (marigold/rust `highlight`) is reserved for actions: primary buttons, the
active tab, the thing to tap. Data, decoration and status are not actions: they
use foreground tones, and gains/losses use green/red.
