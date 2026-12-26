// Shared Google Drive file-store helpers for Supabase Free Tier (0 MB Supabase Storage).
// Uses cold_storage_registry as the canonical index mapping (bucket_name, file_path) -> drive_file_id.

import { deleteFile, driveFetch, ensureFolderPath, uploadFile } from "./googleDrive.ts";
import { getSecret } from "./getSecret.ts";
import { secretKeys } from "./secretKeys.ts";

export const PUBLIC_DRIVE_BUCKETS = new Set([
  "certificate-assets",
  "cms-images",
  "cms-logos",
  "garbage-images",
  "line-richmenu",
  "padlet-media",
  "pdf-templates",
  "print-templates",
]);

/** Buckets readable only by staff (admin/director/teacher) or explicit owner/service. */
export const STAFF_ONLY_READ_BUCKETS = new Set([
  "backups",
  "cold-archive",
  "database_export_03_12_26",
  "saraban-files",
  "procurement-files",
  "mou-files",
  "pp5-files",
  "pp6-files",
  "pa-files",
  "substitute-proof",
  "sar-evidences",
  "home-visit-photos",
  "exam-scans",
  "camera-events",
  "asset-photos",
  "ai-import-temp",
  "teaching-reflections",
  "document-files",
]);

/** Buckets where only admin/director may write or delete. */
export const ADMIN_ONLY_WRITE_BUCKETS = new Set([
  "app-downloads",
  "backups",
  "cold-archive",
  "database_export_03_12_26",
  "cms-images",
  "cms-logos",
  "line-richmenu",
  "pdf-templates",
  "print-templates",
  "certificate-assets",
]);

/** Buckets where authenticated non-staff users may write inside their own `${userId}/` folder. */
export const SELF_UPLOAD_BUCKETS = new Set([
  "profile-images",
  "portfolio",
  "homework-files",
  "leave-attachments",
  "padlet",
  "wall-media",
  "chat-attachments",
  "eform-attachments",
  "task-attachments",
  "ai-chat-images",
  "face-photos",
  "offsite-photos",
  "ict-loan-photos",
]);

/** Publicly readable manifests inside the private app-downloads bucket. */
export const PUBLIC_APP_DOWNLOAD_MANIFESTS = new Set([
  "version.json",
  "facegate-version.json",
  "release-android.json",
  "release-extension.json",
  "release-facegate.json",
  "release-facegate-windows.json",
  "release-ios.json",
  "release-safebrowser-windows.json",
  "release-scanner.json",
]);

export const DRIVE_ROOT_FOLDER = "BNGSS Storage";

export const ALLOWED_UPLOAD_MIME = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
  "application/pdf",
  "text/plain",
  "text/csv",
  "application/json",
  "application/zip",
  "application/x-zip-compressed",
  "application/octet-stream",
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/ogg",
  "audio/webm",
  "audio/mp4",
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

export const MAX_DIRECT_UPLOAD_BYTES = 200 * 1024 * 1024; // 200 MB via Drive resumable upload
export const MAX_INLINE_UPLOAD_BYTES = 12 * 1024 * 1024; // 12 MB via base64 inline POST

export function normalizeObjectPath(raw: unknown): string {
  const s = String(raw ?? "").replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!s || s.length > 512 || s.includes("\0")) throw new Error("invalid object path");
  const parts = s.split("/").filter((p) => p.length > 0);
  if (parts.length === 0 || parts.some((p) => p === "." || p === "..")) {
    throw new Error("invalid object path");
  }
  return parts.join("/");
}

export function normalizeBucketName(raw: unknown): string {
  const s = String(raw ?? "").trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(s)) throw new Error("invalid bucket name");
  return s;
}

export function isValidDriveId(raw: unknown): raw is string {
  return typeof raw === "string" && /^[A-Za-z0-9_-]{10,200}$/.test(raw);
}

