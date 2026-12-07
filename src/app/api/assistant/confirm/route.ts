import { NextResponse, type NextRequest } from "next/server";
import { getScope } from "@/lib/scope";
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { unseal } from "@/modules/assistant/signing";
import { executePending } from "@/modules/assistant/execute";

/* The person tapped Confirm on a change the assistant prepared: check the seal, then run it as them. */
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const scope = await getScope();
  const body = (await req.json().catch(() => null)) as { token?: string } | null;
  let sealed;
  try {
    sealed = unseal(String(body?.token ?? ""), scope.userId, scope.businessId);
  } catch (e) {
    return NextResponse.json({ ok: false, message: e instanceof Error ? e.message : "Not valid." }, { status: 400 });
  }
  // Once only: a double tap or a replayed request must not create two invoices.
  const used = await prisma.auditLog.findFirst({ where: { businessId: scope.businessId, action: "assistant.confirm", entityId: sealed.nonce }, select: { id: true } });
  if (used) return NextResponse.json({ ok: false, message: "That change was already confirmed." }, { status: 409 });
  await writeAudit({ businessId: scope.businessId, userId: scope.userId, action: "assistant.confirm", entityType: "Assistant", entityId: sealed.nonce, diff: { kind: sealed.action.kind } });
  const result = await executePending(sealed.action, scope);
  return NextResponse.json(result, { status: result.ok ? 200 : 400 });
}
