import { formatPercent } from "@/lib/money";

// Donut of item-category share, drawn as stacked SVG arcs (design 1a).
type Slice = { category: string; sharePct: number };

const R = 60;
const C = 2 * Math.PI * R; // ≈377, matching the mockup's dash arithmetic
const STROKES = ["hsl(var(--chart-ink))", "hsl(var(--amber))", "hsl(var(--brand))", "hsl(var(--muted-foreground))", "hsl(var(--border))"];
const GAP = 2;

/*
  The four biggest categories and everything else, always the whole ring: the
  fifth onwards used to be left off, so the legend stopped short of 100% beside
  a grey arc nothing explained.
*/
export function ItemMixDonut({ slices, totalQty }: { slices: Slice[]; totalQty: number }) {
  const sold = slices.filter((s) => s.sharePct > 0);
  const rest = sold.slice(4);
  const top = rest.length > 1 ? [...sold.slice(0, 4), { category: "Everything else", sharePct: rest.reduce((a, s) => a + s.sharePct, 0) }] : sold;
  let offset = 0;
  const arcs = top.map((s, i) => {
    const len = (s.sharePct / 100) * C;
    const arc = { len: Math.max(1, len - (top.length > 1 ? GAP : 0)), offset, stroke: STROKES[i] };
    offset += len;
    return arc;
  });

  return (
    <>
      <div className="relative mt-4 grid place-items-center">
        <svg width="150" height="150" viewBox="0 0 150 150" aria-hidden>
          {arcs.map((a, i) => (
            <circle
              key={i}
              cx="75" cy="75" r={R} fill="none"
              // Square ends: round caps ran each arc over its neighbours, so a
              // small slice looked half as big again as it was.
              stroke={a.stroke} strokeWidth="14"
              strokeDasharray={`${a.len} ${C}`}
              strokeDashoffset={-a.offset}
              transform="rotate(-90 75 75)"
            />
          ))}
        </svg>
        <div className="absolute text-center">
          <div className="display-num text-3xl font-semibold">{totalQty.toLocaleString()}</div>
          <div className="text-2xs text-muted-foreground">items</div>
        </div>
      </div>
      <p className="mt-4 text-2xs text-muted-foreground">Share of item sales</p>
      <ul className="mt-1 space-y-2 text-sm">
        {top.map((s, i) => (
          <li key={s.category} className="flex items-center gap-2">
            <span aria-hidden className="h-2 w-2 shrink-0 rounded-full ring-1 ring-inset ring-foreground/25" style={{ background: STROKES[i] }} />
            <span className="min-w-0 flex-1 truncate text-xs">{s.category}</span>
            <span className="num text-xs font-semibold">{formatPercent(s.sharePct, s.sharePct < 1 ? 1 : 0)}</span>
          </li>
        ))}
      </ul>
    </>
  );
}
