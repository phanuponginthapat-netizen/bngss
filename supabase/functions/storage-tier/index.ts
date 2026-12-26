import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { corsHeadersWithCron as corsHeaders, preflight } from "../_shared/cors.ts";
import { deleteFile, downloadFile, driveFetch, ensureFolderPath, uploadFile } from "../_shared/googleDrive.ts";
import {
  ALLOWED_UPLOAD_MIME,
  DRIVE_ROOT_FOLDER,
  MAX_DIRECT_UPLOAD_BYTES,
  MAX_INLINE_UPLOAD_BYTES,
  PUBLIC_DRIVE_BUCKETS,
  buildPublicDriveUrl,
  canDeleteDriveObject,
  canReadDriveObject,
  canWriteDriveObject,
  createResumableUploadSession,
  getDriveFileMeta,
  isPubliclyReadable,
  isValidDriveId,
  makeDriveFilePublic,
  normalizeBucketName,
  normalizeObjectPath,
  putDriveObject,
  recordEgressMeter,
  recordInvocationMeter,
  signDriveFetchToken,
  verifyDriveFetchToken,
} from "../_shared/driveFileStore.ts";
import { getSecret } from "../_shared/getSecret.ts";
import { secretKeys } from "../_shared/secretKeys.ts";
import { timingSafeEqualStr } from "../_shared/callerAuth.ts";
import { requireCronOrAdmin } from "../_shared/requireCron.ts";
import { NEVER_OFFLOAD, verifyCopy } from "../_shared/storageSafety.ts";
import { inventoryRows, storageFootprint } from "../_shared/storageInventory.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const USER_ACTIONS = new Set(["upload", "upload_session", "register_upload", "signed_url", "signed_urls", "list", "remove"]);

async function getSigningSecret(): Promise<string> {
  return (await getSecret(secretKeys.cron).catch(() => null)) || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
}

async function resolveCallerUser(req: Request, admin: any): Promise<{ userId: string | null; roles: string[] }> {
  const authHeader = req.headers.get("Authorization") ?? "";
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!token) return { userId: null, roles: [] };
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (serviceKey && timingSafeEqualStr(token, serviceKey)) {
    return { userId: "service", roles: ["admin"] };
  }
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) return { userId: null, roles: [] };
  const { data: rows } = await admin.from("user_roles").select("role").eq("user_id", data.user.id);
  return { userId: data.user.id, roles: (rows ?? []).map((r: { role: string }) => r.role) };
}

