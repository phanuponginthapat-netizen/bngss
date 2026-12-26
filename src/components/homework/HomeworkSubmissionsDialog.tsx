import { useEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Loader2, FileText, Paperclip } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "sonner";
import { notify } from "@/lib/notify";
import { SubmissionAttachmentPreview } from "./SubmissionAttachmentPreview";
import PdfWorksheetPlayer from "./PdfWorksheetPlayer";
import { gradeField, isWorksheetGradable, type WorksheetField } from "@/lib/pdfWorksheet";
import { EFORM_PAGE_STYLE } from "@/lib/eformLayout";
import DOMPurify from "dompurify";
import { saveErrorMessage } from "@/lib/saveError";
import { useQueryClient } from "@tanstack/react-query";
import { worksheetNotice } from "@/lib/worksheetNotifications";
import { fetchAllRows } from "@/lib/fetchAllRows";
import { clearDriveSignedUrlCache } from "@/lib/driveFirstStorage";

interface Props {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  assignmentId: string | null;
}

const STATUS_LABELS: Record<string, string> = {
  draft: "ฉบับร่าง",
  submitted: "ส่งแล้ว",
  needs_revision: "รอแก้ไข",
  graded: "ตรวจแล้ว",
};

export function HomeworkSubmissionsDialog({ open, onOpenChange, assignmentId }: Props) {
  const qc = useQueryClient();
  const [loading, setLoading] = useState(false);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [rows, setRows] = useState<any[]>([]);
  const [assignment, setAssignment] = useState<any>(null);
  const [assignmentPdfUrl, setAssignmentPdfUrl] = useState<string>("");
  const [drafts, setDrafts] = useState<Record<string, { score: string; feedback: string }>>({});
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadVersion = useRef(0);

  const load = async (background = false) => {
    if (!assignmentId) return;
    const version = ++loadVersion.current;
    if (!background) {
      setLoading(true);
      setRows([]); setAssignment(null); setAssignmentPdfUrl("");
      setExpandedId(null);
    }
    setLoadError(null);
    try {
      const { data: a, error: assignmentError } = await supabase.from("homework_assignments").select("*").eq("id", assignmentId).single();
      if (assignmentError) throw assignmentError;
      let pdfUrl = "";
      if (a?.pdf_path) {
        const { data: signed, error } = await supabase.storage.from("homework-files").createSignedUrl(a.pdf_path, 3600);
        if (error || !signed?.signedUrl) throw error || new Error("เปิด PDF ไม่สำเร็จ");
        pdfUrl = signed.signedUrl;
      }
      const subs = await fetchAllRows<any>((from, to) =>
        supabase
          .from("homework_submissions" as any)
          .select("*")
          .eq("assignment_id", assignmentId)
          .order("submitted_at", { ascending: false, nullsFirst: false })
          .order("id")
          .range(from, to)
      );
      // resolve student names in chunks
      const ids = Array.from(new Set(subs.map((s: any) => s.student_id).filter(Boolean)));
      const map: Record<string, string> = {};
      const authMap: Record<string, string> = {};
      for (let i = 0; i < ids.length; i += 100) {
        const chunk = ids.slice(i, i + 100);
        const { data: students, error: studentsError } = await supabase.from("students").select("id,prefix,first_name,last_name,student_code,auth_user_id").in("id", chunk);
        if (studentsError) throw studentsError;
        (students || []).forEach((p: any) => {
          map[p.id] = `${p.prefix || ""}${p.first_name || ""} ${p.last_name || ""}`.trim() + (p.student_code ? ` (${p.student_code})` : "");
          if (p.auth_user_id) authMap[p.id] = p.auth_user_id;
        });
      }
      const missingIds = ids.filter((id: any) => !map[id]);
      for (let i = 0; i < missingIds.length; i += 100) {
        const chunk = missingIds.slice(i, i + 100);
        const { data: profs, error: profilesError } = await supabase.from("profiles").select("id,first_name,last_name,student_code").in("id", chunk);
        if (profilesError) throw profilesError;
        (profs || []).forEach((p: any) => {
          map[p.id] = `${p.first_name || ""} ${p.last_name || ""}`.trim() + (p.student_code ? ` (${p.student_code})` : "");
          authMap[p.id] = p.id;
        });
      }
      const enriched = subs.map((s: any) => ({ ...s, _name: map[s.student_id] || String(s.student_id).slice(0, 8), _authUserId: authMap[s.student_id] || null }));
      if (version !== loadVersion.current) return;
      setAssignment(a); setAssignmentPdfUrl(pdfUrl);
      setRows(enriched);
      const d: Record<string, { score: string; feedback: string }> = {};
      enriched.forEach((s: any) => {
        // ถ้ายังไม่เคยให้คะแนน ให้ใช้คะแนน auto (จากระบบตรวจอัตโนมัติ) เป็นค่าเริ่มต้นในช่อง
        const gradable = ((a.worksheet_fields || []) as unknown as WorksheetField[]).filter(isWorksheetGradable);
        const computed = gradable.length ? gradable.reduce((sum, field) => sum + gradeField(field, s.answers?.[field.id]).score, 0) : "";
        // Student-owned score writes are intentionally guarded; recompute suggestions
        // from the saved assignment and saved answers in the authorized teacher view.
        const suggested = (s.score != null && s.score !== "") ? s.score : (s.status === "submitted" ? computed : "");
        d[s.id] = { score: suggested?.toString() ?? "", feedback: s.feedback || "" };
      });
      // New submissions must not erase scores/comments the teacher is typing.
      setDrafts(previous => background ? { ...d, ...previous } : d);
      qc.setQueryData(["hw-submissions", assignmentId, "live-grading"], Date.now());
    } catch (error) { if (version === loadVersion.current) setLoadError(saveErrorMessage(error)); }
    finally { if (version === loadVersion.current) setLoading(false); }
  };

  useEffect(() => {
    if (open && assignmentId) load();
    if (!open || !assignmentId) return;
    // Global Realtime coalesces table events and invalidates this shared key.
    qc.setQueryData(["hw-submissions", assignmentId, "live-grading"], Date.now());
    const unsubscribe = qc.getQueryCache().subscribe(event => {
      if (event.type === "updated" && event.action.type === "invalidate" &&
          event.query.queryKey[0] === "hw-submissions" && event.query.queryKey[1] === assignmentId) {
        void load(true);
      }
    });
    return () => { loadVersion.current += 1; unsubscribe(); };
  }, [open, assignmentId, qc]);

  const saveReview = async (s: any, nextStatus: "graded" | "needs_revision") => {
    if (savingId) return;
    const d = drafts[s.id] || { score: "", feedback: "" };
    const maxScore = assignment?.total_score != null ? Number(assignment.total_score) : null;
    let score: number | null = null;
    if (nextStatus === "graded") {
      score = d.score.trim() === "" ? null : Number(d.score);
      if (score !== null && (!Number.isFinite(score) || score < 0)) {
        toast.error("คะแนนต้องเป็นตัวเลขตั้งแต่ 0 ขึ้นไป");
        return;
      }
      if (score !== null && maxScore !== null && maxScore > 0 && score > maxScore) {
        toast.error(`ห้ามให้คะแนนเกินคะแนนเต็ม (${maxScore})`);
        return;
      }
    } else if (!d.feedback.trim()) {
      toast.error("ใส่เหตุผลสั้นๆ ก่อนส่งกลับให้แก้ไข");
      return;
    }

    setSavingId(s.id);
    try {
      const { data: { user }, error: authError } = await supabase.auth.getUser();
      if (authError) throw authError;
      const updatePayload: any = nextStatus === "graded"
        ? {
            score,
            final_score: score,
            feedback: d.feedback.trim() || null,
            status: "graded",
            graded_at: new Date().toISOString(),
            graded_by: user?.id ?? null,
          }
        : {
            feedback: d.feedback.trim() || null,
            status: "needs_revision",
            graded_at: null,
            graded_by: user?.id ?? null,
          };
      const { error } = await supabase
        .from("homework_submissions" as any)
        .update(updatePayload)
        .eq("id", s.id)
        .select("id")
        .single();
      if (error) throw error;
    } catch (error) {
      toast.error(saveErrorMessage(error));
      setSavingId(null);
      return;
    }
    setSavingId(null);
    toast.success(nextStatus === "graded" ? "บันทึกคะแนนแล้ว" : "ส่งกลับให้นักเรียนแก้ไขแล้ว");
    if (assignmentId && s._authUserId) {
      const notice = nextStatus === "graded"
        ? worksheetNotice("graded", assignmentId, assignment?.title || "ใบงาน", [s._authUserId], score !== null ? `คะแนน ${score}` : "ดูข้อเสนอแนะจากครู")
        : {
            ...worksheetNotice("graded", assignmentId, assignment?.title || "ใบงาน", [s._authUserId], d.feedback.trim()),
            title: `ครูส่งกลับใบงานให้แก้ไข: ${assignment?.title || "ใบงาน"}`,
            type: "homework_returned",
          };
      await notify(notice).catch((e) => {
        console.warn("worksheet review notify failed", e);
        toast.warning("บันทึกแล้ว แต่ส่งแจ้งเตือนนักเรียนไม่สำเร็จ");
      });
    }
    await qc.invalidateQueries({ queryKey: ["hw-submissions"] });
    await load(true);
  };

  const fieldLabelMap = new Map(
    ((assignment?.answer_fields || []) as any[]).map((f: any) => [f.key, f.label || f.key])
  );
  const formatAnswerValue = (v: unknown) => {
    if (typeof v === "boolean") return v ? "ใช่" : "ไม่ใช่";
    if (Array.isArray(v)) return v.join(", ");
    if (v === null || v === undefined) return "";
    return typeof v === "object" ? JSON.stringify(v) : String(v);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[100dvw] h-[100dvh] max-w-none rounded-none sm:w-auto sm:h-auto sm:max-w-4xl sm:max-h-[92vh] overflow-hidden flex flex-col p-3 sm:p-6">
        <DialogHeader>
          <DialogTitle>การส่งงาน — {assignment?.title || ""}</DialogTitle>
        </DialogHeader>


        {assignment?.pdf_path && (
          <div className="border rounded-md bg-muted/20 p-2 space-y-1">
            <div className="text-xs font-medium flex items-center gap-1.5">
              <FileText className="w-3.5 h-3.5" /> ใบงานของครู
            </div>
            <SubmissionAttachmentPreview
              bucket="homework-files"
              path={assignment.pdf_path}
              name={(assignment.pdf_path.split("/").pop()) || "assignment.pdf"}
              mime="application/pdf"
            />
          </div>
        )}

        {!assignment?.pdf_path && assignment?.content_html && (
          <div className="border rounded-md bg-muted/20 p-2 space-y-1">
            <div className="text-xs font-medium flex items-center gap-1.5"><FileText className="w-3.5 h-3.5" /> ใบงานของครู</div>
            <div className="overflow-auto rounded bg-slate-100 p-2 max-h-72">
              <div className="eform-preview-page mx-auto bg-white shadow border max-w-none" style={EFORM_PAGE_STYLE} dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(assignment.content_html || "") }} />
            </div>
          </div>
        )}

        {loading ? (
          <div className="flex justify-center py-10"><Loader2 className="w-6 h-6 animate-spin" /></div>
        ) : loadError ? (
          <div className="py-6 space-y-2"><p className="text-destructive">{loadError}</p><Button variant="outline" onClick={() => { if (assignment?.pdf_path) clearDriveSignedUrlCache("homework-files", assignment.pdf_path); load(); }}>ลองใหม่</Button></div>
        ) : rows.length === 0 ? (
          <p className="text-center text-muted-foreground py-10">ยังไม่มีนักเรียนส่งงาน</p>
        ) : (
          <div className="flex-1 overflow-auto space-y-3">
            {rows.map((s) => (
              <div key={s.id} className="border rounded p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="font-medium text-sm">{s._name}</div>
                    <div className="text-xs text-muted-foreground">
                      ส่งเมื่อ {s.submitted_at ? new Date(s.submitted_at).toLocaleString("th-TH") : "—"}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {assignment?.pdf_path && assignmentPdfUrl && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 text-xs"
                        onClick={() => setExpandedId(cur => cur === s.id ? null : s.id)}
                      >
                        {expandedId === s.id ? "ซ่อนใบงาน" : "ดูใบงานที่ทำ"}
                      </Button>
                    )}
                    <Badge variant={s.status === "graded" ? "default" : s.status === "needs_revision" ? "outline" : "secondary"}>
                      {STATUS_LABELS[s.status] || s.status}
                    </Badge>
                  </div>
                </div>

                {!assignment?.pdf_path && Object.keys(s.answers || {}).length > 0 && (
                  <div className="text-xs space-y-1 bg-muted/30 p-2 rounded">
                    {Object.entries(s.answers).map(([k, v]) => (
                      <div key={k}><b>{fieldLabelMap.get(k) || k}:</b> {formatAnswerValue(v)}</div>
                    ))}
                  </div>
                )}

                {assignment?.pdf_path && assignmentPdfUrl && expandedId === s.id && (
                  <div className="rounded-md border bg-muted/20 p-2">
                    <PdfWorksheetPlayer
                      pdfUrl={assignmentPdfUrl}
                      pdfPath={assignment.pdf_path}
                      onRetryPdf={() => {
                        clearDriveSignedUrlCache("homework-files", assignment.pdf_path);
                        load(true);
                      }}
                      fields={((assignment.worksheet_fields || []) as WorksheetField[])}
                      answers={s.answers || {}}
                      onAnswersChange={() => {}}
                      readOnly
                      showResults={s.status === "submitted" || s.status === "graded"}
                      compact
                    />
                  </div>
                )}

                {(s.attachments || []).length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {s.attachments.map((a: any, i: number) => (
                      <SubmissionAttachmentPreview
                        key={a.id || a.path || i}
                        bucket="homework-files"
                        path={a.path}
                        name={a.name}
                        mime={a.mime}
                        size={a.size}
                      />
                    ))}
                  </div>
                )}

                <div className="flex flex-wrap items-end gap-2">
                  <div className="w-24">
                    <label className="text-xs text-muted-foreground">
                      คะแนน{assignment?.total_score != null && Number(assignment.total_score) > 0 ? ` (/${assignment.total_score})` : ""}
                    </label>
                    <Input
                      type="number"
                      min={0}
                      max={assignment?.total_score != null && Number(assignment.total_score) > 0 ? Number(assignment.total_score) : undefined}
                      step="any"
                      className="h-8"
                      value={drafts[s.id]?.score || ""}
                      onChange={(e) => setDrafts(d => ({ ...d, [s.id]: { ...d[s.id], score: e.target.value } }))}
                    />
                  </div>
                  <div className="flex-1 min-w-[160px]">
                    <label className="text-xs text-muted-foreground">ฟีดแบ็ก</label>
                    <Textarea
                      rows={1} className="text-sm min-h-[2rem]"
                      value={drafts[s.id]?.feedback || ""}
                      onChange={(e) => setDrafts(d => ({ ...d, [s.id]: { ...d[s.id], feedback: e.target.value } }))}
                    />
                  </div>
                  <Button size="sm" variant="outline" disabled={savingId === s.id} onClick={() => saveReview(s, "needs_revision")}>
                    ส่งกลับให้แก้ไข
                  </Button>
                  <Button size="sm" disabled={savingId === s.id} onClick={() => saveReview(s, "graded")}>
                    {savingId === s.id && <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" />}บันทึก
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export default HomeworkSubmissionsDialog;
