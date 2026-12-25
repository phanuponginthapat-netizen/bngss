// Pre-import checks for ปพ.5 / ปพ.6 workbooks:
//  1. ตรวจว่าไฟล์เป็นปีการศึกษา ย้อนหลัง / ปัจจุบัน / ล่วงหน้า
//  2. ตรวจรายชื่อนักเรียนกับตาราง students → ถ้าไม่พบ = ศิษย์เก่า (ต้องบรรจุเข้าระบบ)

import { supabase } from "@/integrations/supabase/client";
import { BE_OFFSET, todayBangkok } from "@/lib/dateBE";
import { resolveAcademicPeriod } from "@/lib/academicPeriod";

export type YearStatus = "past" | "current" | "future";

export interface YearCheck {
  status: YearStatus;
  currentYear: number;
  currentSemester?: number;
  label: string;
}

/** ปีการศึกษาไทยเริ่มพฤษภาคม → ก่อนพฤษภาคมยังนับเป็นปีก่อนหน้า (เขตเวลา Asia/Bangkok) */
export function currentAcademicYearBE(now = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Bangkok",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === "year")?.value);
  const month = Number(parts.find((p) => p.type === "month")?.value);
  const be = year + BE_OFFSET;
  return month >= 5 ? be : be - 1;
}

let periodCache: { day: string; expiresAt: number; period: { year: number; semester?: number } } | null = null;
export function clearCurrentPeriodCache() { periodCache = null; }

/** ใช้ academic_periods เป็นหลัก ถ้าไม่มีค่อยคำนวณจากวันที่ */
export async function getCurrentPeriod(): Promise<{ year: number; semester?: number }> {
  const day = todayBangkok();
  if (periodCache?.day === day && Date.now() < periodCache.expiresAt) return periodCache.period;
  const [{ data, error }, { data: settings, error: settingsError }] = await Promise.all([supabase
    .from("academic_periods")
    .select("academic_year_be, semester, start_date, end_date"),
    supabase.from("school_settings").select("setting_key, setting_value").in("setting_key", ["academic_year_override", "semester_override"])]);
  if (error || settingsError) throw error || settingsError;
  const resolved = resolveAcademicPeriod(data ?? [], day);
  const overrideYear = Number(settings?.find(s => s.setting_key === "academic_year_override")?.setting_value);
  const overrideSemester = Number(settings?.find(s => s.setting_key === "semester_override")?.setting_value);
  if (resolved || (overrideYear > 2000 && (overrideSemester === 1 || overrideSemester === 2))) {
    const period = { year: overrideYear > 2000 ? overrideYear : resolved?.yearBE ?? currentAcademicYearBE(), semester: overrideSemester === 1 || overrideSemester === 2 ? overrideSemester : resolved?.semester };
    periodCache = { day, expiresAt: Date.now() + 60_000, period };
    return period;
  }
  // Never retain an empty lookup: retry when academic_periods rows are registered.
  const [year, month] = day.split("-").map(Number);
  return { year: year + BE_OFFSET - (month < 5 ? 1 : 0) };
}

export async function checkAcademicYear(year: number, semester?: number): Promise<YearCheck> {
  const cur = await getCurrentPeriod();
  let status: YearStatus = "current";
  if (year < cur.year) status = "past";
  else if (year > cur.year) status = "future";
  else if (semester && cur.semester && semester < cur.semester) status = "past";
  else if (semester && cur.semester && semester > cur.semester) status = "future";

  const label =
    status === "past"
      ? `ย้อนหลัง (ปัจจุบัน ${cur.year})`
      : status === "future"
        ? `ล่วงหน้า (ปัจจุบัน ${cur.year})`
        : `ปีปัจจุบัน ${cur.year}`;
  return { status, currentYear: cur.year, currentSemester: cur.semester, label };
}

export interface StudentMatch {
  matched: number;
  missing: { studentCode: string; studentName: string }[];
}

/** เทียบเลขประจำตัวกับตาราง students (ทุกสถานะ รวมศิษย์เก่า) */
export async function matchStudents(
  rows: { studentCode: string; studentName?: string }[],
): Promise<StudentMatch> {
  const codes = Array.from(new Set(rows.map((r) => String(r.studentCode).trim()).filter(Boolean)));
  if (codes.length === 0) return { matched: 0, missing: [] };
  const found = new Set<string>();
  for (let i = 0; i < codes.length; i += 300) {
    const { data, error } = await supabase
      .from("students")
      .select("student_code")
      .in("student_code", codes.slice(i, i + 300));
    if (error) throw error;
    for (const s of data || []) found.add(String((s as any).student_code));
  }
  const missing = rows
    .filter((r) => !found.has(String(r.studentCode).trim()))
    .map((r) => ({ studentCode: String(r.studentCode).trim(), studentName: r.studentName || "" }));
  return { matched: found.size, missing };
}

const PREFIXES = ["เด็กชาย", "เด็กหญิง", "นางสาว", "นาย", "นาง"];

export function splitThaiName(full: string): { prefix: string | null; first: string; last: string } {
  let s = (full || "").replace(/\s+/g, " ").trim();
  let prefix: string | null = null;
  for (const p of PREFIXES) {
    if (s.startsWith(p)) { prefix = p; s = s.slice(p.length).trim(); break; }
  }
  const parts = s.split(" ").filter(Boolean);
  return { prefix, first: parts[0] || s || "-", last: parts.slice(1).join(" ") || "-" };
}

/** บรรจุนักเรียนที่ไม่พบในระบบเป็น "ศิษย์เก่า" (status = graduated) */
export async function provisionAlumni(
  missing: { studentCode: string; studentName: string }[],
  opts: { gradeLevel?: string | null; academicYear?: number | null },
): Promise<{ created: number; failed: number }> {
  if (missing.length === 0) return { created: 0, failed: 0 };
  const gradYear = opts.academicYear || currentAcademicYearBE();
  const rows = missing.map((m) => {
    const { prefix, first, last } = splitThaiName(m.studentName);
    return {
      student_code: m.studentCode,
      prefix,
      first_name: first,
      last_name: last,
      status: "graduated",
      classroom_id: null,
      graduation_year: gradYear,
      graduation_level: opts.gradeLevel || null,
      graduated_at: `${gradYear - BE_OFFSET}-03-31`,
    };
  });

  let created = 0, failed = 0;
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    const { error, data } = await (supabase.from("students") as any)
      .upsert(chunk, { onConflict: "student_code", ignoreDuplicates: true })
      .select("id");
    if (error) failed += chunk.length;
    else created += (data as any[])?.length ?? chunk.length;
  }
  return { created, failed };
}
