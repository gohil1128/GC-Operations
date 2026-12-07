import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/*
  A change the assistant has prepared, sealed so the browser can hand it back
  on "Confirm" without being able to alter it.

  The assistant never writes anything itself. A write tool returns one of
  these; the person sees what it will do and taps Confirm; only then does the
  confirm route run it — as that person, through the same server action the
  page would use, with that action's own permission check. The seal ties it to
  the person who asked and expires after fifteen minutes.
*/
export type PendingAction =
  | { kind: "create_invoice"; supplierId: string; invoiceDate: string; subtotal: number; gst: number; pst: number; category: string | null; eventId: string | null; invoiceNumber: string | null; memo: string | null }
  | { kind: "delete_invoice"; invoiceId: string }
  | { kind: "add_sales_day"; date: string; netSales: number; tax: number; tips: number; transactions: number; eventId: string | null }
  | { kind: "create_employee"; name: string; position: string; hourlyRate: number; email: string | null }
  | { kind: "invite_team_member"; name: string; email: string; role: "OWNER" | "MANAGER" | "STAFF" };

type Sealed = { a: PendingAction; u: string; b: string; exp: number; n: string };

const TTL_MS = 15 * 60_000;

function key() {
  const secret = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("AUTH_SECRET is not set.");
  return createHmac("sha256", secret).update("gc-assistant:confirm").digest();
}
const b64u = (b: Buffer) => b.toString("base64url");

export function seal(action: PendingAction, userId: string, businessId: string, now = Date.now()): string {
  const body = b64u(Buffer.from(JSON.stringify({ a: action, u: userId, b: businessId, exp: now + TTL_MS, n: randomBytes(9).toString("base64url") } satisfies Sealed)));
  const sig = b64u(createHmac("sha256", key()).update(body).digest());
  return `${body}.${sig}`;
}

/** The action, and a one-time id so the same confirmation cannot be run twice. */
export function unseal(token: string, userId: string, businessId: string, now = Date.now()): { action: PendingAction; nonce: string } {
  const [body, sig] = String(token).split(".");
  if (!body || !sig) throw new Error("That confirmation is not valid.");
  const want = createHmac("sha256", key()).update(body).digest();
  const got = Buffer.from(sig, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new Error("That confirmation is not valid.");
  const s = JSON.parse(Buffer.from(body, "base64url").toString()) as Sealed;
  if (s.u !== userId || s.b !== businessId) throw new Error("That confirmation belongs to someone else.");
  if (s.exp < now) throw new Error("That confirmation has expired. Ask the assistant again.");
  return { action: s.a, nonce: s.n };
}