function decodeBase64(b64: string, maxBytes: number): Uint8Array {
  const clean = b64.includes(",") ? b64.split(",")[1] : b64;
  if (!clean || clean.length > Math.ceil(maxBytes / 3) * 4 + 8) throw new Error("file too large for inline upload");
  const bin = atob(clean);
  if (bin.length > maxBytes) throw new Error("file too large for inline upload");
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return preflight(corsHeaders);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey);

    let action = "usage";
    let params: Record<string, any> = {};

    if (req.method === "GET") {
      const url = new URL(req.url);
      action = url.searchParams.get("action") || "usage";
      params = {
        bucket: url.searchParams.get("bucket"),
        path: url.searchParams.get("path"),
        id: url.searchParams.get("id"),
        exp: url.searchParams.get("exp"),
        sig: url.searchParams.get("sig"),
        proxy: url.searchParams.get("proxy"),
        redirect: url.searchParams.get("redirect"),
      };
    } else if (req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      action = body.action || "usage";
      params = body;
    }

    const publicBuckets = PUBLIC_DRIVE_BUCKETS;
    // Track function invocation count (fire-and-forget, never delays request)
    recordInvocationMeter(supabaseAdmin, 1).catch(() => {});

    let caller: { userId: string | null; roles: string[] } | null = null;
    if (USER_ACTIONS.has(action)) {
      caller = await resolveCallerUser(req, supabaseAdmin);
      if (!caller.userId && !(action === "signed_url" && params.bucket && params.path && isPubliclyReadable(String(params.bucket), String(params.path))) && !(action === "signed_urls" && params.bucket && Array.isArray(params.paths) && params.paths.every((p: string) => isPubliclyReadable(String(params.bucket), String(p))))) {
        return json({ error: "Sign-in required" }, 401);
      }
    } else if (action === "fetch") {
      // Authorized inside fetch handler below (public, signed HMAC token, or bearer JWT).
    } else {
      const denied = await requireCronOrAdmin(req, corsHeaders);
      if (denied) return denied;
    }

    const verifyDrive = async (id: string, source: Uint8Array) => {
      const response = await downloadFile(id);
      if (!response.ok) throw new Error(`Drive verification failed [${response.status}]`);
      await verifyCopy(source, new Uint8Array(await response.arrayBuffer()));
    };

    const canWriteRequest = async (bucket: string, path: string): Promise<boolean> => {
      if (canWriteDriveObject(bucket, path, caller!.userId, caller!.roles)) return true;
      if (bucket === "face-photos" && !caller!.roles.includes("observer") && caller!.userId && /^requests\/[0-9a-f-]{36}\//i.test(path)) {
        const sid = path.split("/")[1];
        const { data: own } = await supabaseAdmin.from("students").select("id").eq("id", sid).eq("auth_user_id", caller!.userId).maybeSingle();
        return Boolean(own?.id);
      }
      return false;
    };

    const canReadRequest = async (bucket: string, path: string, who: { userId: string | null; roles: string[] }): Promise<boolean> => {
      if (canReadDriveObject(bucket, path, who.userId, who.roles)) return true;
      if (bucket !== "homework-files" || !who.userId) return false;

      const parts = path.split("/");
      const prefix = parts[0];
      if (!["worksheet-pdf", "tasks", "replies", "submissions", "rich-submissions", "worksheet-audio", "annotations"].includes(prefix)) {
        return false;
      }

      // Resolve the caller's own student row (if student) and linked children (if parent).
      const { data: stuRows, error: stuErr } = await supabaseAdmin
        .from("students")
        .select("id, auth_user_id, classroom_id, school_id")
        .or(`auth_user_id.eq.${who.userId},parent_user_id.eq.${who.userId},parent_user_id_2.eq.${who.userId}`);
      if (stuErr || !stuRows?.length) return false;

      const myStudentIds = new Set(stuRows.map((s: any) => String(s.id)));
      const myAuthUserIds = new Set<string>([who.userId]);
      const myClassroomIds = new Set<string>();
      const mySchoolIds = new Set<string>();
      for (const s of stuRows as any[]) {
        if (s.auth_user_id) myAuthUserIds.add(String(s.auth_user_id));
        if (s.classroom_id) myClassroomIds.add(String(s.classroom_id));
        if (s.school_id) mySchoolIds.add(String(s.school_id));
      }

      if (prefix === "submissions" || prefix === "rich-submissions") {
        // Path format: <prefix>/<taskOrAssignmentId>/<ownerAuthUid>/...
        const ownerUid = parts[2] || "";
        return myAuthUserIds.has(ownerUid);
      }
      if (prefix === "worksheet-audio") {
        // New format: worksheet-audio/<authUid>/...; legacy format: worksheet-audio/<studentId>/...
        const ownerOrStudent = parts[1] || "";
        return myAuthUserIds.has(ownerOrStudent) || myStudentIds.has(ownerOrStudent);
      }
      if (prefix === "annotations") {
        // Format: annotations/<taskId>/<studentId>/<teacherUid>/...
        const target = parts[2] || "";
        return myStudentIds.has(target) || myAuthUserIds.has(target);
      }
      if (prefix === "worksheet-pdf") {
        const { data: hws, error: hwErr } = await supabaseAdmin
          .from("homework_assignments")
          .select("classroom_id, school_id")
          .eq("pdf_path", path)
          .limit(20);
        if (hwErr || !hws?.length) return false;
        return (hws as any[]).some((h) =>
          (h.classroom_id && myClassroomIds.has(String(h.classroom_id))) ||
          (!h.classroom_id && (!h.school_id || mySchoolIds.has(String(h.school_id))))
        );
      }
      if (prefix === "replies") {
        const taskId = parts[1] || "";
        if (!/^[0-9a-f-]{36}$/i.test(taskId)) return false;
        const { data: task, error: tErr } = await supabaseAdmin
          .from("task_assignments")
          .select("classroom_id, assigned_to_student_id")
          .eq("id", taskId)
          .maybeSingle();
        if (tErr || !task) return false;
        if (task.assigned_to_student_id && myStudentIds.has(String(task.assigned_to_student_id))) return true;
        return !task.assigned_to_student_id && !!task.classroom_id && myClassroomIds.has(String(task.classroom_id));
      }
      if (prefix === "tasks") {
        // Teacher homework attachments referenced inside task_assignments.attachments JSONB.
        const filters: string[] = [];
        if (myStudentIds.size) filters.push(`assigned_to_student_id.in.(${[...myStudentIds].join(",")})`);
        if (myClassroomIds.size) filters.push(`and(assigned_to_student_id.is.null,classroom_id.in.(${[...myClassroomIds].join(",")}))`);
        if (!filters.length) return false;
        const { data: tasks, error: tErr } = await supabaseAdmin
          .from("task_assignments")
          .select("attachments")
          .eq("task_type", "homework")
          .or(filters.join(","))
          .limit(500);
        if (tErr || !tasks?.length) return false;
        return (tasks as any[]).some((t) => JSON.stringify(t.attachments ?? "").includes(path));
      }
      return false;
    };

    // -------------------------------------------------------------
    // 0a. ACTION: UPLOAD (Inline <= 12 MB directly to Google Drive)
    // -------------------------------------------------------------
    if (action === "upload") {
      const bucket = normalizeBucketName(params.bucket);
      const path = normalizeObjectPath(params.path);
      if (!(await canWriteRequest(bucket, path))) {
        return json({ error: "Forbidden" }, 403);
      }
      const contentType = String(params.contentType || "application/octet-stream").split(";")[0].trim().toLowerCase();
      if (!ALLOWED_UPLOAD_MIME.has(contentType)) {
        return json({ error: `Unsupported file type: ${contentType}` }, 400);
      }
      const bytes = decodeBase64(String(params.base64 || ""), MAX_INLINE_UPLOAD_BYTES);
      const result = await putDriveObject(supabaseAdmin, {
        bucket,
        path,
        bytes,
        contentType,
        upsert: params.upsert !== false,
      });
      const signingSecret = await getSigningSecret();
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const signedUrl = result.publicUrl ?? `${supabaseUrl.replace(/\/+$/, "")}/functions/v1/storage-tier?action=fetch&bucket=${encodeURIComponent(bucket)}&path=${encodeURIComponent(path)}&exp=${exp}&sig=${encodeURIComponent(await signDriveFetchToken(signingSecret, bucket, path, exp))}`;
      return json({ success: true, bucket, path, driveFileId: result.driveFileId, webViewLink: result.webViewLink, publicUrl: result.publicUrl, signedUrl, size: result.size });
    }

    // -------------------------------------------------------------
    // 0b. ACTION: UPLOAD_SESSION (Resumable direct browser -> Drive)
    // -------------------------------------------------------------
    if (action === "upload_session") {
      const bucket = normalizeBucketName(params.bucket);
      const path = normalizeObjectPath(params.path);
      if (!(await canWriteRequest(bucket, path))) {
        return json({ error: "Forbidden" }, 403);
      }
      const contentType = String(params.contentType || "application/octet-stream").split(";")[0].trim().toLowerCase();
      if (!ALLOWED_UPLOAD_MIME.has(contentType)) {
        return json({ error: `Unsupported file type: ${contentType}` }, 400);
      }
      const sizeBytes = Number(params.sizeBytes || 0);
      if (sizeBytes < 0 || sizeBytes > MAX_DIRECT_UPLOAD_BYTES) {
        return json({ error: "File exceeds maximum upload size (200 MB)" }, 400);
      }
      const origin = req.headers.get("origin") || undefined;
      const session = await createResumableUploadSession({ bucket, path, contentType, sizeBytes: sizeBytes || undefined, origin });
      return json({ success: true, bucket, path, uploadUrl: session.uploadUrl, folderId: session.folderId });
    }

    // -------------------------------------------------------------
    // 0c. ACTION: REGISTER_UPLOAD (Verify resumable upload & register)
    // -------------------------------------------------------------
    if (action === "register_upload") {
      const bucket = normalizeBucketName(params.bucket);
      const path = normalizeObjectPath(params.path);
      if (!(await canWriteRequest(bucket, path))) {
        return json({ error: "Forbidden" }, 403);
      }
      const driveFileId = String(params.driveFileId || "");
      if (!isValidDriveId(driveFileId)) return json({ error: "Invalid driveFileId" }, 400);

      const expectedFolderId = await ensureFolderPath([DRIVE_ROOT_FOLDER, bucket, ...path.split("/").slice(0, -1)]);
      const meta = await getDriveFileMeta(driveFileId);
      if (!meta || meta.trashed || !(meta.parents || []).includes(expectedFolderId)) {
        return json({ error: "Uploaded file not found in expected Drive folder" }, 400);
      }
      const sizeBytes = Number(meta.size || 0);
      if (params.sizeBytes != null && Number(params.sizeBytes) > 0 && sizeBytes !== Number(params.sizeBytes)) {
        return json({ error: "Uploaded file size mismatch" }, 400);
      }
      const mime = String(meta.mimeType || params.contentType || "application/octet-stream").split(";")[0].trim().toLowerCase();
      if (!ALLOWED_UPLOAD_MIME.has(mime)) {
        return json({ error: `Unsupported file type: ${mime}` }, 400);
      }
      const isPublic = isPubliclyReadable(bucket, path);
      if (isPublic) await makeDriveFilePublic(driveFileId).catch(() => {});

      const { data: existing } = await supabaseAdmin
        .from("cold_storage_registry")
        .select("drive_file_id")
        .eq("bucket_name", bucket)
        .eq("file_path", path)
        .maybeSingle();

      const webViewLink = meta.webViewLink || `https://drive.google.com/file/d/${driveFileId}/view`;
      const { error: regErr } = await supabaseAdmin.from("cold_storage_registry").upsert(
        {
          bucket_name: bucket,
          file_path: path,
          drive_file_id: driveFileId,
          drive_web_link: webViewLink,
          mime_type: mime,
          size_bytes: sizeBytes,
          offloaded_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "bucket_name,file_path" },
      );
      if (regErr) return json({ error: regErr.message }, 500);
      if (existing?.drive_file_id && existing.drive_file_id !== driveFileId) {
        await deleteFile(existing.drive_file_id).catch(() => {});
      }
      return json({
        success: true,
        bucket,
        path,
        driveFileId,
        webViewLink,
        publicUrl: isPublic ? buildPublicDriveUrl(driveFileId, mime) : null,
        size: sizeBytes,
      });
    }

    // -------------------------------------------------------------
    // 0d. ACTION: SIGNED_URL / SIGNED_URLS
    // -------------------------------------------------------------
    if (action === "signed_url" || action === "signed_urls") {
      const bucket = normalizeBucketName(params.bucket);
      const rawPaths: string[] = action === "signed_urls"
        ? (Array.isArray(params.paths) ? params.paths.map(String) : [])
        : [String(params.path || "")];
      const expiresIn = Math.min(Math.max(Number(params.expiresIn || 3600), 60), 86400);
      const exp = Math.floor(Date.now() / 1000) + expiresIn;
      const secret = await getSigningSecret();
      const base = supabaseUrl.replace(/\/+$/, "");

      const normPaths = rawPaths.map((p) => normalizeObjectPath(p));
      for (const p of normPaths) {
        if (!(await canReadRequest(bucket, p, caller!))) {
          return json({ error: "Forbidden" }, 403);
        }
      }

      const { data: rows, error: regErr } = await supabaseAdmin
        .from("cold_storage_registry")
        .select("file_path, drive_file_id, mime_type")
        .eq("bucket_name", bucket)
        .in("file_path", normPaths);
      if (regErr) return json({ error: regErr.message }, 500);
      const byPath = new Map<string, any>((rows || []).map((r: any) => [r.file_path, r]));

      const results = await Promise.all(normPaths.map(async (p) => {
        const row = byPath.get(p);
        if (!row?.drive_file_id) return { path: p, signedUrl: null, error: "Object not found" };
        if (isPubliclyReadable(bucket, p)) {
          return { path: p, signedUrl: buildPublicDriveUrl(row.drive_file_id, row.mime_type), error: null };
        }
        const sig = await signDriveFetchToken(secret, bucket, p, exp);
        return {
          path: p,
          signedUrl: `${base}/functions/v1/storage-tier?action=fetch&bucket=${encodeURIComponent(bucket)}&path=${encodeURIComponent(p)}&exp=${exp}&sig=${encodeURIComponent(sig)}`,
          error: null,
        };
      }));

      if (action === "signed_url") {
        const one = results[0];
        if (!one?.signedUrl) return json({ error: one?.error || "Object not found" }, 404);
        return json({ signedUrl: one.signedUrl, path: one.path });
      }
      return json({ signedUrls: results });
    }

    // -------------------------------------------------------------
    // 0e. ACTION: LIST (DB-backed from cold_storage_registry — instant!)
    // -------------------------------------------------------------
    if (action === "list") {
      const bucket = normalizeBucketName(params.bucket);
      const prefix = params.prefix ? `${normalizeObjectPath(params.prefix)}/` : "";
      if (!canReadDriveObject(bucket, prefix || "_list", caller!.userId, caller!.roles)) {
        return json({ error: "Forbidden" }, 403);
      }
      const limit = Math.min(Math.max(Number(params.limit || 100), 1), 1000);
      const offset = Math.max(Number(params.offset || 0), 0);
      let q = supabaseAdmin
        .from("cold_storage_registry")
        .select("id, file_path, mime_type, size_bytes, offloaded_at, updated_at")
        .eq("bucket_name", bucket)
        .order("file_path", { ascending: true })
        .range(offset, offset + limit - 1);
      if (prefix) q = q.like("file_path", `${prefix}%`);
      const { data, error } = await q;
      if (error) return json({ error: error.message }, 500);
      const seenFolders = new Set<string>();
      const items: any[] = [];
      for (const r of data || []) {
        const rest = prefix ? String(r.file_path).slice(prefix.length) : String(r.file_path);
        const slash = rest.indexOf("/");
        if (slash >= 0) {
          const folder = rest.slice(0, slash);
          if (!seenFolders.has(folder)) {
            seenFolders.add(folder);
            items.push({ name: folder, id: null, updated_at: null, created_at: null, metadata: null });
          }
        } else {
          items.push({
            name: rest,
            id: r.id,
            updated_at: r.updated_at || r.offloaded_at,
            created_at: r.offloaded_at,
            metadata: { size: Number(r.size_bytes || 0), mimetype: r.mime_type || "application/octet-stream" },
          });
        }
      }
      return json({ items });
    }

    // -------------------------------------------------------------
    // 0f. ACTION: REMOVE
    // -------------------------------------------------------------
    if (action === "remove") {
      const bucket = normalizeBucketName(params.bucket);
      const rawPaths = Array.isArray(params.paths) ? params.paths.map(String) : [];
      if (rawPaths.length === 0) return json({ removed: [] });
      const normPaths = rawPaths.map((p) => normalizeObjectPath(p));
      for (const p of normPaths) {
        if (!canDeleteDriveObject(bucket, p, caller!.userId, caller!.roles)) {
          return json({ error: "Forbidden" }, 403);
        }
      }
      const { data: rows, error } = await supabaseAdmin
        .from("cold_storage_registry")
        .select("id, file_path, drive_file_id")
        .eq("bucket_name", bucket)
        .in("file_path", normPaths);
      if (error) return json({ error: error.message }, 500);
      const removed: string[] = [];
      const failed: Array<{ path: string; error: string }> = [];
      for (const row of rows || []) {
        try {
          await deleteFile(row.drive_file_id);
        } catch (e: any) {
          const msg = String(e?.message || e);
          if (!/404|not\s*found/i.test(msg)) {
            console.warn("drive delete:", msg);
            failed.push({ path: row.file_path, error: msg });
            continue;
          }
        }
        const { error: delErr } = await supabaseAdmin.from("cold_storage_registry").delete().eq("id", row.id);
        if (delErr) {
          failed.push({ path: row.file_path, error: delErr.message });
          continue;
        }
        removed.push(row.file_path);
      }
      return json({ success: failed.length === 0, removed, failed }, failed.length > 0 ? 500 : 200);
    }

    // -------------------------------------------------------------
    // 1. ACTION: FETCH (Redirect public files to Drive CDN; stream private w/ auth or HMAC)
    // -------------------------------------------------------------
    if (action === "fetch") {
      const { bucket, path, id, exp, sig, proxy, redirect } = params;
      let registryRow: any = null;

      if (id) {
        const denied = await requireCronOrAdmin(req, corsHeaders);
        if (denied) return denied;
        const { data } = await supabaseAdmin.from("cold_storage_registry").select("*").eq("id", id).maybeSingle();
        registryRow = data;
      } else if (bucket && path) {
        const normBucket = normalizeBucketName(bucket);
        const normPath = normalizeObjectPath(path);
        const isPub = isPubliclyReadable(normBucket, normPath);
        if (!isPub) {
          // Allow either valid short-lived HMAC signature OR authenticated authorized JWT.
          const hasValidSig = sig && exp
            ? await verifyDriveFetchToken(await getSigningSecret(), normBucket, normPath, Number(exp), String(sig))
            : false;
          if (!hasValidSig) {
            const who = await resolveCallerUser(req, supabaseAdmin);
            if (!who.userId) return json({ error: "Sign-in required" }, 401);
            if (!(await canReadRequest(normBucket, normPath, who))) {
              return json({ error: "Forbidden" }, 403);
            }
          }
        }
        const { data } = await supabaseAdmin
          .from("cold_storage_registry")
          .select("*")
          .eq("bucket_name", normBucket)
          .eq("file_path", normPath)
          .maybeSingle();
        registryRow = data;
      }

      if (!registryRow || !registryRow.drive_file_id) {
        return json({ error: "File not found in cold storage registry" }, 404);
      }

      const isPub = isPubliclyReadable(registryRow.bucket_name, registryRow.file_path);
      // Save Supabase egress: redirect public image/media reads straight to Drive CDN unless caller asks for proxy=1.
      if (isPub && proxy !== "1" && redirect !== "0" && req.method === "GET") {
        await makeDriveFilePublic(registryRow.drive_file_id).catch(() => {});
        const target = buildPublicDriveUrl(registryRow.drive_file_id, registryRow.mime_type);
        return new Response(null, {
          status: 302,
          headers: {
            ...corsHeaders,
            Location: target,
            "Cache-Control": "public, max-age=3600",
          },
        });
      }

      const rangeHeader = req.headers.get("range");
      const driveRes = rangeHeader
        ? await driveFetch(`/drive/v3/files/${registryRow.drive_file_id}?alt=media&supportsAllDrives=true`, { headers: { Range: rangeHeader } })
        : await downloadFile(registryRow.drive_file_id);
      if (!driveRes.ok && driveRes.status !== 206) {
        return json({ error: `Failed to download from Drive [${driveRes.status}]` }, driveRes.status);
      }

      const contentLength = Number(driveRes.headers.get("content-length") || registryRow.size_bytes || 0);
      if (contentLength > 0) recordEgressMeter(supabaseAdmin, contentLength).catch(() => {});

      const contentType = registryRow.mime_type || driveRes.headers.get("content-type") || "application/octet-stream";
      const respHeaders: Record<string, string> = {
        ...corsHeaders,
        "Content-Type": contentType,
        "Cache-Control": isPub ? "public, max-age=86400" : "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Content-Disposition": `inline; filename="${encodeURIComponent(registryRow.file_path.split("/").pop() || "file")}"`,
      };
      if (driveRes.headers.get("content-length")) respHeaders["Content-Length"] = driveRes.headers.get("content-length")!;
      if (driveRes.headers.get("content-range")) respHeaders["Content-Range"] = driveRes.headers.get("content-range")!;
      if (driveRes.headers.get("accept-ranges")) respHeaders["Accept-Ranges"] = driveRes.headers.get("accept-ranges")!;

      return new Response(driveRes.body, {
        status: driveRes.status,
        headers: respHeaders,
      });
    }

    // -------------------------------------------------------------
    // 2. ACTION: USAGE (Report storage footprint across Supabase & Drive)
    // -------------------------------------------------------------
    if (action === "usage") {
      // Get offloaded cold storage metrics
      const coldRows = await inventoryRows((from, to) => supabaseAdmin
        .from("cold_storage_registry")
        .select("id, bucket_name, size_bytes, offloaded_at")
        .order("id").range(from, to));

      const offloadedBytes = (coldRows || []).reduce((sum, r) => sum + Number(r.size_bytes || 0), 0);
      const offloadedCount = (coldRows || []).length;

      // Group offloaded by bucket
      const coldByBucket: Record<string, { count: number; bytes: number }> = {};
      (coldRows || []).forEach((r) => {
        const b = r.bucket_name || "unknown";
        if (!coldByBucket[b]) coldByBucket[b] = { count: 0, bytes: 0 };
        coldByBucket[b].count += 1;
        coldByBucket[b].bytes += Number(r.size_bytes || 0);
      });

      // Get Supabase Storage buckets
      const { data: buckets, error: bucketsError } = await supabaseAdmin.storage.listBuckets();
      if (bucketsError) throw bucketsError;
      if (!buckets) throw new Error("Storage buckets unavailable");
      const bucketStats: Array<{
        name: string;
        public: boolean;
        supabase_files: number;
        supabase_bytes: number;
        drive_files: number;
        drive_bytes: number;
      }> = [];

      let totalSupabaseBytes = 0;
      let totalSupabaseFiles = 0;

      for (const b of buckets || []) {
        // นับไฟล์แบบ recursive (รวมโฟลเดอร์ย่อย) เพื่อให้ตัวเลขตรงกับที่ใช้จริง
        const footprint = await storageFootprint((prefix, from, to) => supabaseAdmin.storage
          .from(b.name).list(prefix, { limit: to - from + 1, offset: from, sortBy: { column: "name", order: "asc" } }));
        const bBytes = footprint.bytes;
        const bFiles = footprint.files;

        totalSupabaseBytes += bBytes;
        totalSupabaseFiles += bFiles;

        const coldInfo = coldByBucket[b.name] || { count: 0, bytes: 0 };
        bucketStats.push({
          name: b.name,
          public: b.public,
          supabase_files: bFiles,
          supabase_bytes: bBytes,
          drive_files: coldInfo.count,
          drive_bytes: coldInfo.bytes,
        });
      }

      // แนบโควต้าที่ตั้งไว้ต่อบัคเก็ต เพื่อให้หน้าเว็บแสดงสัดส่วนการใช้งานได้
      const quotaRows = await inventoryRows((from, to) => supabaseAdmin
        .from("storage_tier_policies")
        .select("bucket, quota_mb, enabled, dedupe_drive, older_than_days, keep_recent, priority")
        .order("bucket").range(from, to));
      const quotaMap = new Map<string, any>((quotaRows || []).map((p: any) => [p.bucket, p]));
      const withQuota = bucketStats.map((b) => {
        const p = quotaMap.get(b.name);
        const quotaBytes = p?.quota_mb ? Number(p.quota_mb) * 1024 * 1024 : null;
        return {
          ...b,
          quota_bytes: quotaBytes,
          over_quota: quotaBytes != null && b.supabase_bytes > quotaBytes,
          policy_enabled: !!p?.enabled,
          dedupe_drive: !!p?.dedupe_drive,
        };
      });

      const quotaTotalBytes = (quotaRows || []).reduce(
        (s: number, p: any) => s + Number(p.quota_mb || 0) * 1024 * 1024,
        0,
      );

      return json({
        supabase_total_bytes: totalSupabaseBytes,
        supabase_total_files: totalSupabaseFiles,
        drive_total_bytes: offloadedBytes,
        drive_total_files: offloadedCount,
        free_tier_bytes: 1024 * 1024 * 1024,
        quota_total_bytes: quotaTotalBytes,
        target_under_1gb: totalSupabaseBytes < 1024 * 1024 * 1024,
        buckets: withQuota,
      });
    }

    // -------------------------------------------------------------
    // 2b. ACTION: DEDUPE (ลบสำเนาไฟล์ใน Supabase ที่มีต้นฉบับบน Drive แล้ว)
    // -------------------------------------------------------------
    if (action === "dedupe" || action === "enforce") {
      // (ทำงานต่อด้านล่างสำหรับ enforce — dedupe จะคืนผลทันที)
      const olderThanDays = Number(params.older_than_days ?? 3);
      const cutoffIso = new Date(Date.now() - olderThanDays * 86400000).toISOString();
      const limit = Number(params.max_files ?? 300);

      const { data: dupes, error: dupesErr } = await supabaseAdmin
        .from("line_vault_items")
        .select("id, storage_path, thumbnail_path, size_bytes")
        .not("drive_file_id", "is", null)
        .not("storage_path", "is", null)
        .lt("created_at", cutoffIso)
        .order("created_at", { ascending: true })
        .limit(limit);
      if (dupesErr) throw new Error(`Failed reading duplicate vault items: ${dupesErr.message}`);

      let dedupedBytes = 0;
      let dedupedCount = 0;
      for (const row of dupes || []) {
        try {
          const { data: full, error: rowError } = await supabaseAdmin.from("line_vault_items").select("drive_file_id").eq("id", row.id).single();
          if (rowError || !full?.drive_file_id) throw new Error("Drive reference unavailable");
          const { data: original, error: downloadError } = await supabaseAdmin.storage.from("line-vault").download(row.storage_path);
          if (downloadError || !original) throw new Error("Cloud original unavailable");
          const bytes = new Uint8Array(await original.arrayBuffer());
          await verifyDrive(full.drive_file_id, bytes);
          const { error: updateError } = await supabaseAdmin.from("line_vault_items").update({ storage_path: null }).eq("id", row.id);
          if (updateError) throw updateError;
          const { error: removeError } = await supabaseAdmin.storage.from("line-vault").remove([row.storage_path]);
          if (removeError) {
            await supabaseAdmin.from("line_vault_items").update({ storage_path: row.storage_path }).eq("id", row.id);
            throw removeError;
          }
          dedupedCount++;
          dedupedBytes += bytes.length;
        } catch (error) { console.warn("Dedupe retained original:", String(error)); }
      }

      if (action === "dedupe") {
        return json({ success: true, deduped_files: dedupedCount, freed_bytes: dedupedBytes });
      }
      params.__deduped = { count: dedupedCount, bytes: dedupedBytes };
    }

    // -------------------------------------------------------------
    // 2c. ACTION: ENFORCE (ย้ายไฟล์ส่วนที่เกินโควต้าของแต่ละบัคเก็ตลง Drive)
    // -------------------------------------------------------------
    if (action === "enforce") {
      const maxFiles = Number(params.max_files ?? 12);
      // ขีดจำกัดต่อรอบ กันฟังก์ชันใช้หน่วยความจำเกิน (ไฟล์ใหญ่มากจะทยอยทำรอบถัดไป)
      const maxFileBytes = Number(params.max_file_bytes ?? 24 * 1024 * 1024);
      const maxBytesPerRun = Number(params.max_bytes_per_run ?? 40 * 1024 * 1024);
      const onlyBuckets: string[] = Array.isArray(params.buckets) ? params.buckets : [];
      let query = supabaseAdmin
        .from("storage_tier_policies")
        .select("*")
        .eq("enabled", true)
        .not("quota_mb", "is", null);
      if (onlyBuckets.length > 0) query = query.in("bucket", onlyBuckets);
      const { data: policies, error: polErr } = await query.order("priority", { ascending: true });
      if (polErr) throw new Error(`Failed reading storage policies: ${polErr.message}`);

      let moved = 0;
      let freed = 0;
      const perBucket: Array<{ bucket: string; before: number; quota: number; moved: number; freed: number }> = [];

      for (const p of policies || []) {
        if (moved >= maxFiles) break;
        const bucket = p.bucket as string;
        if (NEVER_OFFLOAD.has(bucket)) continue;
        const quotaBytes = Number(p.quota_mb) * 1024 * 1024;

        const listRecursive = async (prefix = "", visited = new Set<string>()): Promise<any[]> => {
          if (visited.has(prefix)) return [];
          visited.add(prefix);
          const out: any[] = [];
          for (let offset = 0; ; offset += 1000) {
            const { data, error } = await supabaseAdmin.storage.from(bucket).list(prefix, { limit: 1000, offset });
            if (error || !data) throw new Error(`Incomplete listing for ${bucket}/${prefix}; no files removed`);
            for (const o of data) {
              if (o.id) out.push({ ...o, path: prefix ? `${prefix}/${o.name}` : o.name });
              else if (o.name) out.push(...(await listRecursive(prefix ? `${prefix}/${o.name}` : o.name, visited)));
            }
            if (data.length < 1000) break;
          }
          return out;
        };

        const objects = await listRecursive();
        let bucketBytes = objects.reduce((s, o) => s + Number(o.metadata?.size || 0), 0);
        const before = bucketBytes;
        let bucketMoved = 0;
        let bucketFreed = 0;

        if (bucketBytes > quotaBytes) {
          // ย้ายไฟล์เก่าสุดก่อน แต่คงไฟล์ล่าสุดตามที่นโยบายกำหนด
          const sorted = objects
            .filter((o) => o.path && !o.path.endsWith("/"))
            .sort((a, b2) => (a.created_at || "").localeCompare(b2.created_at || ""));
          const keepRecent = Number(p.keep_recent ?? 0);
          const candidates = keepRecent > 0 ? sorted.slice(0, Math.max(0, sorted.length - keepRecent)) : sorted;

          for (const obj of candidates) {
            if (bucketBytes <= quotaBytes || moved >= maxFiles || freed >= maxBytesPerRun) break;
            const objSize = Number(obj.metadata?.size || 0);
            if (objSize > maxFileBytes) continue; // ไฟล์ใหญ่มาก ทำในรอบถัดไปด้วยพารามิเตอร์เฉพาะ
            const mimeType = obj.metadata?.mimetype || "application/octet-stream";
            try {
              const { data: fileData, error: dlErr } = await supabaseAdmin.storage.from(bucket).download(obj.path);
              if (dlErr || !fileData) throw new Error(dlErr?.message || "download failed");
              const bytes = new Uint8Array(await fileData.arrayBuffer());
              const folderId = await ensureFolderPath(["BNGSS Storage", bucket]);
              const driveFile = await uploadFile(obj.path.split("/").pop() || obj.path, mimeType, bytes, folderId);
              await verifyDrive(driveFile.id, bytes);
              const { error: regErr } = await supabaseAdmin.from("cold_storage_registry").upsert(
                {
                  bucket_name: bucket,
                  file_path: obj.path,
                  drive_file_id: driveFile.id,
                  drive_web_link: driveFile.webViewLink || `https://drive.google.com/file/d/${driveFile.id}/view`,
                  mime_type: mimeType,
                  size_bytes: bytes.length,
                  offloaded_at: new Date().toISOString(),
                },
                { onConflict: "bucket_name,file_path" },
              );
              if (regErr) throw new Error(regErr.message);
              const { error: removeError } = await supabaseAdmin.storage.from(bucket).remove([obj.path]);
              if (removeError) throw removeError;
              bucketBytes -= bytes.length;
              bucketFreed += bytes.length;
              bucketMoved += 1;
              moved += 1;
              freed += bytes.length;
            } catch (e: any) {
              console.error(`enforce offload failed ${bucket}/${obj.path}:`, e?.message || e);
            }
          }
        }

        perBucket.push({ bucket, before, quota: quotaBytes, moved: bucketMoved, freed: bucketFreed });
      }

      return json({
        success: true,
        deduped: params.__deduped || { count: 0, bytes: 0 },
        moved_files: moved,
        freed_bytes: freed,
        buckets: perBucket,
      });
    }

    // -------------------------------------------------------------
    // 3. ACTION: OFFLOAD (Download Supabase -> Upload Drive -> Save Registry -> Remove Supabase)
    // -------------------------------------------------------------
    // MIRROR: copy every Cloud file to Drive (verified, registered) without deleting it,
    // so another backend restored from the same data can stream files from Drive.
    if (action === "mirror") {
      const maxFiles = Math.min(Number(params.max_files) || 40, 200);
      const skipBuckets = new Set<string>(params.skip_buckets || []);
      const { data: buckets, error: bucketsErr } = await supabaseAdmin.storage.listBuckets();
      if (bucketsErr || !buckets) throw new Error(`Listing buckets failed: ${bucketsErr?.message || "no data"}`);
      const done = await inventoryRows((from, to) =>
        supabaseAdmin
          .from("cold_storage_registry")
          .select("id,bucket_name,file_path")
          .order("id", { ascending: true })
          .range(from, to)
      );
      const have = new Set((done || []).map((r: any) => `${r.bucket_name}/${r.file_path}`));
      const listAll = async (bucket: string, prefix = "", visited = new Set<string>()): Promise<any[]> => {
        if (visited.has(prefix)) return [];
        visited.add(prefix);
        const out: any[] = [];
        for (let offset = 0; ; offset += 1000) {
          const { data, error } = await supabaseAdmin.storage.from(bucket).list(prefix, { limit: 1000, offset });
          if (error || !data) throw new Error(`Listing ${bucket}/${prefix} failed: ${error?.message || "no data"}`);
          for (const o of data) {
            const path = prefix ? `${prefix}/${o.name}` : o.name;
            if (o.id) out.push({ ...o, path });
            else if (o.name) out.push(...(await listAll(bucket, path, visited)));
          }
          if (data.length < 1000) break;
        }
        return out;
      };
      let copied = 0, remaining = 0, failed = 0;
      const errors: string[] = [];
      // Caller-supplied items (from the scheduled job's own database lookup) avoid
      // listing every bucket, which exceeds worker compute on large buckets.
      const items: { bucket: string; path: string; mimetype?: string }[] = Array.isArray(params.items) ? params.items : [];
      const groups = items.length
        ? Object.entries(items.reduce((m: Record<string, any[]>, it) => {
            if (it?.bucket && it?.path && !have.has(`${it.bucket}/${it.path}`)) (m[it.bucket] ||= []).push({ path: it.path, metadata: { mimetype: it.mimetype } });
            return m;
          }, {})).map(([name, objs]) => ({ name, objs }))
        : (buckets || []).map((b: any) => ({ name: b.name, objs: null as any[] | null }));
      for (const b of groups) {
        if (skipBuckets.has(b.name)) continue;
        const pending = (b.objs ?? (await listAll(b.name))).filter((o: any) => !have.has(`${b.name}/${o.path}`));
        for (const obj of pending) {
          if (copied + failed >= maxFiles) { remaining++; continue; }
          try {
            const { data: fileData, error: dlErr } = await supabaseAdmin.storage.from(b.name).download(obj.path);
            if (dlErr || !fileData) throw new Error(`download: ${dlErr?.message || "no data"}`);
            const bytes = new Uint8Array(await fileData.arrayBuffer());
            const folders = ["BNGSS Storage", b.name, ...obj.path.split("/").slice(0, -1)];
            const folderId = await ensureFolderPath(folders);
            const mimeType = obj.metadata?.mimetype || "application/octet-stream";
            const driveFile = await uploadFile(obj.path.split("/").pop() || obj.path, mimeType, bytes, folderId);
            await verifyDrive(driveFile.id, bytes);
            const { error: regErr } = await supabaseAdmin.from("cold_storage_registry").upsert({
              bucket_name: b.name, file_path: obj.path, drive_file_id: driveFile.id,
              drive_web_link: driveFile.webViewLink || `https://drive.google.com/file/d/${driveFile.id}/view`,
              mime_type: mimeType, size_bytes: bytes.length, offloaded_at: new Date().toISOString(),
            }, { onConflict: "bucket_name,file_path" });
            if (regErr) throw new Error(`registry: ${regErr.message}`);
            copied++;
          } catch (e: any) {
            failed++;
            errors.push(`${b.name}/${obj.path}: ${e?.message || e}`);
          }
        }
      }
      return json({ success: failed === 0, copied, failed, remaining, errors: errors.slice(0, 20) });
    }

    if (action === "offload") {
      const targetBuckets: string[] = params.buckets || [];
      const maxFiles: number = params.max_files || 50;

      // ย้ายได้เฉพาะบัคเก็ตที่มีนโยบายเปิดใช้งานเท่านั้น
      const { data: policies, error: polErr } = await supabaseAdmin
        .from("storage_tier_policies")
        .select("*")
        .eq("enabled", true);
      if (polErr) throw new Error(`Failed reading storage policies: ${polErr.message}`);
      const policyMap = new Map<string, any>((policies || []).map((p: any) => [p.bucket, p]));

      const { data: buckets, error: bucketsErr } = await supabaseAdmin.storage.listBuckets();
      if (bucketsErr || !buckets) throw new Error(`Listing buckets failed: ${bucketsErr?.message || "no data"}`);
      const activeBuckets = (buckets || []).filter(
        (b) =>
          policyMap.has(b.name) &&
          !NEVER_OFFLOAD.has(b.name) &&
          (targetBuckets.length === 0 || targetBuckets.includes(b.name)),
      );

      let totalFreedBytes = 0;
      let totalOffloadedCount = 0;
      const results: Array<{ bucket: string; path: string; drive_id: string; size: number; error?: string }> = [];

      for (const b of activeBuckets) {
        if (totalOffloadedCount >= maxFiles) break;
        const policy = policyMap.get(b.name);
        const olderThanDays = Number(policy?.older_than_days ?? 90);
        const keepRecent = Number(policy?.keep_recent ?? 0);
        const cutoff = Date.now() - olderThanDays * 86400000;

        // ไล่ไฟล์แบบ recursive (รองรับไฟล์ที่อยู่ในโฟลเดอร์ย่อย)
        const listRecursive = async (prefix = "", visited = new Set<string>()): Promise<any[]> => {
          if (visited.has(prefix)) return [];
          visited.add(prefix);
          const out: any[] = [];
          for (let offset = 0; ; offset += 1000) {
            const { data, error } = await supabaseAdmin.storage.from(b.name).list(prefix, { limit: 1000, offset });
            if (error || !data) throw new Error(`Incomplete listing for ${b.name}/${prefix}; no files removed`);
            for (const o of data) {
              if (o.id) out.push({ ...o, path: prefix ? `${prefix}/${o.name}` : o.name });
              else if (o.name) out.push(...(await listRecursive(prefix ? `${prefix}/${o.name}` : o.name, visited)));
            }
            if (data.length < 1000) break;
          }
          return out;
        };
        const rawObjects = await listRecursive();

        // เรียงใหม่→เก่า แล้วข้ามไฟล์ล่าสุดตามจำนวนที่ต้องเก็บไว้ และเก็บเฉพาะไฟล์ที่เก่ากว่ากำหนด
        const sorted = (rawObjects || [])
          .filter((o) => o.id && o.path && !o.path.endsWith("/"))
          .sort((a, b2) => (b2.created_at || "").localeCompare(a.created_at || ""));
        const objects = sorted
          .slice(keepRecent)
          .filter((o) => new Date(o.created_at || o.updated_at || 0).getTime() < cutoff);

        for (const obj of objects) {
          if (totalOffloadedCount >= maxFiles) break;
          if (!obj.path || obj.path.endsWith("/")) continue;

          const filePath = obj.path;
          const mimeType = obj.metadata?.mimetype || "application/octet-stream";



          try {
            // 1. Download from Supabase Storage
            const { data: fileData, error: dlErr } = await supabaseAdmin.storage.from(b.name).download(filePath);
            if (dlErr || !fileData) {
              throw new Error(`Download from Supabase failed: ${dlErr?.message || "No data"}`);
            }

            const arrayBuffer = await fileData.arrayBuffer();
            const bytes = new Uint8Array(arrayBuffer);

            // 2. Prepare Google Drive folder path ["BNGSS Storage", bucketName]
            const folderId = await ensureFolderPath(["BNGSS Storage", b.name]);
            const fileName = filePath.split("/").pop() || filePath;

            // 3. Upload to Google Drive
            const driveFile = await uploadFile(fileName, mimeType, bytes, folderId);
            await verifyDrive(driveFile.id, bytes);

            // 4. Save entry to cold_storage_registry
            const { error: regErr } = await supabaseAdmin.from("cold_storage_registry").upsert(
              {
                bucket_name: b.name,
                file_path: filePath,
                drive_file_id: driveFile.id,
                drive_web_link: driveFile.webViewLink || `https://drive.google.com/file/d/${driveFile.id}/view`,
                mime_type: mimeType,
                size_bytes: bytes.length,
                offloaded_at: new Date().toISOString(),
              },
              { onConflict: "bucket_name,file_path" }
            );

            if (regErr) {
              throw new Error(`Registry upsert failed: ${regErr.message}`);
            }

            // 5. Purge from Supabase Storage
            const { error: rmErr } = await supabaseAdmin.storage.from(b.name).remove([filePath]);
            if (rmErr) {
              throw new Error(`Cloud deletion failed: ${rmErr.message}`);
            }

            totalFreedBytes += bytes.length;
            totalOffloadedCount += 1;
            results.push({ bucket: b.name, path: filePath, drive_id: driveFile.id, size: bytes.length });
          } catch (e: any) {
            console.error(`Failed to offload ${b.name}/${filePath}:`, e);
            results.push({ bucket: b.name, path: filePath, drive_id: "", size: 0, error: e.message || String(e) });
          }
        }
      }

      return json({
        success: true,
        offloaded_files_count: totalOffloadedCount,
        freed_bytes: totalFreedBytes,
        results,
      });
    }

    // -------------------------------------------------------------
    // 4. ACTION: RESTORE (Download Drive -> Upload Supabase -> Delete Registry)
    // -------------------------------------------------------------
    if (action === "restore") {
      const { bucket, path, id } = params;
      let registryRow: any = null;

      if (id) {
        const { data } = await supabaseAdmin.from("cold_storage_registry").select("*").eq("id", id).maybeSingle();
        registryRow = data;
      } else if (bucket && path) {
        const { data } = await supabaseAdmin
          .from("cold_storage_registry")
          .select("*")
          .eq("bucket_name", bucket)
          .eq("file_path", path)
          .maybeSingle();
        registryRow = data;
      }

      if (!registryRow || !registryRow.drive_file_id) {
        return json({ error: "Record not found in registry" }, 404);
      }

      // 1. Download file from Google Drive
      const driveRes = await downloadFile(registryRow.drive_file_id);
      if (!driveRes.ok) {
        return json({ error: `Drive download failed [${driveRes.status}]` }, driveRes.status);
      }

      const fileBuffer = await driveRes.arrayBuffer();

      // 2. Upload back to Supabase Storage
      const { error: upErr } = await supabaseAdmin.storage.from(registryRow.bucket_name).upload(
        registryRow.file_path,
        fileBuffer,
        {
          contentType: registryRow.mime_type || "application/octet-stream",
          upsert: true,
        }
      );

      if (upErr) {
        return json({ error: `Failed to restore to Supabase Storage: ${upErr.message}` }, 500);
      }

      // Verify restored bytes; retain Drive backup even on explicit restore.
      const { data: restoredCopy, error: restoredError } = await supabaseAdmin.storage.from(registryRow.bucket_name).download(registryRow.file_path);
      if (restoredError || !restoredCopy) throw new Error("Restored copy unreadable; Drive retained");
      await verifyCopy(new Uint8Array(fileBuffer), new Uint8Array(await restoredCopy.arrayBuffer()));

      return json({
        success: true,
        restored: true,
        bucket: registryRow.bucket_name,
        path: registryRow.file_path,
      });
    }

    return json({ error: `Invalid action '${action}'` }, 400);
  } catch (err: any) {
    console.error("Storage Tier Function Error:", err);
    return json({ error: err.message || String(err) }, 500);
  }
});
