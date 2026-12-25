import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarPlus, ClipboardList, Plus, Printer, Save, Trash2, Pencil, RefreshCw } from 'lucide-react';
import { supabase } from '@/integrations/supabase/client';
import { useUserRole } from '@/hooks/useUserRole';
import { useSchoolReport } from '@/hooks/useSchoolReport';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { swal } from '@/lib/swal';
import { todayBangkok } from '@/lib/dateBE';
import { openPrintWindow } from '@/lib/printUtils';
import {
  WEEKDAY_OPTIONS,
  buildTimeSheetHtml,
  buildWorkReportHtml,
  canUsePersonnelWorkReport,
  mergeWorkItems,
  monthBounds,
  parseRoutineItems,
  parseWorkItems,
  planRoutineFill,
  routineItemsForDate,
  thaiWorkDate,
  thaiWorkMonth,
  validRoutineItems,
  validWorkItems,
  workMonthRows,
  type RoutineWorkItem,
  type WorkItem,
} from '@/lib/personnelWorkReport';
import { thaiPublicHolidaysInRange } from '@/lib/thaiPublicHolidays';

/** ตัวเลือกเดือน/ปี พ.ศ. ใช้ร่วมกันทั้งแท็บบันทึกรายวันและลงเวลาปฏิบัติงาน */
function MonthYearPicker({ month, onChange, idPrefix }: { month: string; onChange: (m: string) => void; idPrefix: string }) {
  return <>
    <div className="space-y-2"><Label htmlFor={`${idPrefix}-month`}>เดือน</Label><Select value={month.slice(5)} onValueChange={value=>onChange(`${month.slice(0,4)}-${value}`)}><SelectTrigger id={`${idPrefix}-month`} className="w-44"><SelectValue/></SelectTrigger><SelectContent>{Array.from({length:12},(_,i)=>{const value=String(i+1).padStart(2,'0');return <SelectItem key={value} value={value}>{new Intl.DateTimeFormat('th-TH',{month:'long',timeZone:'Asia/Bangkok'}).format(new Date(`2000-${value}-01T00:00:00+07:00`))}</SelectItem>;})}</SelectContent></Select></div>
    <div className="space-y-2"><Label htmlFor={`${idPrefix}-year`}>ปี พ.ศ.</Label><Input id={`${idPrefix}-year`} type="number" className="w-28" min={544} max={10542} value={Number(month.slice(0,4))+543} onChange={e=>{const year=Number(e.target.value)-543;if(Number.isInteger(year)&&year>=1&&year<=9999)onChange(`${String(year).padStart(4,'0')}-${month.slice(5)}`);}}/></div>
  </>;
}

