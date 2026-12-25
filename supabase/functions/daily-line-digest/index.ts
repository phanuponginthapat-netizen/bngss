// Daily LINE digest — push สรุปประจำวันให้ผู้ใช้ที่เปิด opt-in
// Trigger: cron 06:30 Asia/Bangkok (เซ็ตด้วย pg_cron)
import { corsHeadersWithCron as corsHeaders } from "../_shared/cors.ts";
import { createClient } from "npm:@supabase/supabase-js@2.49.1";
import { getSecret } from "../_shared/getSecret.ts";
import { requireCronOrAdmin } from "../_shared/requireCron.ts";
import { bkkDateISO, addDaysBkkISO, toCE } from "../_shared/thaiDate.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const supabase = createClient(SUPABASE_URL, SERVICE_KEY);

async function pushLine(to: string, messages: unknown[]): Promise<boolean> {
  const LINE_TOKEN = await getSecret(["LINE", "CHANNEL", "ACCESS", "TOKEN"].join("_"));
  if (!LINE_TOKEN) return false;
  try {
    const res = await fetch("https://api.line.me/v2/bot/message/push", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${LINE_TOKEN}`,
      },
      body: JSON.stringify({ to, messages }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.error("LINE push failed:", res.status);
      return false;
    }
    return true;
  } catch (e) {
    console.error("LINE push error:", String(e));
    return false;
  }
}

function bkkWeekdayMon1(isoDate: string): number {
  // Noon +07:00 is always the same calendar day in UTC
  const utcd = new Date(`${isoDate}T12:00:00+07:00`).getUTCDay(); // 0=Sun..6=Sat
  return ((utcd + 6) % 7) + 1; // 1=Mon..7=Sun
}

async function resolveCurrentTerm(todayIso: string): Promise<{ academicYearCE: number; semester: number } | null> {
  const [periodRes, settingRes] = await Promise.all([
    supabase.from("academic_periods").select("academic_year_be, semester, start_date, end_date").order("start_date", { ascending: false }),
    supabase.from("school_settings").select("setting_key, setting_value").in("setting_key", ["academic_year_override", "semester_override"]),
  ]);
  if (periodRes.error) throw periodRes.error;
  if (settingRes.error) throw settingRes.error;
  const periods = periodRes.data ?? [];
  const settings = Object.fromEntries((settingRes.data ?? []).map((r: any) => [r.setting_key, r.setting_value]));
  const yearOverride = Number(settings.academic_year_override);
  const semOverride = Number(settings.semester_override);
  const automatic = periods.find((p: any) => p.start_date && p.end_date && p.start_date <= todayIso && p.end_date >= todayIso)
    ?? periods.find((p: any) => p.end_date && p.end_date < todayIso);
  const yearRaw = yearOverride > 2000 ? yearOverride : Number(automatic?.academic_year_be);
  const semRaw = [1, 2].includes(semOverride) ? semOverride : Number(automatic?.semester);
  if (!Number.isFinite(yearRaw) || yearRaw <= 0 || ![1, 2].includes(semRaw)) return null;
  return { academicYearCE: toCE(yearRaw), semester: semRaw };
}

async function buildParentDigest(studentIds: string[], date: string) {
  if (!studentIds.length) return null;
  const lines: string[] = [`📅 สรุปประจำวัน ${date}`];

  // Attendance วันนี้
  const { data: att, error: attErr } = await supabase
    .from("attendance")
    .select("student_id,status,students(prefix,first_name,last_name)")
    .in("student_id", studentIds)
    .eq("attendance_date", date)
    .is("subject_id", null);
  if (attErr) throw attErr;
  if (att?.length) {
    lines.push("", "🏫 การมาเรียน:");
    for (const a of att) {
      const s: any = a.students;
      const name = s ? `${s.prefix ?? ""}${s.first_name} ${s.last_name}` : "นักเรียน";
      const emoji = a.status === "present" ? "✅" : a.status === "absent" ? "❌" : "⚠️";
      lines.push(`${emoji} ${name}: ${a.status}`);
    }
  }

  // Behavior 7 วันล่าสุด
  const weekAgo = addDaysBkkISO(-7);
  const { data: bh, error: bhErr } = await supabase
    .from("behavior_records")
    .select("description,points,behavior_type,record_date")
    .in("student_id", studentIds)
    .gte("record_date", weekAgo)
    .order("record_date", { ascending: false })
    .limit(5);
  if (bhErr) throw bhErr;
  if (bh?.length) {
    lines.push("", "📝 พฤติกรรม 7 วันล่าสุด:");
    bh.forEach((b) =>
      lines.push(`${b.behavior_type === "positive" ? "⭐" : "⚠️"} ${b.record_date}: ${b.description}`),
    );
  }

  return lines.length > 1 ? lines.join("\n") : null;
}

async function buildTeacherDigest(
  personnelId: string,
  date: string,
  term: { academicYearCE: number; semester: number } | null,
) {
  const dow = bkkWeekdayMon1(date); // 1=Mon..7=Sun (จับให้ตรง schedules.day_of_week)
  const { data: p, error: pErr } = await supabase
    .from("personnel")
    .select("prefix,first_name,last_name")
    .eq("id", personnelId)
    .maybeSingle();
  if (pErr) throw pErr;
  if (!p) return null;
  const teacherName = `${p.prefix ?? ""}${p.first_name} ${p.last_name}`;

  let schedQuery = supabase
    .from("schedules")
    .select("period,subjects(name_th,name_en),classrooms(name)")
    .eq("teacher_name", teacherName)
    .eq("day_of_week", dow)
    .order("period");
  if (term) {
    schedQuery = schedQuery.eq("academic_year", term.academicYearCE).eq("semester", term.semester);
  }
  const { data: sched, error: schedErr } = await schedQuery;
  if (schedErr) throw schedErr;

  const lines = [`📅 ตารางสอนวันนี้ (${date})`];
  if (sched?.length) {
    sched.forEach((s: any) =>
      lines.push(`คาบ ${s.period} • ${s.subjects?.name_th ?? s.subjects?.name_en ?? "-"} • ${s.classrooms?.name ?? "-"}`),
    );
  } else {
    lines.push("ไม่มีคาบสอนวันนี้");
  }

  // สอนแทน
  const { data: sub, error: subErr } = await supabase
    .from("substitute_teaching")
    .select("period,subjects(name_th,name_en),classrooms(name)")
    .eq("substitute_teacher", teacherName)
    .eq("teaching_date", date);
  if (subErr) throw subErr;
  if (sub?.length) {
    lines.push("", "🔁 สอนแทน:");
    sub.forEach((s: any) =>
      lines.push(`${s.period} • ${s.subjects?.name_th ?? s.subjects?.name_en ?? "-"} • ${s.classrooms?.name ?? "-"}`),
    );
  }

  return lines.join("\n");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const denied = await requireCronOrAdmin(req, corsHeaders);
  if (denied) return denied;
  try {
    const date = bkkDateISO(new Date());
    const term = await resolveCurrentTerm(date);

    // ดึงผู้ใช้ที่เปิด digest
    const { data: prefs, error: prefsErr } = await supabase
      .from("line_user_preferences")
      .select("line_user_id,role")
      .eq("digest_enabled", true);
    if (prefsErr) throw prefsErr;

    let sent = 0;
    let failed = 0;
    for (const pref of prefs ?? []) {
      const lineId = pref.line_user_id;
      let text: string | null = null;

      if (pref.role === "teacher") {
        const { data: prof, error: profErr } = await supabase
          .from("profiles").select("id").eq("line_user_id", lineId).maybeSingle();
        if (profErr) throw profErr;
        if (prof) {
          const { data: per, error: perErr } = await supabase
            .from("personnel").select("id").eq("user_id", prof.id).maybeSingle();
          if (perErr) throw perErr;
          if (per) text = await buildTeacherDigest(per.id, date, term);
        }
      } else {
        // parent/student
        const { data: studs, error: studsErr } = await supabase
          .from("students")
          .select("id")
          .or(`line_user_id.eq.${lineId},line_user_id_2.eq.${lineId},line_user_id_3.eq.${lineId}`);
        if (studsErr) throw studsErr;
        const ids = (studs ?? []).map((s) => s.id);
        text = await buildParentDigest(ids, date);
      }

      if (text) {
        const ok = await pushLine(lineId, [{ type: "text", text }]);
        if (ok) sent++;
        else failed++;
      }
    }

    return new Response(JSON.stringify({ ok: failed === 0, sent, failed, total: prefs?.length ?? 0 }), {
      status: failed > 0 ? 502 : 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e) {
    console.error("digest error", e);
    return new Response(JSON.stringify({ error: String(e) }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