export function isPubliclyReadable(bucket: string, path: string): boolean {
  if (PUBLIC_DRIVE_BUCKETS.has(bucket)) return true;
  if (bucket === "app-downloads" && PUBLIC_APP_DOWNLOAD_MANIFESTS.has(path)) return true;
  // Lobby TV promotional videos only (never student scan photos under scans/).
  if (bucket === "face-photos" && path.startsWith("facegate-broadcast/")) return true;
  return false;
}

export function isOwnedByUser(path: string, userId: string): boolean {
  if (!userId) return false;
  const parts = path.split("/");
  return (
    parts[0] === userId ||
    parts[1] === userId ||
    (parts.length >= 4 && ["submissions", "rich-submissions", "replies", "worksheet-audio"].includes(parts[0]) && parts[2] === userId) ||
    path.includes(`student-${userId}`) ||
    path.includes(`/${userId}-`)
  );
}

export function canReadDriveObject(bucket: string, path: string, userId: string | null, roles: string[]): boolean {
  if (isPubliclyReadable(bucket, path)) return true;
  if (!userId) return false;
  if (roles.some((r) => r === "admin" || r === "director")) return true;
  if (bucket === "backups" || bucket === "cold-archive" || bucket === "database_export_03_12_26") return false;
  if (roles.includes("teacher") || roles.includes("observer")) return true;
  if (isOwnedByUser(path, userId)) return true;
  if (STAFF_ONLY_READ_BUCKETS.has(bucket)) return false;
  if (bucket === "homework-files") {
    const first = path.split("/")[0];
    return ["assignments", "worksheets", "materials", "templates"].includes(first);
  }
  // Shared non-sensitive school viewing buckets for signed-in students/parents/alumni
  return new Set([
    "ar-media",
    "game-covers",
    "wall-media",
    "padlet",
    "profile-images",
    "learning-content",
    "worksheet-files",
    "hub-projects",
    "documents",
    "app-downloads",
  ]).has(bucket);
}

export function canWriteDriveObject(bucket: string, path: string, userId: string | null, roles: string[]): boolean {
  if (!userId || roles.includes("observer")) return false;
  if (roles.some((r) => r === "admin" || r === "director")) return true;
  if (ADMIN_ONLY_WRITE_BUCKETS.has(bucket)) return false;
  if (bucket === "face-photos" && path.startsWith("facegate-broadcast/")) return false;
  if (roles.includes("teacher")) return true;
  if (bucket === "face-photos" && path.startsWith("scans/")) return false;
  return SELF_UPLOAD_BUCKETS.has(bucket) && isOwnedByUser(path, userId);
}

export function canDeleteDriveObject(bucket: string, path: string, userId: string | null, roles: string[]): boolean {
  if (!userId || roles.includes("observer")) return false;
  if (roles.some((r) => r === "admin" || r === "director")) return true;
  if (ADMIN_ONLY_WRITE_BUCKETS.has(bucket)) return false;
  if (bucket === "face-photos" && (path.startsWith("facegate-broadcast/") || path.startsWith("scans/"))) {
    return roles.includes("teacher") && !path.startsWith("facegate-broadcast/");
  }
  if (isOwnedByUser(path, userId)) return true;
  if (roles.includes("teacher")) {
    return new Set([
      "homework-files",
      "padlet",
      "wall-media",
      "face-photos",
      "pp5-files",
      "pp6-files",
      "game-covers",
      "ar-media",
      "learning-content",
      "worksheet-files",
      "documents",
      "attendance-photos",
      "exam-scans",
      "home-visit-photos",
      "offsite-photos",
    ]).has(bucket);
  }
  return false;
}

/** Direct Google Drive view URL for public files (bypasses Supabase egress!). */
export function buildPublicDriveUrl(driveFileId: string, mimeType?: string | null): string {
  if (mimeType && /^image\//i.test(mimeType) && mimeType !== "image/svg+xml") {
    return `https://lh3.googleusercontent.com/d/${driveFileId}`;
  }
  // confirm=t avoids Drive's virus-scan HTML interstitial on MP4s >25 MB.
  return `https://drive.usercontent.google.com/download?id=${driveFileId}&export=download&confirm=t`;
}

