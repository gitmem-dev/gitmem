import { describe, expect, it } from "vitest";
import { isPermissionDenied, keyRole, permissionAdvice } from "../../../src/services/store-permission.js";

const jwt = (payload: object) => `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;

describe("store permission errors (GIT-133)", () => {
  it("recognises 42501 and nothing else", () => {
    expect(isPermissionDenied('{"code":"42501","message":"permission denied for table gitmem_learnings"}')).toBe(true);
    expect(isPermissionDenied('{"code":"PGRST205"}')).toBe(false);
    expect(isPermissionDenied("401 Invalid API key")).toBe(false);
  });

  it("reads the role from every kind of Supabase key", () => {
    expect(keyRole(jwt({ role: "service_role" }))).toBe("service_role");
    expect(keyRole(jwt({ role: "anon" }))).toBe("anon");
    expect(keyRole("sb_secret_x")).toBe("service_role");
    expect(keyRole("sb_publishable_x")).toBe("anon");
    for (const key of ["", "abc", "a.b.c", jwt({})]) expect(keyRole(key)).toBeNull();
  });

  it("sends a wrong key to the dashboard and everything else to the setup SQL, without showing the key", () => {
    for (const key of [jwt({ role: "anon" }), "sb_publishable_x"]) {
      expect(permissionAdvice(key)).toContain("not the service_role key");
      expect(permissionAdvice(key)).not.toContain("npx gitmem-mcp setup");
      expect(permissionAdvice(key)).not.toContain(key);
    }
    for (const key of [jwt({ role: "service_role" }), "sb_secret_x", "unknown"]) {
      expect(permissionAdvice(key)).toContain("npx gitmem-mcp setup");
    }
  });
});
