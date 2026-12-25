// Cleanup orphaned storage files
// - For each bucket, list objects
// - Check if object name/URL is referenced in any known table column
// - If unreferenced AND older than minAgeDays → delete (or report in dry-run)
import { createClient } from "npm:@supabase/supabase-js@2.49.1";
import { corsHeaders } from "../_shared/cors.ts";

// Bucket → list of (table, column) where its URL/path may be referenced.
// Conservative: only buckets we know. Unknown buckets are skipped.
const REFERENCE_MAP: Record<string, Array<{ table: string; column: string; isArray?: boolean }>> = {
  "profile-images": [
    { table: "profiles", column: "avatar_url" },
    { table: "profiles", column: "avatar_full_url" },
    { table: "profiles", column: "cover_photo_url" },
    { table: "profiles", column: "cover_thumb_url" },
    { table: "profiles", column: "signature_url" },
  ],
  "asset-photos": [
    { table: "assets", column: "photo_url" },
    { table: "assets", column: "photos", isArray: true },
  ],
  "pp5-files": [
    { table: "pp5_files", column: "file_path" },
    { table: "pp5_files", column: "file_url" },
  ],
  "pp6-files": [
    { table: "pp6_files", column: "file_path" },
    { table: "pp6_files", column: "file_url" },
  ],
  "eform-attachments": [{ table: "eform_attachments", column: "file_path" }],
  "document-files": [
    { table: "documents", column: "file_url" },
    { table: "documents", column: "file_urls", isArray: true },
    { table: "document_recipients", column: "reply_file_url" },
    { table: "document_recipients", column: "reply_file_urls", isArray: true },
  ],
  "home-visit-photos": [{ table: "home_visits", column: "photo_urls", isArray: true }],
  "face-photos": [
    { table: "students", column: "photo_url" },
    { table: "student_face_descriptors", column: "face_image" },
    { table: "personnel_face_descriptors", column: "face_image" },
    { table: "face_scan_logs", column: "captured_face_url" },
    { table: "facegate_broadcast_media", column: "storage_path" },
  ],
  "pa-files": [{ table: "pa_agreements", column: "pdf_file_url" }],
  "garbage-images": [{ table: "garbage_rewards", column: "image_url" }],
  "ict-loan-photos": [
    { table: "ict_loans", column: "borrow_photo_url" },
    { table: "ict_loans", column: "return_photo_url" },
  ],
  // cms-images skipped: referenced inside rich-text HTML, hard to detect safely
};

