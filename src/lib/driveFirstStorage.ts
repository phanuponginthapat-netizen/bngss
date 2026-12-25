/**
 * Drive-first storage adapter for Supabase Free Tier.
 * Wraps `supabase.storage.from(bucket)` so ALL 80+ existing call sites automatically
 * store, list, sign, download, and delete files in the school's Google Drive
 * (via the `storage-tier` Edge Function + `cold_storage_registry`), keeping
 * Supabase Storage usage at 0 MB.
 *
 * - Files <= 4 MB upload inline in 1 roundtrip (saves Edge Function invocations).
 * - Files > 4 MB (videos, large docs, zips) use Drive resumable upload sessions
 *   directly from the browser -> googleapis.com (0 bytes through Supabase!).
 * - Public buckets redirect to direct Google Drive URLs (saves Supabase egress).
 * - Private buckets return short-lived HMAC-signed URLs minted only after auth
 *   and bucket/path authorization checks (never public on Drive!).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getBackendConfig } from "./runtimeConfig";

const RESUMABLE_THRESHOLD_BYTES = 4 * 1024 * 1024; // 4 MB
const PUBLIC_BUCKETS = new Set([
  "certificate-assets",
  "cms-images",
  "cms-logos",
  "garbage-images",
  "line-richmenu",
  "padlet-media",
  "pdf-templates",
  "print-templates",
]);

const signedUrlCache = new Map<string, { url: string; exp: number }>();

type StorageErr = { message: string; name: string; statusCode?: string };
const mkErr = (message: string, statusCode?: number): StorageErr => ({
  name: "StorageApiError",
  message,
  ...(statusCode ? { statusCode: String(statusCode) } : {}),
});

async function bodyToBlob(body: unknown, contentType?: string): Promise<Blob> {
  if (body instanceof Blob) return body;
  if (body instanceof ArrayBuffer) return new Blob([body], { type: contentType || "application/octet-stream" });
  if (ArrayBuffer.isView(body)) {
    const copy = new Uint8Array(body.byteLength);
    copy.set(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
    return new Blob([copy], { type: contentType || "application/octet-stream" });
  }
  if (typeof body === "string") return new Blob([body], { type: contentType || "text/plain" });
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    const first = Array.from(body.values()).find((v) => v instanceof Blob);
    if (first instanceof Blob) return first;
  }
  throw new Error("Unsupported upload body type");
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const chunks: string[] = [];
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + step)));
  }
  return btoa(chunks.join(""));
}

function cleanPath(p: string): string {
  return String(p || "").replace(/\\/g, "/").replace(/^\/+/, "").trim();
}

export function clearDriveSignedUrlCache(bucket?: string, path?: string) {
  if (!bucket) {
    signedUrlCache.clear();
    return;
  }
  const suffix = path ? `:${bucket}/${cleanPath(path)}` : `:${bucket}/`;
  for (const k of signedUrlCache.keys()) {
    if (path ? k.endsWith(suffix) : k.includes(suffix)) signedUrlCache.delete(k);
  }
}

export function createDriveFirstStorage(client: SupabaseClient<any>) {
  const invoke = async <T = any>(payload: Record<string, unknown>): Promise<{ data: T | null; error: StorageErr | null }> => {
    const cfg = getBackendConfig();
    const { data: sessionData } = await client.auth.getSession();
    const token = sessionData.session?.access_token;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      apikey: cfg.anonKey,
    };
    if (token) headers["Authorization"] = `Bearer ${token}`;

    const res = await fetch(`${cfg.url.replace(/\/+$/, "")}/functions/v1/storage-tier`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      return { data: null, error: mkErr(json?.error || json?.message || `Drive storage HTTP ${res.status}`, res.status) };
    }
    return { data: json as T, error: null };
  };

  const sessionCacheKey = async (bucket: string, path: string) => {
    const { data } = await client.auth.getSession();
    return `${getBackendConfig().url}:${data.session?.user?.id || "anon"}:${bucket}/${path}`;
  };

  return {
    listBuckets: async () => ({ data: [], error: null }),
    from(bucket: string) {
      const b = String(bucket || "").trim();
      return {
        async upload(rawPath: string, fileBody: unknown, fileOptions?: { contentType?: string; upsert?: boolean; cacheControl?: string }) {
          try {
            const path = cleanPath(rawPath);
            const blob = await bodyToBlob(fileBody, fileOptions?.contentType);
            const contentType = (fileOptions?.contentType || blob.type || "application/octet-stream").split(";")[0].trim();
            const upsert = fileOptions?.upsert ?? false;

            if (blob.size > RESUMABLE_THRESHOLD_BYTES) {
              // Direct browser -> Google Drive resumable upload (0 bytes through Supabase!)
              const sess = await invoke<{ uploadUrl: string }>({
                action: "upload_session",
                bucket: b,
                path,
                contentType,
                sizeBytes: blob.size,
              });
              if (sess.error || !sess.data?.uploadUrl) return { data: null, error: sess.error || mkErr("Failed to start Drive upload") };

              const upRes = await fetch(sess.data.uploadUrl, {
                method: "PUT",
                headers: { "Content-Type": contentType },
                body: blob,
              });
              if (!upRes.ok) return { data: null, error: mkErr(`Direct Drive upload failed (${upRes.status})`, upRes.status) };
              const uploadedMeta = await upRes.json();
              const reg = await invoke<{ path: string; driveFileId: string }>({
                action: "register_upload",
                bucket: b,
                path,
                driveFileId: uploadedMeta.id,
                contentType,
                sizeBytes: blob.size,
              });
              if (reg.error || !reg.data) return { data: null, error: reg.error || mkErr("Failed to register Drive upload") };
              clearDriveSignedUrlCache(b, path);
              return { data: { id: reg.data.driveFileId, path: reg.data.path, fullPath: `${b}/${reg.data.path}` }, error: null };
            }

            const base64 = await blobToBase64(blob);
            const res = await invoke<{ path: string; driveFileId: string }>({
              action: "upload",
              bucket: b,
              path,
              base64,
              contentType,
              upsert,
            });
            if (res.error || !res.data) return { data: null, error: res.error || mkErr("Drive upload failed") };
            clearDriveSignedUrlCache(b, path);
            return { data: { id: res.data.driveFileId, path: res.data.path, fullPath: `${b}/${res.data.path}` }, error: null };
          } catch (e: any) {
            return { data: null, error: mkErr(e?.message || String(e)) };
          }
        },

        async update(rawPath: string, fileBody: unknown, fileOptions?: { contentType?: string; upsert?: boolean; cacheControl?: string }) {
          return this.upload(rawPath, fileBody, { ...fileOptions, upsert: true });
        },

        getPublicUrl(rawPath: string) {
          const path = cleanPath(rawPath);
          const cfg = getBackendConfig();
          const base = cfg.url.replace(/\/+$/, "");
          const publicUrl = `${base}/functions/v1/storage-tier?action=fetch&bucket=${encodeURIComponent(b)}&path=${encodeURIComponent(path)}`;
          return { data: { publicUrl } };
        },

        async createSignedUrl(rawPath: string, expiresIn = 3600) {
          try {
            const path = cleanPath(rawPath);
            const key = await sessionCacheKey(b, path);
            const hit = signedUrlCache.get(key);
            if (hit && hit.exp > Date.now()) {
              return { data: { signedUrl: hit.url }, error: null };
            }
            const res = await invoke<{ signedUrl: string }>({
              action: "signed_url",
              bucket: b,
              path,
              expiresIn,
            });
            if (res.error || !res.data?.signedUrl) return { data: null, error: res.error || mkErr("Object not found", 404) };
            const ttlMs = Math.max(Math.min(expiresIn, PUBLIC_BUCKETS.has(b) ? 86400 : expiresIn) - 60, 30) * 1000;
            signedUrlCache.set(key, { url: res.data.signedUrl, exp: Date.now() + ttlMs });
            return { data: { signedUrl: res.data.signedUrl }, error: null };
          } catch (e: any) {
            return { data: null, error: mkErr(e?.message || String(e)) };
          }
        },

        async createSignedUrls(rawPaths: string[], expiresIn = 3600) {
          try {
            const paths = rawPaths.map(cleanPath);
            if (paths.length === 0) return { data: [], error: null };
            const res = await invoke<{ signedUrls: { path: string; signedUrl: string | null; error: string | null }[] }>({
              action: "signed_urls",
              bucket: b,
              paths,
              expiresIn,
            });
            if (res.error || !res.data) return { data: null, error: res.error || mkErr("Batch sign failed") };
            const ttlMs = Math.max(expiresIn - 60, 30) * 1000;
            for (const item of res.data.signedUrls) {
              if (item.signedUrl) {
                const key = await sessionCacheKey(b, item.path);
                signedUrlCache.set(key, { url: item.signedUrl, exp: Date.now() + ttlMs });
              }
            }
            return { data: res.data.signedUrls, error: null };
          } catch (e: any) {
            return { data: null, error: mkErr(e?.message || String(e)) };
          }
        },

        async download(rawPath: string) {
          try {
            const path = cleanPath(rawPath);
            const cfg = getBackendConfig();
            const { data: sessionData } = await client.auth.getSession();
            const token = sessionData.session?.access_token;
            const headers: Record<string, string> = { apikey: cfg.anonKey };
            if (token) headers["Authorization"] = `Bearer ${token}`;
            const fetchUrl = `${cfg.url.replace(/\/+$/, "")}/functions/v1/storage-tier?action=fetch&proxy=1&bucket=${encodeURIComponent(b)}&path=${encodeURIComponent(path)}`;
            const res = await fetch(fetchUrl, { headers });
            if (!res.ok) return { data: null, error: mkErr(`Download failed (${res.status})`, res.status) };
            return { data: await res.blob(), error: null };
          } catch (e: any) {
            return { data: null, error: mkErr(e?.message || String(e)) };
          }
        },

        async remove(rawPaths: string[]) {
          try {
            const paths = rawPaths.map(cleanPath).filter(Boolean);
            if (paths.length === 0) return { data: [], error: null };
            const res = await invoke<{ removed: string[] }>({
              action: "remove",
              bucket: b,
              paths,
            });
            if (res.error) return { data: null, error: res.error };
            for (const p of paths) clearDriveSignedUrlCache(b, p);
            return { data: (res.data?.removed ?? []).map((name) => ({ name })), error: null };
          } catch (e: any) {
            return { data: null, error: mkErr(e?.message || String(e)) };
          }
        },

        async list(prefix = "", options?: { limit?: number; offset?: number }) {
          try {
            const res = await invoke<{ items: any[] }>({
              action: "list",
              bucket: b,
              prefix: cleanPath(prefix),
              limit: options?.limit ?? 100,
              offset: options?.offset ?? 0,
            });
            if (res.error) return { data: null, error: res.error };
            return { data: res.data?.items ?? [], error: null };
          } catch (e: any) {
            return { data: null, error: mkErr(e?.message || String(e)) };
          }
        },
      };
    },
  };
}
