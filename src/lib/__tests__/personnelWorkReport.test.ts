import { describe, expect, it } from 'vitest';
import {
  buildTimeSheetHtml,
  buildWorkReportHtml,
  canUsePersonnelWorkReport,
  isoWeekday,
  mergeWorkItems,
  monthBounds,
  parseRoutineItems,
  planRoutineFill,
  routineItemsForDate,
  validRoutineItems,
  validWorkItems,
  workMonthRows,
} from '../personnelWorkReport';
describe('personnel work report rules', () => {
  it('staff only; excludes students, parents, alumni and observers', () => {
    for (const role of ['teacher', 'admin', 'director'] as const) expect(canUsePersonnelWorkReport(role)).toBe(true);
    for (const role of ['student', 'parent', 'alumni', 'observer'] as const) expect(canUsePersonnelWorkReport(role)).toBe(false);
    expect(canUsePersonnelWorkReport('director', true)).toBe(false);
  });
  it('requires a predefined scope and actual daily detail', () => {
    expect(validWorkItems([], ['งานสอน'])).toBe(false);
    expect(validWorkItems([{ scope: 'งานอื่่น', detail: 'ทำงาน' }], ['งานสอน'])).toBe(false);
    expect(validWorkItems([{ scope: 'งานสอน', detail: ' ' }], ['งานสอน'])).toBe(false);
    expect(validWorkItems([{ scope: 'งานสอน', detail: 'สอน ม.1' }], ['งานสอน'])).toBe(true);
  });
  it('lists every date including leap day', () => {
    expect(monthBounds('2028-02').end).toBe('2028-02-29');
    expect(workMonthRows('2026-11', [], [])).toHaveLength(30);
  });
  it('weekends have no daily work even if legacy data exists', () => {
    const rows = workMonthRows('2026-11', [], [{ id:'x', work_date:'2026-11-07', template_id:'t', position_title:'ครู', items:[{scope:'งาน',detail:'เก่า'}] }]);
    expect(rows[6].kind).toBe('weekend');
    expect(rows[6].log).toBeUndefined();
    expect(rows[6].loggable).toBe(false);
    expect(rows[7].kind).toBe('weekend');
  });
  it('includes holidays starting in a prior month through inclusive end date', () => {
    const rows = workMonthRows('2026-11', [{ title:'วันหยุดโรงเรียน', event_date:'2026-10-31', end_date:'2026-11-03' }], []);
    expect(rows[1].kind).toBe('holiday');
    expect(rows[2].kind).toBe('holiday');
    expect(rows[3].kind).toBe('work');
  });
  it('does not invent work or holidays when nothing is recorded', () => {
    const row = workMonthRows('2026-11', [], [])[3];
    expect(row.kind).toBe('work');
    expect(row.log).toBeUndefined();
  });
  it('names public holidays and keeps them loggable while school calendar days stay locked', () => {
    const rows = workMonthRows('2026-12', [
      { title:'วันรัฐธรรมน้ญ', event_date:'2026-12-10', end_date:null, publicHoliday:true },
      { title:'วันหยุดโรงเรียน', event_date:'2026-12-11', end_date:null },
    ], []);
    expect(rows[9]).toMatchObject({ kind:'holiday', publicHoliday:true, loggable:true, label:'วันหยุดนักขัตฤกษ์ — วันรัฐธรรมน้ญ' });
    expect(rows[10]).toMatchObject({ kind:'holiday', publicHoliday:false, loggable:false, label:'วันหยุด — วันหยุดโรงเรียน' });
  });
  it('keeps work actually done on a public holiday visible in the printed report', () => {
    const rows = workMonthRows('2026-12', [{ title:'วันพ่อแห่งชาติ', event_date:'2026-12-05', end_date:null, publicHoliday:true }], [{ id:'x', work_date:'2026-12-05', template_id:'t', position_title:'ครู', items:[{scope:'งานกิจกรรม',detail:'จัดกิจกรรมวันพ่อ'}] }]);
    expect(rows[4].log?.items[0].detail).toBe('จัดกิจกรรมวันพ่อ');
    const html = buildWorkReportHtml(rows, { name:'นาย ทดสอบ', position:'ครู', school:'โรงเรียนทจ.', month:'2026-12' });
    expect(html).toContain('จัดกิจกรรมวันพ่อ');
    expect(html).not.toContain('วันหยุดนักขัตฤกษ์ — วันพ่อแห่งชาติ');
  });
  it('prints an unlogged public holiday as a rest row', () => {
    const rows = workMonthRows('2026-12', [{ title:'วันรัฐธรรมน้ญ', event_date:'2026-12-10', end_date:null, publicHoliday:true }], []);
    const html = buildWorkReportHtml(rows, { name:'นาย ทดสอบ', position:'ครู', school:'โรงเรียนทจ.', month:'2026-12' });
    expect(html).toContain('วันหยุดนักขัตฤกษ์ — วันรัฐธรรมน้ญ');
  });
  it('keeps work logged on a public holiday visible in buildTimeSheetHtml', () => {
    const rows = workMonthRows('2026-12', [
      { title:'วันพ่อแห่งชาติ', event_date:'2026-12-05', end_date:null, publicHoliday:true },
      { title:'วันรัฐธรรมนูญ', event_date:'2026-12-10', end_date:null, publicHoliday:true },
    ], [
      { id:'x', work_date:'2026-12-05', template_id:'t', position_title:'ครู', items:[{ scope:'งานกิจกรรม', detail:'จัดกิจกรรมวันพ่อ' }] },
    ]);
    const html = buildTimeSheetHtml(rows, { name:'นาย ทดสอบ', position:'ครู', school:'โรงเรียนทจ.', month:'2026-12', directorName:'ผอ. ทดสอบ', directorTitle:'ผู้อำนวยการ' });
    expect(html).toContain('<tr><td class="c">5</td><td class="c">ธันวาคม69</td><td>นาย ทดสอบ</td>');
    expect(html).not.toContain('วันหยุดนักขัตฤกษ์ — วันพ่อแห่งชาติ');
    expect(html).toContain('วันหยุดนักขัตฤกษ์ — วันรัฐธรรมนูญ');
  });
  it('computes ISO weekday (Mon=1 .. Sun=7)', () => {
    expect(isoWeekday('2027-01-04')).toBe(1);
    expect(isoWeekday('2027-01-08')).toBe(5);
    expect(isoWeekday('2027-01-09')).toBe(6);
    expect(isoWeekday('2027-01-10')).toBe(7);
  });
  it('parses routine items strictly and filters invalid weekend days', () => {
    expect(parseRoutineItems(null)).toEqual([]);
    expect(parseRoutineItems([{ scope:'งานสอน', detail:'สอนประจำ', days:[5, 1, 1, 6, 7] }])).toEqual([
      { scope:'งานสอน', detail:'สอนประจำ', days:[1, 5] },
    ]);
    expect(() => parseRoutineItems({})).toThrow();
    expect(() => parseRoutineItems([{ scope:'งานสอน', detail:'x', days:[6, 7] }])).toThrow();
    expect(() => parseRoutineItems([{ scope:123, detail:'x', days:[1] }])).toThrow();
  });
  it('validates routine items against template scopes and Mon-Fri days', () => {
    expect(validRoutineItems([], ['งานสอน'])).toBe(true);
    expect(validRoutineItems([{ scope:'งานสอน', detail:'สอน ม.1', days:[1, 3, 5] }], ['งานสอน'])).toBe(true);
    expect(validRoutineItems([{ scope:'งานอื่น', detail:'สอน', days:[1] }], ['งานสอน'])).toBe(false);
    expect(validRoutineItems([{ scope:'งานสอน', detail:'  ', days:[1] }], ['งานสอน'])).toBe(false);
    expect(validRoutineItems([{ scope:'งานสอน', detail:'สอน', days:[] }], ['งานสอน'])).toBe(false);
    expect(validRoutineItems([{ scope:'งานสอน', detail:'สอน', days:[6] }], ['งานสอน'])).toBe(false);
    expect(validRoutineItems([{ scope:'งานสอน', detail:'สอน', days:[1.5] }], ['งานสอน'])).toBe(false);
  });
  it('returns routine items only for matching weekdays and merges without duplicates', () => {
    const routines = [
      { scope:'งานสอน', detail:'สอนประจำ', days:[1, 2, 3, 4, 5] },
      { scope:'งานเวร', detail:'เวรหน้าเสาธง', days:[3] },
    ];
    expect(routineItemsForDate(routines, '2027-01-04')).toEqual([{ scope:'งานสอน', detail:'สอนประจำ' }]);
    expect(routineItemsForDate(routines, '2027-01-06')).toEqual([
      { scope:'งานสอน', detail:'สอนประจำ' },
      { scope:'งานเวร', detail:'เวรหน้าเสาธง' },
    ]);
    expect(routineItemsForDate(routines, '2027-01-09')).toEqual([]);
    const merged = mergeWorkItems(
      [{ scope:'งานสอน', detail:'สอนประจำ ' }, { scope:'งานพิเศษ', detail:'ประชุมครู' }],
      [{ scope:'งานสอน', detail:'สอนประจำ' }, { scope:'งานเวร', detail:'เวรหน้าเสาธง' }],
    );
    expect(merged).toEqual([
      { scope:'งานสอน', detail:'สอนประจำ ' },
      { scope:'งานพิเศษ', detail:'ประชุมครู' },
      { scope:'งานเวร', detail:'เวรหน้าเสาธง' },
    ]);
  });
  it('plans advance routine fill while skipping weekends, school holidays, and public holidays', () => {
    // 2027-01-04 Mon .. 2027-01-10 Sun
    const rows = workMonthRows('2027-01', [
      { title:'วันหยุดโรงเรียน', event_date:'2027-01-05', end_date:null, publicHoliday:false },
      { title:'วันหยุดนักขัตฤกษ์', event_date:'2027-01-06', end_date:null, publicHoliday:true },
    ], [
      {
        id:'log-mon',
        work_date:'2027-01-04',
        template_id:'t1',
        position_title:'ครู',
        items:[{ scope:'งานพิเศษ', detail:'อบรมพิเศษ' }],
      },
      {
        id:'log-fri',
        work_date:'2027-01-08',
        template_id:'t1',
        position_title:'ครู',
        items:[{ scope:'งานสอน', detail:'สอนประจำ' }],
      },
    ]);
    const routines = [
      { scope:'งานสอน', detail:'สอนประจำ', days:[1, 2, 3, 4, 5] },
      { scope:'งานเวร', detail:'เวรวันพฤหัส', days:[4] },
    ];
    const emptyOnly = planRoutineFill(rows, routines, { start:'2027-01-04', end:'2027-01-10', mode:'empty_only' });
    expect(emptyOnly.creates).toEqual([
      { date:'2027-01-07', items:[{ scope:'งานสอน', detail:'สอนประจำ' }, { scope:'งานเวร', detail:'เวรวันพฤหัส' }] },
    ]);
    expect(emptyOnly.updates).toEqual([]);
    expect(emptyOnly.skippedHolidays).toBe(2);
    expect(emptyOnly.skippedLogged).toBe(2);

    const appendMissing = planRoutineFill(rows, routines, { start:'2027-01-04', end:'2027-01-10', mode:'append_missing' });
    expect(appendMissing.creates.map(c => c.date)).toEqual(['2027-01-07']);
    expect(appendMissing.updates).toHaveLength(1);
    expect(appendMissing.updates[0].date).toBe('2027-01-04');
    expect(appendMissing.updates[0].items).toEqual([
      { scope:'งานพิเศษ', detail:'อบรมพิเศษ' },
      { scope:'งานสอน', detail:'สอนประจำ' },
    ]);
    expect(appendMissing.skippedHolidays).toBe(2);
    expect(appendMissing.skippedLogged).toBe(1); // Friday already had the exact routine item
  });
});
