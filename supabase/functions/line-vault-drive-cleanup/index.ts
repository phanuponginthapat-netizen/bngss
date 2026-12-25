// Processes public.line_vault_drive_trash: permanently deletes queued Google
// Drive files. Runs via pg_cron every 5 minutes. Also supports ?scan=1 to
// sweep the LineVault Drive folder tree for orphans (files whose IDs are no
// longer referenced by any line_vault_items row) and enqueue them.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders } from "../_shared/cors.ts";
import { deleteFile, driveFetch } from "../_shared/googleDrive.ts";
import { getSecret } from "../_shared/getSecret.ts";
import { timingSafeEqualStr } from "../_shared/callerAuth.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
  const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const CRON_SECRET = (await getSecret("CRON_SECRET").catch(() => null)) || "";

  // Allow: cron header, or admin JWT
  const providedCron = req.headers.get("x-cron-secret") || "";
  const cronOk = Boolean(CRON_SECRET && providedCron && timingSafeEqualStr(providedCron, CRON_SECRET));
  const admin = createClient(SUPABASE_URL, SERVICE);
  if (!cronOk) {
    const auth = req.headers.get("Authorization") || "";
    if (!auth.startsWith("Bearer ")) {
      return json({ error: "unauthorized" }, 401);
    }
    const userClient = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: auth } },
    });
    const { data: userRes } = await userClient.auth.getUser();
    const uid = userRes?.user?.id;
    if (!uid) return json({ error: "unauthorized" }, 401);
    const { data: roles, error: roleErr } = await admin.from("user_roles").select("role").eq("user_id", uid);
    if (roleErr) return json({ error: "role_lookup_failed" }, 500);
    const roleList = (roles || []).map((r: any) => r.role);
    const isAdmin = !roleList.includes("observer") && roleList.some((r: string) => ["admin", "director"].includes(r));
    if (!isAdmin) return json({ error: "admin_required" }, 403);
  }

  const url = new URL(req.url);
  const doScan = url.searchParams.get("scan") === "1";

  const stats: any = { processed: 0, failed: 0, scanned_orphans: 0 };

  // ---- Optional scan for orphan Drive files ----
  if (doScan) {
    try {
      // Collect all folder ids under Drive roots configured on groups + default "LineVault" tree
      const { data: groups, error: grpErr } = await admin
        .from("line_vault_groups")
        .select("drive_folder_id, drive_root_folder_id");
      if (grpErr) throw new Error(`line_vault_groups read failed: ${grpErr.message}`);
      const roots = new Set<string>();
      for (const g of (groups || [])) {
        if (g.drive_folder_id) roots.add(g.drive_folder_id);
        if (g.drive_root_folder_id) roots.add(g.drive_root_folder_id);
      }
      // Also search the default "LineVault" tree by name
      const defaultRootRes = await driveFetch(
        `/drive/v3/files?q=${encodeURIComponent(
          "mimeType='application/vnd.google-apps.folder' and name='LineVault' and 'root' in parents and trashed=false",
        )}&fields=files(id,name)&pageSize=5`,
      );
      if (defaultRootRes.ok) {
        const dj = await defaultRootRes.json();
        for (const f of (dj.files || [])) roots.add(f.id);
      }

      const knownIds = new Set<string>();
      let from = 0;
      const pageSize = 1000;
      while (true) {
        const { data, error } = await admin
          .from("line_vault_items")
          .select("drive_file_id")
          .not("drive_file_id", "is", null)
          .order("id", { ascending: true })
          .range(from, from + pageSize - 1);
        if (error) throw new Error(`line_vault_items pagination failed: ${error.message}`);
        if (!data) throw new Error("line_vault_items pagination returned no data");
        for (const r of data) knownIds.add((r as any).drive_file_id);
        if (data.length < pageSize) break;
        from += pageSize;
      }

      // Recursively list files under each root
      async function walk(folderId: string) {
        let pageToken: string | undefined;
        while (true) {
          const q = `'${folderId}' in parents and trashed=false`;
          const usp = new URLSearchParams({
            q,
            fields: "nextPageToken, files(id,name,mimeType,createdTime)",
            pageSize: "1000",
          });
          if (pageToken) usp.set("pageToken", pageToken);
          const res = await driveFetch(`/drive/v3/files?${usp}`);
          if (!res.ok) throw new Error(`Drive list failed [${res.status}]`);
          const j = await res.json();
          for (const f of (j.files || [])) {
            if (f.mimeType === "application/vnd.google-apps.folder") {
              await walk(f.id);
            } else if (!knownIds.has(f.id)) {
              // Only orphan-queue files older than 10 minutes to avoid racing fresh uploads
              const age = Date.now() - Date.parse(f.createdTime || "");
              if (Number.isFinite(age) && age > 10 * 60_000) {
                const { error: insErr } = await admin.from("line_vault_drive_trash")
                  .insert({ drive_file_id: f.id, status: "pending" });
                if (!insErr) stats.scanned_orphans++;
                else console.error("[scan insert]", insErr.message);
              }
            }
          }
          pageToken = j.nextPageToken;
          if (!pageToken) break;
        }
      }
      for (const root of roots) {
        await walk(root);
      }
    } catch (e: any) {
      console.error("[scan]", e);
      return json({ ok: false, error: e?.message || "scan_failed", ...stats }, 500);
    }
  }

  // ---- Process pending trash queue ----
  const { data: pending, error: pendingErr } = await admin
    .from("line_vault_drive_trash")
    .select("id, drive_file_id, attempts")
    .eq("status", "pending")
    .lt("attempts", 5)
    .order("created_at", { ascending: true })
    .limit(200);
  if (pendingErr) {
    return json({ ok: false, error: pendingErr.message, ...stats }, 500);
  }

  for (const row of (pending || [])) {
    try {
      await deleteFile(row.drive_file_id);
      const { error: uErr } = await admin.from("line_vault_drive_trash")
        .update({ status: "deleted", processed_at: new Date().toISOString() })
        .eq("id", row.id);
      if (uErr) throw uErr;
      stats.processed++;
    } catch (e: any) {
      const msg = String(e?.message || e);
      const isGone = /404|not\s*found/i.test(msg);
      await admin.from("line_vault_drive_trash").update({
        status: isGone ? "gone" : "pending",
        attempts: (row.attempts ?? 0) + 1,
        last_error: msg.slice(0, 500),
        processed_at: isGone ? new Date().toISOString() : null,
      }).eq("id", row.id);
      if (!isGone) stats.failed++;
    }
  }

  return json({ ok: stats.failed === 0, ...stats }, stats.failed > 0 ? 500 : 200);
});

function json(b: unknown, status = 200) {
  return new Response(JSON.stringify(b), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
