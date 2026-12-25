// Proxies Google Drive API v3 calls on behalf of the signed-in user.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { refreshAccessToken } from "../_shared/googleOauth.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
};


function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function isMissingAppUserCredential(status: number, bodyText: string) {
  // เฉพาะ 401 ที่ยืนยันว่า token หมดอายุจริง (invalid_grant / invalid token) ถึงจะ revoke
  // ไม่ใช่ 401 ชั่วคราวจาก quota/clock skew
  if (status !== 401) return false;
  return /invalid_grant|invalid_token|access_token|token expired|expired|revoked|invalid_client/i.test(bodyText);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } },
    );
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return json({ error: "unauthorized" }, 401);

    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: conn } = await admin
      .from("app_user_connections")
      .select("connection_key, auth_mode, refresh_token, access_token, access_token_expires_at")
      .eq("user_id", user.id)
      .eq("connector_id", "google_drive")
      .is("revoked_at", null)
      .maybeSingle();

    // Standalone: รองรับเฉพาะ Google OAuth ของโรงเรียนเอง (ไม่ใช้ connector gateway อีกต่อไป)
    const isNative = conn?.auth_mode === "google_oauth";
    if (!conn || !isNative || (!conn.refresh_token && !conn.access_token)) {
      return json({
        error: "not_connected",
        code: "GOOGLE_DRIVE_NOT_CONNECTED",
        message: "ยังไม่ได้เชื่อม Google Drive หรือการเชื่อมต่อเดิมหมดอายุ กรุณากดเชื่อมใหม่",
        reconnect_required: true,
      }, 428);
    }

    const body = await req.json();
    const { path, method = "GET", query = {}, headers = {}, body: reqBody, body_b64, upload_url } = body;
    if (!path && !upload_url) {
      return json({ error: "path required" }, 400);
    }

    const upperMethod = String(method || "GET").toUpperCase();
    if (["POST", "PUT", "PATCH", "DELETE"].includes(upperMethod) || upload_url) {
      const { data: roleRows, error: roleErr } = await admin.from("user_roles").select("role").eq("user_id", user.id);
      if (roleErr) return json({ error: "role_check_failed" }, 500);
      if ((roleRows ?? []).some((r: any) => r.role === "observer")) {
        return json({ error: "observer_read_only" }, 403);
      }
    }

    // โหมด standalone: ต่อ Google API โดยตรงด้วย access token ของผู้ใช้
    let nativeAccessToken: string | null = null;
    if (isNative) {
      const expMs = conn.access_token_expires_at ? Date.parse(conn.access_token_expires_at) : 0;
      if (conn.access_token && expMs - 60_000 > Date.now()) {
        nativeAccessToken = conn.access_token;
      } else if (conn.refresh_token) {
        try {
          const t = await refreshAccessToken(conn.refresh_token);
          nativeAccessToken = t.access_token;
          await admin.from("app_user_connections").update({
            access_token: t.access_token,
            access_token_expires_at: new Date(Date.now() + (t.expires_in ?? 3600) * 1000).toISOString(),
          }).eq("user_id", user.id).eq("connector_id", "google_drive");
        } catch (e) {
          console.error("refresh failed", e);
          return json({
            error: "app_user_credential_missing",
            code: "APP_USER_CREDENTIAL_MISSING",
            message: "การเชื่อม Google Drive หมดอายุ กรุณากดเชื่อมใหม่อีกครั้ง",
            reconnect_required: true,
          }, 428);
        }
      }
      if (!nativeAccessToken) {
        return json({ error: "not_connected", code: "GOOGLE_DRIVE_NOT_CONNECTED", reconnect_required: true }, 428);
      }
    }

    const rawTarget = upload_url ? String(upload_url) : String(path);
    if (!rawTarget.startsWith("/") || rawTarget.startsWith("//") || rawTarget.includes("@") || rawTarget.includes("\\") || rawTarget.includes("..")) {
      return json({ error: "invalid path" }, 400);
    }
    const baseUrl = upload_url
      ? `https://www.googleapis.com${rawTarget}`
      : `https://www.googleapis.com/drive/v3${rawTarget}`;
    const url = new URL(baseUrl);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "www.googleapis.com" ||
      !(url.pathname.startsWith("/drive/v3/") || url.pathname.startsWith("/upload/drive/v3/"))
    ) {
      return json({ error: "forbidden upstream path" }, 400);
    }
    Object.entries(query).forEach(([k, v]) => v != null && url.searchParams.set(k, String(v)));

    const safeHeaders: Record<string, string> = {};
    if (headers && typeof headers === "object") {
      for (const [k, v] of Object.entries(headers)) {
        const lower = k.toLowerCase();
        if (lower === "authorization" || lower === "host" || lower === "cookie") continue;
        safeHeaders[k] = String(v);
      }
    }
    const upstreamHeaders: Record<string, string> = {
      ...safeHeaders,
      "Authorization": `Bearer ${nativeAccessToken}`,
    };

    const MAX_PROXY_BYTES = 15 * 1024 * 1024;
    let finalBody: BodyInit | undefined;
    if (body_b64) {
      if (typeof body_b64 !== "string" || body_b64.length > Math.ceil(MAX_PROXY_BYTES / 3) * 4 + 8) {
        return json({ error: "payload_too_large" }, 413);
      }
      // decode base64 → Uint8Array for binary uploads
      const bin = atob(body_b64);
      if (bin.length > MAX_PROXY_BYTES) return json({ error: "payload_too_large" }, 413);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      finalBody = bytes;
    } else if (reqBody != null) {
      if (!upstreamHeaders["Content-Type"]) upstreamHeaders["Content-Type"] = "application/json";
      finalBody = typeof reqBody === "string" ? reqBody : JSON.stringify(reqBody);
    }

    const upstream = await fetch(url.toString(), {
      method: upperMethod,
      headers: upstreamHeaders,
      body: finalBody,
    });

    // Update last_used (awaited)
    const { error: usedErr } = await admin.from("app_user_connections")
      .update({ last_used_at: new Date().toISOString() })
      .eq("user_id", user.id).eq("connector_id", "google_drive");
    if (usedErr) console.warn("gdrive-proxy last_used_at update failed:", usedErr.message);

    const contentType = upstream.headers.get("Content-Type") ?? "application/json";
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => "");
      // ถ้า token หมดอายุระหว่างรัน (expiry race) ให้ลอง refresh + retry หนึ่งครั้งก่อน revoke
      if (upstream.status === 401 && conn.refresh_token) {
        try {
          const t = await refreshAccessToken(conn.refresh_token);
          await admin.from("app_user_connections").update({
            access_token: t.access_token,
            access_token_expires_at: new Date(Date.now() + (t.expires_in ?? 3600) * 1000).toISOString(),
          }).eq("user_id", user.id).eq("connector_id", "google_drive");
          const retried = await fetch(url.toString(), {
            method,
            headers: { ...upstreamHeaders, "Authorization": `Bearer ${t.access_token}` },
            body: finalBody,
          });
          if (retried.ok) {
            if (retried.status === 204 || retried.status === 205) {
              return new Response(null, { status: retried.status, headers: corsHeaders });
            }
            const retryContentType = retried.headers.get("Content-Type") ?? "application/json";
            if (retryContentType.startsWith("application/json") || retryContentType.startsWith("text/") || retryContentType.includes("+json")) {
              const retryText = await retried.text();
              return new Response(retryText, { status: retried.status, headers: { ...corsHeaders, "Content-Type": retryContentType } });
            }
            return new Response(retried.body, {
              status: retried.status,
              headers: {
                ...corsHeaders,
                "Content-Type": retryContentType,
                "Content-Disposition": retried.headers.get("Content-Disposition") ?? "",
              },
            });
          }
        } catch (e) {
          console.error("refresh-on-401 failed", e);
        }
      }
      if (isMissingAppUserCredential(upstream.status, text)) {
        await admin.from("app_user_connections")
          .update({ revoked_at: new Date().toISOString() })
          .eq("user_id", user.id)
          .eq("connector_id", "google_drive")
          .is("revoked_at", null);

        return json({
          error: "app_user_credential_missing",
          code: "APP_USER_CREDENTIAL_MISSING",
          message: "บัญชี Google Drive ที่เชื่อมไว้ใช้ไม่ได้แล้ว กรุณากดเชื่อม Google Drive ใหม่อีกครั้ง",
          reconnect_required: true,
        }, 428);
      }

      return json({
        error: "Provider request failed",
        status: upstream.status,
        details: text,
      }, upstream.status);
    }

    // Empty successful responses (notably Drive DELETE) cannot contain a body.
    if (upstream.status === 204 || upstream.status === 205) {
      return new Response(null, { status: upstream.status, headers: corsHeaders });
    }
    // Stream download responses directly
    if (contentType.startsWith("application/json") || contentType.startsWith("text/") || contentType.includes("+json")) {
      const text = await upstream.text();
      return new Response(text, { status: upstream.status, headers: { ...corsHeaders, "Content-Type": contentType } });
    }
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        ...corsHeaders,
        "Content-Type": contentType,
        "Content-Disposition": upstream.headers.get("Content-Disposition") ?? "",
      },
    });
  } catch (e) {
    console.error(e);
    return json({ error: String(e) }, 500);
  }
});
