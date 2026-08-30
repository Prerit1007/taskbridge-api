import { describe, expect, it } from "vitest";
import { ForbiddenError, UnauthenticatedError } from "../../src/domain/errors";
import {
  MAX_SCOPES,
  MAX_SCOPE_LENGTH,
  TRANSACTIONS_ADMIN_SCOPE,
  assertCanActOnUser,
  requireValidActor,
  type AuthContext,
} from "../../src/domain/requestContext";
import { ACTOR_A, ACTOR_ADMIN, USER_A, USER_B } from "../support/fakes";

const selfActor: AuthContext = { actorId: ACTOR_A, userId: USER_A, scopes: [] };
const adminActor: AuthContext = {
  actorId: ACTOR_ADMIN,
  userId: USER_B,
  scopes: [TRANSACTIONS_ADMIN_SCOPE],
};

describe("requireValidActor", () => {
  it("returns the identity when it is well-formed", () => {
    expect(requireValidActor(selfActor)).toEqual(selfActor);
  });

  it("accepts an actor holding the admin scope", () => {
    expect(requireValidActor(adminActor).scopes).toEqual([TRANSACTIONS_ADMIN_SCOPE]);
  });

  it.each(["not-a-uuid", "", "svc-reconciler", "0190a1b2-c3d4-7e00-8f00"])(
    "refuses the malformed actorId %o",
    (actorId) => {
      // A non-UUID actorId would otherwise travel as far as the `deleted_by` UUID
      // column and surface as a 500 rather than an authentication failure.
      expect(() => requireValidActor({ ...selfActor, actorId })).toThrowError(
        UnauthenticatedError,
      );
    },
  );

  it.each(["not-a-uuid", "", "12345"])("refuses the malformed userId %o", (userId) => {
    expect(() => requireValidActor({ ...selfActor, userId })).toThrowError(UnauthenticatedError);
  });

  it("refuses a scope containing unexpected characters", () => {
    expect(() => requireValidActor({ ...selfActor, scopes: ["transactions:ADMIN"] })).toThrowError(
      UnauthenticatedError,
    );
  });

  it("refuses an over-long scope", () => {
    expect(() =>
      requireValidActor({ ...selfActor, scopes: ["a".repeat(MAX_SCOPE_LENGTH + 1)] }),
    ).toThrowError(UnauthenticatedError);
  });

  it("refuses an unreasonable number of scopes", () => {
    const scopes = Array.from({ length: MAX_SCOPES + 1 }, (_unused, index) => `scope-${index}`);
    expect(() => requireValidActor({ ...selfActor, scopes })).toThrowError(UnauthenticatedError);
  });

  it("refuses an unknown extra field, which suggests a mismatched issuer", () => {
    const actor: AuthContext & { readonly impersonating?: string } = {
      ...selfActor,
      impersonating: USER_B,
    };
    expect(() => requireValidActor(actor)).toThrowError(UnauthenticatedError);
  });

  it("does not leak the offending identity in the error message", () => {
    try {
      requireValidActor({ ...selfActor, actorId: "svc-reconciler" });
      expect.unreachable("expected an UnauthenticatedError");
    } catch (error: unknown) {
      if (!(error instanceof UnauthenticatedError)) {
        throw error;
      }
      expect(error.message).not.toContain("svc-reconciler");
      expect(error.code).toBe("UNAUTHENTICATED");
    }
  });
});

describe("assertCanActOnUser", () => {
  it("permits a caller acting on their own transactions", () => {
    expect(() => assertCanActOnUser(selfActor, USER_A)).not.toThrow();
  });

  it("permits an admin acting on someone else's transactions", () => {
    expect(() => assertCanActOnUser(adminActor, USER_A)).not.toThrow();
  });

  it("refuses an authenticated caller who is not entitled to the target user", () => {
    expect(() => assertCanActOnUser(selfActor, USER_B)).toThrowError(ForbiddenError);
  });

  it("refuses a caller holding an unrelated scope", () => {
    expect(() => assertCanActOnUser({ ...selfActor, scopes: ["tasks:read"] }, USER_B)).toThrowError(
      ForbiddenError,
    );
  });

  it("does not leak the target user id in the error message", () => {
    try {
      assertCanActOnUser(selfActor, USER_B);
      expect.unreachable("expected a ForbiddenError");
    } catch (error: unknown) {
      if (!(error instanceof ForbiddenError)) {
        throw error;
      }
      expect(error.message).not.toContain(USER_B);
      expect(error.code).toBe("FORBIDDEN");
    }
  });
});
