import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { useBodyScrollLock } from "@/hooks/useBodyScrollLock";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Loader2, Maximize2, Minimize2, FileText, Save } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import EFormTemplateDesigner from "@/components/eform/EFormTemplateDesigner";
import PdfWorksheetDesigner from "@/components/homework/PdfWorksheetDesigner";
import { isWorksheetGradable, type WorksheetField } from "@/lib/pdfWorksheet";
import type { EFormField } from "@/lib/eformTemplate";
import { useAcademicYear } from "@/hooks/useAcademicYear";
import { useUserRole } from "@/hooks/useUserRole";
import { assignmentInSelectionTerm, subjectInSelectionTerm } from "@/lib/subjectSelectionTerm";
import { notifyWorksheetClass } from "@/lib/worksheetNotifications";
import { clearDriveSignedUrlCache } from "@/lib/driveFirstStorage";

const EMPTY = `<h2 style="text-align:center;">ใบงาน</h2><p>คำสั่ง: ...</p>`;

interface Props {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  editingId?: string | null;
}

export function HomeworkRichDesignerDialog({ open, onOpenChange, editingId }: Props) {
  const qc = useQueryClient();
  const calendar = useAcademicYear();
  const { userId, role } = useUserRole();
  const selectionTerm = { academicYear: calendar.currentAcademicYear, semester: calendar.currentSemester };
  const [fullscreen, setFullscreen] = useState(true);
  const [title, setTitle] = useState("");
  const [subjectId, setSubjectId] = useState<string>("");
  const [classroomId, setClassroomId] = useState<string>("");
  const [existingClassroom, setExistingClassroom] = useState<{ id: string; name: string } | null>(null);
  const [existingSubject, setExistingSubject] = useState<{ id: string; name_th: string; code?: string | null } | null>(null);
  const [dueDate, setDueDate] = useState<string>("");
  const [html, setHtml] = useState(EMPTY);
  const [fields, setFields] = useState<EFormField[]>([]);
  const [mode, setMode] = useState<"html" | "pdf">("html");
  const [pdfPath, setPdfPath] = useState<string | null>(null);
  const [pdfSignedUrl, setPdfSignedUrl] = useState<string | null>(null);
  const failedPdfPathRef = useRef<string | null>(null);
  const [pendingPdfFile, setPendingPdfFile] = useState<File | null>(null);
  const [worksheetFields, setWorksheetFields] = useState<WorksheetField[]>([]);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryLoad, setRetryLoad] = useState(0);
  const [pendingPdfUrl, setPendingPdfUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!pendingPdfFile) { setPendingPdfUrl(null); return; }
    const url = URL.createObjectURL(pendingPdfFile);
    setPendingPdfUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [pendingPdfFile]);

  // มือถือ = fullscreen เสมอ กัน dialog เล็กจนใช้ไม่ได้; desktop ให้ผู้ใช้เลือก
  const isMobile = typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches;
  const useFullscreen = open && (fullscreen || isMobile);
  useBodyScrollLock(useFullscreen);

  // Load only classrooms / subjects assigned to the current teacher.
  // Only admin/director fall back to all classrooms/subjects.
  const { data: assignments = [], error: assignmentsError, refetch: retryAssignments } = useQuery({
    queryKey: ["hw-rich-assignments", userId, role, selectionTerm.academicYear, selectionTerm.semester],
    enabled: open && calendar.isReady && !!userId,
    queryFn: async () => {
      const { data: { user }, error: authError } = await supabase.auth.getUser();
      if (authError) throw authError;
      if (!user) return [];

      const { data: profile, error: profileError } = await supabase
        .from("profiles")
        .select("employee_code,first_name,last_name")
        .eq("id", user.id)
        .maybeSingle();
      if (profileError) throw profileError;

      let personnelId: string | null = null;
      const { data: byUser, error: byUserError } = await supabase
        .from("personnel")
        .select("id,prefix,first_name,last_name")
        .eq("user_id", user.id)
        .maybeSingle();
      if (byUserError) throw byUserError;

      let teacherName = byUser
        ? `${byUser.prefix || ""}${byUser.first_name || ""} ${byUser.last_name || ""}`.trim()
        : [profile?.first_name, profile?.last_name].filter(Boolean).join(" ").trim();

      if (byUser?.id) personnelId = byUser.id;
      if (!personnelId && profile?.employee_code) {
        const { data: byCode, error: byCodeError } = await supabase
          .from("personnel")
          .select("id,prefix,first_name,last_name")
          .eq("employee_code", profile.employee_code)
          .maybeSingle();
        if (byCodeError) throw byCodeError;
        if (byCode?.id) {
          personnelId = byCode.id;
          teacherName = `${byCode.prefix || ""}${byCode.first_name || ""} ${byCode.last_name || ""}`.trim();
        }
      }

      const map = new Map<string, any>();
      const addRows = (rows: any[] | null | undefined) => {
        (rows || []).forEach((row) => {
          if (!row?.classroom_id || !row?.subject_id || !assignmentInSelectionTerm(row, selectionTerm)) return;
          const classroom = Array.isArray(row.classrooms) ? row.classrooms[0] : row.classrooms;
          const subject = Array.isArray(row.subjects) ? row.subjects[0] : row.subjects;
          if (!classroom?.id || !subject?.id) return;
          map.set(`${row.classroom_id}|${row.subject_id}`, {
            classroom_id: row.classroom_id,
            subject_id: row.subject_id,
            classrooms: classroom,
            subjects: subject,
          });
        });
      };

      if (personnelId) {
        const [{ data: assigned, error: assignedError }, { data: scheduled, error: scheduledError }] = await Promise.all([
          supabase
            .from("teacher_assignments")
            .select("classroom_id, subject_id, semester, academic_year, classrooms(id,name), subjects(id,name_th,code,grade_level,semester,academic_year)")
            .eq("personnel_id", personnelId),
          supabase
            .from("schedules")
            .select("classroom_id, subject_id, semester, academic_year, classrooms(id,name), subjects(id,name_th,code,grade_level,semester,academic_year)")
            .eq("teacher_id", personnelId),
        ]);

        if (assignedError) throw assignedError;
        if (scheduledError) throw scheduledError;
        addRows(assigned);
        addRows(scheduled);
      }

      if (teacherName) {
        const { data: byName, error } = await supabase
          .from("schedules")
          .select("classroom_id, subject_id, semester, academic_year, classrooms(id,name), subjects(id,name_th,code,grade_level,semester,academic_year)")
          .eq("teacher_name", teacherName);
        if (error) throw error;
        addRows(byName);
      }

      if (map.size === 0 && (role === "admin" || role === "director")) {
        const [{ data: subs, error: subsError }, { data: rooms, error: roomsError }] = await Promise.all([
          supabase.from("subjects").select("id,name_th,code,grade_level,semester,academic_year").order("code"),
          supabase.from("classrooms").select("id,name").order("name").limit(300),
        ]);
        if (subsError) throw subsError;
        if (roomsError) throw roomsError;
        (subs || []).filter((subject: any) => subjectInSelectionTerm(subject, selectionTerm)).forEach((subject: any) => {
          (rooms || []).forEach((classroom: any) => {
            map.set(`${classroom.id}|${subject.id}`, {
              classroom_id: classroom.id,
              subject_id: subject.id,
              classrooms: classroom,
              subjects: subject,
            });
          });
        });
      }

      return Array.from(map.values());
    },
  });
  const classrooms = useMemo(() => {
    const map = new Map(
      assignments
        .filter((a: any) => a.classrooms?.id)
        .map((a: any) => [a.classrooms.id as string, a.classrooms as { id: string; name: string }])
    );
    if (editingId && existingClassroom?.id && !map.has(existingClassroom.id)) {
      map.set(existingClassroom.id, existingClassroom);
    }
    return Array.from(map.values());
  }, [assignments, editingId, existingClassroom]);
  const subjects = useMemo(() => {
    const map = new Map(
      assignments
        .filter((a: any) => (!classroomId || a.classroom_id === classroomId) && a.subjects?.id)
        .map((a: any) => [a.subjects.id as string, a.subjects as { id: string; name_th: string; code?: string | null }])
    );
    if (editingId && existingSubject?.id && !map.has(existingSubject.id) && (!existingClassroom?.id || !classroomId || classroomId === existingClassroom.id)) {
      map.set(existingSubject.id, existingSubject);
    }
    return Array.from(map.values());
  }, [assignments, classroomId, editingId, existingSubject, existingClassroom]);

  useEffect(() => {
    if (!subjectId) return;
    if (!editingId && !subjects.some((s: any) => s.id === subjectId)) setSubjectId("");
  }, [classroomId, subjectId, subjects, editingId]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setTitle(""); setSubjectId(""); setClassroomId(""); setDueDate("");
    setExistingClassroom(null); setExistingSubject(null);
    setHtml(EMPTY); setFields([]); setLoadError(null);
    setMode("html"); setPdfPath(null); setPdfSignedUrl(null); setPendingPdfFile(null); setWorksheetFields([]);
    failedPdfPathRef.current = null;
    if (!editingId) { setLoading(false); return; }
    setLoading(true);
    (async () => {
      try {
        const { data, error } = await supabase
          .from("homework_assignments")
          .select("*, classrooms(id,name), subjects(id,name_th,code)")
          .eq("id", editingId)
          .single();
        if (error) throw error;
        let signedUrl: string | null = null;
        if (data.pdf_path) {
          failedPdfPathRef.current = data.pdf_path;
          const { data: signed, error: signError } = await supabase.storage.from("homework-files").createSignedUrl(data.pdf_path, 3600);
          if (signError || !signed?.signedUrl) throw signError || new Error("เปิด PDF ไม่สำเร็จ");
          signedUrl = signed.signedUrl;
        }
        if (!active) return;
        const relClass = Array.isArray((data as any).classrooms) ? (data as any).classrooms[0] : (data as any).classrooms;
        const relSubj = Array.isArray((data as any).subjects) ? (data as any).subjects[0] : (data as any).subjects;
        setExistingClassroom(relClass?.id ? relClass : data.classroom_id ? { id: data.classroom_id, name: "ห้องเรียนเดิม" } : null);
        setExistingSubject(relSubj?.id ? relSubj : data.subject_id ? { id: data.subject_id, name_th: "วิชาเดิม" } : null);
        setTitle(data.title || ""); setSubjectId(data.subject_id || ""); setClassroomId(data.classroom_id || "");
        setDueDate(data.due_date || ""); setHtml(data.content_html || EMPTY);
        setFields((data.answer_fields || []) as unknown as EFormField[]);
        setPdfPath(data.pdf_path); setPdfSignedUrl(signedUrl);
        setWorksheetFields((data.worksheet_fields || []) as unknown as WorksheetField[]);
        setMode(data.pdf_path ? "pdf" : "html");
      } catch (error: any) {
        if (active) setLoadError(error?.message || "อ่านใบงานไม่สำเร็จ");
      } finally { if (active) setLoading(false); }
    })();
    return () => { active = false; };
  }, [open, editingId, retryLoad]);

  const save = async () => {
    if (loading || loadError || saving) return;
    if (!calendar.isReady) { toast.info("กำลังโหลดข้อมูลภาคเรียน กรุณารอสักครู่"); return; }
    if (assignmentsError) { toast.error("โหลดรายวิชาของภาคเรียนไม่สำเร็จ กรุณาลองใหม่"); return; }
    if (!editingId && subjectId && !subjects.some(s => s.id === subjectId)) { toast.error("กรุณาเลือกวิชาในภาคเรียนปัจจุบัน"); return; }
    if (!title.trim()) { toast.error("กรอกชื่อใบงาน"); return; }
    if (!classroomId) { toast.error("เลือกห้องเรียน"); return; }
    if (mode === "pdf" && !pdfPath && !pendingPdfFile) { toast.error("กรุณาอัปโหลด PDF ต้นแบบ"); return; }
    setSaving(true);
    try {
      const { data: { user }, error: authError } = await supabase.auth.getUser();
      if (authError) throw authError;
      if (!user) throw new Error("กรุณาเข้าสู่ระบบก่อนบันทึก");
      const { data: prof, error: profileError } = await supabase.from("profiles").select("first_name,last_name,school_id").eq("id", user.id).single();
      if (profileError) throw profileError;
      const assigned_by = `${prof?.first_name || ""} ${prof?.last_name || ""}`.trim() || "ครู";

      let finalPdfPath = pdfPath;
      if (mode === "pdf" && pendingPdfFile) {
        const path = `worksheet-pdf/${user.id}/${Date.now()}_${pendingPdfFile.name.replace(/[^\w.\-]+/g, "_")}`;
        const { error: upErr } = await supabase.storage.from("homework-files").upload(path, pendingPdfFile, {
          contentType: "application/pdf", upsert: false,
        });
        if (upErr) throw upErr;
        finalPdfPath = path;
      }

      // นับเฉพาะ field ที่ auto-grade ได้ (มี correct) — กัน audio/draw ทำให้ % เพี้ยน
      const totalScore = mode === "pdf"
        ? worksheetFields.reduce((s, f) => {
            return isWorksheetGradable(f) ? s + (f.score ?? 1) : s;
          }, 0)
        : null;


      const basePayload: any = {
        title,
        subject_id: subjectId || null,
        classroom_id: classroomId,
        due_date: dueDate || null,
        content_html: mode === "html" ? html : null,
        answer_fields: mode === "html" ? fields : [],
        pdf_path: mode === "pdf" ? finalPdfPath : null,
        worksheet_fields: mode === "pdf" ? worksheetFields : [],
        total_score: totalScore,
        status: "active",
      };
      let savedId = editingId;
      if (editingId) {
        const { error } = await supabase.from("homework_assignments").update(basePayload).eq("id", editingId).select("id").single();
        if (error) throw error;
        toast.success("บันทึกใบงานแล้ว");
      } else {
        const insertPayload = {
          ...basePayload,
          assigned_by,
          school_id: prof?.school_id || null,
          created_by: user.id,
        };
        const { data: created, error } = await supabase.from("homework_assignments").insert(insertPayload).select("id").single();
        if (error) throw error;
        savedId = created.id;
        toast.success("สร้างใบงานใหม่แล้ว");
      }
      if (savedId) {
        try { await notifyWorksheetClass(editingId ? "updated" : "created", savedId, title, classroomId, dueDate); }
        catch (error) { console.warn("worksheet notification failed", error); toast.warning("บันทึกใบงานแล้ว แต่ส่งแจ้งเตือนไม่สำเร็จ"); }
      }
      qc.invalidateQueries({ queryKey: ["hw-assignments"] });
      onOpenChange(false);
    } catch (e: any) {
      toast.error(e.message || "บันทึกไม่สำเร็จ");
    } finally {
      setSaving(false);
    }
  };

  const metaPanel = (
    <div className="space-y-2">
      {(assignmentsError || calendar.error) && <div role="alert" className="text-destructive text-sm">โหลดรายวิชาไม่สำเร็จ <Button variant="outline" size="sm" onClick={() => retryAssignments()}>ลองใหม่</Button></div>}
      <div>
        <Label className="text-xs">ชื่อใบงาน *</Label>
        <Input value={title} onChange={(e) => setTitle(e.target.value)} className="h-8 text-sm" placeholder="เช่น ใบงานคณิตศาสตร์..." />
      </div>
      <div>
        <Label className="text-xs">ห้องเรียน *</Label>
        <Select value={classroomId} onValueChange={(value) => { setClassroomId(value); setSubjectId(""); }}>
          <SelectTrigger className="h-8 text-sm"><SelectValue placeholder="เลือกห้อง" /></SelectTrigger>
          <SelectContent>
            {classrooms.map((c: any) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      <div>
        <Label className="text-xs">วิชา</Label>
        <Select value={subjectId} onValueChange={setSubjectId}>
          <SelectTrigger className="h-8 text-sm"><SelectValue placeholder="เลือกวิชา" /></SelectTrigger>
          <SelectContent>
            {subjects.map((s: any) => (
              <SelectItem key={s.id} value={s.id}>{s.name_th}{s.code ? ` (${s.code})` : ""}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div>
        <Label className="text-xs">กำหนดส่ง</Label>
        <Input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className="h-8 text-sm" />
      </div>
    </div>
  );

  const body = (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <h2 className="text-base sm:text-lg font-semibold">{editingId ? "แก้ไขใบงาน" : "สร้างใบงาน"}</h2>
        <div className="flex flex-wrap items-center gap-1">
          <div className="flex items-center gap-1 rounded-md border p-1" role="group" aria-label="รูปแบบใบงาน">
            <Button type="button" size="sm" variant={mode === "html" ? "secondary" : "ghost"} aria-pressed={mode === "html"} onClick={() => setMode("html")}><FileText className="h-4 w-4" />เอกสาร</Button>
            <Button type="button" size="sm" variant={mode === "pdf" ? "secondary" : "ghost"} aria-pressed={mode === "pdf"} onClick={() => setMode("pdf")}><FileText className="h-4 w-4" />Liveworksheet</Button>
          </div>
          <Button variant="ghost" size="sm" className="hidden sm:inline-flex" title={fullscreen ? "ย่อหน้าต่าง" : "เต็มหน้าจอ"} aria-label={fullscreen ? "ย่อหน้าต่าง" : "เต็มหน้าจอ"} onClick={() => setFullscreen(f => !f)}>
            {fullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>ปิด</Button>
          {useFullscreen && (
            <Button size="sm" onClick={save} disabled={saving || loading || !!loadError}>
              {saving && <Loader2 className="w-4 h-4 mr-1 animate-spin" />} บันทึก
            </Button>
          )}
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain [touch-action:pan-y] md:overflow-hidden">
        {loading ? <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin" /></div> : loadError ? <div className="p-4 space-y-2"><p className="text-destructive">{loadError}</p><Button variant="outline" onClick={() => { const p = pdfPath || failedPdfPathRef.current; if (p) clearDriveSignedUrlCache("homework-files", p); setRetryLoad(v => v + 1); }}>ลองใหม่</Button></div> : mode === "html" ? (
          <EFormTemplateDesigner
            initialHtml={html}
            initialFields={fields}
            onChange={(h, f) => { setHtml(h); setFields(f); }}
            headerExtra={metaPanel}
          />
        ) : (
          <div className="flex flex-col md:flex-row gap-3 h-full min-h-0">
            <div className="w-full md:w-64 md:shrink-0 overflow-visible md:overflow-auto border rounded p-3">{metaPanel}</div>
            <div className="flex-1 min-w-0 min-h-0">
              <PdfWorksheetDesigner
                initialPdfUrl={pendingPdfUrl || pdfSignedUrl}
                pdfPath={pendingPdfFile ? null : (pdfPath || failedPdfPathRef.current)}
                onRetryPdf={() => {
                  const p = pdfPath || failedPdfPathRef.current;
                  if (p) clearDriveSignedUrlCache("homework-files", p);
                  setRetryLoad(v => v + 1);
                }}
                initialFields={worksheetFields}
                onPdfChange={setPendingPdfFile}
                onFieldsChange={setWorksheetFields}
              />
            </div>
          </div>
        )}
      </div>


      {!useFullscreen && (
        <div className="flex justify-end gap-2 shrink-0 pb-[env(safe-area-inset-bottom)]">
          <Button variant="outline" onClick={() => onOpenChange(false)}>ยกเลิก</Button>
          <Button onClick={save} disabled={saving || loading || !!loadError}>
            {saving && <Loader2 className="w-4 h-4 mr-1 animate-spin" />} บันทึก
          </Button>
        </div>
      )}
    </>
  );

  if (!open) return null;
  if (useFullscreen) {
    return createPortal(
      <div
        className="fixed inset-0 z-[90] bg-background p-2 sm:p-4 flex flex-col gap-2 sm:gap-3 overflow-hidden overscroll-contain"
        style={{ paddingTop: "max(0.5rem, env(safe-area-inset-top))", paddingBottom: "max(0.5rem, env(safe-area-inset-bottom))" }}
      >
        {body}
      </div>,
      document.body,
    );
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[95vw] sm:w-[95vw] sm:max-h-[95vh] flex flex-col gap-3 p-4">
        {body}
      </DialogContent>
    </Dialog>
  );
}

export default HomeworkRichDesignerDialog;
