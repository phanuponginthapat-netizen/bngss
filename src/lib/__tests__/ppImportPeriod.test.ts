// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ day: "2026-11-01", semester: 1, fail: false, empty: false }));
vi.mock("@/lib/dateBE", () => ({ BE_OFFSET: 543, todayBangkok: () => state.day }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { from: (table: string) => ({ select: () => table === "academic_periods" ? Promise.resolve({ data: state.fail ? null : state.empty ? [] : [
  { academic_year_be: 2569, semester: 1, start_date: "2026-05-16", end_date: "2026-10-10" },
  { academic_year_be: 2569, semester: 2, start_date: "2026-11-02", end_date: "2027-03-31" },
], error: state.fail ? new Error("offline") : null }) : ({ in: async () => ({ data: [], error: null }) }) }) } }));
beforeEach(() => { vi.resetModules(); state.day = "2026-11-01"; state.semester = 1; state.fail = false; state.empty = false; });
describe("import current period refresh", () => {
  it("does not keep semester 1 cached when 2 November starts", async () => {
    const { getCurrentPeriod } = await import("../ppImportChecks");
    expect(await getCurrentPeriod()).toEqual({ year: 2569, semester: 1 });
    state.day = "2026-11-02"; state.semester = 2;
    expect(await getCurrentPeriod()).toEqual({ year: 2569, semester: 2 });
  });
  it("throws DB errors instead of swallowing them and recovers when DB returns", async () => {
    const { getCurrentPeriod } = await import("../ppImportChecks");
    state.fail = true;
    await expect(getCurrentPeriod()).rejects.toThrow("offline");
    state.fail = false; state.semester = 2; state.day = "2026-11-02";
    expect(await getCurrentPeriod()).toEqual({ year: 2569, semester: 2 });
  });
  it("falls back without caching when academic_periods succeeds with zero rows", async () => {
    const { getCurrentPeriod } = await import("../ppImportChecks");
    state.empty = true;
    expect(await getCurrentPeriod()).toEqual({ year: 2569 });
    state.empty = false; state.semester = 2; state.day = "2026-11-02";
    expect(await getCurrentPeriod()).toEqual({ year: 2569, semester: 2 });
  });
  it("computes currentAcademicYearBE in Asia/Bangkok timezone", async () => {
    const { currentAcademicYearBE } = await import("../ppImportChecks");
    // 2026-04-30T18:00:00Z is 2026-05-01T01:00:00+07:00 (May => academic year 2569 BE)
    expect(currentAcademicYearBE(new Date("2026-04-30T18:00:00Z"))).toBe(2569);
    // 2026-04-30T16:59:59Z is 2026-04-30T23:59:59+07:00 (April => academic year 2568 BE)
    expect(currentAcademicYearBE(new Date("2026-04-30T16:59:59Z"))).toBe(2568);
  });
});