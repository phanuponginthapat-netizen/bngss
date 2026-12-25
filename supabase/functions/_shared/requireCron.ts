// Shared auth gate for cron-triggered edge functions.
// Accepts either:
//   1) x-cron-secret header matching the CRON_SECRET app secret, OR
//   2) a logged-in admin/director JWT (Authorization: Bearer <jwt>)
// Returns null when allowed, or a Response (401/403) to short-circuit.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { getSecret } from "./getSecret.ts";
import { secretKeys } from "./secretKeys.ts";

function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

export async function requireCronOrAdmin(
  req: Request,
  corsHeaders: Record<string, string>,
): Promise<Response | null> {
  let cronSecret = await getSecret(secretKeys.cron);
  if (!cronSecret) {
    // Auto-provision so a remixed project has a valid CRON_SECRET stored in app_secrets.
    // (pg_cron jobs still need to be reconfigured with the new value, but admin JWT keeps working.)
    try {
      const { generateCronSecret } = await import("./provisionSecrets.ts");
      const { invalidateSecretCache } = await import("./getSecret.ts");
      cronSecret = await generateCronSecret();
      invalidateSecretCache(secretKeys.cron);
    } catch { /* ignore, fall through to admin JWT path */ }
  }
  const provided = req.headers.get("x-cron-secret");
  if (cronSecret && provided && timingSafeEqualStr(provided, cronSecret)) return null;

  const authHeader = req.headers.get("Authorization") ?? "";
  if (authHeader.startsWith("Bearer ")) {
    try {
      const url = Deno.env.get("SUPABASE_URL")!;
      const anon = Deno.env.get("SUPABASE_ANON_KEY")!;
      const userClient = createClient(url, anon, {
        global: { headers: { Authorization: authHeader } },
      });
      const { data: { user } } = await userClient.auth.getUser();
      if (user) {
        const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
        const { data: roles } = await admin
          .from("user_roles")
          .select("role")
          .eq("user_id", user.id);
        const roleList = (roles ?? []).map((r: any) => r.role);
        const ok = !roleList.includes("observer") && roleList.some((r: string) =>
          r === "admin" || r === "director"
        );
        if (ok) return null;
        return new Response(JSON.stringify({ error: "Forbidden" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    } catch { /* fall through to 401 */ }
  }

  return new Response(JSON.stringify({ error: "Unauthorized" }), {
    status: 401,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
