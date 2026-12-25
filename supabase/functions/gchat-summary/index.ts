// Google Chat summary report: daily / monthly / term
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { requireCronOrAdmin } from "../_shared/requireCron.ts";

import { corsHeadersWithCron as corsHeaders } from "../_shared/cors.ts";
import { bkkDateISO } from "../_shared/thaiDate.ts";

type Period = "daily" | "monthly" | "term";

function pad2(n: number) {
  return String(n).padStart(2, "0");
}

function rangeFor(period: Period): { from: string; to: string; label: string } {
  const [y, m, d] = bkkDateISO(new Date()).split("-").map(Number); // m is 1..12
  if (period === "daily") {
    const fromIso = `${y}-${pad2(m)}-${pad2(d)}`;
    const nextDate = new Date(Date.UTC(y, m - 1, d + 1, 12, 0, 0));
    const toIso = `${nextDate.getUTCFullYear()}-${pad2(nextDate.getUTCMonth() + 1)}-${pad2(nextDate.getUTCDate())}`;
    const fromDate = new Date(`${fromIso}T00:00:00+07:00`);
    return {
      from: `${fromIso}T00:00:00+07:00`,
      to: `${toIso}T00:00:00+07:00`,
      label: `วันที่ ${fromDate.toLocaleDateString("th-TH", { day: "2-digit", month: "long", year: "numeric", timeZone: "Asia/Bangkok" })}`,
    };
  }
  if (period === "monthly") {
    const fromIso = `${y}-${pad2(m)}-01`;
    const nextMonthY = m === 12 ? y + 1 : y;
    const nextMonthM = m === 12 ? 1 : m + 1;
    const toIso = `${nextMonthY}-${pad2(nextMonthM)}-01`;
    const fromDate = new Date(`${fromIso}T00:00:00+07:00`);
    return {
      from: `${fromIso}T00:00:00+07:00`,
      to: `${toIso}T00:00:00+07:00`,
      label: `เดือน ${fromDate.toLocaleDateString("th-TH", { month: "long", year: "numeric", timeZone: "Asia/Bangkok" })}`,
    };
  }
  // term: semester 1 = May-Oct, semester 2 = Nov-Apr
  const sem = m >= 5 && m <= 10 ? 1 : 2;
  let from: string, to: string, labelYear: number;
  if (sem === 1) {
    from = `${y}-05-01T00:00:00+07:00`;
    to = `${y}-11-01T00:00:00+07:00`;
    labelYear = y;
  } else {
    const yr = m >= 11 ? y : y - 1;
    from = `${yr}-11-01T00:00:00+07:00`;
    to = `${yr + 1}-05-01T00:00:00+07:00`;
    labelYear = yr;
  }
  return { from, to, label: `ภาคเรียนที่ ${sem}/${labelYear + 543}` };
}

