// รายงานการมาโรงเรียนประจำวัน — แยกระดับชั้น / ชาย-หญิง / รวมประจำวัน
// ส่งให้ admin ทุกวันเวลา 09:00 น. (Asia/Bangkok) ผ่าน pg_cron
// ผลลัพธ์: บันทึก notifications ให้ admin + ส่ง Google Chat card สวย ๆ
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { requireCronOrAdmin } from "../_shared/requireCron.ts";
import { corsHeadersWithCron as corsHeaders } from "../_shared/cors.ts";
import { makeAdmin } from "../_shared/supabaseAdmin.ts";
import { notifyGChat } from "../_shared/fanout.ts";
import { readDigestRows, resolveDigestStatuses, markMissingAsAbsent } from "../_shared/attendanceDigest.ts";
import { bkkDateISO } from "../_shared/thaiDate.ts";

const GRADE_ORDER = ["ป.1","ป.2","ป.3","ป.4","ป.5","ป.6","ม.1","ม.2","ม.3","ม.4","ม.5","ม.6"];

type Cell = { total: number; present: number; absent: number; late: number; leave: number; unrecorded: number };
const newCell = (): Cell => ({ total: 0, present: 0, absent: 0, late: 0, leave: 0, unrecorded: 0 });

function pad(s: string | number, w: number, right = false) {
  const str = String(s);
  // นับความกว้างคร่าว ๆ (ตัวอักษรไทย ~1)
  const len = [...str].length;
  const space = " ".repeat(Math.max(0, w - len));
  return right ? space + str : str + space;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  const denied = await requireCronOrAdmin(req, corsHeaders);
  if (denied) return denied;

  try {
    const body = await req.json().catch(() => ({}));
    const today = bkkDateISO(new Date());
    const targetDate: string = body.date || today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
      return new Response(JSON.stringify({ error: "Invalid date format" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const sendChat: boolean = body.send_chat !== false;
    const sendNotif: boolean = body.send_notification !== false;

    const sb = makeAdmin();

    const { data: settingRows, error: settingsError } = await sb
      .from("school_settings")
      .select("setting_key,setting_value")
      .in("setting_key", ["clock_late_threshold", "clock_in_end"]);
    if (settingsError) throw settingsError;
    const settings = Object.fromEntries((settingRows ?? []).map((row: any) => [row.setting_key, row.setting_value]));
    const threshold = settings.clock_late_threshold || "08:30";
    const checkInEnd = settings.clock_in_end || threshold;

    // 1) นักเรียน active + 2) attendance + 3) face_scan_logs (แบ่งหน้าครบทุกแถว)
    const [students, atts, scans] = await Promise.all([
      readDigestRows<any>((a, b) =>
        sb.from("students")
          .select("id, gender, classroom_id, classrooms!students_classroom_id_fkey(grade_level)")
          .eq("status", "active")
          .order("id", { ascending: true })
          .range(a, b)
      ),
      readDigestRows<any>((a, b) =>
        sb.from("attendance")
          .select("student_id, status")
          .eq("attendance_date", targetDate)
          .is("subject_id", null)
          .order("id", { ascending: true })
          .range(a, b)
      ),
      readDigestRows<any>((a, b) =>
        sb.from("face_scan_logs")
          .select("student_id, scan_time, created_at, scan_type")
          .eq("scan_date", targetDate)
          .in("scan_type", ["entry", "assembly"])
          .order("id", { ascending: true })
          .range(a, b)
      ),
    ]);

    const statusOf = resolveDigestStatuses(atts, scans, threshold);
    if (targetDate <= today) {
      const nowClock = targetDate < today
        ? "23:59:59"
        : new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Bangkok", hour12: false, hourCycle: "h23" });
      markMissingAsAbsent(statusOf, students.map((s: any) => s.id), nowClock, checkInEnd);
    }

    // 3) จัดกลุ่ม grade x gender
    const grid = new Map<string, { male: Cell; female: Cell; other: Cell }>();
    const ensure = (g: string) => {
      if (!grid.has(g)) grid.set(g, { male: newCell(), female: newCell(), other: newCell() });
      return grid.get(g)!;
    };

    const total = newCell();
    const totalM = newCell();
    const totalF = newCell();

    for (const s of students) {
      const grade = s.classrooms?.grade_level || "ไม่ระบุ";
      const row = ensure(grade);
      const cell = s.gender === "ชาย" ? row.male : s.gender === "หญิง" ? row.female : row.other;
      const bucket = s.gender === "ชาย" ? totalM : s.gender === "หญิง" ? totalF : null;

      cell.total++; total.total++; if (bucket) bucket.total++;
      const st = statusOf.get(s.id) ?? "unrecorded";
      const key = st === "present" ? "present"
        : st === "late" ? "late"
        : st === "leave" || st === "sick" ? "leave"
        : st === "absent" ? "absent"
        : "unrecorded";
      cell[key]++; total[key]++; if (bucket) bucket[key]++;
    }

    // 4) สร้างตาราง (เรียง grade ตาม GRADE_ORDER)
    const grades = Array.from(grid.keys()).sort((a, b) => {
      const ia = GRADE_ORDER.indexOf(a); const ib = GRADE_ORDER.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });

    // ตารางแบบ monospace สำหรับข้อความทั่วไป
    const head = `${pad("ชั้น", 8)}│${pad("ชาย", 18, true)}│${pad("หญิง", 18, true)}│${pad("รวม", 20, true)}`;
    const sub  = `${pad("",     8)}│${pad("ม/ส/ล/ข",18,true)}│${pad("ม/ส/ล/ข",18,true)}│${pad("ม/ส/ล/ข/ทั้งหมด",20,true)}`;
    const sep  = "─".repeat(8) + "┼" + "─".repeat(18) + "┼" + "─".repeat(18) + "┼" + "─".repeat(20);
    const fmtCell = (c: Cell) => `${c.present}/${c.late}/${c.leave}/${c.absent}`;
    const fmtTot  = (c: Cell) => `${c.present}/${c.late}/${c.leave}/${c.absent}/${c.total}`;

    const rows = grades.map((g) => {
      const r = grid.get(g)!;
      return `${pad(g,8)}│${pad(fmtCell(r.male),18,true)}│${pad(fmtCell(r.female),18,true)}│${pad(fmtTot({
        total: r.male.total + r.female.total + r.other.total,
        present: r.male.present + r.female.present + r.other.present,
        late: r.male.late + r.female.late + r.other.late,
        leave: r.male.leave + r.female.leave + r.other.leave,
        absent: r.male.absent + r.female.absent + r.other.absent,
        unrecorded: r.male.unrecorded + r.female.unrecorded + r.other.unrecorded,
      }),20,true)}`;
    });

    const grandRow = `${pad("รวม",8)}│${pad(fmtCell(totalM),18,true)}│${pad(fmtCell(totalF),18,true)}│${pad(fmtTot(total),20,true)}`;

    const dateTH = new Date(targetDate + "T00:00:00+07:00").toLocaleDateString("th-TH", {
      timeZone: "Asia/Bangkok", weekday: "long", day: "numeric", month: "long", year: "numeric",
    });

    const pct = total.total > 0 ? Math.round(((total.present + total.late) / total.total) * 100) : 0;

    const tableText = ["📋 สรุปการมาโรงเรียน (มา/สาย/ลา/ขาด)",
      "```", head, sub, sep, ...rows, sep, grandRow, "```"].join("\n");

    const summaryLines = [
      `📅 ${dateTH}`,
      `👥 นักเรียนทั้งหมด ${total.total} คน`,
      `✅ มาเรียน ${total.present + total.late} คน (${pct}%) — ตรงเวลา ${total.present} • สาย ${total.late}`,
      `🏖️ ลา ${total.leave} คน  •  ❌ ขาด ${total.absent} คน${total.unrecorded > 0 ? `  •  ⏳ ยังไม่บันทึก ${total.unrecorded} คน` : ""}`,
      `👦 ชาย: มา ${totalM.present + totalM.late}/${totalM.total} • ขาด ${totalM.absent}`,
      `👧 หญิง: มา ${totalF.present + totalF.late}/${totalF.total} • ขาด ${totalF.absent}`,
    ];
    const summary = summaryLines.join("\n");

    const fullMessage = `${summary}\n\n${tableText}`;

    // 5) แจ้ง admin ในระบบ
    let notifCount = 0;
    if (sendNotif) {
      const { data: admins, error: adminsErr } = await sb.from("user_roles").select("user_id").in("role", ["admin","director"]);
      if (adminsErr) throw adminsErr;
      const ids = Array.from(new Set((admins || []).map((a: any) => a.user_id).filter(Boolean)));
      if (ids.length > 0) {
        const rows = ids.map((uid) => ({
          user_id: uid,
          title: `📊 รายงานการมาโรงเรียน ${dateTH}`,
          message: summary,
          type: "attendance_daily_report",
          reference_type: "attendance_report",
          reference_id: null,
        }));
        const { error: nErr } = await sb.from("notifications").insert(rows);
        if (nErr) throw nErr;
        notifCount = ids.length;
      }
    }

    // 6) Google Chat
    let chatResult: any = { ok: true, skipped: true };
    if (sendChat) {
      const fields: Record<string, string> = {
        "นักเรียนทั้งหมด": `${total.total} คน`,
        "มาเรียน": `${total.present + total.late} (${pct}%)`,
        "ตรงเวลา": `${total.present}`,
        "สาย": `${total.late}`,
        "ลา": `${total.leave}`,
        "ขาด": `${total.absent}`,
        "ยังไม่บันทึก": `${total.unrecorded}`,
        "ชาย (มา/ทั้งหมด)": `${totalM.present + totalM.late}/${totalM.total}`,
        "หญิง (มา/ทั้งหมด)": `${totalF.present + totalF.late}/${totalF.total}`,
      };

      const chatTable = `<font face="monospace">${[head, sub, sep, ...rows, sep, grandRow].join("\n")}</font>`;

      chatResult = await notifyGChat({
        notification_type: "attendance_daily_report",
        title: `📊 รายงานการมาโรงเรียน ${dateTH}`,
        message: `${summary}\n\n${chatTable}`,
        severity: pct >= 90 ? "success" : pct >= 75 ? "info" : "warning",
        fields,
      });
    }

    const ok = !sendChat || chatResult?.ok !== false;
    return new Response(JSON.stringify({
      ok,
      date: targetDate,
      totals: { ...total, male: totalM, female: totalF, percent: pct },
      by_grade: grades.map((g) => ({ grade: g, ...grid.get(g)! })),
      notified_admins: notifCount,
      chat: chatResult,
      preview: fullMessage,
    }), { status: ok ? 200 : 502, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  } catch (e: any) {
    console.error("attendance-daily-report error:", e);
    return new Response(JSON.stringify({ error: e.message }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
