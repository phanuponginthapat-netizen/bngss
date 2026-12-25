import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders } from "../_shared/cors.ts";
import { deleteFile } from "../_shared/googleDrive.ts";

// Admin-only: delete a vault item and its underlying storage (Drive + bucket).
serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  try {
    const authHeader = req.headers.get("Authorization") || "";
    if (!authHeader.startsWith("Bearer ")) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
    const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
    const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

    const userClient = createClient(SUPABASE_URL, ANON, {
      global: { headers: { Authorization: authHeader } },
    });
    const admin = createClient(SUPABASE_URL, SERVICE);

    const { data: userRes } = await userClient.auth.getUser();
    const uid = userRes?.user?.id;
    if (!uid) throw new Error("unauthorized");

    const { data: roles, error: roleErr } = await admin.from("user_roles").select("role").eq("user_id", uid);
    if (roleErr) throw roleErr;
    const roleList = (roles || []).map((r: any) => r.role);
    const isAdmin = !roleList.includes("observer") && roleList.some((r: string) => r === "admin" || r === "director");
    if (!isAdmin) {
      return new Response(JSON.stringify({ error: "admin_required" }), {
        status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const body = await req.json();
    const ids: string[] = Array.isArray(body?.item_ids)
      ? body.item_ids.filter((x: any) => typeof x === "string")
      : body?.item_id ? [String(body.item_id)] : [];
    if (!ids.length) throw new Error("item_id or item_ids required");

    const { data: rows, error: selErr } = await admin
      .from("line_vault_items")
      .select("id, storage_path, drive_file_id")
      .in("id", ids);
    if (selErr) throw selErr;
    if (!rows || !rows.length) {
      return new Response(JSON.stringify({ error: "not found" }), {
        status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const deletedIds: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];
    for (const item of rows) {
      try {
        if (item.drive_file_id) {
          try {
            await deleteFile(item.drive_file_id);
          } catch (e: any) {
            if (!/404|not\s*found/i.test(String(e?.message || e))) throw e;
          }
        }
        if (item.storage_path) {
          const { error: rmErr } = await admin.storage.from("line-vault").remove([item.storage_path]);
          if (rmErr && !/not\s*found/i.test(rmErr.message)) throw rmErr;
          const { error: regErr } = await admin.from("cold_storage_registry").delete()
            .eq("bucket_name", "line-vault").eq("file_path", item.storage_path);
          if (regErr) throw regErr;
        }
        if (item.drive_file_id) {
          const { error: regIdErr } = await admin.from("cold_storage_registry").delete()
            .eq("drive_file_id", item.drive_file_id);
          if (regIdErr) throw regIdErr;
        }
        deletedIds.push(item.id);
      } catch (e: any) {
        console.error("[line-vault-delete item]", item.id, e);
        failed.push({ id: item.id, error: String(e?.message || e) });
      }
    }

    if (deletedIds.length > 0) {
      const { error } = await admin.from("line_vault_items").delete().in("id", deletedIds);
      if (error) throw error;
    }

    if (failed.length > 0) {
      return new Response(JSON.stringify({ ok: false, deleted: deletedIds.length, failed }), {
        status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ ok: true, deleted: deletedIds.length }), {
      status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e: any) {
    console.error("[line-vault-delete]", e);
    return new Response(JSON.stringify({ error: e?.message || "internal error" }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
