import { useAcademicYear } from "@/hooks/useAcademicYear";
import { useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useUserRole } from "@/hooks/useUserRole";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Printer, Download, Trash2, FileSpreadsheet, FolderOpen, Calendar, ClipboardList, Search, User } from "lucide-react";
import { useSchoolInfo } from "@/components/documents/DocumentHeader";
import { gradeColor, calculateGrade, formatGPA } from "@/lib/gradeUtils";
import { openPrintWindow, toThaiDigits } from "@/lib/printUtils";
import { exportSchoolMisExcel, printPor5 } from "@/lib/schoolMisExport";
import { formatFullName, formatFullNameHtml } from "@/lib/nameFormat";
import { toast } from "sonner";
import PP6AutoImportDialog from "@/components/academic/PP6AutoImportDialog";
import { Megaphone, CheckCircle2, Database } from "lucide-react";
import ReportCardPage from "./ReportCardPage";
import { swal } from "@/lib/swal";
import { BE_OFFSET } from "@/lib/dateBE";
import { saveErrorMessage } from "@/lib/saveError";
import { AcademicReadNotice } from "@/components/academic/AcademicReadNotice";
import { academicReadState } from "@/lib/academicReadState";
import { fetchAllRows } from "@/lib/fetchAllRows";
import { loadFullClassrooms } from "@/lib/classroomQueries";
import { subjectBelongsToTerm } from "@/lib/subjectTermPolicy";

const GRADE_LEVELS = [
  "อ.1", "อ.2", "อ.3",
  "ป.1", "ป.2", "ป.3", "ป.4", "ป.5", "ป.6",
  "ม.1", "ม.2", "ม.3", "ม.4", "ม.5", "ม.6",
  "การศึกษาพิเศษ",
];

const toBE = (y: number) => y > 2400 ? y : y + BE_OFFSET;