function matchesExactPath(ref: string, objPath: string): boolean {
  if (ref === objPath) return true;
  let decodedRef = ref;
  try { decodedRef = decodeURIComponent(ref); } catch { /* keep raw */ }
  const cleanRef = decodedRef.split("?")[0].split("#")[0];
  return cleanRef === objPath || cleanRef.endsWith(`/${objPath}`);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;

    // AuthZ: admin/director only
    const authHeader = req.headers.get("Authorization") ?? "";
    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: userData } = await userClient.auth.getUser();
    const uid = userData?.user?.id;
    if (!uid) return json({ error: "Unauthorized" }, 401);

    const admin = createClient(supabaseUrl, serviceKey);
    const { data: roles, error: roleErr } = await admin
      .from("user_roles")
      .select("role")
      .eq("user_id", uid);
    if (roleErr) return json({ error: "role_lookup_failed" }, 500);
    const roleList = (roles ?? []).map((r: any) => r.role);
    const allowed = !roleList.includes("observer") && roleList.some((r: string) => ["admin", "director"].includes(r));
    if (!allowed) return json({ error: "Forbidden" }, 403);

    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    const dryRun: boolean = body.dryRun !== false; // default true
    const minAgeDays: number = Math.max(0, Number(body.minAgeDays ?? 7));
    const onlyBucket: string | undefined = body.bucket;

    const cutoff = Date.now() - minAgeDays * 86400_000;
    const buckets = onlyBucket ? [onlyBucket] : Object.keys(REFERENCE_MAP);

    const report: any[] = [];
    let anyDeleteError = false;

    for (const bucket of buckets) {
      const refs = REFERENCE_MAP[bucket];
      if (!refs) {
        report.push({ bucket, skipped: "unknown bucket" });
        continue;
      }

      // Load ALL referenced values for this bucket deterministically; FAIL CLOSED on any error.
      const referenced = new Set<string>();
      for (const { table, column, isArray } of refs) {
        for (let from = 0; ; from += 1000) {
          const { data, error } = await admin
            .from(table)
            .select(column)
            .not(column, "is", null)
            .order("id", { ascending: true })
            .range(from, from + 999);
          if (error) throw new Error(`Failed reading references ${table}.${column}: ${error.message}`);
          if (!data) throw new Error(`Reference query returned no data for ${table}.${column}`);
          for (const row of data) {
            const v = (row as any)[column];
            if (isArray && Array.isArray(v)) {
              for (const item of v) {
                if (typeof item === "string" && item.length > 0) referenced.add(item);
              }
            } else if (typeof v === "string" && v.length > 0) {
              referenced.add(v);
            }
          }
          if (data.length < 1000) break;
        }
      }

      // List all objects in bucket recursively (paginated); FAIL CLOSED on any error.
      const objects: Array<{ name: string; created_at: string; size: number }> = [];
      const visited = new Set<string>();
      async function listPrefix(prefix: string) {
        if (visited.has(prefix)) return;
        visited.add(prefix);
        let offset = 0;
        while (true) {
          const { data, error } = await admin.storage.from(bucket).list(prefix, {
            limit: 1000,
            offset,
            sortBy: { column: "name", order: "asc" },
          });
          if (error) throw new Error(`Failed listing ${bucket}/${prefix}: ${error.message}`);
          if (!data) throw new Error(`Storage list returned no data for ${bucket}/${prefix}`);
          for (const o of data) {
            if (!o.name) continue;
            const fullPath = prefix ? `${prefix}/${o.name}` : o.name;
            if (o.id) {
              objects.push({
                name: fullPath,
                created_at: (o as any).created_at ?? "",
                size: Number((o.metadata as any)?.size ?? 0),
              });
            } else {
              await listPrefix(fullPath);
            }
          }
          if (data.length < 1000) break;
          offset += 1000;
        }
      }
      await listPrefix("");

      const refList = Array.from(referenced);
      const orphans: typeof objects = [];
      for (const obj of objects) {
        const isReferenced = refList.some((ref) => matchesExactPath(ref, obj.name));
        const age = obj.created_at ? Date.parse(obj.created_at) : NaN;
        if (!isReferenced && (isNaN(age) || age < cutoff)) {
          orphans.push(obj);
        }
      }

      let deleted = 0;
      const deleteErrors: string[] = [];
      if (!dryRun && orphans.length > 0) {
        // Delete in chunks of 100
        for (let i = 0; i < orphans.length; i += 100) {
          const chunk = orphans.slice(i, i + 100).map((o) => o.name);
          const { error } = await admin.storage.from(bucket).remove(chunk);
          if (error) {
            anyDeleteError = true;
            deleteErrors.push(error.message);
          } else {
            deleted += chunk.length;
          }
        }
      }

      report.push({
        bucket,
        total_files: objects.length,
        referenced_count: referenced.size,
        orphan_count: orphans.length,
        orphan_size_bytes: orphans.reduce((s, o) => s + (o.size ?? 0), 0),
        deleted,
        ...(deleteErrors.length ? { delete_errors: deleteErrors } : {}),
        sample: orphans.slice(0, 10).map((o) => o.name),
      });
    }

    return json({
      success: !anyDeleteError,
      dry_run: dryRun,
      min_age_days: minAgeDays,
      ran_at: new Date().toISOString(),
      report,
    }, anyDeleteError ? 500 : 200);
  } catch (e: any) {
    return json({ error: String(e?.message ?? e) }, 500);
  }
});

function json(b: unknown, status = 200) {
  return new Response(JSON.stringify(b), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
