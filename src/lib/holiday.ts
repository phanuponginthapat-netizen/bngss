import { supabase } from "@/integrations/supabase/client";
import { thaiPublicHolidays } from "@/lib/thaiPublicHolidays";

export type Holiday = { holiday_date: string; end_date: string; reason: string; source: string };

let cached: { data: Holiday[]; at: number } | null = null;
const CACHE_MS = 5 * 60 * 1000;

export async function fetchHolidays(): Promise<Holiday[]> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.data;
  const { data, error } = await supabase
    .from("academic_events")
    .select("event_date, end_date, title")
    .eq("event_type", "holiday");
  if (error) throw error;

  const schoolHolidays: Holiday[] = (data || []).map((e) => ({
    holiday_date: e.event_date,
    end_date: e.end_date || e.event_date,
    reason: e.title || "วันหยุดโรงเรียน",
    source: "school",
  }));
  const schoolDates = new Set(schoolHolidays.map((h) => h.holiday_date));
  const publicHolidays: Holiday[] = thaiPublicHolidays()
    .filter((h) => !schoolDates.has(h.date))
    .map((h) => ({
      holiday_date: h.date,
      end_date: h.date,
      reason: h.title,
      source: "public",
    }));

  const list = [...schoolHolidays, ...publicHolidays].sort((a, b) =>
    a.holiday_date.localeCompare(b.holiday_date)
  );
  cached = { data: list, at: Date.now() };
  return list;
}

export function isHolidaySync(dateISO: string, holidays: Holiday[]): boolean {
  if (!dateISO) return false;
  return holidays.some((h) => dateISO >= h.holiday_date && dateISO <= h.end_date);
}

export async function isHoliday(dateISO: string): Promise<boolean> {
  const holidays = await fetchHolidays();
  return isHolidaySync(dateISO, holidays);
}

export function clearHolidayCache() { cached = null; }
