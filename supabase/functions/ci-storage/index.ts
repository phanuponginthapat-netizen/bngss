// CI-only gateway for the private app-downloads bucket.
// GitHub Actions authenticates with the CI_UPLOAD_TOKEN secret (x-ci-token header);
// normal app users can no longer write/delete APKs directly.
import { createClient } from "npm:@supabase/supabase-js@2";
import { deleteFile, downloadFile, ensureFolderPath } from "../_shared/googleDrive.ts";
import {
  DRIVE_ROOT_FOLDER,
  createResumableUploadSession,
  getDriveFileMeta,
  isPubliclyReadable,
  isValidDriveId,
  makeDriveFilePublic,
} from "../_shared/driveFileStore.ts";

const BUCKET = "app-downloads";
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const validPath = (p: unknown): p is string =>
  typeof p === "string" && /^[A-Za-z0-9._-][A-Za-z0-9._/-]{0,200}$/.test(p) && !p.includes("..");

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const expected = Deno.env.get("CI_UPLOAD_TOKEN") ?? "";
  const given = req.headers.get("x-ci-token") ?? "";
  if (expected.length < 24 || !safeEqual(given, expected)) return json({ error: "unauthorized" }, 401);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const body = await req.json().catch(() => ({}));

  switch (body.action) {
    case "upload_session":
    case "sign_upload": {
      if (!validPath(body.path)) return json({ error: "invalid_path" }, 400);
      const contentType = String(body.contentType || (body.path.endsWith(".json") ? "application/json" : body.path.endsWith(".apk") ? "application/vnd.android.package-archive" : "application/octet-stream"));
      const session = await createResumableUploadSession({
        bucket: BUCKET,
        path: body.path,
        contentType,
        sizeBytes: Number(body.sizeBytes || 0) || undefined,
      });
      return json({ signedUrl: session.uploadUrl, uploadUrl: session.uploadUrl, path: body.path, folderId: session.folderId, mode: "gdrive" });
    }
    case "register_upload": {
      if (!validPath(body.path) || !isValidDriveId(body.driveFileId)) return json({ error: "invalid_args" }, 400);
      const expectedFolderId = await ensureFolderPath([DRIVE_ROOT_FOLDER, BUCKET, ...body.path.split("/").slice(0, -1)]);
      const meta = await getDriveFileMeta(body.driveFileId);
      if (!meta || meta.trashed || !(meta.parents || []).includes(expectedFolderId)) {
        return json({ error: "drive_file_mismatch" }, 400);
      }
      if (isPubliclyReadable(BUCKET, body.path)) await makeDriveFilePublic(body.driveFileId).catch(() => {});
      const { data: existing } = await admin.from("cold_storage_registry").select("drive_file_id").eq("bucket_name", BUCKET).eq("file_path", body.path).maybeSingle();
      const { error } = await admin.from("cold_storage_registry").upsert({
        bucket_name: BUCKET,
        file_path: body.path,
        drive_file_id: body.driveFileId,
        drive_web_link: meta.webViewLink || `https://drive.google.com/file/d/${body.driveFileId}/view`,
        mime_type: meta.mimeType || "application/octet-stream",
        size_bytes: Number(meta.size || 0),
        offloaded_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }, { onConflict: "bucket_name,file_path" });
      if (error) return json({ error: error.message }, 500);
      if (existing?.drive_file_id && existing.drive_file_id !== body.driveFileId) {
        await deleteFile(existing.drive_file_id).catch(() => {});
      }
      return json({ ok: true, path: body.path, size: Number(meta.size || 0) });
    }
    case "list": {
      const rawPrefix = typeof body.prefix === "string" && body.prefix ? body.prefix.replace(/^\/+/, "") : "";
      if (rawPrefix && (/[%_\\]/.test(rawPrefix) || rawPrefix.includes(".."))) {
        return json({ error: "invalid_prefix" }, 400);
      }
      const prefix = rawPrefix;
      const limit = Math.min(Math.max(Number(body.limit) || 1000, 1), 1000);
      const offset = Math.max(Number(body.offset) || 0, 0);
      let q = admin.from("cold_storage_registry")
        .select("id, file_path, size_bytes, mime_type, offloaded_at, updated_at")
        .eq("bucket_name", BUCKET)
        .order("file_path", { ascending: true })
        .range(offset, offset + limit - 1);
      if (prefix) q = q.like("file_path", `${prefix}%`);
      const { data, error } = await q;
      if (error) return json({ error: error.message }, 500);
      return json((data || []).map((r: any) => ({
        name: prefix ? String(r.file_path).replace(prefix, "").replace(/^\/+/, "") : r.file_path,
        id: r.id,
        updated_at: r.updated_at || r.offloaded_at,
        metadata: { size: Number(r.size_bytes || 0), mimetype: r.mime_type },
      })));
    }
    case "head": {
      if (!validPath(body.path)) return json({ error: "invalid_path" }, 400);
      const { data: row, error: headErr } = await admin.from("cold_storage_registry")
        .select("size_bytes, drive_file_id")
        .eq("bucket_name", BUCKET).eq("file_path", body.path).maybeSingle();
      if (headErr) return json({ error: headErr.message }, 500);
      if (!row?.drive_file_id) return json({ error: "missing" }, 404);
      return json({ size: Number(row.size_bytes || 0) });
    }
    case "read_json": {
      if (!validPath(body.path) || !body.path.endsWith(".json")) return json({ error: "invalid_path" }, 400);
      const { data: row, error: readErr } = await admin.from("cold_storage_registry")
        .select("size_bytes, drive_file_id")
        .eq("bucket_name", BUCKET).eq("file_path", body.path).maybeSingle();
      if (readErr) return json({ error: readErr.message }, 500);
      if (!row?.drive_file_id) return json({ error: "missing" }, 404);
      if (Number(row.size_bytes || 0) > 256 * 1024) return json({ error: "manifest_too_large" }, 413);
      const res = await downloadFile(row.drive_file_id);
      if (!res.ok) return json({ error: `drive_read_failed_${res.status}` }, 502);
      const text = await res.text();
      if (text.length > 256 * 1024) return json({ error: "manifest_too_large" }, 413);
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { return json({ error: "invalid_json" }, 502); }
      return json({ path: body.path, data: parsed });
    }
    case "delete": {
      const paths = Array.isArray(body.paths) ? body.paths.filter(validPath) : [];
      if (!paths.length || paths.length > 100) return json({ error: "invalid_paths" }, 400);
      const { data: rows, error: selErr } = await admin.from("cold_storage_registry")
        .select("id, file_path, drive_file_id")
        .eq("bucket_name", BUCKET).in("file_path", paths);
      if (selErr) return json({ error: selErr.message }, 500);
      const deleted: Array<{ name: string }> = [];
      const failed: Array<{ name: string; error: string }> = [];
      for (const row of rows || []) {
        try {
          try {
            await deleteFile(row.drive_file_id);
          } catch (e: any) {
            if (!/404|not\s*found/i.test(String(e?.message || e))) throw e;
          }
          const { error: delErr } = await admin.from("cold_storage_registry").delete().eq("id", row.id);
          if (delErr) throw delErr;
          deleted.push({ name: row.file_path });
        } catch (e: any) {
          failed.push({ name: row.file_path, error: String(e?.message || e) });
        }
      }
      if (failed.length > 0) return json({ error: "delete_failed", deleted, failed }, 500);
      return json(deleted);
    }
    default:
      return json({ error: "unknown_action" }, 400);
  }
});
