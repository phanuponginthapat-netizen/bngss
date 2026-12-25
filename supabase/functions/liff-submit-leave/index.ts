// LIFF leave submission — service-role insert + ผูก lineUserId กับ student/personnel
// ผู้ใช้ LIFF ไม่ได้ sign-in Supabase Auth จึง insert ผ่าน anon client ไม่ได้ (RLS บล็อก)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

import { corsHeadersPost as corsHeaders } from "../_shared/cors.ts";
import { getSecret } from "../_shared/getSecret.ts";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function isValidDate(d: unknown): d is string {
  if (typeof d !== "string" || !DATE_RE.test(d)) return false;
  const parsed = new Date(`${d}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === d;
}
function isSafeHttpUrl(u: string): boolean {
  try {
    const parsed = new URL(u);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  try {
    const body = await req.json().catch(() => null);
    const {
      leave_type,
      start_date,
      end_date,
      reason,
      attachment_url,
    } = body || {};

    if (!leave_type || typeof leave_type !== "string" || !leave_type.trim() || leave_type.trim().length > 50) {
      return json({ error: "invalid_leave_type" }, 400);
    }
    if (!isValidDate(start_date) || !isValidDate(end_date) || start_date > end_date) {
      return json({ error: "invalid_date_range" }, 400);
    }
    const cleanReason = reason == null || reason === "" ? null : typeof reason === "string" ? reason.trim() : null;
    if (reason != null && reason !== "" && (typeof reason !== "string" || reason.length > 1000)) {
      return json({ error: "invalid_reason" }, 400);
    }
    const cleanAttachmentUrl = attachment_url == null || attachment_url === "" ? null : typeof attachment_url === "string" ? attachment_url.trim() : null;
    if (attachment_url != null && attachment_url !== "" && (typeof attachment_url !== "string" || attachment_url.length > 1000 || !isSafeHttpUrl(attachment_url.trim()))) {
      return json({ error: "invalid_attachment_url" }, 400);
    }
    const cleanLeaveType = leave_type.trim();

    // Verify expected LINE channel ID before verifying token (fail closed).
    const expectedChannelId = (
      (await getSecret("LINE_LIFF_CHANNEL_ID").catch(() => null)) ||
      (await getSecret("LINE_LOGIN_CHANNEL_ID").catch(() => null)) ||
      ""
    ).trim();
    if (!expectedChannelId) {
      return json({ error: "line_channel_not_configured" }, 503);
    }

    // Verify LINE access token from Authorization header — derive line_user_id server-side
    const authHeader = req.headers.get("authorization") || req.headers.get("Authorization") || "";
    const accessToken = authHeader.toLowerCase().startsWith("bearer ")
      ? authHeader.slice(7).trim()
      : "";
    if (!accessToken) {
      return json({ error: "missing_line_access_token" }, 401);
    }

    // Validate token audience/expiry via LINE verify endpoint
    const verifyRes = await fetch(
      `https://api.line.me/oauth2/v2.1/verify?access_token=${encodeURIComponent(accessToken)}`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!verifyRes.ok) {
      return json({ error: "invalid_line_access_token" }, 401);
    }
    const verifyData = await verifyRes.json().catch(() => null) as
      | { client_id?: string; expires_in?: number }
      | null;
    if (!verifyData || typeof verifyData.expires_in !== "number" || verifyData.expires_in <= 0) {
      return json({ error: "invalid_line_access_token" }, 401);
    }
    if (!verifyData.client_id || verifyData.client_id !== expectedChannelId) {
      return json({ error: "invalid_line_access_token_audience" }, 401);
    }

    // Derive the LINE user id from the verified token (never trust client-supplied value)
    const profileRes = await fetch("https://api.line.me/v2/profile", {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!profileRes.ok) {
      return json({ error: "invalid_line_access_token" }, 401);
    }
    const profile = await profileRes.json().catch(() => null) as { userId?: string } | null;
    const line_user_id = profile?.userId || "";
    if (!/^U[0-9a-f]{32}$/i.test(line_user_id)) {
      return json({ error: "invalid_line_user_id" }, 401);
    }

    const sb = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // 1) หา student ตาม lineUserId (3 slot)
    const { data: students, error: stuErr } = await sb
      .from("students")
      .select("id, prefix, first_name, last_name, classroom_id, line_user_id, line_user_id_2, line_user_id_3")
      .or(
        `line_user_id.eq.${line_user_id},line_user_id_2.eq.${line_user_id},line_user_id_3.eq.${line_user_id}`,
      )
      .limit(1);
    if (stuErr) return json({ error: "lookup_failed" }, 500);

    const student = students?.[0];

    if (student) {
      const { data: stl, error } = await sb
        .from("student_leaves")
        .insert({
          student_id: student.id,
          leave_type: cleanLeaveType,
          start_date,
          end_date,
          reason: cleanReason,
          attachment_url: cleanAttachmentUrl,
          status: "pending",
        })
        .select("id")
        .single();
      if (error) return json({ error: error.message }, 400);

      // แจ้งเตือน admin/director/teacher ผ่าน notify-fanout
      const notified = await fanout(sb, {
        roles: ["admin", "director", "teacher"],
        title: `📩 ใบลานักเรียน: ${student.prefix || ""}${student.first_name} ${student.last_name}`,
        body: `${cleanLeaveType} • ${start_date} ถึง ${end_date}`,
        type: "student_leave",
        severity: "info",
        reference_id: stl?.id,
        reference_type: "student_leaves",
        url: "/dashboard/student/leave",
      });

      return json({ ok: true, kind: "student", id: stl?.id, notified });
    }

    // 2) staff path — หา personnel จาก line_user_id ผ่าน profiles
    const { data: prof, error: profErr } = await sb
      .from("profiles")
      .select("id")
      .eq("line_user_id", line_user_id)
      .maybeSingle();
    if (profErr) return json({ error: "lookup_failed" }, 500);
    const { data: per, error: perErr } = prof
      ? await sb.from("personnel").select("id, first_name, last_name").eq("user_id", prof.id).maybeSingle()
      : { data: null as any, error: null };
    if (perErr) return json({ error: "lookup_failed" }, 500);

    if (!per) return json({ error: "ยังไม่ได้ผูกบัญชี LINE กับนักเรียน/บุคลากร" }, 403);

    const { data: stl, error } = await sb
      .from("staff_leaves")
      .insert({
        personnel_id: per.id,
        leave_type: cleanLeaveType,
        start_date,
        end_date,
        reason: cleanReason,
        attachment_url: cleanAttachmentUrl,
        status: "pending",
      })
      .select("id")
      .single();
    if (error) return json({ error: error.message }, 400);

    const notified = await fanout(sb, {
      roles: ["admin", "director"],
      title: `📩 ใบลาบุคลากร: ${per.first_name || ""} ${per.last_name || ""}`.trim(),
      body: `${cleanLeaveType} • ${start_date} ถึง ${end_date}`,
      type: "staff_leave",
      severity: "info",
      reference_id: stl?.id,
      reference_type: "staff_leaves",
      url: "/dashboard/hr/leave",
    });

    return json({ ok: true, kind: "staff", id: stl?.id, notified });
  } catch (e: any) {
    console.error("liff-submit-leave error:", e);
    return json({ error: "internal_error" }, 500);
  }
});

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function fanout(sb: any, payload: any): Promise<boolean> {
  try {
    // หา user_ids ตาม role
    const { data: roleRows, error: roleErr } = await sb
      .from("user_roles")
      .select("user_id")
      .in("role", payload.roles);
    if (roleErr) {
      console.error("fanout role lookup failed", roleErr.message);
      return false;
    }
    const userIds = [...new Set((roleRows ?? []).map((r: any) => r.user_id))].filter(Boolean);
    if (!userIds.length) return true;

    const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/notify-fanout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!}`,
      },
      body: JSON.stringify({
        user_ids: userIds,
        title: payload.title,
        body: payload.body,
        type: payload.type,
        severity: payload.severity,
        reference_id: payload.reference_id,
        reference_type: payload.reference_type,
        url: payload.url,
      }),
    });
    if (!res.ok) {
      console.error("fanout failed status", res.status);
      return false;
    }
    return true;
  } catch (e) {
    console.error("fanout failed", e);
    return false;
  }
}