// ── Score Overview Tab ──
const ScoreOverviewTab = () => {
  const { userId, isAdmin, isDirector } = useUserRole();
  const qc = useQueryClient();
  const currentYear = new Date().getFullYear();
  const [academicYear, setAcademicYear] = useState(String(currentYear));
  const [gradeLevel, setGradeLevel] = useState("");
  const [classroomId, setClassroomId] = useState("");
  const { currentSemester: _curSem, currentAcademicYear, isLoading: calendarLoading, error: calendarError } = useAcademicYear();
  const [semester, setSemester] = useState(String(_curSem || 1));
  const _semSynced = useRef(false);
  useEffect(() => { if (!_semSynced.current && !calendarLoading && !calendarError) { _semSynced.current = true; setSemester(String(_curSem)); setAcademicYear(String(currentAcademicYear - BE_OFFSET)); } }, [_curSem, currentAcademicYear, calendarLoading, calendarError]);
  const schoolInfo = useSchoolInfo();

  const { data: allClassroomsRaw = [], ...classroomsRead } = useQuery({
    queryKey: ["classrooms", "pp6_full", userId],
    queryFn: loadFullClassrooms,
  });

  // Restrict to classrooms the current teacher has assignments in (admins/directors see all)
  const { data: myPersonnel, ...personnelRead } = useQuery({
    queryKey: ["pp6_personnel", userId],
    enabled: !!userId && !isAdmin && !isDirector,
    queryFn: async () => {
      if (!userId) return null;
      const { data, error } = await supabase.from("personnel").select("id").eq("user_id", userId).maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  const { data: myAssignments = [], ...assignmentsRead } = useQuery({
    queryKey: ["pp6_assignments", myPersonnel?.id],
    enabled: !!myPersonnel?.id,
    queryFn: async () => {
      if (!myPersonnel?.id) return [];
      const { data, error } = await supabase.from("teacher_assignments").select("classroom_id").eq("personnel_id", myPersonnel.id);
      if (error) throw error;
      return data || [];
    },
  });

  const allowedClassroomIds = new Set(myAssignments.map((a: any) => a.classroom_id));
  const allClassrooms = (isAdmin || isDirector)
    ? allClassroomsRaw
    : allClassroomsRaw.filter((c: any) => allowedClassroomIds.has(c.id));

  const availableYears = [...new Set(allClassrooms.map((c: any) => c.academic_year))]
    .filter((y: any) => typeof y === "number" && Number.isFinite(y))
    .sort((a: number, b: number) => b - a);
  const yearClassrooms = allClassrooms.filter((c: any) => String(c.academic_year) === academicYear);
  const classrooms = gradeLevel ? yearClassrooms.filter((c: any) => c.grade_level === gradeLevel) : [];

  const { data: classStudents = [], ...studentsRead } = useQuery({
    queryKey: ["pp6_students", classroomId],
    queryFn: async () => {
      if (!classroomId) return [];
      return fetchAllRows((from, to) => supabase.from("students").select("id, student_code, prefix, first_name, last_name").eq("classroom_id", classroomId).eq("status", "active").order("student_code").order("id").range(from, to));
    },
    enabled: !!classroomId,
  });

  const selectedClassroom = classrooms.find((c: any) => c.id === classroomId);

  // Get subjects for this grade level
  const { data: subjects = [], ...subjectsRead } = useQuery({
    queryKey: ["pp6_subjects", selectedClassroom?.grade_level, semester, academicYear],
    queryFn: async () => {
      if (!selectedClassroom) return [];
      const { data, error } = await supabase.from("subjects").select("*")
        .eq("grade_level", selectedClassroom.grade_level)
        .eq("semester", parseInt(semester))
        .order("code");
      if (error) throw error;
      return (data || []).filter(subject => subjectBelongsToTerm(subject, Number(semester), Number(academicYear)));
    },
    enabled: !!selectedClassroom,
  });

  // Get scores for all students in this class
  const { data: allScores = [], ...scoresRead } = useQuery({
    queryKey: ["pp6_all_scores", classroomId, academicYear, semester, subjects.map(s => s.id), classStudents.map(s => s.student_code)],
    queryFn: async () => {
      if (!classroomId || subjects.length === 0 || classStudents.length === 0) return [];
      const subjectIds = subjects.map((s: any) => s.id);
      return fetchAllRows((from, to) => supabase.from("student_scores").select("*")
        .in("subject_id", subjectIds).in("student_code", classStudents.map(s => s.student_code))
        .eq("academic_year", Number(academicYear)).eq("semester", parseInt(semester))
        .order("id").range(from, to));
    },
    enabled: !!classroomId && subjects.length > 0,
  });

  const selectorState = academicReadState([classroomsRead, personnelRead, assignmentsRead], calendarLoading, calendarError);
  const readState = academicReadState([classroomsRead, personnelRead, assignmentsRead, studentsRead, subjectsRead, scoresRead], calendarLoading, calendarError);

  const mergedData = classStudents.map((s: any) => {
    const studentScores = allScores.filter((sc: any) => sc.student_code === s.student_code);
    const gradesBySubject: Record<string, { grade: string; gradePoint: number }> = {};
    studentScores.forEach((sc: any) => {
      gradesBySubject[sc.subject_id] = { grade: sc.grade || "-", gradePoint: sc.grade_point || 0 };
    });

    // GPA ถ่วงน้ำหนักหน่วยกิต นับเกรด 0 ด้วย แต่ไม่นับ ร/มส (ยังไม่มีผลเป็นตัวเลข)
    let gpSum = 0, crSum = 0;
    studentScores.forEach((sc: any) => {
      const g = String(sc.grade ?? "").trim();
      if (!/^(4|3\.5|3|2\.5|2|1\.5|1|0)$/.test(g)) return;
      const subj = subjects.find((x: any) => x.id === sc.subject_id);
      const cr = Number(subj?.credits) || 0;
      if (cr <= 0) return;
      gpSum += Number(g) * cr; crSum += cr;
    });
    const gpa = formatGPA(gpSum, crSum, "-");

    return {
      id: s.id,
      student_code: s.student_code,
      student_name: formatFullName(s.prefix, s.first_name, s.last_name),
      student_name_html: formatFullNameHtml(s.prefix, s.first_name, s.last_name),
      gradesBySubject,
      gpa,
    };
  });

  const handlePrint = async () => {
    if (!selectedClassroom || !readState.ready) return;

    // Try admin-defined template first
    const { printByCode } = await import("@/lib/printTemplate");
    const tplData = {
      school: { name: schoolInfo.school_name, address: schoolInfo.school_address },
      class: { label: `${selectedClassroom.grade_level} - ${selectedClassroom.name}`, grade: selectedClassroom.grade_level, name: selectedClassroom.name },
      semester,
      year: toBE(selectedClassroom.academic_year),
      homeroom_teacher: selectedClassroom.homeroom_teacher || "",
      director: { name: schoolInfo.director_name, title: schoolInfo.director_title },
      subjects,
      students: mergedData,
      today: new Date().toISOString(),
    };
    const used = await printByCode("pp6", tplData);
    if (used) return;


    const beYear = toBE(selectedClassroom.academic_year);
    const classLabel = `${selectedClassroom.grade_level} - ${selectedClassroom.name}`;
    const homeroomTeacher = selectedClassroom.homeroom_teacher || "";

    // A4 landscape: fit up to 12 subjects per page; otherwise split
    const MAX_SUBJECTS_PER_PAGE = 12;
    const subjectGroups: any[][] = [];
    for (let i = 0; i < subjects.length; i += MAX_SUBJECTS_PER_PAGE) {
      subjectGroups.push(subjects.slice(i, i + MAX_SUBJECTS_PER_PAGE));
    }
    if (subjectGroups.length === 0) subjectGroups.push([]);

    // Landscape A4: ~28 rows per page with header + signatures
    const ROWS_PER_PAGE = 28;

    const headerHtml = (pageNum: number, totalPg: number, subjectLabel: string) => `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4pt; font-size:11pt;">
        <div style="color:#444;">ปพ.๖</div>
        <div style="text-align:center; flex:1;">
          <div style="font-size:15pt; font-weight:700;">${schoolInfo.school_name || "โรงเรียน"}</div>
          ${schoolInfo.school_address ? `<div style="font-size:10pt;">${schoolInfo.school_address}</div>` : ""}
        </div>
        <div style="color:#444;">หน้า ${toThaiDigits(pageNum)}/${toThaiDigits(totalPg)}</div>
      </div>
      <div style="text-align:center; font-size:14pt; font-weight:700;">แบบรายงานผลการพัฒนาคุณภาพผู้เรียนรายบุคคล (ปพ.๖)</div>
      <div style="text-align:center; font-size:11pt; margin-bottom:6pt;">ตามหลักสูตรแกนกลางการศึกษาขั้นพื้นฐาน พุทธศักราช ๒๕๕๑</div>
      <div style="display:grid; grid-template-columns:1fr 1fr 1fr 1fr; gap:0 10pt; font-size:12pt; border:1px solid #999; padding:4pt 8pt; margin-bottom:6pt; line-height:1.6;">
        <div>ระดับชั้น <strong>${classLabel}</strong></div>
        <div>ภาคเรียนที่ <strong>${toThaiDigits(semester)}</strong> / <strong>${toThaiDigits(beYear)}</strong></div>
        <div>ครูประจำชั้น <strong>${homeroomTeacher || "-"}</strong></div>
        <div>นักเรียน <strong>${toThaiDigits(mergedData.length)}</strong> คน ${subjectLabel ? `· ${subjectLabel}` : ""}</div>
      </div>`;

    let totalPages = 0;
    subjectGroups.forEach(() => {
      totalPages += Math.ceil(mergedData.length / ROWS_PER_PAGE) || 1;
    });
    const lastGroupLastPageRows = mergedData.length % ROWS_PER_PAGE || (mergedData.length > 0 ? ROWS_PER_PAGE : 0);
    const canFitSigOnLastPage = lastGroupLastPageRows <= 18;
    if (!canFitSigOnLastPage) totalPages += 1;

    let currentPage = 0;
    let allPagesHtml = "";

    const signaturesHtml = `
      <div style="font-size:12pt; font-weight:700; margin:8pt 0 4pt; border-bottom:1px solid #999; padding-bottom:2pt;">สรุปรายวิชาที่จัดการเรียนการสอน</div>
      <table class="obec-table" style="font-size:11pt;">
        <thead><tr><th>ลำดับ</th><th>รหัสวิชา</th><th>ชื่อวิชา</th><th class="center">หน่วยกิต</th></tr></thead>
        <tbody>${subjects.map((s: any, i: number) => `<tr><td class="center">${i + 1}</td><td>${s.code}</td><td>${s.name_th}</td><td class="center">${s.credits || "-"}</td></tr>`).join("")}</tbody>
      </table>
      <div style="margin-top:18pt; page-break-inside:avoid;">
        <div class="obec-sig-grid-2" style="grid-template-columns:repeat(4, 1fr);">
          <div class="obec-sig-item"><div class="obec-sig-line"></div><div class="obec-sig-name">${homeroomTeacher || "(ครูประจำชั้น)"}</div><div class="obec-sig-title">ครูประจำชั้น</div></div>
          <div class="obec-sig-item"><div class="obec-sig-line"></div><div class="obec-sig-title">หัวหน้างานวิชาการ</div></div>
          <div class="obec-sig-item"><div class="obec-sig-line"></div><div class="obec-sig-title">หัวหน้างานวัดและประเมินผล</div></div>
          <div class="obec-sig-item"><div class="obec-sig-line"></div><div class="obec-sig-name">${schoolInfo.director_name || "(ผู้อำนวยการ)"}</div><div class="obec-sig-title">${schoolInfo.director_title}</div></div>
        </div>
      </div>`;

    subjectGroups.forEach((subGroup, gi) => {
      const subLabel = subjectGroups.length > 1 ? `กลุ่มวิชา ${gi + 1}/${subjectGroups.length}` : "";
      const studentPages: any[][] = [];
      for (let i = 0; i < mergedData.length; i += ROWS_PER_PAGE) {
        studentPages.push(mergedData.slice(i, i + ROWS_PER_PAGE));
      }
      if (studentPages.length === 0) studentPages.push([]);

      const isLastGroup = gi === subjectGroups.length - 1;

      studentPages.forEach((pageData, pi) => {
        currentPage++;
        const startIdx = pi * ROWS_PER_PAGE;
        const isLastPageOfLastGroup = isLastGroup && pi === studentPages.length - 1;
        const rows = pageData.map((s: any, i: number) => {
          const subCells = subGroup.map((sub: any) => {
            const g = s.gradesBySubject[sub.id];
            const dim = !g || !g.grade || g.grade === "-" ? "color:#999;" : "";
            return `<td class="center" style="${dim}">${g ? g.grade : "-"}</td>`;
          }).join("");
          return `<tr>
            <td class="center">${startIdx + i + 1}</td>
            <td>${s.student_code}</td>
            <td>${s.student_name_html}</td>
            ${subCells}
            ${isLastGroup ? `<td class="center bold">${s.gpa}</td>` : ""}
          </tr>`;
        }).join("");

        const subHeaders = subGroup.map((s: any) =>
          `<th class="center" style="font-size:9pt; white-space:normal; line-height:1.15; padding:3pt 2pt; vertical-align:middle;"><div style="font-weight:700;">${s.code}</div><div style="font-weight:400;">${s.name_th}</div></th>`
        ).join("");

        const appendSig = isLastPageOfLastGroup && canFitSigOnLastPage;

        allPagesHtml += `<div class="obec-a4-page" style="max-width:none;${currentPage > 1 ? " page-break-before:always;" : ""}">
          ${headerHtml(currentPage, totalPages, subLabel)}
          <table class="obec-table" style="font-size:11pt; width:100%;">
            <thead><tr>
              <th style="width:32px;">ลำดับ</th>
              <th style="width:70px;">รหัส</th>
              <th style="width:180px;">ชื่อ-สกุล</th>
              ${subHeaders}
              ${isLastGroup ? '<th class="center" style="width:42px;">GPA</th>' : ""}
            </tr></thead>
            <tbody>${rows}</tbody>
          </table>
          ${appendSig ? signaturesHtml : ""}
        </div>`;
      });
    });

    if (!canFitSigOnLastPage) {
      currentPage++;
      allPagesHtml += `<div class="obec-a4-page" style="max-width:none; page-break-before:always;">
        ${headerHtml(currentPage, totalPages, "")}
        ${signaturesHtml}
      </div>`;
    }

    openPrintWindow(allPagesHtml, { title: `ปพ.6 ${classLabel} ${semester}/${beYear}`, landscape: true });
  };

  return (
    <div className="space-y-4">
      <AcademicReadNotice error={readState.error} loading={readState.loading} onRetry={() => { void qc.refetchQueries({ type: "active" }); }} />
      <div className="flex gap-2 flex-wrap items-end">
        <Select value={academicYear} onValueChange={(v) => { setAcademicYear(v); setGradeLevel(""); setClassroomId(""); }}>
          <SelectTrigger className="w-[180px]"><SelectValue placeholder="ปีการศึกษา" /></SelectTrigger>
          <SelectContent>
            {availableYears.length > 0 ? availableYears.map((y: number) => (
              <SelectItem key={y} value={String(y)}>ปีการศึกษา {toBE(y)}</SelectItem>
            )) : (
              <SelectItem value={String(currentYear)}>ปีการศึกษา {toBE(currentYear)}</SelectItem>
            )}
          </SelectContent>
        </Select>
        <Select value={gradeLevel} onValueChange={(v) => { setGradeLevel(v); setClassroomId(""); }}>
          <SelectTrigger className="w-[160px]"><SelectValue placeholder="เลือกระดับชั้น" /></SelectTrigger>
          <SelectContent>{GRADE_LEVELS.map(g => <SelectItem key={g} value={g}>{g}</SelectItem>)}</SelectContent>
        </Select>
        <Select value={classroomId} onValueChange={setClassroomId} disabled={!gradeLevel || !selectorState.ready}>
          <SelectTrigger className="w-[200px]"><SelectValue placeholder={gradeLevel ? "เลือกห้องเรียน" : "เลือกระดับชั้นก่อน"} /></SelectTrigger>
          <SelectContent>{classrooms.map((c: any) => <SelectItem key={c.id} value={c.id}>{c.grade_level} - {c.name}</SelectItem>)}{classrooms.length === 0 && <SelectItem value="__no_rooms" disabled>ไม่มีห้องเรียนที่เข้าถึงได้ในปีและระดับชั้นนี้</SelectItem>}</SelectContent>
        </Select>
        <Select value={semester} onValueChange={setSemester}>
          <SelectTrigger className="w-[150px]"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="1">ภาคเรียนที่ 1</SelectItem>
            <SelectItem value="2">ภาคเรียนที่ 2</SelectItem>
          </SelectContent>
        </Select>
        {classroomId && readState.ready && <Button variant="outline" onClick={handlePrint}><Printer className="w-4 h-4 mr-2" />พิมพ์</Button>}
        {classroomId && selectedClassroom && readState.ready && <Button variant="outline" onClick={async () => {
          try {
            const { printClassBooklet } = await import("@/lib/ppBooklet");
            await printClassBooklet("pp6", classroomId, { semester: parseInt(semester), academicYearBE: String(toBE((selectedClassroom as any).academic_year)) });
          } catch (e: any) { toast.error(e?.message || "พิมพ์เล่มไม่สำเร็จ"); }
        }}><Printer className="w-4 h-4 mr-2" />พิมพ์รวมเล่ม ปพ.6</Button>}
        {classroomId && readState.ready && <Button variant="outline" onClick={async () => {
          try {
            const { printClassBooklet } = await import("@/lib/ppBooklet");
            await printClassBooklet("pp1", classroomId);
          } catch (e: any) { toast.error(e?.message || "พิมพ์เล่มไม่สำเร็จ"); }
        }}><Printer className="w-4 h-4 mr-2" />พิมพ์รวมเล่ม ปพ.1</Button>}
        {classroomId && readState.ready && <Button variant="outline" onClick={() => {
          if (!selectedClassroom) return;
          const rows = mergedData.map((s: any) => {
            const gpaNum = parseFloat(s.gpa) || 0;
            return { schoolCode: (schoolInfo as any).school_code || "", year: String(toBE((selectedClassroom as any).academic_year)), term: semester, subjectCode: "GPA", subjectName: `ปพ.6 ${(selectedClassroom as any).grade_level}-${(selectedClassroom as any).name}`, credit: 0, studentCode: s.student_code, studentName: s.student_name, fullScore: 4, score: gpaNum, classroom: `${(selectedClassroom as any).grade_level}-${(selectedClassroom as any).name}` };
          });
          printPor5(rows, { schoolName: schoolInfo.school_name || "โรงเรียน", term: semester, year: String(toBE((selectedClassroom as any).academic_year)), subjectCode: "ปพ.6", subjectName: `${(selectedClassroom as any).grade_level}-${(selectedClassroom as any).name}` });
        }}><Printer className="w-4 h-4 mr-2" />พิมพ์ SchoolMIS</Button>}
        {classroomId && readState.ready && <Button variant="outline" onClick={() => {
          if (!selectedClassroom) return;
          const rows = mergedData.map((s: any) => {
            const gpaNum = parseFloat(s.gpa) || 0;
            return { schoolCode: (schoolInfo as any).school_code || "", year: String(toBE((selectedClassroom as any).academic_year)), term: semester, subjectCode: "GPA", subjectName: `ปพ.6 ${(selectedClassroom as any).grade_level}-${(selectedClassroom as any).name}`, credit: 0, studentCode: s.student_code, studentName: s.student_name, fullScore: 4, score: gpaNum, classroom: `${(selectedClassroom as any).grade_level}-${(selectedClassroom as any).name}` };
          });
          exportSchoolMisExcel(rows, `SchoolMIS_PP6_${(selectedClassroom as any).grade_level}-${(selectedClassroom as any).name}_${semester}.xlsx`);
          toast.success("ส่งออก SchoolMIS แล้ว");
        }}><Download className="w-4 h-4 mr-2" />Export SchoolMIS</Button>}
        {classroomId && selectedClassroom && readState.ready && (
          <Button variant="outline" onClick={async () => {
            const { printByCode } = await import("@/lib/printTemplate");
            await printByCode("pp6_cover", {
              school: { name: schoolInfo.school_name, address: schoolInfo.school_address, logo: schoolInfo.school_logo },
              class: { label: `${selectedClassroom.grade_level} - ${selectedClassroom.name}` },
              semester, year: toBE(selectedClassroom.academic_year),
              homeroom_teacher: selectedClassroom.homeroom_teacher || "",
            });
          }}><Printer className="w-4 h-4 mr-2" />พิมพ์ปก</Button>
        )}
      </div>

      {classroomId && selectedClassroom && readState.ready && (
        <Card className="border shadow-sm">
          <CardContent className="p-8">
            <div className="text-center border-b border-b-foreground/20 pb-4 mb-4">
              <h1 className="text-xl font-bold">{schoolInfo.school_name || "โรงเรียน"}</h1>
              <h2 className="text-base font-bold mt-1">แบบรายงานผลการพัฒนาคุณภาพผู้เรียนรายบุคคล (ปพ.6)</h2>
              <p className="text-sm text-muted-foreground">หลักสูตรแกนกลางการศึกษาขั้นพื้นฐาน พุทธศักราช ๒๕๕๑</p>
            </div>
            <div className="mt-6 grid grid-cols-2 gap-x-8 gap-y-1 text-sm border rounded-lg p-4 bg-muted/20">
              <div className="flex gap-2"><span className="text-muted-foreground min-w-[100px]">ภาคเรียนที่</span><span className="font-semibold">{semester}</span></div>
              <div className="flex gap-2"><span className="text-muted-foreground min-w-[100px]">ปีการศึกษา</span><span className="font-semibold">{toBE(selectedClassroom.academic_year)}</span></div>
              <div className="flex gap-2"><span className="text-muted-foreground min-w-[100px]">ระดับชั้น</span><span className="font-semibold">{selectedClassroom.grade_level} - {selectedClassroom.name}</span></div>
              <div className="flex gap-2"><span className="text-muted-foreground min-w-[100px]">จำนวนนักเรียน</span><span className="font-semibold">{mergedData.length} คน</span></div>
            </div>
            <div className="mt-6 overflow-x-auto scrollbar-thin">
              <Table className="border-2 border-border [&_td]:py-0.5 [&_td]:px-1 [&_td]:border [&_td]:border-border [&_th]:py-1 [&_th]:px-1 [&_th]:border [&_th]:border-border text-xs [&_tbody_tr:hover]:bg-primary/10 [&_tbody_tr:nth-child(even)]:bg-muted/10">
                <TableHeader>
                  <TableRow className="bg-muted/50">
                    <TableHead className="w-10 text-center border-r">ลำดับ</TableHead>
                    <TableHead className="w-20 border-r">รหัส</TableHead>
                    <TableHead className="border-r">ชื่อ-สกุล</TableHead>
                    {subjects.map((s: any) => (
                      <TableHead key={s.id} className="text-center border-r text-xs min-w-[60px]">{s.name_th}</TableHead>
                    ))}
                    <TableHead className="text-center">GPA</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {mergedData.map((s: any, i: number) => (
                    <TableRow key={s.id}>
                      <TableCell className="text-center border-r">{i + 1}</TableCell>
                      <TableCell className="font-mono text-xs border-r">{s.student_code}</TableCell>
                      <TableCell className="text-sm border-r whitespace-pre-wrap">{s.student_name}</TableCell>
                      {subjects.map((sub: any) => {
                        const g = s.gradesBySubject[sub.id];
                        return (
                          <TableCell key={sub.id} className="text-center border-r">
                            {g ? <Badge variant="outline" className={gradeColor(g.grade)}>{g.grade}</Badge> : "-"}
                          </TableCell>
                        );
                      })}
                      <TableCell className="text-center font-bold">{s.gpa}</TableCell>
                    </TableRow>
                  ))}
                  {mergedData.length === 0 && (
                    <TableRow><TableCell colSpan={3 + subjects.length + 1} className="text-center py-8 text-muted-foreground">ไม่มีข้อมูล - กรุณาเลือกห้องเรียน</TableCell></TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
            {mergedData.length > 0 && (
              <div className="mt-12 pt-8">
                <div className="grid grid-cols-2 gap-y-10 gap-x-4">
                  <div className="text-center"><div className="w-44 border-b border-foreground/60 mb-1 mx-auto" /><p className="text-xs text-muted-foreground">ครูประจำชั้น</p></div>
                  <div className="text-center"><div className="w-44 border-b border-foreground/60 mb-1 mx-auto" /><p className="text-xs text-muted-foreground">หัวหน้างานวิชาการ</p></div>
                  <div className="text-center"><div className="w-44 border-b border-foreground/60 mb-1 mx-auto" /><p className="text-xs text-muted-foreground">หัวหน้างานวัดและประเมินผล</p></div>
                  <div className="text-center"><div className="w-44 border-b border-foreground/60 mb-1 mx-auto" /><p className="text-xs text-muted-foreground">{schoolInfo.director_name || "ผู้อำนวยการ"}</p></div>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
};

// ── File Management Tab ──
const FileTab = () => {
  const { isAdmin, isDirector } = useUserRole();
  const qc = useQueryClient();
  const [selectedYear, setSelectedYear] = useState<string>("all");
  const [selectedGrade, setSelectedGrade] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");

  const { data: pp6Files = [], isLoading } = useQuery({
    queryKey: ["pp6_files"],
    queryFn: async () => {
      const { data, error } = await supabase.from("pp6_files").select("*").order("academic_year", { ascending: false });
      if (error) throw error;
      return data || [];
    },
  });

  const years = [...new Set(pp6Files.map((f: any) => f.academic_year))].sort((a: number, b: number) => b - a);

  let filtered = pp6Files as any[];
  if (selectedYear !== "all") filtered = filtered.filter((f: any) => String(f.academic_year) === selectedYear);
  if (selectedGrade !== "all") filtered = filtered.filter((f: any) => f.grade_level === selectedGrade);
  if (searchQuery.trim()) {
    const q = searchQuery.trim().toLowerCase();
    filtered = filtered.filter((f: any) =>
      (f.classroom_name || "").toLowerCase().includes(q) ||
      (f.teacher_name || "").toLowerCase().includes(q) ||
      (f.file_name || "").toLowerCase().includes(q) ||
      (f.grade_level || "").toLowerCase().includes(q)
    );
  }

  const grouped = GRADE_LEVELS.reduce((acc, grade) => {
    const files = filtered.filter((f: any) => f.grade_level === grade);
    if (files.length > 0) acc[grade] = files;
    return acc;
  }, {} as Record<string, any[]>);

  const handleDownload = async (fileUrlOrPath: string, fileName: string, filePath?: string, inline = false) => {
    let href = fileUrlOrPath;
    const path = filePath || (fileUrlOrPath?.match(/\/pp6-files\/(.+?)(\?|$)/)?.[1] ?? "");
    if (path) {
      const { data } = await supabase.storage.from("pp6-files").createSignedUrl(path, 300);
      if (data?.signedUrl) href = data.signedUrl;
    }
    if (inline) { window.open(href, "_blank", "noopener,noreferrer"); return; }
    const a = document.createElement("a");
    a.href = href; a.download = fileName; a.target = "_blank"; a.rel = "noreferrer"; a.click();
  };

  const handleDelete = async (id: string, filePath: string) => {
    if (!(await swal.confirm({ title: "ต้องการลบไฟล์นี้หรือไม่?", danger: true }))) return;
    const { error } = await supabase.from("pp6_files").delete().eq("id", id);
    if (error) { toast.error(saveErrorMessage(error)); return; }
    if (filePath) {
      const { error: rmErr } = await supabase.storage.from("pp6-files").remove([filePath]);
      if (rmErr) {
        console.warn("[pp6] storage remove failed after DB delete", rmErr);
        toast.warning("ลบรายการสำเร็จ แต่ลบไฟล์ต้นฉบับในที่เก็บไฟล์ไม่สำเร็จ");
      }
    }
    toast.success("ลบไฟล์สำเร็จ");
    qc.invalidateQueries({ queryKey: ["pp6_files"] });
  };

  const handleApplyToSystem = async (file: any) => {
    if (!(await swal.confirm({
      title: "บันทึกผลการเรียนเข้าระบบ?",
      text: "ระบบจะนำคะแนน/เกรดในไฟล์นี้ไปบันทึกลงผลการเรียนของนักเรียน (ใช้ต่อใน ปพ.1 / ปพ.7 / ระเบียนสะสม)",
    }))) return;
    const t = toast.loading("กำลังบันทึกเข้าระบบ...");
    try {
      const { applyPpFileToSystem } = await import("@/lib/pp5ApplyToSystem");
      const res = await applyPpFileToSystem(file, "pp6");
      toast.dismiss(t);
      toast.success(`บันทึกผลการเรียน ${res.distributed} รายการสำเร็จ`);
      if (res.unmatched.length) toast.warning(`ไม่พบนักเรียน ${res.unmatched.length} คน: ${res.unmatched.slice(0, 5).join(", ")}`);
      if (res.unmatchedSubjects.length) toast.warning(`จับคู่วิชาไม่ได้: ${res.unmatchedSubjects.slice(0, 5).join(", ")}`);
      qc.invalidateQueries({ queryKey: ["pp6_files"] });
    } catch (e: any) {
      toast.dismiss(t);
      toast.error(e?.message || "บันทึกเข้าระบบไม่สำเร็จ");
    }
  };




  const gradeGroups = [
    { label: "อนุบาล", grades: ["อ.1", "อ.2", "อ.3"] },
    { label: "ประถมศึกษา", grades: ["ป.1", "ป.2", "ป.3", "ป.4", "ป.5", "ป.6"] },
    { label: "ม.ต้น", grades: ["ม.1", "ม.2", "ม.3"] },
    { label: "ม.ปลาย", grades: ["ม.4", "ม.5", "ม.6"] },
  ];
  const activeGroups = gradeGroups.filter(g => g.grades.some(gr => grouped[gr]));

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 flex-wrap">
        <div className="flex items-center gap-2">
          <Calendar className="w-4 h-4 text-muted-foreground" />
          <Select value={selectedYear} onValueChange={setSelectedYear}>
            <SelectTrigger className="w-[160px]"><SelectValue placeholder="ปีการศึกษา" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">ทุกปีการศึกษา</SelectItem>
              {years.map((y: any) => <SelectItem key={y} value={String(y)}>{toBE(y)}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <Select value={selectedGrade} onValueChange={setSelectedGrade}>
          <SelectTrigger className="w-[140px]"><SelectValue placeholder="ระดับชั้น" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">ทุกระดับชั้น</SelectItem>
            {GRADE_LEVELS.map(g => <SelectItem key={g} value={g}>{g}</SelectItem>)}
          </SelectContent>
        </Select>
        <div className="relative flex-1 min-w-[200px] max-w-[300px]">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <Input
            placeholder="ค้นหาห้อง, ครู..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-9"
          />
        </div>
        <PP6AutoImportDialog onImportSuccess={() => qc.invalidateQueries({ queryKey: ["pp6_files"] })} />


      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Card><CardContent className="p-4 text-center"><p className="text-2xl font-bold text-primary">{filtered.length}</p><p className="text-xs text-muted-foreground">ไฟล์ทั้งหมด</p></CardContent></Card>
        <Card><CardContent className="p-4 text-center"><p className="text-2xl font-bold text-primary">{Object.keys(grouped).length}</p><p className="text-xs text-muted-foreground">ระดับชั้น</p></CardContent></Card>
        <Card><CardContent className="p-4 text-center"><p className="text-2xl font-bold text-primary">{new Set(filtered.map((f: any) => f.teacher_name)).size}</p><p className="text-xs text-muted-foreground">ครูประจำชั้น</p></CardContent></Card>
        <Card><CardContent className="p-4 text-center"><p className="text-2xl font-bold text-primary">{years.length}</p><p className="text-xs text-muted-foreground">ปีการศึกษา</p></CardContent></Card>
      </div>

      {isLoading ? (
        <Card><CardContent className="p-8 text-center text-muted-foreground">กำลังโหลด...</CardContent></Card>
      ) : filtered.length === 0 ? (
        <Card>
          <CardContent className="p-12 text-center space-y-3">
            <FileSpreadsheet className="w-12 h-12 mx-auto text-muted-foreground/50" />
            <p className="text-muted-foreground">ยังไม่มีไฟล์ ปพ.6 ในระบบ</p>
            <p className="text-sm text-muted-foreground">กดปุ่ม "นำเข้า ปพ.6" เพื่ออัพโหลดไฟล์</p>
          </CardContent>
        </Card>
      ) : (
        <Tabs defaultValue={activeGroups[0]?.label || ""}>
          <TabsList className="flex-wrap h-auto gap-1">
            {activeGroups.map(g => <TabsTrigger key={g.label} value={g.label} className="text-xs">{g.label}</TabsTrigger>)}
          </TabsList>
          {activeGroups.map(group => (
            <TabsContent key={group.label} value={group.label} className="space-y-4">
              {group.grades.filter(gr => grouped[gr]).map(grade => (
                <Card key={grade}>
                  <CardHeader className="pb-3">
                    <CardTitle className="text-base flex items-center gap-2">
                      <Badge variant="secondary" className="text-sm">{grade}</Badge>
                      <span>{grouped[grade].length} ไฟล์</span>
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <div className="rounded-lg border-2 border-border overflow-x-auto scrollbar-thin">
                      <Table className="[&_td]:py-1 [&_td]:px-2 [&_td]:border [&_td]:border-border [&_th]:py-1 [&_th]:px-2 [&_th]:border [&_th]:border-border text-xs [&_tbody_tr:hover]:bg-primary/10 [&_tbody_tr:nth-child(even)]:bg-muted/10">
                        <TableHeader><TableRow>
                          <TableHead>ห้องเรียน</TableHead>
                          <TableHead className="w-16 text-center">เทอม</TableHead>
                          <TableHead className="w-20 text-center">ปีการศึกษา</TableHead>
                          <TableHead>ครูประจำชั้น</TableHead>
                          <TableHead>ไฟล์</TableHead>
                          <TableHead className="w-32 text-center">การกระทำ</TableHead>
                        </TableRow></TableHeader>
                        <TableBody>
                          {grouped[grade].map((f: any) => (
                            <TableRow key={f.id}>
                              <TableCell className="font-medium">{f.classroom_name || f.grade_level}</TableCell>
                              <TableCell className="text-center">{f.semester}</TableCell>
                              <TableCell className="text-center">{toBE(f.academic_year)}</TableCell>
                              <TableCell className="text-sm">{f.teacher_name || "-"}</TableCell>
                              <TableCell className="text-xs text-muted-foreground truncate max-w-[200px]">{f.file_name}</TableCell>
                              <TableCell className="text-center">
                                <div className="flex items-center justify-center gap-1">
                                  <Button size="icon" variant="ghost" onClick={() => handleDownload(f.file_url, f.file_name, f.file_path, true)} title="ดูไฟล์">
                                    <FolderOpen className="w-4 h-4 text-blue-600" />
                                  </Button>
                                  <Button size="icon" variant="ghost" onClick={() => handleDownload(f.file_url, f.file_name, f.file_path)} title="ดาวน์โหลด">
                                    <Download className="w-4 h-4 text-primary" />
                                  </Button>
                                  {f.parsed_data && (
                                    <Button
                                      size="icon"
                                      variant="ghost"
                                      title={f.applied_at ? "บันทึกเข้าระบบแล้ว — กดเพื่อบันทึกซ้ำ" : "บันทึกผลการเรียนเข้าระบบ (ปพ.1/ปพ.6/ปพ.7)"}
                                      onClick={() => handleApplyToSystem(f)}
                                    >
                                      <Database className={`w-4 h-4 ${f.applied_at ? "text-green-600" : "text-primary"}`} />
                                    </Button>
                                  )}
                                  {f.parsed_data && (
                                    <Button
                                      size="icon"
                                      variant="ghost"
                                      title={f.announced_at ? "ประกาศแล้ว — กดเพื่อประกาศซ้ำ" : "ประกาศให้นักเรียน"}
                                      onClick={async () => {
                                        if (!(await swal.confirm({ title: "ประกาศผลการเรียนให้นักเรียน?", text: "ระบบจะแจ้งเตือนนักเรียนทุกคนในรายงานนี้" }))) return;
                                        { const { confirmAttendanceBeforeAnnounce } = await import("@/lib/gradeLock"); if (!(await confirmAttendanceBeforeAnnounce(f))) return; }
                                        const t = toast.loading("กำลังประกาศ...");
                                        let justApplied = false;
                                        if (!f.applied_at) {
                                          try {
                                            const { applyPpFileToSystem } = await import("@/lib/pp5ApplyToSystem");
                                            await applyPpFileToSystem(f, "pp6");
                                            justApplied = true;
                                          } catch (e: any) { toast.dismiss(t); toast.error(e?.message || "บันทึกเข้าระบบไม่สำเร็จ"); return; }
                                        }
                                        const { data, error } = await supabase.functions.invoke("announce-pp6-scores", { body: { file_id: f.id, applied: justApplied } });
                                        toast.dismiss(t);
                                        if (error || (data as any)?.error) {
                                          let msg = (data as any)?.error || error?.message;
                                          try { msg = (await (error as any)?.context?.json())?.error || msg; } catch { /* ignore */ }
                                          toast.error(msg || "ประกาศไม่สำเร็จ"); qc.invalidateQueries({ queryKey: ["pp6_files"] }); return;
                                        }
                                        const d = data as any;
                                        toast.success(`ประกาศให้นักเรียน ${d?.notified_students ?? d?.notified ?? 0} คน (ผู้ปกครอง ${d?.notified_parents ?? 0}) จากทั้งหมด ${d?.total || 0} คน`);
                                        qc.invalidateQueries({ queryKey: ["pp6_files"] });
                                      }}
                                    >
                                      {f.announced_at ? <CheckCircle2 className="w-4 h-4 text-green-600" /> : <Megaphone className="w-4 h-4 text-amber-600" />}
                                    </Button>
                                  )}

                                  {isAdmin && (
                                    <Button size="icon" variant="ghost" onClick={() => handleDelete(f.id, f.file_path)} title="ลบ (แอดมินเท่านั้น)">
                                      <Trash2 className="w-4 h-4 text-destructive" />
                                    </Button>
                                  )}
                                </div>
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </TabsContent>
          ))}
        </Tabs>
      )}
    </div>
  );
};

// ── Main Page ──
const Pp6Page = () => {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-foreground">รายงานผลการพัฒนาคุณภาพผู้เรียน (ปพ.6)</h1>
        <p className="text-sm text-muted-foreground">แบบรายงานผลการพัฒนาคุณภาพผู้เรียนรายบุคคล ตามหลักสูตรแกนกลางการศึกษาขั้นพื้นฐาน</p>
      </div>

      <Tabs defaultValue="overview">
        <TabsList>
          <TabsTrigger value="overview" className="gap-2">
            <ClipboardList className="w-4 h-4" />
            ดูผลการเรียน
          </TabsTrigger>
          <TabsTrigger value="individual" className="gap-2">
            <User className="w-4 h-4" />
            รายงานผลรายบุคคล
          </TabsTrigger>
          <TabsTrigger value="files" className="gap-2">
            <FolderOpen className="w-4 h-4" />
            จัดการไฟล์ ปพ.6
          </TabsTrigger>
        </TabsList>
        <TabsContent value="overview"><ScoreOverviewTab /></TabsContent>
        <TabsContent value="individual"><ReportCardPage embedded /></TabsContent>
        <TabsContent value="files"><FileTab /></TabsContent>
      </Tabs>
    </div>
  );
};

export default Pp6Page;