export default function DailyWorkLogPage() {
  const { userId, role, isObserver } = useUserRole();
  const allowed = canUsePersonnelWorkReport(role, isObserver);
  const qc = useQueryClient();
  const school = useSchoolReport();
  const { info } = school;
  const today = todayBangkok();
  const [month, setMonth] = useState(today.slice(0, 7));
  const [tab, setTab] = useState('daily');
  const [templateId, setTemplateId] = useState('');
  const [editTemplateId, setEditTemplateId] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [position, setPosition] = useState('');
  const [scopes, setScopes] = useState(['']);
  const [routines, setRoutines] = useState<RoutineWorkItem[]>([]);
  const [workDate, setWorkDate] = useState<string | null>(null);
  const [items, setItems] = useState<WorkItem[]>([]);
  const [addScope, setAddScope] = useState('');
  const [saving, setSaving] = useState(false);
  const bounds = monthBounds(month);
  const [fillOpen, setFillOpen] = useState(false);
  const [fillStart, setFillStart] = useState(bounds.start);
  const [fillEnd, setFillEnd] = useState(bounds.end);
  const [fillMode, setFillMode] = useState<'empty_only' | 'append_missing'>('empty_only');
  const [filling, setFilling] = useState(false);
  const itemRefs = useRef<(HTMLTextAreaElement | null)[]>([]);
  const identity = useQuery({ queryKey:['work-report-identity', userId], enabled: !!userId && allowed, queryFn: async () => {
    if (!userId) throw new Error('กรุณาเข้าสู่ระบบ');
    const { data, error } = await supabase.from('profiles').select('first_name,last_name').eq('id', userId).single();
    if (error) throw error;
    return data;
  }});
  const templates = useQuery({ queryKey:['work-report-templates', userId], enabled: !!userId && allowed, queryFn: async () => {
    if (!userId) throw new Error('กรุณาเข้าสู่ระบบ');
    const { data, error } = await supabase.from('personnel_work_templates').select('*').eq('user_id', userId).order('created_at');
    if (error) throw error;
    return data.map(t => ({ ...t, routine_items: parseRoutineItems(t.routine_items) }));
  }});
  const calendar = useQuery({ queryKey:['academic_events', 'work-report-holidays', userId, month], enabled: !!userId && allowed, queryFn: async () => {
    const { data, error } = await supabase.from('academic_events').select('title,event_date,end_date').eq('event_type','holiday').lte('event_date',bounds.end).or(`end_date.gte.${bounds.start},and(end_date.is.null,event_date.gte.${bounds.start})`).order('event_date');
    if (error) throw error;
    return data;
  }});
  const logs = useQuery({ queryKey:['work-report-logs', userId, month], enabled: !!userId && allowed, queryFn: async () => {
    if (!userId) throw new Error('กรุณาเข้าสู่ระบบ');
    const { data, error } = await supabase.from('personnel_daily_work_logs').select('*').eq('user_id',userId).gte('work_date',bounds.start).lte('work_date',bounds.end).order('work_date');
    if (error) throw error;
    return data.map(l => ({...l, items:parseWorkItems(l.items)}));
  }});
  useEffect(() => {
    setTemplateId(''); setEditTemplateId(null); setTitle(''); setPosition('');
    setScopes(['']); setRoutines([]); setItems([]); setWorkDate(null); setFillOpen(false);
  }, [userId]);
  useEffect(() => {
    if (templates.data && !templates.data.some(t => t.id === templateId)) {
      setTemplateId(templates.data[0]?.id ?? '');
    }
  }, [templates.data, templateId]);
  const selected = templates.data?.find(t => t.id === templateId);
  const cleanTemplateScopes = useMemo(
    () => [...new Set(scopes.map(s => s.trim()).filter(Boolean))],
    [scopes],
  );
  // ปฏิทินโรงเรียนมีผลกว่า ทำให้วันหยุดที่โรงเรียนกำหนดเองทับวันหยุดนักขัตฤกษ์ได้
  const holidays = useMemo(() => {
    const schoolDays = (calendar.data ?? []).map(h => ({ ...h, publicHoliday: false }));
    const ranges = schoolDays.map(h => ({ start: h.event_date, end: h.end_date ?? h.event_date }));
    const publicDays = thaiPublicHolidaysInRange(bounds.start, bounds.end)
      .filter(p => !ranges.some(r => r.start <= p.date && r.end >= p.date))
      .map(p => ({ title: p.title, event_date: p.date, end_date: p.date, publicHoliday: true }));
    return [...schoolDays, ...publicDays];
  }, [calendar.data, bounds.start, bounds.end]);
  const rows = workMonthRows(month, holidays, logs.data ?? []);
  const loading = [templates, calendar, logs, identity].some(q => q.isPending);
  const error = templates.error || calendar.error || logs.error || identity.error;
  const ready = !loading && !error;
  const printReady = ready && school.isReady;
  const refresh = () => { void templates.refetch(); void calendar.refetch(); void logs.refetch(); void identity.refetch(); void school.refetch(); };
  const invalidate = async () => {
    await Promise.all([qc.invalidateQueries({queryKey:['work-report-templates',userId]}), qc.invalidateQueries({queryKey:['work-report-logs',userId]})]);
  };
  const resetTemplate = () => { setEditTemplateId(null); setTitle(''); setPosition(''); setScopes(['']); setRoutines([]); };
  const addRoutineItem = () => {
    const scope = cleanTemplateScopes[0] ?? '';
    setRoutines([...routines, { scope, detail: '', days: [1, 2, 3, 4, 5] }]);
  };
  const toggleRoutineDay = (index: number, day: number) => {
    setRoutines(routines.map((r, n) => {
      if (n !== index) return r;
      const nextDays = r.days.includes(day)
        ? r.days.filter(d => d !== day)
        : [...r.days, day].sort((a, b) => a - b);
      return { ...r, days: nextDays };
    }));
  };
  const saveTemplate = async () => {
    const cleanScopes = cleanTemplateScopes;
    if (!userId || !title.trim() || !position.trim() || !cleanScopes.length) { void swal.warning('กรุณาระบุชื่อเทมเพลต ตำแหน่ง และขอบเขตงาน'); return; }
    const cleanRoutines = routines.map(r => ({
      scope: r.scope.trim(),
      detail: r.detail.trim(),
      days: [...new Set(r.days)].sort((a, b) => a - b),
    }));
    if (!validRoutineItems(cleanRoutines, cleanScopes)) {
      void swal.warning('กรุณาระบุขอบเขต รายละเอียด และวันทำงาน (จ.–ศ.) ของงานประจำให้ครบถ้วน');
      return;
    }
    setSaving(true);
    try {
      const payload = { title:title.trim(), position_title:position.trim(), scopes:cleanScopes, routine_items:cleanRoutines };
      const result = editTemplateId
        ? await supabase.from('personnel_work_templates').update(payload).eq('id',editTemplateId).eq('user_id',userId).select().single()
        : await supabase.from('personnel_work_templates').insert(payload).select().single();
      if (result.error) throw result.error;
      setTemplateId(result.data.id);
      await invalidate(); resetTemplate(); setTab('daily'); void swal.success('บันทึกขอบเขตงานแล้ว');
    } catch (err) { void swal.error('บันทึกขอบเขตงานไม่สำเร็จ',err); } finally { setSaving(false); }
  };
  const openDay = (date: string) => {
    const row = rows.find(r => r.date === date);
    if (!ready || !row?.loggable) return;
    const log = row.log;
    if (log) {
      setTemplateId(log.template_id); setItems(log.items.map(i => ({...i}))); setAddScope(log.items[0]?.scope ?? selected?.scopes[0] ?? '');
    } else {
      if (!selected) { setTab('templates'); return; }
      const dailyRoutines = routineItemsForDate(selected.routine_items, date);
      setItems(dailyRoutines.length ? dailyRoutines : selected.scopes.map(scope => ({scope,detail:''})));
      setAddScope(dailyRoutines[0]?.scope ?? selected.scopes[0] ?? '');
    }
    setWorkDate(date);
  };
  const changeMonth = (m: string) => {
    setMonth(m);
    setWorkDate(null);
    setFillOpen(false);
  };
  const openFillDialog = () => {
    if (!ready || !selected || !selected.routine_items.length) return;
    setFillStart(bounds.start);
    setFillEnd(bounds.end);
    setFillMode('empty_only');
    setFillOpen(true);
  };
  // Show alerts only after the dialog has closed, then release any leftover scroll lock.
  const releaseScroll = () => { const b=document.body; b.style.removeProperty('overflow'); b.style.removeProperty('pointer-events'); b.removeAttribute('data-scroll-locked'); document.documentElement.style.removeProperty('overflow'); };
  const noticeAfterClose = async (show: () => Promise<unknown>) => { await new Promise(r=>setTimeout(r,250)); releaseScroll(); try { await show(); } finally { releaseScroll(); } };
  // ขอบเขตที่เลือกได้ในวันนั้น = ของเทมเพลตปัจจุบัน + ที่เคยบันทึกไว้
  const dayScopes = useMemo(() => {
    const log = rows.find(r => r.date === workDate)?.log;
    return [...new Set([...(selected?.scopes ?? []), ...(log?.items.map(i => i.scope) ?? [])].filter(Boolean))];
  }, [rows, workDate, selected]);
  const currentDayRoutines = useMemo(
    () => (workDate && selected ? routineItemsForDate(selected.routine_items, workDate) : []),
    [workDate, selected],
  );
  const missingDayRoutines = useMemo(() => {
    if (!currentDayRoutines.length) return [];
    const merged = mergeWorkItems(items, currentDayRoutines);
    return merged.slice(items.length);
  }, [currentDayRoutines, items]);
  const fillRangeValid = !!fillStart && !!fillEnd && fillStart <= fillEnd && fillStart >= bounds.start && fillEnd <= bounds.end;
  const fillPlan = useMemo(() => {
    if (!fillOpen || !selected || !fillRangeValid) return null;
    return planRoutineFill(rows, selected.routine_items, { start: fillStart, end: fillEnd, mode: fillMode });
  }, [fillOpen, selected, fillRangeValid, rows, fillStart, fillEnd, fillMode]);
  const fillActionCount = fillPlan ? fillPlan.creates.length + fillPlan.updates.length : 0;
  useEffect(() => { if (dayScopes.length && !dayScopes.includes(addScope)) setAddScope(dayScopes[0]); }, [dayScopes, addScope]);
  const addWorkItem = () => {
    const scope = dayScopes.includes(addScope) ? addScope : dayScopes[0];
    if (!scope) return;
    const next = [...items, { scope, detail:'' }];
    setItems(next);
    setTimeout(() => { const el = itemRefs.current[next.length - 1]; el?.focus(); el?.scrollIntoView({ block:'center' }); }, 0);
  };
  const removeItem = async (index: number) => {
    if (items[index].detail.trim() && !await swal.confirm({ title:'ลบหัวข้อนี้?', danger:true })) return;
    setItems(items.filter((_,n)=>n!==index));
  };
  const saveDay = async () => {
    if (!userId || !workDate || !selected || !ready) return;
    const clean = items.filter(i => i.detail.trim()).map(i => ({scope:i.scope,detail:i.detail.trim()}));
    const original = rows.find(r => r.date === workDate)?.log;
    const allowedScopes = [...selected.scopes, ...(original?.items.map(i => i.scope) ?? [])];
    if (!validWorkItems(clean,allowedScopes)) { void swal.warning('กรุณาบันทึกงานที่ปฏิบัติอย่างน้อย 1 หัวข้อ'); return; }
    setSaving(true);
    try {
      const payload = {work_date:workDate, template_id:selected.id, position_title:original?.position_title ?? selected.position_title, items:clean};
      const result = original
        ? await supabase.from('personnel_daily_work_logs').update(payload).eq('id',original.id).eq('user_id',userId).select().single()
        : await supabase.from('personnel_daily_work_logs').insert(payload).select().single();
      if (result.error) throw result.error;
      await invalidate(); setWorkDate(null); void noticeAfterClose(()=>swal.success('บันทึกการปฏิบัติงานแล้ว'));
    } catch(err) { void swal.error('บันทึกงานไม่สำเร็จ',err); } finally { setSaving(false); }
  };
  const removeDay = async () => {
    const log = rows.find(r => r.date === workDate)?.log;
    if (!log || !userId || !await swal.confirm({title:'ลบบันทึกวันนี้?',danger:true})) return;
    setSaving(true);
    try {
      const {error} = await supabase.from('personnel_daily_work_logs').delete().eq('id',log.id).eq('user_id',userId);
      if (error) throw error;
      await invalidate(); setWorkDate(null); void noticeAfterClose(()=>swal.success('ลบบันทึกแล้ว'));
    } catch(err) { void swal.error('ลบบันทึกไม่สำเร็จ',err); } finally {setSaving(false);}
  };
  const applyRoutineFill = async () => {
    if (!userId || !selected || !ready || !fillPlan || fillActionCount === 0) return;
    setFilling(true);
    let created = 0;
    let updated = 0;
    try {
      if (fillPlan.creates.length) {
        const insertPayload = fillPlan.creates.map(c => ({
          work_date: c.date,
          template_id: selected.id,
          position_title: selected.position_title,
          items: c.items,
        }));
        const { error: insertError } = await supabase.from('personnel_daily_work_logs').insert(insertPayload);
        if (insertError) throw insertError;
        created = fillPlan.creates.length;
      }
      for (const u of fillPlan.updates) {
        const { error: updateError } = await supabase
          .from('personnel_daily_work_logs')
          .update({ items: u.items })
          .eq('id', u.log.id)
          .eq('user_id', userId);
        if (updateError) throw updateError;
        updated++;
      }
      await invalidate();
      setFillOpen(false);
      const parts = [
        created ? `สร้างใหม่ ${created} วัน` : '',
        updated ? `ต่อท้าย ${updated} วัน` : '',
      ].filter(Boolean).join(' และ ');
      void noticeAfterClose(() => swal.success(`เติมงานประจำสำเร็จ (${parts})`));
    } catch (err) {
      await invalidate();
      void swal.error('เติมงานประจำไม่สำเร็จ', err);
    } finally {
      setFilling(false);
    }
  };
  if (!allowed) return <p className="p-6 text-muted-foreground">สำหรับบุคลากรโรงเรียนเท่านั้น</p>;
  return <div className="mx-auto max-w-6xl space-y-5 p-4 md:p-6">
    <header className="flex flex-wrap items-center justify-between gap-3"><div><h1 className="flex items-center gap-2 text-xl font-semibold"><ClipboardList className="h-5 w-5 text-primary"/>รายงานการปฏิบัติหน้าที่</h1><p className="mt-1 text-sm text-muted-foreground">{identity.data?.first_name} {identity.data?.last_name}</p></div>
      <Button variant="outline" disabled={!printReady || !selected} onClick={() => {
        if (!printReady || !selected || !identity.data) return;
        openPrintWindow(buildWorkReportHtml(rows,{name:`${identity.data.first_name} ${identity.data.last_name}`,position:selected.position_title,school:info.school_name,month}),{title:`รายงานการปฏิบัติงาน ${thaiWorkMonth(month)}`});
      }}><Printer className="mr-2 h-4 w-4"/>พิมพ์รายเดือน</Button></header>
    {error && <div role="alert" className="flex flex-wrap items-center gap-3 border border-destructive p-3 text-destructive">โหลดข้อมูลไม่สำเร็จ ไม่สามารถบันทึกหรือพิมพ์รายงานได้<Button variant="outline" onClick={refresh}><RefreshCw className="mr-2 h-4 w-4"/>ลองใหม่</Button></div>}
    {!school.isLoading && !school.isReady && <div role="alert" className="flex flex-wrap items-center gap-3 border border-destructive p-3 text-destructive">โหลดชื่อโรงเรียนไม่สำเร็จ ยังพิมพ์รายงานไม่ได้<Button variant="outline" onClick={() => void school.refetch()}><RefreshCw className="mr-2 h-4 w-4"/>ลองใหม่</Button></div>}
    <Tabs value={tab} onValueChange={setTab}><TabsList><TabsTrigger value="daily">บันทึกรายวัน</TabsTrigger><TabsTrigger value="timesheet">ลงเวลาปฏิบัติงาน</TabsTrigger><TabsTrigger value="templates">ขอบเขตงานของฉัน</TabsTrigger></TabsList>
      <TabsContent value="templates" className="space-y-5 pt-3">
        <div className="flex flex-wrap gap-2">{templates.data?.map(t => <Button key={t.id} variant={editTemplateId===t.id?'default':'outline'} onClick={() => {setEditTemplateId(t.id);setTitle(t.title);setPosition(t.position_title);setScopes([...t.scopes]);setRoutines(t.routine_items.map(r=>({...r,days:[...r.days]})));}}><Pencil className="mr-2 h-4 w-4"/>{t.title}</Button>)}<Button variant="ghost" onClick={resetTemplate}><Plus className="mr-2 h-4 w-4"/>เทมเพลตใหม่</Button></div>
        <div className="max-w-3xl space-y-4"><h2 className="font-semibold">{editTemplateId?'แก้ไขขอบเขตงาน':'กำหนดขอบเขตงาน'}</h2><div className="grid gap-4 sm:grid-cols-2"><div className="space-y-2"><Label htmlFor="work-template-title">ชื่อเทมเพลต</Label><Input id="work-template-title" value={title} onChange={e=>setTitle(e.target.value)} /></div><div className="space-y-2"><Label htmlFor="work-position">ตำแหน่ง</Label><Input id="work-position" value={position} onChange={e=>setPosition(e.target.value)}/></div></div>
        {scopes.map((scope,i)=><div key={i} className="flex items-start gap-2"><div className="flex-1 space-y-2"><Label htmlFor={`scope-${i}`}>ขอบเขตงาน {i+1}</Label><Textarea id={`scope-${i}`} value={scope} onChange={e=>setScopes(scopes.map((s,n)=>n===i?e.target.value:s))}/></div><Button aria-label={`ลบขอบเขตงาน ${i+1}`} title="ลบขอบเขตงาน" variant="ghost" size="icon" className="mt-7 shrink-0" disabled={scopes.length===1} onClick={()=>setScopes(scopes.filter((_,n)=>n!==i))}><Trash2 className="h-4 w-4"/></Button></div>)}
        <Button variant="outline" onClick={()=>setScopes([...scopes,''])}><Plus className="mr-2 h-4 w-4"/>เพิ่มขอบเขตงาน</Button>
        <section className="space-y-3 border-t pt-5">
          <div>
            <h3 className="font-semibold">งานประจำ (ล็อควันที่ทำงานประจำ จ.–ศ.)</h3>
            <p className="mt-1 text-sm text-muted-foreground">กำหนดรายการที่ทำเป็นประจำตามวันในสัปดาห์ เพื่อใช้เติมลงวันทำงานล่วงหน้าหรือดึงเข้าบันทึกรายวันได้ทันที แล้วค่อยเพิ่มงานอื่นต่อท้ายภายหลัง (ระบบข้ามเสาร์–อาทิตย์และวันหยุดอัตโนมัติ)</p>
          </div>
          {!routines.length && <p className="text-sm text-muted-foreground">ยังไม่มีรายการงานประจำ</p>}
          {routines.map((routine, i) => {
            const invalidScope = !!routine.scope.trim() && !cleanTemplateScopes.includes(routine.scope.trim());
            return <div key={i} className="space-y-3 rounded-md border p-3">
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1 space-y-3">
                  <div className="space-y-1.5">
                    <Label htmlFor={`routine-scope-${i}`}>ขอบเขตงานประจำ {i + 1}</Label>
                    <Select value={cleanTemplateScopes.includes(routine.scope.trim()) ? routine.scope.trim() : ''} onValueChange={value => setRoutines(routines.map((r, n) => n === i ? { ...r, scope: value } : r))}>
                      <SelectTrigger id={`routine-scope-${i}`}><SelectValue placeholder="เลือกขอบเขตงาน"/></SelectTrigger>
                      <SelectContent>{cleanTemplateScopes.map(s => <SelectItem key={s} value={s}>{s}</SelectItem>)}</SelectContent>
                    </Select>
                    {invalidScope && <p className="text-xs text-destructive">ขอบเขตเดิม “{routine.scope}” ถูกลบหรือแก้ไข กรุณาเลือกขอบเขตใหม่</p>}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`routine-detail-${i}`}>รายละเอียดงานประจำ {i + 1}</Label>
                    <Textarea id={`routine-detail-${i}`} value={routine.detail} placeholder="เช่น สอนรายวิชา... / ดูแลเวรประจำวัน" onChange={e => setRoutines(routines.map((r, n) => n === i ? { ...r, detail: e.target.value } : r))}/>
                  </div>
                  <div className="space-y-1.5">
                    <span className="text-sm font-medium">วันที่ทำประจำ</span>
                    <div className="flex flex-wrap gap-1.5" role="group" aria-label={`วันที่ทำประจำรายการที่ ${i + 1}`}>
                      {WEEKDAY_OPTIONS.map(opt => {
                        const active = routine.days.includes(opt.value);
                        return <Button key={opt.value} type="button" size="sm" variant={active ? 'default' : 'outline'} aria-pressed={active} onClick={() => toggleRoutineDay(i, opt.value)}>{opt.label}</Button>;
                      })}
                    </div>
                    {!routine.days.length && <p className="text-xs text-destructive">กรุณาเลือกอย่างน้อย 1 วัน (จ.–ศ.)</p>}
                  </div>
                </div>
                <Button aria-label={`ลบงานประจำ ${i + 1}`} title="ลบงานประจำ" variant="ghost" size="icon" className="shrink-0" onClick={() => setRoutines(routines.filter((_, n) => n !== i))}><Trash2 className="h-4 w-4"/></Button>
              </div>
            </div>;
          })}
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" disabled={!cleanTemplateScopes.length} onClick={addRoutineItem}><Plus className="mr-2 h-4 w-4"/>เพิ่มงานประจำ</Button>
            <Button disabled={saving || !ready} onClick={saveTemplate}><Save className="mr-2 h-4 w-4"/>บันทึกเทมเพลต</Button>
          </div>
        </section></div>
      </TabsContent>
      <TabsContent value="timesheet" className="space-y-4 pt-3">
        <div className="flex flex-wrap items-end gap-4"><MonthYearPicker month={month} onChange={changeMonth} idPrefix="timesheet"/></div>
        <p className="text-sm text-muted-foreground">พิมพ์บัญชีลงเวลามาปฏิบัติงานประจำเดือน {thaiWorkMonth(month)} — วันทำงานมีช่องว่างให้เซ็นชื่อและเขียนเวลามา/กลับ ส่วนวันเสาร์ อาทิตย์ และวันหยุดเป็นแถบสีเทา</p>
        {ready && <div className="flex flex-wrap gap-5 text-sm text-muted-foreground"><span>วันทำงาน {rows.filter(r=>r.kind==='work').length} วัน</span><span>เสาร์–อาทิตย์ {rows.filter(r=>r.kind==='weekend').length} วัน</span><span>วันหยุด {rows.filter(r=>r.kind==='holiday').length} วัน</span></div>}
        <Button disabled={!printReady || !selected} onClick={() => {
          if (!printReady || !selected || !identity.data) return;
          openPrintWindow(buildTimeSheetHtml(rows,{name:`${identity.data.first_name} ${identity.data.last_name}`,position:selected.position_title,school:info.school_name,month,directorName:info.director_name,directorTitle:info.director_title}),{title:`บัญชีลงเวลา ${thaiWorkMonth(month)}`});
        }}><Printer className="mr-2 h-4 w-4"/>พิมพ์บัญชีลงเวลา</Button>
      </TabsContent>
      <TabsContent value="daily" className="space-y-4 pt-3"><div className="flex flex-wrap items-end gap-4"><MonthYearPicker month={month} onChange={changeMonth} idPrefix="work"/><div className="min-w-0 w-72 space-y-2"><Label>ขอบเขตงาน</Label><Select value={templateId} onValueChange={setTemplateId}><SelectTrigger><SelectValue placeholder="เลือกเทมเพลต"/></SelectTrigger><SelectContent>{templates.data?.map(t=><SelectItem key={t.id} value={t.id}>{t.title}</SelectItem>)}</SelectContent></Select></div><Button variant="outline" disabled={!ready || !selected || !selected.routine_items.length || saving || filling} onClick={openFillDialog} title={selected?.routine_items.length?'เติมงานประจำลงในวันทำงานที่เลือก':'กรุณากำหนดงานประจำในแท็บขอบเขตงานของฉันก่อน'}><CalendarPlus className="mr-2 h-4 w-4"/>เติมงานประจำทั้งเดือน</Button></div>
      {loading ? <p role="status" className="py-8 text-muted-foreground">กำลังโหลดรายงานและปฏิทิน…</p> : !error && !templates.data?.length ? <div className="border-y py-8"><h2 className="mb-3 font-medium">ยังไม่ได้กำหนดขอบเขตงาน</h2><Button onClick={()=>setTab('templates')}><Plus className="mr-2 h-4 w-4"/>กำหนดขอบเขตงานก่อน</Button></div> : ready && <><div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm text-muted-foreground"><span>{thaiWorkMonth(month)}</span><span>บันทึกแล้ว {rows.filter(r=>r.log).length} วัน</span><span>วันทำงาน {rows.filter(r=>r.kind==='work').length} วัน</span><span>วันหยุดนักขัตฤกษ์ {rows.filter(r=>r.publicHoliday).length} วัน</span>{selected && !selected.routine_items.length && <Button variant="link" size="sm" className="h-auto p-0" onClick={() => setTab('templates')}>ตั้งค่างานประจำ</Button>}</div><Table><TableHeader><TableRow><TableHead className="w-32">วันเดือนปี</TableHead><TableHead>รายการปฏิบัติงาน</TableHead><TableHead className="w-24 text-right">บันทึก</TableHead></TableRow></TableHeader><TableBody>{rows.map(row=><TableRow key={row.date} className={row.kind!=='work' && !row.log?'bg-muted':''}><TableCell className="whitespace-nowrap align-top"><div className="flex flex-col items-start gap-1"><span>{thaiWorkDate(row.date)}</span>{row.date>today && row.log && <Badge variant="secondary">ล่วงหน้า</Badge>}</div></TableCell><TableCell className="max-w-xl whitespace-pre-wrap break-words">{row.log?row.log.items.map((item,i)=><div key={i} className="mb-3"><p className="font-bold">{i+1}. {item.detail}</p><span className="font-normal">- {item.scope}</span></div>):row.kind!=='work'?<span className="font-medium">{row.label}</span>:<span className="text-muted-foreground">{row.date>today?'วางแผนล่วงหน้าได้':'ยังไม่ได้บันทึก'}</span>}</TableCell><TableCell className="text-right align-top">{row.loggable && <span className="inline-flex gap-1">{row.log?<><Button size="icon" variant="ghost" title="แก้ไขบันทึก" aria-label={`แก้ไข ${row.date}`} onClick={()=>openDay(row.date)}><Pencil className="h-4 w-4"/></Button><Button size="icon" variant="ghost" title="เพิ่มงานในวันที่บันทึกแล้ว" aria-label={`เพิ่มงาน ${row.date}`} onClick={()=>openDay(row.date)}><Plus className="h-4 w-4"/></Button></>:<Button size="icon" variant="ghost" title={row.date>today?'บันทึกงานล่วงหน้า':'บันทึกงาน'} aria-label={`บันทึก ${row.date}`} onClick={()=>openDay(row.date)}><Plus className="h-4 w-4"/></Button>}</span>}</TableCell></TableRow>)}</TableBody></Table></>}
      </TabsContent>
    </Tabs>
    <Dialog open={!!workDate} onOpenChange={open=>{if(!open&&!saving)setWorkDate(null);}}><DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-2xl"><DialogHeader><DialogTitle className="flex flex-wrap items-center gap-2"><span>บันทึกงาน {workDate?thaiWorkDate(workDate):''}</span>{workDate && workDate>today && <Badge variant="secondary">ล่วงหน้า</Badge>}</DialogTitle></DialogHeader>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">{selected?.title}{rows.find(r=>r.date===workDate)?.log?` · บันทึกแล้ว ${items.length} หัวข้อ เพิ่มงานได้อีก`:workDate && workDate>today?' · วางแผนล่วงหน้าได้':' · ยังไม่ได้บันทึก'}</p>
        {missingDayRoutines.length > 0 && <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => setItems(mergeWorkItems(items, currentDayRoutines))}><CalendarPlus className="mr-1.5 h-4 w-4"/>ดึงงานประจำวันนี้ (+{missingDayRoutines.length})</Button>}
      </div>
      {items.map((item,i)=><div key={i} className="flex items-start gap-2"><div className="min-w-0 flex-1 space-y-2"><Textarea id={`work-item-${i}`} ref={el=>{itemRefs.current[i]=el;}} className="font-bold" value={item.detail} onChange={e=>setItems(items.map((v,n)=>n===i?{...v,detail:e.target.value}:v))}/><Label htmlFor={`work-item-${i}`} className="font-normal">- {item.scope}</Label></div><Button aria-label={`ลบหัวข้อ ${i+1}`} title="ลบหัวข้อ" variant="ghost" size="icon" className="mt-1 shrink-0" disabled={saving||items.length===1} onClick={()=>void removeItem(i)}><Trash2 className="h-4 w-4"/></Button></div>)}
      <div className="flex flex-wrap items-end gap-2 border-t pt-3"><div className="min-w-0 flex-1 space-y-2"><Label htmlFor="work-add-scope">ขอบเขตงานที่จะเพิ่ม</Label><Select value={addScope} onValueChange={setAddScope}><SelectTrigger id="work-add-scope"><SelectValue placeholder="เลือกขอบเขตงาน"/></SelectTrigger><SelectContent>{dayScopes.map(s=><SelectItem key={s} value={s}>{s}</SelectItem>)}</SelectContent></Select></div><Button variant="outline" disabled={saving||!dayScopes.length} onClick={addWorkItem}><Plus className="mr-2 h-4 w-4"/>เพิ่มงาน</Button></div>
      <div className="flex justify-between gap-3">{rows.find(r=>r.date===workDate)?.log?<Button variant="outline" disabled={saving} onClick={removeDay}><Trash2 className="mr-2 h-4 w-4"/>ลบบันทึก</Button>:<span/>}<Button disabled={saving||!ready} onClick={saveDay}><Save className="mr-2 h-4 w-4"/>{saving?'กำลังบันทึก…':'บันทึกงาน'}</Button></div></DialogContent></Dialog>
    <Dialog open={fillOpen} onOpenChange={open => { if (!open && !filling) setFillOpen(false); }}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader><DialogTitle>เติมงานประจำ {thaiWorkMonth(month)}</DialogTitle></DialogHeader>
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="fill-start">ตั้งแต่วันที่</Label>
              <Input id="fill-start" type="date" min={bounds.start} max={bounds.end} value={fillStart} onChange={e => setFillStart(e.target.value)}/>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="fill-end">ถึงวันที่</Label>
              <Input id="fill-end" type="date" min={bounds.start} max={bounds.end} value={fillEnd} onChange={e => setFillEnd(e.target.value)}/>
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="fill-mode">รูปแบบการเติม</Label>
            <Select value={fillMode} onValueChange={v => setFillMode(v === 'append_missing' ? 'append_missing' : 'empty_only')}>
              <SelectTrigger id="fill-mode"><SelectValue/></SelectTrigger>
              <SelectContent>
                <SelectItem value="empty_only">เติมเฉพาะวันที่ยังไม่ได้บันทึก</SelectItem>
                <SelectItem value="append_missing">ต่อท้ายวันที่บันทึกแล้ว (ไม่ซ้ำ)</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {!fillRangeValid && <p className="text-sm text-destructive">กรุณาเลือกช่วงวันที่ให้อยู่ภายในเดือน {thaiWorkMonth(month)} และวันเริ่มต้องไม่เกินวันสิ้นสุด</p>}
          {fillPlan && (
            <div className="space-y-1 rounded-md border bg-muted/40 p-3 text-sm">
              <p className="font-medium">ตัวอย่างผลลัพธ์ ({selected?.title})</p>
              <p>สร้างบันทึกใหม่ {fillPlan.creates.length} วัน</p>
              {fillMode === 'append_missing' && <p>ต่อท้ายบันทึกเดิม {fillPlan.updates.length} วัน</p>}
              <p className="text-muted-foreground">ข้ามวันหยุด {fillPlan.skippedHolidays} วัน · ข้ามวันที่บันทึกแล้ว {fillPlan.skippedLogged} วัน{fillPlan.skippedNoRoutine > 0 ? ` · ไม่มีงานประจำตรงวัน ${fillPlan.skippedNoRoutine} วัน` : ''}</p>
            </div>
          )}
          <p className="text-xs text-muted-foreground">ระบบจะข้ามวันเสาร์–อาทิตย์ วันหยุดโรงเรียน และวันหยุดนักขัตฤกษ์เสมอ และบันทึกแต่ละวันเป็นสำเนาอิสระ การแก้ไขงานประจำภายหลังจะไม่กระทบวันที่บันทึกไว้แล้ว</p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={filling} onClick={() => setFillOpen(false)}>ยกเลิก</Button>
            <Button disabled={filling || !ready || !fillRangeValid || fillActionCount === 0} onClick={() => void applyRoutineFill()}>
              <CalendarPlus className="mr-2 h-4 w-4"/>{filling ? 'กำลังเติมงานประจำ…' : `ยืนยันเติมงานประจำ (${fillActionCount} วัน)`}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  </div>;
}