async function notify(supabaseUrl: string, serviceKey: string, body: any): Promise<boolean> {
  const res = await fetch(`${supabaseUrl}/functions/v1/notify-google-chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${serviceKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    console.error("gchat-summary notify failed:", res.status);
    return false;
  }
  return true;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  const denied = await requireCronOrAdmin(req, corsHeaders);
  if (denied) return denied;

  try {
    const { period = "daily" } = await req.json().catch(() => ({}));
    const p = (["daily", "monthly", "term"].includes(period) ? period : "daily") as Period;
    const { from, to, label } = rangeFor(p);

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, serviceKey);

    const count = async (table: string, col = "created_at", extra?: (q: any) => any) => {
      let q = supabase.from(table).select("*", { count: "exact", head: true }).gte(col, from).lt(col, to);
      if (extra) q = extra(q);
      const { count: c, error } = await q;
      if(error)throw error;
      return c ?? 0;
    };

    const [
      att_present, att_absent, att_late, att_leave,
      beh_pos, beh_neg, face_scans,
      docs, eforms_sent, eforms_done,
      news_count, emergency_count,
      staff_leaves_req, staff_leaves_apr,
      student_leaves_req,
      ict_borrow, ict_return,
      damage_reports,
      garbage_dep, garbage_red,
    ] = await Promise.all([
      count("attendance", "created_at", (q) => q.is("subject_id", null).eq("status", "present")),
      count("attendance", "created_at", (q) => q.is("subject_id", null).eq("status", "absent")),
      count("attendance", "created_at", (q) => q.is("subject_id", null).eq("status", "late")),
      count("attendance", "created_at", (q) => q.is("subject_id", null).eq("status", "leave")),
      count("behavior_records", "created_at", (q) => q.eq("behavior_type", "positive")),
      count("behavior_records", "created_at", (q) => q.eq("behavior_type", "negative")),
      count("face_scan_logs", "scan_time"),
      count("documents"),
      count("eforms"),
      count("eforms", "created_at", (q) => q.eq("status", "completed")),
      count("news_posts", "created_at", (q) => q.eq("is_published", true)),
      count("emergency_broadcasts"),
      count("staff_leaves"),
      count("staff_leaves", "created_at", (q) => q.eq("status", "approved")),
      count("student_leaves"),
      count("ict_loans", "borrowed_at"),
      count("ict_loans", "returned_at"),
      count("asset_damage_reports"),
      count("garbage_deposits"),
      count("garbage_redemptions"),
    ]);

    const periodLabel = p === "daily" ? "📅 รายงานประจำวัน" : p === "monthly" ? "📊 รายงานประจำเดือน" : "📈 รายงานประจำภาคเรียน";

    const sections: Array<{ dept: string; title: string; fields: Record<string, string> }> = [
      {
        dept: "student_affairs",
        title: `${periodLabel} • กิจการนักเรียน`,
        fields: {
          "มาเรียน": String(att_present),
          "ขาด": String(att_absent),
          "สาย": String(att_late),
          "ลา": String(att_leave),
          "พฤติกรรมดี": String(beh_pos),
          "พฤติกรรมควรปรับปรุง": String(beh_neg),
          "สแกนหน้า": String(face_scans),
          "คำขอลานักเรียน": String(student_leaves_req),
        },
      },
      {
        dept: "general_admin",
        title: `${periodLabel} • บริหารทั่วไป`,
        fields: {
          "เอกสารใหม่": String(docs),
          "E-Form ส่งออก": String(eforms_sent),
          "E-Form สำเร็จ": String(eforms_done),
          "ข่าวประกาศ": String(news_count),
          "ประกาศฉุกเฉิน": String(emergency_count),
        },
      },
      {
        dept: "hr",
        title: `${periodLabel} • บุคลากร`,
        fields: {
          "คำขอลาบุคลากร": String(staff_leaves_req),
          "อนุมัติแล้ว": String(staff_leaves_apr),
        },
      },
      {
        dept: "all",
        title: `${periodLabel} • พัสดุ/ICT/ขยะ`,
        fields: {
          "ยืม ICT": String(ict_borrow),
          "คืน ICT": String(ict_return),
          "แจ้งชำรุด": String(damage_reports),
          "ฝากขยะ": String(garbage_dep),
          "แลกของรางวัล": String(garbage_red),
        },
      },
    ];

    let sent = 0;
    let failed = 0;
    for (const s of sections) {
      const ok = await notify(supabaseUrl, serviceKey, {
        notification_type: "summary",
        department: s.dept,
        title: s.title,
        message: label,
        severity: "info",
        fields: s.fields,
      });
      if (ok) sent++;
      else failed++;
    }

    return new Response(JSON.stringify({ ok: failed === 0, period: p, range: { from, to }, sections: sent, failed }), {
      status: failed > 0 ? 502 : 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e: any) {
    console.error("gchat-summary error", e);
    return new Response(JSON.stringify({ error: e.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
