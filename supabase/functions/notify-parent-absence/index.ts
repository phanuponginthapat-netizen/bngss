import { corsHeadersWithCron } from "../_shared/cors.ts";
import { makeAdmin } from "../_shared/supabaseAdmin.ts";
import { requireCronOrAdmin } from "../_shared/requireCron.ts";
import { sendFcm } from "../_shared/fcmPush.ts";
import { pushOne } from "../_shared/webPush.ts";

type AbsentStudent = {
  student_id: string;
  student_name: string;
  status: string;
};

type RequestBody = {
  attendance_date: string;
  absent_students: AbsentStudent[];
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeadersWithCron });
  }

  try {
    if (req.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: { ...corsHeadersWithCron, "Content-Type": "application/json" },
      });
    }

    const authCheck = await requireCronOrAdmin(req, corsHeadersWithCron);
    if (authCheck) return authCheck;

    const body: RequestBody = await req.json();
    const { attendance_date, absent_students } = body;

    if (!attendance_date || !absent_students?.length) {
      return new Response(
        JSON.stringify({ error: "attendance_date and absent_students required" }),
        { status: 400, headers: { ...corsHeadersWithCron, "Content-Type": "application/json" } },
      );
    }

    const admin = makeAdmin();

    const studentIds = absent_students.map((s) => s.student_id);
    const { data: students, error: studentErr } = await admin
      .from("students")
      .select("id, parent_user_id, parent_user_id_2")
      .in("id", studentIds);

    if (studentErr) throw studentErr;

    const parentMap = new Map<string, string[]>();
    for (const s of students ?? []) {
      const ids: string[] = [];
      if (s.parent_user_id) ids.push(s.parent_user_id);
      if (s.parent_user_id_2) ids.push(s.parent_user_id_2);
      if (ids.length) parentMap.set(s.id, ids);
    }

    const allParentIds = [...new Set([...parentMap.values()].flat())];

    if (!allParentIds.length) {
      return new Response(
        JSON.stringify({ sent: 0, total: 0, message: "No parent user IDs found" }),
        { headers: { ...corsHeadersWithCron, "Content-Type": "application/json" } },
      );
    }

    const { data: subs, error: subErr } = await admin
      .from("push_subscriptions")
      .select("id, endpoint, p256dh, auth, provider, device_token, user_id")
      .in("user_id", allParentIds);

    if (subErr) throw subErr;

    const statusLabel = (s: string) => (s === "late" ? "มาสาย" : "ขาดเรียน");

    let sent = 0;
    let failed = 0;
    const errors: string[] = [];

    const notifications: Array<{
      user_id: string;
      title: string;
      body: string;
      type: string;
      severity: string;
      url: string;
      read: boolean;
    }> = [];

    for (const student of absent_students) {
      const parentIds = parentMap.get(student.student_id) ?? [];
      const label = statusLabel(student.status);

      for (const parentId of parentIds) {
        notifications.push({
          user_id: parentId,
          title: "📋 แจ้งเตือนการขาดเรียน",
          body: `${student.student_name} — ${label} วันที่ ${attendance_date}`,
          type: "attendance_absent",
          severity: "warning",
          url: "/dashboard/student/attendance",
          read: false,
        });
      }
    }

    let notificationInsertError: string | null = null;
    if (notifications.length) {
      const { error: notifErr } = await admin.from("notifications").insert(
        // notifications columns are message/is_read; this function sends the pushes itself.
        notifications.map((n: any) => ({ user_id: n.user_id, title: n.title, message: n.body, type: n.type, is_read: false, push_sent: true })),
      );
      if (notifErr) {
        notificationInsertError = notifErr.message;
        console.error("Notification insert error:", notifErr);
      }
    }

    await Promise.all(
      (subs ?? []).map(async (s: any) => {
        const isFcm = s.provider === "fcm" && !!s.device_token;

        const matchingStudents = absent_students.filter((st) => {
          const pids = parentMap.get(st.student_id) ?? [];
          return pids.includes(s.user_id);
        });

        for (const matchingStudent of matchingStudents) {
          const label = statusLabel(matchingStudent.status);
          const name = matchingStudent.student_name ?? "นักเรียน";

          const payload = {
            title: "📋 แจ้งเตือนการขาดเรียน",
            body: `${name} — ${label} วันที่ ${attendance_date}`,
            url: "/dashboard/student/attendance",
            tag: `attendance-absent-${matchingStudent.student_id}`,
          };

          const r = isFcm
            ? await sendFcm(s.device_token, payload)
            : await pushOne(s, payload);

          if (r.ok) {
            sent++;
          } else {
            failed++;
            if (r.gone) {
              const { error: delErr } = await admin.from("push_subscriptions").delete().eq("id", s.id);
              if (delErr) console.warn("notify-parent-absence delete sub failed:", s.id, delErr.message);
              break;
            }
            if (r.error && errors.length < 5) {
              errors.push(`${r.status ?? "?"}: ${r.error}`);
            }
          }
        }
      }),
    );

    const hasError = Boolean(notificationInsertError) || (sent === 0 && failed > 0);
    return new Response(
      JSON.stringify({
        ok: !hasError,
        sent,
        failed,
        total: subs?.length ?? 0,
        notifications: notificationInsertError ? 0 : notifications.length,
        notificationError: notificationInsertError,
        errors,
      }),
      { status: hasError ? 500 : 200, headers: { ...corsHeadersWithCron, "Content-Type": "application/json" } },
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err?.message || String(err) }), {
      status: 500,
      headers: { ...corsHeadersWithCron, "Content-Type": "application/json" },
    });
  }
});
