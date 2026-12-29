/**
 * What to do when the store answers "permission denied" (Postgres 42501, GIT-133).
 *
 * Two causes a person can fix, with different fixes:
 *   - setup.sql was applied before it contained GRANT statements, on a Supabase
 *     project created since 2026-05-30. Those projects no longer give the API
 *     roles access to new tables.
 *   - the configured key is not the service_role key.
 */

/** Whether a store error means the key's role may not do what was asked. */
export function isPermissionDenied(message: string): boolean {
  return /\b42501\b/.test(message);
}

/** The role a Supabase key carries, or null when the key does not say. */
export function keyRole(key: string): string | null {
  if (key.startsWith("sb_secret_")) return "service_role";
  if (key.startsWith("sb_publishable_")) return "anon";
  try {
    const payload = JSON.parse(Buffer.from(key.split(".")[1] ?? "", "base64url").toString("utf-8"));
    return typeof payload.role === "string" ? payload.role : null;
  } catch {
    return null;
  }
}

/** One line a person can act on. Never contains any part of the key. */
export function permissionAdvice(key: string): string {
  const role = keyRole(key);
  if (role !== null && role !== "service_role") {
    return (
      `the configured Supabase key is not the service_role key (its role is "${role}"). ` +
      "Set SUPABASE_SERVICE_ROLE_KEY to the service_role (secret) key from the Supabase dashboard"
    );
  }
  return (
    "the GitMem tables exist but the service role has no permission on them. " +
    "Run the current setup SQL again: `npx gitmem-mcp setup` prints it, paste it into the Supabase SQL Editor. " +
    "It is safe to run again and now includes the GRANT statements"
  );
}
