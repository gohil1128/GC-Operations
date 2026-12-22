import { z } from "zod";

export const expenseSchema = z.object({
  category: z.enum(["RENT", "UTILITIES", "MARKETING", "CONTRACTOR", "INSURANCE", "EQUIPMENT", "REPAIRS", "ADMIN", "OTHER"]),
  businessDate: z.string().min(1),
  amountDollars: z.coerce.number().positive("Amount must be > 0"),
  description: z.string().optional().nullable(),
  // The picker sends "none" for no event (a select cannot hold an empty value).
  eventId: z.string().optional().nullable().transform((v) => (v && v !== "none" ? v : null)),
});
