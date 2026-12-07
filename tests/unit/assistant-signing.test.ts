import { beforeAll, describe, expect, it } from "vitest";
import { seal, unseal } from "@/modules/assistant/signing";

beforeAll(() => { process.env.AUTH_SECRET = "test-secret-test-secret-test-secret"; });

const action = { kind: "delete_invoice", invoiceId: "inv1" } as const;

describe("assistant confirmations", () => {
  it("round-trips for the person who asked", () => {
    const t = seal(action, "u1", "b1");
    expect(unseal(t, "u1", "b1").action).toEqual(action);
  });
  it("refuses a changed confirmation", () => {
    const t = seal(action, "u1", "b1");
    const [body, sig] = t.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url").toString()), a: { kind: "delete_invoice", invoiceId: "other" } })).toString("base64url");
    expect(() => unseal(`${forged}.${sig}`, "u1", "b1")).toThrow(/not valid/);
  });
  it("refuses someone else's, and an expired one", () => {
    const t = seal(action, "u1", "b1", 0);
    expect(() => unseal(seal(action, "u1", "b1"), "u2", "b1")).toThrow(/someone else/);
    expect(() => unseal(t, "u1", "b1", 16 * 60_000)).toThrow(/expired/);
  });
  it("gives every confirmation its own one-time id", () => {
    expect(unseal(seal(action, "u1", "b1"), "u1", "b1").nonce).not.toBe(unseal(seal(action, "u1", "b1"), "u1", "b1").nonce);
  });
});
