// Server-side storage upload used as a fallback when the browser upload is
// rejected by storage RLS. Only staff (admin/director/teacher) may upload.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { makeAdmin } from "../_shared/supabaseAdmin.ts";
import { corsHeaders } from "../_shared/cors.ts";
import { ALLOWED_UPLOAD_MIME, putDriveObject } from "../_shared/driveFileStore.ts";

const ALLOWED_BUCKETS = new Set([
  "cms", "cms-images", "public-assets", "avatars", "news", "documents",
  "uploads", "covers", "certificates", "print-templates", "line-richmenu",
]);

const MAX_BYTES = 15 * 1024 * 1024;

function decodeBase64(b64: string): Uint8Array | null {
  const clean = b64.includes(",") ? b64.slice(b64.indexOf(",") + 1) : b64;
  if (!clean || clean.length > Math.ceil(MAX_BYTES / 3) * 4 + 8) return null;
  const bin = atob(clean);
  if (bin.length > MAX_BYTES) return null;
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const json = (b: unknown, status = 200) =>
    new Response(JSON.stringify(b), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

  try {
    const auth = req.headers.get("Authorization") ?? "";
    if (!auth.startsWith("Bearer ")) return json({ error: "unauthorized" }, 401);

    const admin = makeAdmin();
    const userClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: auth } }, auth: { persistSession: false } },
    );
    const { data: userData } = await userClient.auth.getUser();
    const uid = userData?.user?.id;
    if (!uid) return json({ error: "unauthorized" }, 401);

    const { data: roles, error: roleErr } = await admin.from("user_roles").select("role").eq("user_id", uid);
    if (roleErr) return json({ error: "role check failed" }, 503);
    const roleList = (roles || []).map((r: any) => String(r.role));
    const allowed = !roleList.includes("observer") && roleList.some((r: string) =>
      ["admin", "director", "teacher", "staff"].includes(r));
    if (!allowed) return json({ error: "forbidden" }, 403);
    // Only admins/directors may replace existing files; other staff can only add new files.
    const canOverwrite = roleList.some((r: string) => ["admin", "director"].includes(r));

    const body = await req.json();
    const bucket = String(body?.bucket || "");
    const path = String(body?.path || "").replace(/^\/+/, "");
    if (!bucket || !path) return json({ error: "bucket and path are required" }, 400);
    if (!ALLOWED_BUCKETS.has(bucket)) return json({ error: `bucket not allowed: ${bucket}` }, 400);
    if (path.includes("..")) return json({ error: "invalid path" }, 400);
    if (!body?.base64) return json({ error: "base64 is required" }, 400);

    const contentType = String(body?.contentType || "application/octet-stream").split(";")[0].trim().toLowerCase();
    if (!ALLOWED_UPLOAD_MIME.has(contentType)) {
      return json({ error: `Unsupported file type: ${contentType}` }, 400);
    }

    const bytes = decodeBase64(String(body.base64));
    if (!bytes) return json({ error: "ไฟล์ใหญ่เกิน 15MB" }, 413);

    const uploaded = await putDriveObject(admin, {
      bucket,
      path,
      bytes,
      contentType,
      upsert: canOverwrite && body?.upsert !== false,
    });
    const base = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
    const fallbackUrl = `${base}/functions/v1/storage-tier?action=fetch&bucket=${encodeURIComponent(bucket)}&path=${encodeURIComponent(path)}`;
    return json({ path, publicUrl: uploaded.publicUrl || fallbackUrl, driveFileId: uploaded.driveFileId });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
