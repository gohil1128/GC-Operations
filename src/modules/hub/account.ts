import { prisma } from "@/lib/prisma";
import { homeBusinessId } from "@/modules/auth/google";

/*
  The approved account for an address the hub vouched for, or null.

  Only in the home business. Anyone can sign up here and make a business of
  their own; the hub speaks for God's Chai's team and must not be a way into
  anybody else's books.
*/
export async function hubAccount(email: string) {
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, name: true, role: true, businessId: true, approved: true, mustChangePassword: true, lockedSections: true, sectionPinHash: true },
  });
  if (!user?.approved || user.businessId !== (await homeBusinessId(prisma))) return null;
  return user;
}

export type HubAccount = NonNullable<Awaited<ReturnType<typeof hubAccount>>>;