export async function makeDriveFilePublic(driveFileId: string): Promise<void> {
  const res = await driveFetch(`/drive/v3/files/${driveFileId}/permissions?supportsAllDrives=true`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "reader", type: "anyone" }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    // Already shared or non-fatal Workspace policy message surfaces clearly
    if (!/already/i.test(text)) {
      throw new Error(`Drive share permission failed [${res.status}]: ${text.slice(0, 200)}`);
    }
  }
}

export async function getDriveFileMeta(driveFileId: string): Promise<{
  id: string;
  name: string;
  mimeType?: string;
  size?: string;
  md5Checksum?: string;
  parents?: string[];
  webViewLink?: string;
  trashed?: boolean;
} | null> {
  const res = await driveFetch(
    `/drive/v3/files/${driveFileId}?fields=id,name,mimeType,size,md5Checksum,parents,webViewLink,trashed&supportsAllDrives=true`,
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Drive metadata failed [${res.status}]: ${await res.text()}`);
  return await res.json();
}

export async function createResumableUploadSession(opts: {
  bucket: string;
  path: string;
  contentType: string;
  sizeBytes?: number;
  origin?: string | null;
}): Promise<{ uploadUrl: string; folderId: string }> {
  const segments = [DRIVE_ROOT_FOLDER, opts.bucket, ...opts.path.split("/").slice(0, -1)];
  const folderId = await ensureFolderPath(segments);
  const name = opts.path.split("/").pop() || opts.path;
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=UTF-8",
    "X-Upload-Content-Type": opts.contentType || "application/octet-stream",
  };
  if (opts.sizeBytes && opts.sizeBytes > 0) {
    headers["X-Upload-Content-Length"] = String(opts.sizeBytes);
  }
  if (opts.origin) headers["Origin"] = opts.origin;

  const res = await driveFetch(`/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,size,md5Checksum,mimeType,webViewLink`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name,
      mimeType: opts.contentType || "application/octet-stream",
      parents: [folderId],
      description: `${opts.bucket}/${opts.path}`,
    }),
  });
  if (!res.ok) throw new Error(`Drive resumable init failed [${res.status}]: ${await res.text()}`);
  const uploadUrl = res.headers.get("Location");
  if (!uploadUrl) throw new Error("Drive resumable session missing Location header");
  return { uploadUrl, folderId };
}

/** Upload bytes directly to BNGSS Storage/<bucket>/<subdirs>, make public if public bucket, and upsert cold_storage_registry. */
export async function putDriveObject(admin: any, opts: {
  bucket: string;
  path: string;
  bytes: Uint8Array;
  contentType: string;
  upsert?: boolean;
}): Promise<{ driveFileId: string; webViewLink: string; publicUrl: string | null; size: number }> {
  const bucket = normalizeBucketName(opts.bucket);
  const path = normalizeObjectPath(opts.path);
  const mime = opts.contentType || "application/octet-stream";

  // Check if an existing registry entry exists (for upsert replacement or conflict check)
  const { data: existing } = await admin
    .from("cold_storage_registry")
    .select("drive_file_id")
    .eq("bucket_name", bucket)
    .eq("file_path", path)
    .maybeSingle();
  if (existing?.drive_file_id && opts.upsert === false) {
    throw new Error("The resource already exists");
  }

  const segments = [DRIVE_ROOT_FOLDER, bucket, ...path.split("/").slice(0, -1)];
  const folderId = await ensureFolderPath(segments);
  const fileName = path.split("/").pop() || path;
  const uploaded = await uploadFile(fileName, mime, opts.bytes, folderId);

  // Verify Drive metadata matches uploaded byte count (no extra egress!)
  const meta = await getDriveFileMeta(uploaded.id);
  if (!meta || Number(meta.size ?? -1) !== opts.bytes.byteLength) {
    await deleteFile(uploaded.id).catch(() => {});
    throw new Error("Drive copy size mismatch; upload aborted");
  }

  const isPublic = isPubliclyReadable(bucket, path);
  if (isPublic) {
    await makeDriveFilePublic(uploaded.id).catch((e) => console.warn("makeDriveFilePublic:", e?.message || e));
  }

  const webViewLink = uploaded.webViewLink || meta.webViewLink || `https://drive.google.com/file/d/${uploaded.id}/view`;
  const { error: regErr } = await admin.from("cold_storage_registry").upsert(
    {
      bucket_name: bucket,
      file_path: path,
      drive_file_id: uploaded.id,
      drive_web_link: webViewLink,
      mime_type: mime,
      size_bytes: opts.bytes.byteLength,
      offloaded_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "bucket_name,file_path" },
  );
  if (regErr) {
    await deleteFile(uploaded.id).catch(() => {});
    throw new Error(`Registry save failed: ${regErr.message}`);
  }

  // Delete superseded Drive copy only after the new copy is verified and registered.
  if (existing?.drive_file_id && existing.drive_file_id !== uploaded.id) {
    await deleteFile(existing.drive_file_id).catch((e) => console.warn("old drive copy cleanup:", e?.message || e));
  }

  return {
    driveFileId: uploaded.id,
    webViewLink,
    publicUrl: isPublic ? buildPublicDriveUrl(uploaded.id, mime) : null,
    size: opts.bytes.byteLength,
  };
}

// ---------- HMAC signed URL helpers for private Drive streaming ----------

function toB64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function signDriveFetchToken(secret: string, bucket: string, path: string, expUnix: number): Promise<string> {
  const key = await importHmacKey(secret);
  const msg = new TextEncoder().encode(`drive-fetch:v1:${bucket}:${path}:${expUnix}`);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  return toB64Url(sig);
}

export async function verifyDriveFetchToken(secret: string, bucket: string, path: string, expUnix: number, sig: string): Promise<boolean> {
  if (!secret || !sig || !Number.isFinite(expUnix) || expUnix < Math.floor(Date.now() / 1000)) return false;
  const expected = await signDriveFetchToken(secret, bucket, path, expUnix);
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

/** Fire-and-forget egress meter so Supabase Free Tier dashboard tracks proxy bytes. */
export async function recordEgressMeter(admin: any, bytes: number): Promise<void> {
  if (!bytes || bytes <= 0) return;
  try {
    await admin.rpc("quota_meter_add", { _meter: "egress_bytes_month", _amount: Math.round(bytes) });
  } catch { /* meter table may not exist before migration */ }
}

export async function recordInvocationMeter(admin: any, count = 1): Promise<void> {
  try {
    await admin.rpc("quota_meter_add", { _meter: "fn_invocations_month", _amount: count });
  } catch { /* ignore */ }
}

/**
 * Resolve a (bucket, path) stored in cold_storage_registry to either:
 * - a direct Google Drive URL (public buckets, zero Supabase egress), or
 * - a short-lived HMAC-signed storage-tier fetch URL (private buckets).
 * Returns null if the object is not registered in Drive.
 */
export async function signDriveObjectUrl(
  admin: any,
  bucket: string,
  path: string,
  expiresInSeconds = 3600,
): Promise<string | null> {
  const normBucket = normalizeBucketName(bucket);
  const normPath = normalizeObjectPath(path);
  const { data: row } = await admin
    .from("cold_storage_registry")
    .select("drive_file_id, mime_type")
    .eq("bucket_name", normBucket)
    .eq("file_path", normPath)
    .maybeSingle();
  if (!row?.drive_file_id) return null;
  if (isPubliclyReadable(normBucket, normPath)) {
    return buildPublicDriveUrl(row.drive_file_id, row.mime_type);
  }
  const supabaseUrl = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
  const secret = (await getSecret(secretKeys.cron).catch(() => null)) || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const exp = Math.floor(Date.now() / 1000) + Math.min(Math.max(expiresInSeconds, 60), 86400);
  const sig = await signDriveFetchToken(secret, normBucket, normPath, exp);
  return `${supabaseUrl}/functions/v1/storage-tier?action=fetch&bucket=${encodeURIComponent(normBucket)}&path=${encodeURIComponent(normPath)}&exp=${exp}&sig=${encodeURIComponent(sig)}`;
}

