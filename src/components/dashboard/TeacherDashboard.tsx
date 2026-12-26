import { fetchAllRows } from "@/lib/fetchAllRows";
import { dashboardTermDates } from "@/lib/dashboardTerm";
import { familyHomeworkStatus } from "@/lib/homeworkFamilyStatus";
import DashboardIntroGrid from "./DashboardIntroGrid";
import { resolveDigestStatuses } from "../../../supabase/functions/_shared/attendanceDigest";
import { loadDashboardAttendance, attendanceRate } from "@/lib/dashboardAttendance";
import { useState, lazy, Suspense } from "react";
import DailyTaskBar from "./DailyTaskBar";
import { useAcademicYear } from "@/hooks/useAcademicYear";
import { toCE } from "@/lib/utils";
import { todayBangkok } from "@/lib/dateBE";
import { bangkokWeekday, requireSuccessfulReads, unrecordedAttendance } from "@/lib/dataReliability";
const DynamicHeroBackground = lazy(() => import("./DynamicHeroBackground"));
const MascotHeroWidget = lazy(() => import("./widgets/MascotHeroWidget"));
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { cn } from "@/lib/utils";
import { Check, ChevronDown, Search } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { supabase } from "@/integrations/supabase/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { useHomeroomClassrooms } from "@/hooks/useHomeroomClassrooms";
import { useUserRole } from "@/hooks/useUserRole";
import { toBE } from "@/lib/utils";
import { toast } from "sonner";
import {
  Users, BookOpen, UserCheck, Clock, Heart, CheckCircle2, XCircle,
  ClipboardList, ArrowRight, Sparkles, Calendar, Bell,
  GraduationCap, FileText, Home, AlertTriangle, Activity,
  ListTodo, Plus, Thermometer, Wind, Award, TrendingUp, TrendingDown, Layers,
  BookMarked, UserX, Timer,
} from "lucide-react";
import { PieChart, Pie, Cell, Tooltip, ResponsiveContainer, AreaChart, Area } from "recharts";
import { motion } from "framer-motion";
import { TeacherTasksPanel } from "./TeacherTasksPanel";
import AnnotateImageDialog from "@/components/homework/AnnotateImageDialog";
import HomeworkReplies from "@/components/homework/HomeworkReplies";
import { TeacherDailyBriefing } from "./TeacherDailyBriefing";
import { useWeatherData } from "@/hooks/useWeatherData";
import { BEDatePicker } from "@/components/ui/be-date-picker";
import GpsTrackingCard from "@/components/GpsTrackingCard";
import { saveErrorMessage } from "@/lib/saveError";
import AttachmentUploader from "@/components/homework/AttachmentUploader";
import { type Attachment } from "@/lib/homeworkStorage";
import { notify } from "@/lib/notify";
import { Loader2 } from "lucide-react";
import { IdCardPhoto } from "@/components/IdCardPhoto";
import { resolveStorageUrl } from "@/lib/storageUrl";

interface SubjectItem {
  id: string;
  name_th?: string | null;
  code?: string | null;
  grade_level?: string | null;
  classrooms?: { id: string; name: string; grade_level?: string | null }[];
}

const SubjectTabsNav = ({
  hasHomeroom,
  classroomName,
  subjects,
  activeTab,
  onChange,
}: {
  hasHomeroom: boolean;
  classroomName: string;
  subjects: SubjectItem[];
  activeTab: string;
  onChange: (v: string) => void;
}) => {
  const [open, setOpen] = useState(false);
  const activeSubject = subjects.find((s) => `subject-${s.id}` === activeTab);
  const subjectActive = !!activeSubject;

  // group by grade level
  const grouped = subjects.reduce<Record<string, SubjectItem[]>>((acc, s) => {
    const g = s.grade_level || "อื่น ๆ";
    (acc[g] = acc[g] || []).push(s);
    return acc;
  }, {});
  const gradeOrder = Object.keys(grouped).sort();

  const subjectSummary = activeSubject
    ? `${activeSubject.name_th || activeSubject.code}${
        activeSubject.classrooms?.length
          ? ` · ${activeSubject.classrooms.map((c) => c.name).join(", ")}`
          : ""
      }`
    : `เลือกวิชาที่สอน (${subjects.length})`;

  const inactiveBtn = "bg-muted text-foreground border border-border/60 hover:bg-primary/10 hover:border-primary/40 hover:text-primary";
  const activeBtn = "gradient-primary text-primary-foreground border border-primary shadow-elevated";

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-border bg-card p-2 shadow-sm">
      {hasHomeroom && (
        <button
          type="button"
          onClick={() => onChange("homeroom")}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold transition-all",
            activeTab === "homeroom" ? activeBtn : inactiveBtn
          )}
        >
          <Home className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">ประจำชั้น</span>
          <span>{classroomName}</span>
        </button>
      )}

      {subjects.length > 0 && (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className={cn(
                "inline-flex items-center gap-2 rounded-xl px-3 py-2 text-xs font-semibold transition-all min-w-[220px] justify-between flex-1 max-w-md",
                subjectActive ? activeBtn : inactiveBtn
              )}
            >
              <span className="inline-flex items-center gap-1.5 truncate">
                <BookOpen className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{subjectSummary}</span>
              </span>
              <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-70" />
            </button>
          </PopoverTrigger>
          <PopoverContent
            className="w-[360px] max-w-[92vw] p-0 shadow-2xl border-border"
            align="start"
            sideOffset={6}
          >
            <Command>
              <CommandInput placeholder="ค้นหาวิชา / รหัสวิชา / ห้อง..." />
              <CommandList className="max-h-[380px]">
                <CommandEmpty>ไม่พบวิชา</CommandEmpty>
                {gradeOrder.map((grade) => (
                  <CommandGroup key={grade} heading={grade}>
                    {grouped[grade].map((s) => {
                      const isActive = `subject-${s.id}` === activeTab;
                      return (
                        <CommandItem
                          key={s.id}
                          value={`${s.name_th || ""} ${s.code || ""} ${(s.classrooms || []).map((c) => c.name).join(" ")}`}
                          onSelect={() => {
                            onChange(`subject-${s.id}`);
                            setOpen(false);
                          }}
                          className={cn(
                            "flex items-start gap-2 py-2",
                            isActive && "bg-primary/10 text-foreground"
                          )}
                        >
                          <Check className={cn("w-4 h-4 mt-0.5 shrink-0", isActive ? "opacity-100 text-primary" : "opacity-0")} />
                          <div className="flex-1 min-w-0">
                            <div className="text-sm font-medium truncate text-foreground">
                              {s.name_th || s.code}
                            </div>
                            <div className="text-[11px] text-muted-foreground flex flex-wrap gap-1 mt-0.5">
                              {s.code && <span>{s.code}</span>}
                              {(s.classrooms || []).map((c) => (
                                <span key={c.id} className="px-1.5 py-0.5 rounded bg-muted text-foreground text-[10px]">
                                  {c.name}
                                </span>
                              ))}
                            </div>
                          </div>
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                ))}
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>
      )}

      <button
        type="button"
        onClick={() => onChange("tasks")}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold transition-all ml-auto",
          activeTab === "tasks" ? activeBtn : inactiveBtn
        )}
      >
        <ListTodo className="w-3.5 h-3.5" />
        <span>ภาระงาน</span>
      </button>
    </div>
  );
};

const TeacherDashboard = () => {
  const navigate = useNavigate();
  const { userId } = useUserRole();
  const { homeroomClassroomIds, homeroomClassrooms, hasHomeroom } = useHomeroomClassrooms();
  // ตารางสอนตองจัดใหอยู่ในภาคเรียนปัจจุบันเทานั้ น เพือไมใหขอมูลเทอมเกาโผลมาแสดงซ้ำ
  const { currentAcademicYear, currentSemester, today: schoolDate, isReady: termReady, error: termError, periods } = useAcademicYear();
  const currentBE = currentAcademicYear;
  const weather = useWeatherData();

  const { data: myPersonnel } = useQuery({
    queryKey: ["my_personnel_dashboard", userId],
    enabled: !!userId,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("personnel")
        .select("id, prefix, first_name, last_name, department, position")
        .eq("user_id", userId!)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  // Homeroom data
  const { data: homeroomData, isLoading: homeroomLoading, error: homeroomError } = useQuery({
    queryKey: ["homeroom_dashboard", userId, homeroomClassroomIds, schoolDate, currentAcademicYear, currentSemester],
    enabled: hasHomeroom && !!homeroomClassroomIds?.length && termReady,
    queryFn: async () => {
      const dates = dashboardTermDates(periods, currentAcademicYear, currentSemester);
      const classIds = homeroomClassroomIds;
      if (!classIds?.length) throw new Error("Homeroom unavailable");
      const { data: studentList, error: studentError } = await supabase.from("students")
        .select("id, prefix, first_name, last_name, gender, status, student_code, photo_url")
        .in("classroom_id", classIds).eq("status", "active");
      if (studentError) throw studentError;
      const studentIds = (studentList || []).map(s => s.id);

      const today = todayBangkok();
      const [attendance, behavior, leaves, homeVisits, sdq, faceLogs, lateSetting] = await Promise.all([
        supabase.from("attendance").select("id, status, student_id").in("student_id", studentIds).eq("attendance_date", today).is("subject_id",null).eq("period",0),
        fetchAllRows((f,t)=>supabase.from("behavior_records").select("id, behavior_type, description, record_date")
          .in("student_id", studentIds).gte("record_date", dates.start).lte("record_date", dates.end).order("id").range(f,t)).then(data=>({data,error:null})),
        supabase.from("student_leaves").select("id, status").in("student_id", studentIds),
        fetchAllRows((f,t)=>supabase.from("home_visits").select("id").in("classroom_id", classIds).eq("academic_year", toCE(currentAcademicYear)).eq("semester", currentSemester).order("id").range(f,t)).then(data=>({data,error:null})),
        fetchAllRows((f,t)=>supabase.from("sdq_records").select("id").in("student_id", studentIds).eq("academic_year", toCE(currentAcademicYear)).gte("created_at", `${dates.start}T00:00:00+07:00`).lte("created_at", `${dates.end}T23:59:59.999+07:00`).order("id").range(f,t)).then(data=>({data,error:null})),
        supabase.from("face_scan_logs").select("student_id, scan_time, scan_type").in("student_id", studentIds).eq("scan_date", today).in("scan_type", ["entry","assembly"]),
        supabase.from("school_settings").select("setting_value").eq("setting_key", "clock_late_threshold").maybeSingle(),
      ]);

      const lateThreshold = (lateSetting.data?.setting_value as string) || "08:30";
      requireSuccessfulReads([attendance, behavior, leaves, homeVisits, sdq, faceLogs, lateSetting]);
      const statusByStudent = resolveDigestStatuses(attendance.data || [], faceLogs.data || [], lateThreshold);

      const totalStu = studentList?.length || 0;
      const present = Array.from(statusByStudent.values()).filter(s => s === "present").length;
      const late = Array.from(statusByStudent.values()).filter(s => s === "late").length;
      const explicitAbsent = Array.from(statusByStudent.values()).filter(s => s === "absent").length;
      const absent = explicitAbsent;
      const totalAtt = Math.max(totalStu, present + late + explicitAbsent);
      const rate = totalAtt > 0 ? (((present + late) / totalAtt) * 100) : 0;
      const maleCount = studentList?.filter(s => s.gender === "ช" || s.gender === "ชาย" || s.gender === "male").length || 0;

      return {
        students: studentList || [],
        studentCount: studentList?.length || 0,
        maleCount,
        femaleCount: (studentList?.length || 0) - maleCount,
        attendanceRate: rate.toFixed(1),
        attChart: [
          { name: "มาเรียน", value: present, fill: "hsl(var(--success))" },
          { name: "ขาดเรียน", value: absent, fill: "hsl(var(--destructive))" },
          { name: "มาสาย", value: late, fill: "hsl(var(--warning))" },
          { name: "ยังไม่บันทึก", value: unrecordedAttendance(totalStu, present, late, absent), fill: "hsl(var(--muted-foreground))" },
        ].filter(d => d.value > 0),
        pendingLeaves: leaves.data?.filter(l => l.status === "pending").length || 0,
        positiveB: behavior.data?.filter(b => b.behavior_type === "positive").length || 0,
        negativeB: behavior.data?.filter(b => b.behavior_type === "negative").length || 0,
        homeVisitCount: homeVisits.data?.length || 0,
        sdqCount: sdq.data?.length || 0,
      };
    },
    refetchInterval: 30_000,
    staleTime: 30_000,
    gcTime: 30 * 60_000,
    refetchOnWindowFocus: true,
    refetchOnMount: true,
  });

  // Subject assignments
  const { data: subjectData, isLoading: subjectLoading, error: subjectError } = useQuery({
    queryKey: ["subject_dashboard", myPersonnel?.id, currentAcademicYear, currentSemester, schoolDate],
    enabled: !!myPersonnel && termReady,
    queryFn: async () => {
      if (!myPersonnel || !termReady) throw new Error("ยังยืนยันภาคเรียนไม่ได้");
      const fullName = `${myPersonnel.prefix || ""}${myPersonnel.first_name} ${myPersonnel.last_name}`;
      const { data: assignments, error: assignmentError } = await supabase
        .from("teacher_assignments")
        .select("subject_id, classroom_id, subjects(*), classrooms(*)")
        .eq("personnel_id", myPersonnel.id)
        .eq("academic_year", toCE(currentAcademicYear)).eq("semester", currentSemester);
      if (assignmentError) throw assignmentError;

      const uniqueSubjects = new Map<string, any>();
      (assignments || []).forEach(a => {
        if (a.subjects && !uniqueSubjects.has(a.subject_id)) {
          uniqueSubjects.set(a.subject_id, {
            ...a.subjects,
            classrooms: (assignments || []).filter(x => x.subject_id === a.subject_id).map(x => x.classrooms).filter(Boolean),
          });
        }
      });

      const [schedules, news, events] = await Promise.all([
        // ★ ใช้ teacher_id เป็นหลัก, fallback ด้วย teacher_name สำหรับแถวเก่า
        supabase.from("schedules").select("id, day_of_week, period, start_time, end_time, classroom_id, subject_id, teacher_id, teacher_name")
          .eq("academic_year", toCE(currentAcademicYear)).eq("semester", currentSemester)
          .or(`teacher_id.eq.${myPersonnel.id},and(teacher_id.is.null,teacher_name.eq.${fullName})`),
        supabase.from("news_posts").select("id, title, category, published_at")
          .eq("is_published", true).order("created_at", { ascending: false }).limit(5),
        supabase.from("academic_events").select("id, title, event_date, event_type")
          .gte("event_date", todayBangkok()).order("event_date").limit(5),
      ]);
      requireSuccessfulReads([schedules, news, events]);

      // Get enrollment counts per subject
      const subjectIds = [...uniqueSubjects.keys()];
      const enrollmentMap: Record<string, number> = {};
      if (subjectIds.length) {
        const { data: enrollments, error } = await supabase.from("enrollments")
          .select("subject_id").in("subject_id", subjectIds).eq("status", "active")
          .eq("academic_year", toCE(currentAcademicYear)).eq("semester", currentSemester);
        if (error) throw error;
        (enrollments || []).forEach(e => {
          enrollmentMap[e.subject_id] = (enrollmentMap[e.subject_id] || 0) + 1;
        });
      }

      return {
        subjects: [...uniqueSubjects.values()],
        enrollmentMap,
        todaySchedules: (schedules.data || []).filter(s => s.day_of_week === bangkokWeekday(schoolDate)),
        allSchedules: schedules.data || [],
        news: news.data || [],
        events: events.data || [],
      };
    },
  });

  const isLoading = homeroomLoading || subjectLoading;

  // ── Enhanced KPIs: pending grading, remediation (0 ร มส), attendance trend 7d  ──
  const { data: pendingGradingCount, error: gradingError, isLoading: gradingLoading } = useQuery({
    queryKey: ["teacher_pending_grading", userId, currentAcademicYear, currentSemester],
    enabled: !!userId && termReady,
    queryFn: async () => {
      const dates = dashboardTermDates(periods, currentAcademicYear, currentSemester);
      const tasks = await fetchAllRows((from,to)=>supabase.from("task_assignments")
        .select("id,submissions,submitted_at,grade").eq("assigned_by", userId ?? "").eq("task_type", "homework")
        .gte("assigned_date", dates.start).lte("assigned_date", dates.end).order("id").range(from,to));
      let count = 0;
      for (const task of tasks) {
        if (task.submitted_at && task.grade === null) count++;
        if (task.submissions && typeof task.submissions === "object" && !Array.isArray(task.submissions)) {
          count += Object.values(task.submissions).filter(s => s && typeof s === "object" && !Array.isArray(s) && familyHomeworkStatus(s as {status?:string}) === "submitted").length;
        }
      }
      const worksheets = await fetchAllRows((from,to)=>supabase.from("homework_assignments").select("id")
        .eq("created_by", userId ?? "").gte("created_at", `${dates.start}T00:00:00+07:00`).lte("created_at", `${dates.end}T23:59:59.999+07:00`).order("id").range(from,to));
      for (let offset=0;offset<worksheets.length;offset+=100) {
        const rows = await fetchAllRows((from,to)=>supabase.from("homework_submissions").select("id")
          .in("assignment_id", worksheets.slice(offset,offset+100).map(w=>w.id)).eq("status", "submitted").order("id").range(from,to));
        count += rows.length;
      }
      return count;
    },
  });

  const { data: remediationData, error: remediationError, isLoading: remediationLoading } = useQuery({
    queryKey: ["teacher_remediation", homeroomClassroomIds, currentAcademicYear, currentSemester],
    enabled: hasHomeroom && !!homeroomClassroomIds?.length && termReady,
    queryFn: async () => {
      const ids = homeroomClassroomIds;
      if (!ids?.length) throw new Error("ยังไม่มีห้องประจำชั้น");
      // get student ids in homeroom
      const { data: studs, error: studentError } = await supabase.from("students").select("id").in("classroom_id", ids).eq("status", "active");
      if (studentError) throw studentError;
      const sids = (studs || []).map(s => s.id);
      if (sids.length === 0) return { count: 0, list: [] as any[] };
      const { data, count, error } = await (supabase as any)
        .from("grade_remediation")
        .select("id, original_grade, status", { count: "exact" })
        .in("student_id", sids)
        .eq("academic_year", String(currentAcademicYear)).eq("term", `${currentSemester}/${currentAcademicYear}`)
        .neq("status", "ผ่าน")
        .limit(5);
      if (error) throw error;
      return { count: count || 0, list: data || [] };
    },
  });

  const { data: schoolAttendance, error: schoolAttendanceError, isLoading: schoolAttendanceLoading, refetch: retrySchoolAttendance } = useQuery({
    queryKey: ["teacher_school_attendance", userId, schoolDate],
    enabled: !!userId,
    queryFn: async () => {
      const attendance = await loadDashboardAttendance(schoolDate);
      const since = new Date(new Date(`${schoolDate}T00:00:00Z`).getTime() - 6 * 86400000).toISOString().slice(0, 10);
      const trend = attendance.daily
        .filter(row => row.date >= since && row.date <= schoolDate)
        .flatMap(row => {
          const rate = attendanceRate(row);
          return rate === null ? [] : [{ date: row.date.slice(5), rate }];
        });
      return { ...attendance, trend };
    },
    staleTime: 60_000,
    refetchInterval: 60_000,
  });

  const getGreeting = () => {
    const h = new Date().getHours();
    if (h < 12) return "สวัสดีตอนเช้า";
    if (h < 17) return "สวัสดีตอนบ่าย";
    return "สวัสดีตอนเย็น";
  };

  const displayName = myPersonnel
    ? `${myPersonnel.prefix || ""}${myPersonnel.first_name} ${myPersonnel.last_name}`
    : "";

  const classroomName = homeroomClassrooms?.[0]
    ? (homeroomClassrooms[0] as any).name
    : "";

  const defaultTab = hasHomeroom
    ? "homeroom"
    : (subjectData?.subjects?.[0] ? `subject-${subjectData.subjects[0].id}` : "tasks");

  const [activeTab, setActiveTab] = useState<string>(defaultTab);
  // Keep activeTab valid once data loads
  if (activeTab === "tasks" && defaultTab !== "tasks" && !isLoading) {
    // no-op; user chose tasks explicitly
  }


  return (
    <div className="space-y-6">
      {/* Hero */}
      <DashboardIntroGrid>
      <div className="gradient-hero rounded-2xl p-6 text-primary-foreground relative overflow-hidden min-h-[180px]">
        <div className="absolute inset-0 opacity-10 pointer-events-none">
          <div className="absolute -right-8 -top-8 w-40 h-40 rounded-full bg-white/20" />
          <div className="absolute -left-4 -bottom-4 w-28 h-28 rounded-full bg-white/10" />
        </div>
        <div className="relative z-10">
          <div className="flex items-center justify-between">
            <div>
              <div className="flex items-center gap-2 mb-1">
                <Sparkles className="w-4 h-4 opacity-80" />
                <span className="text-xs font-medium opacity-80 tracking-wide uppercase">
                  {hasHomeroom ? "ครูประจำชั้น" : "ครูผู้สอน"}
                </span>
              </div>
              <h1 className="text-2xl font-bold mb-1">{getGreeting()}{displayName ? `, ${displayName}` : ""} 👋</h1>
              <p className="text-sm opacity-90">
                {hasHomeroom && classroomName && <span>ประจำชั้น {classroomName} · </span>}
                <span className="opacity-80">ปีการศึกษา {currentBE} · เทอม {currentSemester}</span>
              </p>
            </div>

            {/* Weather Widget */}
            {weather.hasCoords && !weather.isLoading && weather.temperature !== null && (
              <div className="hidden sm:flex items-center gap-3 bg-white/15 backdrop-blur-sm rounded-xl px-4 py-2.5">
                <div className="flex items-center gap-1.5">
                  <Thermometer className="w-4 h-4" />
                  <span className="text-lg font-bold">{weather.temperature?.toFixed(1)}°C</span>
                </div>
                <div className="w-px h-8 bg-white/30" />
                <div className="flex items-center gap-1.5">
                  <Wind className="w-4 h-4" />
                  <div className="text-xs">
                    <span className="font-semibold">PM2.5</span>
                    <span className={`block font-bold ${weather.pm25 !== null && weather.pm25 > 75 ? "text-red-200" : weather.pm25 !== null && weather.pm25 > 37.5 ? "text-yellow-200" : ""}`}>
                      {weather.pm25 !== null ? `${weather.pm25.toFixed(0)} µg/m³` : "N/A"}
                    </span>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Weather info for mobile */}
          {weather.hasCoords && !weather.isLoading && weather.temperature !== null && (
            <div className="sm:hidden flex items-center gap-3 mt-2 bg-white/15 backdrop-blur-sm rounded-lg px-3 py-1.5 w-fit">
              <Thermometer className="w-3.5 h-3.5" />
              <span className="text-sm font-bold">{weather.temperature?.toFixed(1)}°C</span>
              <span className="text-xs opacity-70">|</span>
              <Wind className="w-3.5 h-3.5" />
              <span className="text-xs">PM2.5: {weather.pm25 !== null ? `${weather.pm25.toFixed(0)}` : "N/A"} µg/m³</span>
            </div>
          )}

          {/* Daily Recommendations */}
          {weather.recommendations.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-1.5">
              {weather.recommendations.map((rec, i) => (
                <span key={i} className="inline-flex items-center px-2.5 py-1 rounded-full bg-white/15 backdrop-blur-sm text-[11px] font-medium">
                  {rec}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
        <div><Suspense fallback={<Skeleton className="h-full w-full" />}><MascotHeroWidget /></Suspense></div>
      </DashboardIntroGrid>

      {/* ทางลัดงานประจำวัน — วางไว้ก่่อนส่วนสรุปภาระงาน */}
      <DailyTaskBar />

      {/* Daily Briefing */}
      <TeacherDailyBriefing
        userId={userId}
        personnelId={myPersonnel?.id}
        personnelFullName={displayName || undefined}
        homeroomClassroomIds={homeroomClassroomIds}
      />

      {/* ── Modern KPI Strip: my subjects, pending grading, attendance today, 0 ร มส, upcoming classes ── */}
      <div className="space-y-2">
        <h2 className="text-sm font-semibold text-foreground flex items-center gap-2">
          <Activity className="w-4 h-4 text-primary" /> ภาพรวมงานสอนวันนี้
          <span className="text-[11px] font-normal text-muted-foreground">Today overview · อัปเดตเรียลไทม์</span>
        </h2>
        {subjectError || termError || homeroomError || gradingError || remediationError ? (
          <p role="alert" className="text-sm text-destructive">โหลดข้อมูลวิชาและภาคเรียนไม่สำเร็จ กรุณาลองใหม่</p>
        ) : isLoading || !termReady || gradingLoading || remediationLoading ? (
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
            {Array.from({ length: 5 }).map((_, i) => (
              <Card key={i} className="rounded-2xl border border-border/40">
                <CardContent className="p-4 space-y-3">
                  <Skeleton className="h-9 w-9 rounded-xl" />
                  <Skeleton className="h-4 w-20" />
                  <Skeleton className="h-7 w-12" />
                  <Skeleton className="h-3 w-full" />
                </CardContent>
              </Card>
            ))}
          </div>
        ) : (
          <motion.div
            initial="hidden"
            animate="visible"
            variants={{ hidden: {}, visible: { transition: { staggerChildren: 0.1 } } }}
            className="grid grid-cols-2 lg:grid-cols-5 gap-3"
          >
            {/* My Subjects */}
            <motion.div variants={{ hidden: { opacity: 0, y: 12 }, visible: { opacity: 1, y: 0 } }} transition={{ duration: 0.4 }}>
              <Card onClick={() => setActiveTab(subjectData?.subjects?.[0] ? `subject-${subjectData.subjects[0].id}` : "tasks")} className="relative overflow-hidden border-0 shadow-elevated rounded-2xl cursor-pointer hover:shadow-card-hover hover:-translate-y-1 transition-all group ring-1 ring-border/40 h-full">
                <div className="absolute -top-10 -right-10 w-28 h-28 rounded-full gradient-primary opacity-10 blur-2xl group-hover:opacity-20 transition-opacity" />
                <CardContent className="p-4">
                  <div className="flex items-start justify-between mb-2">
                    <div className="w-10 h-10 rounded-xl gradient-primary flex items-center justify-center shadow-lg">
                      <BookMarked className="w-5 h-5 text-primary-foreground" />
                    </div>
                    <Badge variant="secondary" className="text-[10px] bg-primary/10 text-primary border-0">{subjectData?.subjects?.length || 0} วิชา</Badge>
                  </div>
                  <p className="text-[11px] text-muted-foreground font-medium">วิชาที่สอน</p>
                  <p className="text-2xl font-extrabold tabular-nums">{subjectData?.subjects?.length || 0}</p>
                  {(subjectData?.subjects?.length || 0) === 0 ? (
                    <p className="text-[10px] text-muted-foreground mt-1">ยังไม่มีวิชาที่ได้รับมอบหมาย</p>
                  ) : (
                    <p className="text-[10px] text-muted-foreground mt-1 truncate">{subjectData?.subjects?.slice(0, 2).map((s: any) => s.code).join(" · ") || subjectData?.subjects?.slice(0, 2).map((s: any) => s.name_th).join(" · ")}</p>
                  )}
                  <div className="mt-2 h-[28px]">
                    {(subjectData?.subjects?.length || 0) > 0 ? (
                      <ResponsiveContainer width="100%" height={28}>
                        <AreaChart data={(subjectData?.subjects || []).map((subject: any) => ({ v: subjectData?.allSchedules.filter(s => s.subject_id === subject.id).length || 0 }))}>
                          <Area type="monotone" dataKey="v" stroke="hsl(var(--primary))" strokeWidth={1.5} fill="hsl(var(--primary) / 0.15)" />
                        </AreaChart>
                      </ResponsiveContainer>
                    ) : (
                      <div className="h-full flex items-center text-[10px] text-muted-foreground/60">— ไม่มีข้อมูล —</div>
                    )}
                  </div>
                </CardContent>
              </Card>
            </motion.div>

            {/* Pending Grading */}
            <motion.div variants={{ hidden: { opacity: 0, y: 12 }, visible: { opacity: 1, y: 0 } }} transition={{ duration: 0.4 }}>
              <Card onClick={() => setActiveTab("tasks")} className="relative overflow-hidden border-0 shadow-elevated rounded-2xl cursor-pointer hover:shadow-card-hover hover:-translate-y-1 transition-all group ring-1 ring-border/40 h-full">
                <div className="absolute -top-10 -right-10 w-28 h-28 rounded-full gradient-warning opacity-10 blur-2xl group-hover:opacity-20 transition-opacity" />
                <CardContent className="p-4">
                  <div className="flex items-start justify-between mb-2">
                    <div className="w-10 h-10 rounded-xl gradient-warning flex items-center justify-center shadow-lg">
                      <ClipboardList className="w-5 h-5 text-primary-foreground" />
                    </div>
                    {(pendingGradingCount || 0) > 0 ? <span className="flex items-center gap-1 text-[10px] font-semibold text-amber-600"><Clock className="w-3 h-3" /> รอตรวจ</span> : <span className="flex items-center gap-1 text-[10px] text-success"><CheckCircle2 className="w-3 h-3" /> ครบแล้ว</span>}
                  </div>
                  <p className="text-[11px] text-muted-foreground font-medium">รอตรวจการบ้าน</p>
                  <p className="text-2xl font-extrabold tabular-nums">{pendingGradingCount ?? 0}</p>
                  <p className="text-[10px] text-muted-foreground mt-1 flex items-center gap-1">
                    {(pendingGradingCount || 0) > 0 ? <><TrendingUp className="w-3 h-3 text-amber-500" /> มีงานค้างตรวจ</> : "ไม่มีงานค้าง"}
                  </p>
                  <div className="mt-2">
                    {(pendingGradingCount || 0) === 0 ? (
                      <div className="h-[28px] flex items-center justify-center rounded-lg bg-success/10 text-[10px] text-success font-medium">✓ ไม่มีงานค้าง</div>
                    ) : (
                      <div className="h-[28px] rounded-lg bg-amber-50 dark:bg-amber-950/20 border border-amber-200/50 flex items-center justify-center text-[10px] font-medium text-amber-700">ต้องตรวจ {pendingGradingCount} ชิ้น</div>
                    )}
                  </div>
                </CardContent>
              </Card>
            </motion.div>

            {/* Attendance Today */}
            <motion.div variants={{ hidden: { opacity: 0, y: 12 }, visible: { opacity: 1, y: 0 } }} transition={{ duration: 0.4 }}>
              <Card onClick={() => navigate("/dashboard/student/face-scan?tab=report")} className="relative overflow-hidden border-0 shadow-elevated rounded-2xl cursor-pointer hover:shadow-card-hover hover:-translate-y-1 transition-all group ring-1 ring-border/40 h-full">
                <div className="absolute -top-10 -right-10 w-28 h-28 rounded-full gradient-success opacity-10 blur-2xl group-hover:opacity-20 transition-opacity" />
                <CardContent className="p-4">
                  <div className="flex items-start justify-between mb-2">
                    <div className="w-10 h-10 rounded-xl gradient-success flex items-center justify-center shadow-lg">
                      <UserCheck className="w-5 h-5 text-primary-foreground" />
                    </div>
                    <Badge variant="secondary" className="text-[10px] bg-success/10 text-success border-0">ทั้งโรงเรียน</Badge>
                  </div>
                  <p className="text-[11px] text-muted-foreground font-medium">มาเรียนวันนี้</p>
                  {schoolAttendanceLoading ? <Skeleton className="h-16 mt-2" /> : schoolAttendanceError ? (
                    <div role="alert" className="text-xs text-destructive mt-2">
                      <p>โหลดสถิติทั้งโรงเรียนไม่สำเร็จ</p>
                      <Button variant="outline" size="sm" className="mt-2" onClick={event => { event.stopPropagation(); void retrySchoolAttendance(); }}>ลองใหม่</Button>
                    </div>
                  ) : (
                    <>
                      <p className="text-2xl font-extrabold tabular-nums">{schoolAttendance?.rate == null ? "—" : `${schoolAttendance.rate}%`}</p>
                      <Progress value={schoolAttendance?.rate ?? 0} className="h-1.5 mt-2" />
                      <p className="text-[10px] text-muted-foreground mt-1">เข้าเรียน {(schoolAttendance?.day.present ?? 0) + (schoolAttendance?.day.late ?? 0)}/{schoolAttendance?.rosterTotal ?? 0} คน</p>
                      <p className="text-[10px] text-muted-foreground mt-1 break-words">
                        {schoolAttendance ? `มา ${schoolAttendance.day.present} · สาย ${schoolAttendance.day.late} · ลา ${schoolAttendance.day.leave} · ขาด ${schoolAttendance.day.absent} · ยังไม่บันทึก ${schoolAttendance.day.unrecorded}` : "ยังไม่มีข้อมูล"}
                      </p>
                    </>
                  )}
                  <div className="mt-2 h-[28px]">
                    {!schoolAttendanceError && !schoolAttendanceLoading && schoolAttendance && schoolAttendance.trend.length > 0 ? (
                      <ResponsiveContainer width="100%" height={28}>
                        <AreaChart data={schoolAttendance.trend}>
                          <Area type="monotone" dataKey="rate" stroke="hsl(var(--success))" strokeWidth={1.5} fill="hsl(var(--success) / 0.18)" />
                        </AreaChart>
                      </ResponsiveContainer>
                    ) : (
                      <div className="h-full flex items-center text-[10px] text-muted-foreground/60">— ไม่มีข้อมูล 7 วัน —</div>
                    )}
                  </div>
                </CardContent>
              </Card>
            </motion.div>

            {/* 0 ร มส count */}
            <motion.div variants={{ hidden: { opacity: 0, y: 12 }, visible: { opacity: 1, y: 0 } }} transition={{ duration: 0.4 }}>
              <Card onClick={() => navigate("/dashboard/academic/transcript")} className={`relative overflow-hidden border-0 shadow-elevated rounded-2xl cursor-pointer hover:shadow-card-hover hover:-translate-y-1 transition-all group ring-1 h-full ${(remediationData?.count || 0) > 0 ? "ring-destructive/30" : "ring-border/40"}`}>
                <div className={`absolute -top-10 -right-10 w-28 h-28 rounded-full opacity-10 blur-2xl group-hover:opacity-20 transition-opacity ${(remediationData?.count || 0) > 0 ? "bg-destructive" : "gradient-accent"}`} />
                <CardContent className="p-4">
                  <div className="flex items-start justify-between mb-2">
                    <div className={`w-10 h-10 rounded-xl flex items-center justify-center shadow-lg ${(remediationData?.count || 0) > 0 ? "bg-destructive" : "gradient-accent"}`}>
                      <AlertTriangle className="w-5 h-5 text-primary-foreground" />
                    </div>
                    {(remediationData?.count || 0) > 0 ? <Badge variant="destructive" className="text-[10px]">{remediationData?.count} คน</Badge> : <Badge variant="secondary" className="text-[10px] bg-success/10 text-success border-0">ไม่มี</Badge>}
                  </div>
                  <p className="text-[11px] text-muted-foreground font-medium">ติด 0 ร มส</p>
                  <p className="text-2xl font-extrabold tabular-nums">{remediationData?.count ?? 0}</p>
                  <p className="text-[10px] text-muted-foreground mt-1 flex items-center gap-1">
                    {(remediationData?.count || 0) > 0 ? <><TrendingDown className="w-3 h-3 text-destructive" /> ต้องติดตาม</> : <><CheckCircle2 className="w-3 h-3 text-success" /> ไม่มีนักเรียนติด</>}
                  </p>
                  <div className="mt-2">
                    {(remediationData?.count || 0) === 0 ? (
                      <div className="h-[28px] flex items-center justify-center rounded-lg bg-success/10 text-[10px] text-success font-medium">✓ ไม่มีรายการค้าง</div>
                    ) : (
                      <div className="h-[28px] rounded-lg bg-destructive/10 border border-destructive/20 flex items-center justify-center text-[10px] font-semibold text-destructive">{remediationData?.list.slice(0, 3).map((r: any) => r.original_grade).join(" · ") || "ต้องแก้ไข"}</div>
                    )}
                  </div>
                </CardContent>
              </Card>
            </motion.div>

            {/* Upcoming Classes */}
            <motion.div variants={{ hidden: { opacity: 0, y: 12 }, visible: { opacity: 1, y: 0 } }} transition={{ duration: 0.4 }}>
              <Card onClick={() => navigate("/dashboard/academic/schedule")} className="relative overflow-hidden border-0 shadow-elevated rounded-2xl cursor-pointer hover:shadow-card-hover hover:-translate-y-1 transition-all group ring-1 ring-border/40 h-full">
                <div className="absolute -top-10 -right-10 w-28 h-28 rounded-full gradient-accent opacity-10 blur-2xl group-hover:opacity-20 transition-opacity" />
                <CardContent className="p-4">
                  <div className="flex items-start justify-between mb-2">
                    <div className="w-10 h-10 rounded-xl gradient-accent flex items-center justify-center shadow-lg">
                      <Timer className="w-5 h-5 text-primary-foreground" />
                    </div>
                    <Badge variant="secondary" className="text-[10px] bg-primary/10 text-primary border-0">{subjectData?.todaySchedules?.length || 0} คาบวันนี้</Badge>
                  </div>
                  <p className="text-[11px] text-muted-foreground font-medium">คาบสอนวันนี้</p>
                  <p className="text-2xl font-extrabold tabular-nums">{subjectData?.todaySchedules?.length || 0}</p>
                  <p className="text-[10px] text-muted-foreground mt-1">
                    รวม {subjectData?.allSchedules?.length || 0} คาบ/สัปดาห์
                  </p>
                  <div className="mt-2 h-[28px]">
                    {(subjectData?.todaySchedules?.length || 0) > 0 ? (
                      <div className="flex gap-1 h-full items-end">
                        {subjectData?.todaySchedules?.map((s: any) => (
                          <span key={s.id} className="flex-1 text-center text-[10px] text-primary bg-primary/10 rounded-sm">{s.period}</span>
                        ))}
                      </div>
                    ) : (
                      <div className="h-full flex items-center justify-center rounded-lg bg-muted text-[10px] text-muted-foreground">ไม่มีคาบวันนี้</div>
                    )}
                  </div>
                </CardContent>
              </Card>
            </motion.div>
          </motion.div>
        )}
      </div>

      {/* Tabs */}
      {isLoading ? (
        <div className="space-y-4">
          <Skeleton className="h-10 w-full rounded-lg" />
          <Skeleton className="h-64 rounded-xl" />
        </div>
      ) : (
        <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-4">
          <div className="space-y-2">
            <div className="flex items-end justify-between gap-3 flex-wrap">
              <div>
                <h2 className="text-lg sm:text-xl font-bold tracking-tight flex items-center gap-2">
                  <GraduationCap className="w-5 h-5 text-primary" />
                  ห้องเรียนและวิชาของฉัน
                </h2>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {activeTab === "homeroom" && "ภาพรวมห้องประจำชั้น – นักเรียน, การมาเรียน, และงานที่ต้องดูแล"}
                  {activeTab.startsWith("subject-") && "รายละเอียดวิชา – ตารางสอน, ห้องที่สอน, และสั่งการบ้าน"}
                  {activeTab === "tasks" && "รวมภาระงานทั้งหมด – งานที่นักเรียนส่ง และงานที่รอตรวจ"}
                </p>
              </div>
              <span className="text-[11px] text-muted-foreground bg-muted rounded-full px-2.5 py-1">
                เลือกหัวข้อจากปุ่มด้านล่าง
              </span>
            </div>
            <SubjectTabsNav
              hasHomeroom={hasHomeroom}
              classroomName={classroomName}
              subjects={subjectData?.subjects || []}
              activeTab={activeTab}
              onChange={setActiveTab}
            />
          </div>



          {/* Homeroom Tab */}
          {hasHomeroom && (
            <TabsContent value="homeroom">
              <HomeroomTabContent data={homeroomData} navigate={navigate} />
            </TabsContent>
          )}

          {/* Subject Tabs */}
          {(subjectData?.subjects || []).map((subject: any) => (
            <TabsContent key={subject.id} value={`subject-${subject.id}`}>
              <SubjectTabContent
                subject={subject}
                enrollmentCount={subjectData?.enrollmentMap?.[subject.id] || 0}
                schedules={(subjectData?.allSchedules || []).filter((s: any) => s.subject_id === subject.id)}
                navigate={navigate}
                personnelId={myPersonnel?.id}
                userId={userId}
                teacherName={displayName || undefined}
              />
            </TabsContent>
          ))}

          {/* Tasks Tab */}
          <TabsContent value="tasks">
            <TeacherTasksPanel userId={userId} personnelId={myPersonnel?.id} />
          </TabsContent>
        </Tabs>
      )}

      {/* GPS warm-up & live location */}
      <GpsTrackingCard />

      {/* News + Events */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">

        <Card onClick={() => navigate("/dashboard/admin/news")} className="border border-border/50 shadow-elevated rounded-2xl cursor-pointer hover:shadow-card-hover hover:-translate-y-0.5 transition-all">
          <CardContent className="p-3">
            <div className="flex items-center gap-2 mb-2">
              <div className="w-6 h-6 rounded-lg bg-primary/10 flex items-center justify-center">
                <Bell className="w-3 h-3 text-primary" />
              </div>
              <span className="text-xs font-semibold text-foreground">ข่าวสารล่าสุด</span>
            </div>
            {subjectData?.news?.length ? (
              <div className="space-y-0.5">
                {subjectData.news.slice(0, 4).map((n: any) => (
                  <button
                    type="button"
                    key={n.id}
                    onClick={(e) => { e.stopPropagation(); navigate(`/dashboard/news/${n.id}`); }}
                    className="w-full text-left flex items-center gap-2 py-1 hover:bg-muted/40 rounded px-1"
                  >
                    <div className="w-1 h-1 rounded-full bg-primary shrink-0" />
                    <span className="text-[11px] text-foreground truncate leading-tight">{n.title}</span>
                  </button>
                ))}
              </div>
            ) : <p className="text-muted-foreground text-[11px] text-center py-6">ยังไม่มีข่าวสาร</p>}
          </CardContent>
        </Card>
        <Card onClick={() => navigate("/dashboard/academic/calendar")} className="border border-border/50 shadow-elevated rounded-2xl cursor-pointer hover:shadow-card-hover hover:-translate-y-0.5 transition-all">
          <CardContent className="p-3">
            <div className="flex items-center gap-2 mb-2">
              <div className="w-6 h-6 rounded-lg gradient-warning flex items-center justify-center">
                <Calendar className="w-3 h-3 text-primary-foreground" />
              </div>
              <span className="text-xs font-semibold text-foreground">กิจกรรมที่กำลังจะมาถึง</span>
            </div>
            {subjectData?.events?.length ? (
              <div className="space-y-1">
                {subjectData.events.slice(0, 4).map((e: any) => (
                  <div key={e.id} className="flex items-center gap-2 py-1">
                    <div className="text-[10px] font-semibold text-primary bg-primary/10 px-1.5 py-0.5 rounded">
                      {new Date(e.event_date).toLocaleDateString("th-TH", { day: "numeric", month: "short" })}
                    </div>
                    <span className="text-[11px] text-foreground truncate">{e.title}</span>
                  </div>
                ))}
              </div>
            ) : <p className="text-muted-foreground text-[11px] text-center py-6">ไม่มีกิจกรรม</p>}
          </CardContent>
        </Card>
      </div>

    </div>
  );
};

/* ── Homeroom Tab Content ── */
const HomeroomTabContent = ({ data, navigate }: { data: any; navigate: any }) => {
  if (!data) return <p className="text-muted-foreground text-sm text-center py-8">กำลังโหลด...</p>;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <MiniKpi icon={Users} label="นักเรียน" gradient="gradient-primary" value={data.studentCount}
          sub={`ชาย ${data.maleCount} · หญิง ${data.femaleCount}`} onClick={() => navigate("/dashboard/student/attendance")} />
        <MiniKpi icon={UserCheck} label="อัตราเข้าเรียน" gradient="gradient-success" value={`${data.attendanceRate}%`}
          progress={parseFloat(data.attendanceRate)} onClick={() => navigate("/dashboard/student/face-scan?tab=report")} />
        <MiniKpi icon={CheckCircle2} label="พฤติกรรมดี" gradient="gradient-accent" value={data.positiveB}
          sub={`เชิงลบ ${data.negativeB}`} onClick={() => navigate("/dashboard/student/behavior")} />
        <MiniKpi icon={Clock} label="ใบลารอดำเนินการ" gradient="gradient-warning" value={data.pendingLeaves}
          onClick={() => navigate("/dashboard/student/leave")} />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card onClick={() => navigate("/dashboard/student/attendance")} className="border border-border/50 shadow-elevated rounded-2xl cursor-pointer hover:shadow-card-hover hover:-translate-y-0.5 transition-all">
          <CardHeader className="pb-0">
            <CardTitle className="text-sm font-semibold flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg gradient-success flex items-center justify-center">
                <Activity className="w-3.5 h-3.5 text-primary-foreground" />
              </div>
              สถิติการเข้าเรียน
            </CardTitle>
          </CardHeader>
          <CardContent>
            {data.attChart?.length ? (
              <>
                <ResponsiveContainer width="100%" height={180}>
                  <PieChart>
                    <Pie data={data.attChart} cx="50%" cy="50%" innerRadius={50} outerRadius={72} paddingAngle={4} dataKey="value" strokeWidth={0}>
                      {data.attChart.map((entry: any, i: number) => <Cell key={i} fill={entry.fill} />)}
                    </Pie>
                    <Tooltip contentStyle={{ borderRadius: 12, border: "none", boxShadow: "0 4px 20px rgba(0,0,0,0.08)" }} />
                  </PieChart>
                </ResponsiveContainer>
                <div className="flex justify-center gap-4 mt-1">
                  {data.attChart.map((d: any, i: number) => (
                    <div key={i} className="flex items-center gap-1.5 text-xs">
                      <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: d.fill }} />
                      <span className="text-muted-foreground">{d.name} <span className="font-semibold text-foreground">({d.value})</span></span>
                    </div>
                  ))}
                </div>
              </>
            ) : <p className="text-muted-foreground text-sm text-center py-12">ยังไม่มีข้อมูล</p>}
          </CardContent>
        </Card>

        <Card onClick={() => navigate("/dashboard/hub/student-health")} className="border border-border/50 shadow-elevated rounded-2xl cursor-pointer hover:shadow-card-hover hover:-translate-y-0.5 transition-all">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg gradient-primary flex items-center justify-center">
                <Heart className="w-3.5 h-3.5 text-primary-foreground" />
              </div>
              ระบบดูแลนักเรียน
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <QuickLink icon={ClipboardList} label="SDQ ที่ทำแล้ว" value={data.sdqCount} onClick={() => navigate("/dashboard/student/sdq")} />
            <QuickLink icon={Home} label="เยี่ยมบ้าน" value={data.homeVisitCount} onClick={() => navigate("/dashboard/student/home-visit")} />
            <QuickLink icon={CheckCircle2} label="พฤติกรรมดี" value={data.positiveB} color="text-success" onClick={() => navigate("/dashboard/student/behavior")} />
            <QuickLink icon={XCircle} label="พฤติกรรมเชิงลบ" value={data.negativeB} color="text-destructive" onClick={() => navigate("/dashboard/student/behavior")} />
            <QuickLink icon={FileText} label="บันทึกโฮมรูม" onClick={() => navigate("/dashboard/student/homeroom")} />
          </CardContent>
        </Card>
      </div>
    </div>
  );
};

/* ── Subject Tab Content (with homework assignment) ── */
const SubjectTabContent = ({ subject, enrollmentCount, schedules, navigate, personnelId, userId, teacherName }: {
  subject: any; enrollmentCount: number; schedules: any[]; navigate: any; personnelId?: string; userId?: string | null; teacherName?: string;
}) => {
  const qc = useQueryClient();
  const { currentAcademicYear, currentSemester, periods, isReady: termReady } = useAcademicYear();
  const [createOpen, setCreateOpen] = useState(false);
  const [hwTitle, setHwTitle] = useState("");
  const [hwDesc, setHwDesc] = useState("");
  const [hwDue, setHwDue] = useState("");
  const [hwClassroom, setHwClassroom] = useState("");
  const [hwMaxScore, setHwMaxScore] = useState("10");
  const [hwAttachments, setHwAttachments] = useState<Attachment[]>([]);
  const [hwSaving, setHwSaving] = useState(false);

  const todaySchedules = schedules.filter(s => s.day_of_week === new Date().getDay());
  const DAY_NAMES = ["อา.", "จ.", "อ.", "พ.", "พฤ.", "ศ.", "ส."];

  // Homework assigned for this subject
  const { data: homeworkList = [], error: homeworkError } = useQuery({
    queryKey: ["subject_homework", subject.id, userId, currentAcademicYear, currentSemester],
    enabled: !!userId && termReady,
    queryFn: async () => {
      const dates = dashboardTermDates(periods, currentAcademicYear, currentSemester);
      const tasks = await fetchAllRows((from,to)=>supabase.from("task_assignments").select("*")
        .eq("subject_id", subject.id).eq("assigned_by", userId ?? "").eq("task_type", "homework")
        .gte("assigned_date", dates.start).lte("assigned_date", dates.end).order("created_at", {ascending:false}).order("id").range(from,to));
      const rooms = [...new Set(tasks.map(t=>t.classroom_id).filter((id): id is string=>!!id))];
      const students = rooms.length ? await fetchAllRows((from,to)=>supabase.from("students").select("id,classroom_id").in("classroom_id", rooms).eq("status", "active").order("id").range(from,to)) : [];
      return tasks.map(t=> {
        const recipients = t.assigned_to_student_id ? [t.assigned_to_student_id] : students.filter(st=>st.classroom_id===t.classroom_id).map(st=>st.id);
        const submissions = t.submissions && typeof t.submissions === "object" && !Array.isArray(t.submissions) ? t.submissions : {};
        const submitted = t.assigned_to_student_id ? Number(!!t.submitted_at) : recipients.filter(id=>familyHomeworkStatus((submissions as Record<string,{status?:string}>)[id]) !== "not_submitted").length;
        return {...t, _count:recipients.length, _submitted:submitted, _ids:[t.id]};
      });
    },
  });

  const handleAssignHomework = async () => {
    if (!hwTitle.trim()) { toast.error("กรุณากรอกชื่อการบ้าน"); return; }
    if (!hwClassroom) { toast.error("กรุณาเลือกห้องเรียน"); return; }
    if (!userId) return;

    const parsedMax = hwMaxScore.trim() === "" ? null : Number(hwMaxScore);
    if (parsedMax !== null && (Number.isNaN(parsedMax) || parsedMax <= 0)) {
      toast.error("คะแนนเต็มต้องเป็นตัวเลขมากกว่า 0");
      return;
    }

    const tid = toast.loading("กำลังบันทึก...");
    setHwSaving(true);
    const { data: inserted, error } = await supabase.from("task_assignments").insert({
      task_type: "homework",
      title: hwTitle.trim(),
      description: hwDesc.trim() || null,
      due_date: hwDue || null,
      subject_id: subject.id,
      classroom_id: hwClassroom,
      assigned_by: userId,
      replies: [],
      attachments: hwAttachments as any,
      max_score: parsedMax,
    }).select("id").maybeSingle();
    toast.dismiss(tid);
    setHwSaving(false);
    if (error) { toast.error(saveErrorMessage(error)); return; }
    toast.success("สร้างการบ้านแล้ว");

    try {
      const { data: studs } = await supabase.from("students")
        .select("auth_user_id")
        .eq("classroom_id", hwClassroom)
        .eq("status", "active")
        .not("auth_user_id", "is", null);
      const uids = (studs ?? []).map((s: any) => s.auth_user_id).filter(Boolean);
      if (uids.length > 0) {
        await notify({
          user_ids: uids,
          title: `📚 การบ้านใหม่: ${hwTitle.trim()}`,
          body: `${subject.name_th || subject.code || "วิชา"}${hwDue ? ` · กำหนดส่ง ${hwDue}` : ""}`,
          type: "homework",
          severity: "info",
          reference_id: inserted?.id,
          reference_type: "task_assignments",
          url: "/dashboard/homework",
          channels: ["in_app", "push", "line"],
        });
      }
    } catch (e) { console.warn("homework notify failed", e); }

    qc.invalidateQueries({ queryKey: ["subject_homework"] });
    setCreateOpen(false);
    setHwTitle(""); setHwDesc(""); setHwDue(""); setHwClassroom("");
    setHwMaxScore("10"); setHwAttachments([]);
  };

  return (
    <div className="space-y-4">
      {/* Subject Info */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <MiniKpi icon={BookOpen} label="รหัสวิชา" gradient="gradient-primary" value={subject.code} sub={`${subject.credits || 0} หน่วยกิต`} />
        <MiniKpi icon={GraduationCap} label="ระดับชั้น" gradient="gradient-accent" value={subject.grade_level || "-"} />
        <MiniKpi icon={Users} label="นักเรียนลงทะเบียน" gradient="gradient-success" value={enrollmentCount} />
        <MiniKpi icon={Calendar} label="คาบสอน/สัปดาห์" gradient="gradient-warning" value={schedules.length} sub={`วันนี้ ${todaySchedules.length} คาบ`} />
      </div>

      {/* Classrooms taught */}
      {subject.classrooms?.length > 0 && (
        <Card onClick={() => navigate("/dashboard/academic/management")} className="border border-border/50 shadow-elevated rounded-2xl cursor-pointer hover:shadow-card-hover hover:-translate-y-0.5 transition-all">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold">ห้องเรียนที่สอน</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex flex-wrap gap-2">
              {subject.classrooms.map((c: any) => (
                <Badge key={c.id} variant="secondary" className="text-xs">{c.name} ({c.grade_level})</Badge>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Schedule */}
      {schedules.length > 0 && (
        <Card onClick={() => navigate("/dashboard/academic/schedule")} className="border border-border/50 shadow-elevated rounded-2xl cursor-pointer hover:shadow-card-hover hover:-translate-y-0.5 transition-all">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold flex items-center gap-2">
              <Clock className="w-4 h-4 text-primary" /> ตารางสอนรายวิชานี้
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {schedules.sort((a, b) => a.day_of_week - b.day_of_week || a.period - b.period).map((sch: any) => (
                <div key={sch.id} className="flex items-center gap-3 p-2.5 rounded-lg bg-muted/30">
                  <div className="w-8 h-8 rounded-lg bg-primary/10 flex items-center justify-center text-xs font-bold text-primary">
                    {DAY_NAMES[sch.day_of_week]}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-medium text-foreground">คาบที่ {sch.period}</p>
                    <p className="text-[10px] text-muted-foreground">
                      {sch.start_time && sch.end_time ? `${sch.start_time} - ${sch.end_time}` : ""}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Homework Section */}
      <Card className="border border-border/50 shadow-elevated rounded-2xl">
        <CardHeader className="pb-2 flex flex-row items-center justify-between">
          <CardTitle className="text-sm font-semibold flex items-center gap-2">
            <div className="w-7 h-7 rounded-lg gradient-primary flex items-center justify-center">
              <ListTodo className="w-3.5 h-3.5 text-primary-foreground" />
            </div>
            การบ้าน / งานที่สั่ง
          </CardTitle>
          <Dialog open={createOpen} onOpenChange={setCreateOpen}>
            <DialogTrigger asChild>
              <Button size="sm"><Plus className="w-4 h-4 mr-1" /> สั่งการบ้าน</Button>
            </DialogTrigger>
            <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
              <DialogHeader><DialogTitle>สั่งการบ้านใหม่ - {subject.name_th || subject.code}</DialogTitle></DialogHeader>
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <Label>ห้องเรียน</Label>
                  <Select value={hwClassroom} onValueChange={setHwClassroom}>
                    <SelectTrigger><SelectValue placeholder="เลือกห้องเรียน" /></SelectTrigger>
                    <SelectContent>
                      {(subject.classrooms || []).map((c: any) => (
                        <SelectItem key={c.id} value={c.id}>{c.name} ({c.grade_level})</SelectItem>
                      ))}
                      {(subject.classrooms || []).length === 0 && (
                        <div className="p-2 text-xs text-muted-foreground">ยังไม่มีห้องเรียนที่สอนวิชานี้</div>
                      )}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label>หัวข้อ</Label>
                  <Input value={hwTitle} onChange={e => setHwTitle(e.target.value)} placeholder="เช่น แบบฝึกหัดบทที่ 3" />
                </div>
                <div className="space-y-1.5">
                  <Label>รายละเอียด</Label>
                  <Textarea value={hwDesc} onChange={e => setHwDesc(e.target.value)} placeholder="อธิบายงาน..." rows={4} />
                </div>
                <div className="space-y-1.5">
                  <Label>กำหนดส่ง</Label>
                  <BEDatePicker value={hwDue} onChange={(v) => setHwDue(v)} />
                </div>
                <div className="space-y-1.5">
                  <Label>คะแนนเต็ม <span className="text-xs text-muted-foreground font-normal">(เว้นว่างถ้าไม่ให้คะแนน)</span></Label>
                  <Input
                    type="number"
                    min={1}
                    step="0.5"
                    value={hwMaxScore}
                    onChange={e => setHwMaxScore(e.target.value)}
                    placeholder="เช่น 10, 20, 100"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label>ไฟล์การบ้าน / ใบงาน (นักเรียนสามารถแก้ไขในเว็บได้ทันที)</Label>
                  <AttachmentUploader
                    folder="tasks"
                    value={hwAttachments}
                    onChange={setHwAttachments}
                    maxFiles={5}
                  />
                </div>
                <Button onClick={handleAssignHomework} disabled={hwSaving} className="w-full">
                  {hwSaving ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Plus className="w-4 h-4 mr-2" />}
                  สั่งการบ้าน
                </Button>
              </div>
            </DialogContent>
          </Dialog>
        </CardHeader>
        <CardContent>
          {homeworkError ? <p role="alert" className="text-destructive text-sm">โหลดการบ้านไม่สำเร็จ</p> : homeworkList.length === 0 ? (
            <p className="text-muted-foreground text-sm text-center py-6">ยังไม่มีการบ้านที่สั่ง</p>
          ) : (
            <div className="space-y-2">
              {homeworkList.map((hw: any) => (
                <div key={hw.id} className="flex items-center gap-3 p-2.5 rounded-lg bg-muted/30">
                  <div className="w-8 h-8 rounded-lg bg-primary/10 flex items-center justify-center">
                    <BookOpen className="w-4 h-4 text-primary" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-medium text-foreground">{hw.title}</p>
                    <div className="flex gap-2 mt-0.5 text-[10px] text-muted-foreground">
                      <span>สั่งเมื่อ: {new Date(hw.assigned_date).toLocaleDateString("th-TH")}</span>
                      {hw.due_date && <span>· กำหนดส่ง: {new Date(hw.due_date).toLocaleDateString("th-TH")}</span>}
                    </div>
                  </div>
                  <Badge className={`border-0 text-[10px] ${
                    hw._submitted === hw._count ? "bg-success/10 text-success"
                      : hw._submitted > 0 ? "bg-primary/10 text-primary"
                      : "bg-warning/10 text-warning"
                  }`}>
                    ส่งแล้ว {hw._submitted}/{hw._count}
                  </Badge>
                  <HomeworkSubmissionsDialog title={hw.title} ids={hw._ids} teacherName={teacherName} />
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
};

/* ── Sub-components ── */
interface MiniKpiProps {
  icon: React.ComponentType<any>;
  label: string;
  value: string | number;
  sub?: string;
  gradient: string;
  progress?: number;
  onClick?: () => void;
}

const MiniKpi = ({ icon: Icon, label, value, sub, gradient, progress, onClick }: MiniKpiProps) => (
  <Card
    className={`border border-border/50 shadow-elevated rounded-2xl overflow-hidden ${onClick ? "cursor-pointer hover:shadow-card-hover hover:-translate-y-0.5" : ""} transition-all`}
    onClick={onClick}
  >
    <CardContent className="p-3">
      <div className="flex items-start gap-2.5">
        <div className={`w-9 h-9 rounded-xl ${gradient} flex items-center justify-center shrink-0 shadow-sm`}>
          <Icon className="w-4 h-4 text-primary-foreground" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-[10px] text-muted-foreground font-medium">{label}</p>
          <p className="text-lg font-bold text-foreground leading-tight mt-0.5">{value}</p>
          {progress !== undefined && <Progress value={progress} className="h-1 mt-1.5" />}
          {sub && <p className="text-[9px] text-muted-foreground mt-0.5 truncate">{sub}</p>}
        </div>
      </div>
    </CardContent>
  </Card>
);

interface QuickLinkProps {
  icon: React.ComponentType<any>;
  label: string;
  value?: number;
  color?: string;
  onClick?: () => void;
}

const QuickLink = ({ icon: Icon, label, value, color, onClick }: QuickLinkProps) => (
  <button onClick={(e) => { e.stopPropagation(); onClick?.(); }} className="flex items-center justify-between w-full text-sm hover:bg-muted/40 rounded-lg px-2 py-1.5 transition-colors">
    <div className="flex items-center gap-2 text-muted-foreground">
      <Icon className={`w-3.5 h-3.5 ${color || ""}`} /> {label}
    </div>
    <div className="flex items-center gap-1">
      {value !== undefined && <span className={`font-semibold ${color || "text-foreground"}`}>{value}</span>}
      <ArrowRight className="w-3 h-3 text-muted-foreground" />
    </div>
  </button>
);

/* ── Homework submissions viewer / grader / annotator ── */
const isImageUrl = (u?: string | null) => !!u && /\.(png|jpe?g|gif|webp|bmp)(\?|$)/i.test(u);

const PrivateSubmissionLink = ({ path }: { path: string }) => {
  const [busy, setBusy] = useState(false);
  const openFile = async () => {
    setBusy(true);
    try {
      const resolved = await resolveStorageUrl("homework-files", path);
      window.open(resolved, "_blank", "noopener,noreferrer");
    } catch (e: any) {
      toast.error(e?.message || "เปิดไฟล์ที่แนบไม่สำเร็จ");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button type="button" variant="link" size="sm" className="h-auto p-0 text-xs text-primary underline" disabled={busy} onClick={openFile}>
      {busy ? "กำลังเปิดไฟล์..." : "📎 ดูไฟล์ที่แนบ"}
    </Button>
  );
};

const HomeworkSubmissionsDialog = ({ title, ids, teacherName }: { title: string; ids: string[]; teacherName?: string }) => {
  const qc = useQueryClient();
  const { userId } = useUserRole();
  const [open, setOpen] = useState(false);
  const [annotateFor, setAnnotateFor] = useState<{ id: string; studentId: string | null; url: string; existing: string | null } | null>(null);

  const { data: subs = [], isError, refetch } = useQuery({
    queryKey: ["hw_submissions", ids.join(",")],
    enabled: open && ids.length > 0,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("task_assignments")
        .select("id, title, description, due_date, max_score, submission_text, submission_file_url, annotated_file_url, submitted_at, grade, feedback, status, assigned_to_student_id, replies, submissions, subjects(name_th, code), students:assigned_to_student_id(prefix, first_name, last_name, student_code, auth_user_id)")
        .in("id", ids)
        .order("submitted_at", { ascending: false, nullsFirst: false });
      if (error) throw error;
      return data || [];
    },
  });

  const saveGrade = async (sub: any, grade: string, feedback: string) => {
    const trimmedGrade = grade.trim();
    const g = trimmedGrade === "" ? null : Number(trimmedGrade);
    if (trimmedGrade !== "" && (!Number.isFinite(g) || (g as number) < 0)) {
      toast.error("คะแนนต้องเป็นตัวเลขตั้งแต่ 0 ขึ้นไป");
      return;
    }
    const maxScore = sub.max_score != null ? Number(sub.max_score) : null;
    if (g !== null && maxScore !== null && maxScore > 0 && g > maxScore) {
      toast.error(`ห้ามให้คะแนนเกินคะแนนเต็ม (${maxScore})`);
      return;
    }
    const now = new Date().toISOString();
    const cleanFeedback = feedback.trim() || null;
    const updatePayload: {
      grade: number | null;
      feedback: string | null;
      status: string;
      submissions?: Record<string, any>;
    } = {
      grade: g,
      feedback: cleanFeedback,
      status: "graded",
    };
    if (sub.assigned_to_student_id) {
      const rawSubs = sub.submissions && typeof sub.submissions === "object" ? sub.submissions : {};
      const prev = rawSubs[sub.assigned_to_student_id] || {};
      const entry = {
        at: now,
        by: "teacher",
        action: "graded",
        grade: g ?? undefined,
        feedback: cleanFeedback ?? undefined,
      };
      updatePayload.submissions = {
        ...rawSubs,
        [sub.assigned_to_student_id]: {
          ...prev,
          status: "graded",
          submitted_at: prev.submitted_at || sub.submitted_at || now,
          grade: g,
          feedback: cleanFeedback ?? undefined,
          graded_at: now,
          history: [...(Array.isArray(prev.history) ? prev.history : []), entry],
        },
      };
    }
    const { error } = await supabase
      .from("task_assignments")
      .update(updatePayload)
      .eq("id", sub.id)
      .select("id")
      .single();
    if (error) { toast.error(saveErrorMessage(error)); return; }
    toast.success("บันทึกคะแนนแล้ว");
    qc.invalidateQueries({ queryKey: ["hw_submissions"] });
    qc.invalidateQueries({ queryKey: ["subject_homework"] });
    qc.invalidateQueries({ queryKey: ["homework-list"] });
    const studentUid = sub.students?.auth_user_id;
    if (studentUid) {
      const subj = sub.subjects?.name_th || sub.subjects?.code || "วิชา";
      try {
        await notify({
          user_ids: [studentUid],
          title: `✅ ครูตรวจการบ้าน: ${sub.title || title}`,
          body: `${subj} · คะแนน ${g ?? "-"}${cleanFeedback ? ` — ${cleanFeedback}` : ""}`,
          type: "homework_graded",
          severity: "info",
          reference_id: sub.id,
          reference_type: "task_assignments",
          url: "/dashboard/homework",
          channels: ["in_app", "push", "line"],
          dedup_key: `hw-grade-${sub.id}-${sub.assigned_to_student_id || "row"}`,
        });
      } catch (e) {
        console.warn("dashboard grade notify failed", e);
        toast.warning("บันทึกคะแนนแล้ว แต่ส่งแจ้งเตือนนักเรียนไม่สำเร็จ");
      }
    }
  };

  const saveAnnotated = async (id: string, url: string) => {
    const { error } = await supabase
      .from("task_assignments")
      .update({ annotated_file_url: url })
      .eq("id", id)
      .select("id")
      .single();
    if (error) { toast.error(saveErrorMessage(error)); return; }
    qc.invalidateQueries({ queryKey: ["hw_submissions"] });
    qc.invalidateQueries({ queryKey: ["subject_homework"] });
    qc.invalidateQueries({ queryKey: ["homework-list"] });
  };

  const detail = subs[0];

  return (
    <>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger asChild>
          <Button size="sm" variant="ghost" className="h-7 px-2 text-[10px]">ดู / ตรวจ</Button>
        </DialogTrigger>
        <DialogContent className="sm:max-w-3xl sm:max-h-[85vh] overflow-y-auto">
          <DialogHeader><DialogTitle>การส่งงาน: {title}</DialogTitle></DialogHeader>
          {detail && (detail.description || detail.due_date) && (
            <div className="rounded-lg border bg-muted/30 p-3 space-y-1 text-sm">
              <div className="text-[11px] font-bold text-muted-foreground uppercase tracking-wider">รายละเอียดงานที่ครูสั่ง</div>
              {detail.description && <p className="whitespace-pre-wrap text-muted-foreground">{detail.description}</p>}
              {detail.due_date && <p className="text-xs font-medium text-foreground">กำหนดส่ง {new Date(detail.due_date).toLocaleDateString("th-TH")}</p>}
            </div>
          )}
          {isError ? (
            <div role="alert" className="py-6 text-center space-y-2">
              <p className="text-sm text-destructive">โหลดรายการส่งการบ้านไม่สำเร็จ</p>
              <Button size="sm" variant="outline" onClick={() => refetch()}>ลองใหม่</Button>
            </div>
          ) : subs.length === 0 ? (
            <p className="text-sm text-muted-foreground py-6 text-center">ยังไม่มีนักเรียนคนใดส่งงาน</p>
          ) : (
            <div className="space-y-3">
              {subs.map((s: any) => {
                const displayUrl = s.annotated_file_url || s.submission_file_url;
                const canAnnotate = isImageUrl(s.submission_file_url);
                return (
                  <div key={s.id} className="rounded-lg border border-border p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-sm font-medium truncate">
                        {s.students ? `${s.students.prefix || ""}${s.students.first_name} ${s.students.last_name}` : "นักเรียน"}
                        <span className="text-xs text-muted-foreground ml-2">{s.students?.student_code}</span>
                      </div>
                      <Badge className={`text-[10px] border-0 shrink-0 ${s.submitted_at ? "bg-success/10 text-success" : "bg-warning/10 text-warning"}`}>
                        {s.submitted_at ? `ส่งแล้ว ${new Date(s.submitted_at).toLocaleString("th-TH")}` : "ยังไม่ส่ง"}
                      </Badge>
                    </div>
                    {s.submission_text && <p className="text-xs whitespace-pre-wrap bg-muted/30 rounded p-2">{s.submission_text}</p>}
                    {displayUrl && (
                      <div className="space-y-1">
                        {isImageUrl(displayUrl) ? (
                          <div className="h-72 w-full max-w-full rounded border border-border overflow-hidden bg-muted/30">
                            <IdCardPhoto url={displayUrl} bucket="homework-files" name="submission" fit="contain" />
                          </div>
                        ) : (
                          <PrivateSubmissionLink path={displayUrl} />
                        )}
                        {s.annotated_file_url && <p className="text-[10px] text-success">✓ ตรวจแล้ว (แสดงรูปที่ครูตรวจ)</p>}
                      </div>
                    )}
                    {canAnnotate && (
                      <Button size="sm" variant="outline" onClick={() => setAnnotateFor({ id: s.id, studentId: s.assigned_to_student_id || null, url: s.submission_file_url, existing: s.annotated_file_url })}>
                        🖍️ {s.annotated_file_url ? "แก้ไขการตรวจ" : "ตรวจรูป (ขีด / วง / ใส่ข้อความ)"}
                      </Button>
                    )}
                    {s.submitted_at && (
                      <GradeRow sub={s} grade={s.grade ?? ""} feedback={s.feedback ?? ""} onSave={saveGrade} />
                    )}
                    <div className="pt-2 border-t border-border/50">
                      <p className="text-[10px] text-muted-foreground mb-1">ตอบกลับ (เห็นได้ทั้งครูและนักเรียน)</p>
                      <HomeworkReplies
                        taskId={s.id}
                        replies={(s.replies || []) as any}
                        currentUserId={userId}
                        currentRole="teacher"
                        currentName={teacherName || "ครู"}
                        invalidateKeys={[["hw_submissions"], ["student_dashboard"], ["homework-list"]]}
                        compact
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </DialogContent>
      </Dialog>
      {annotateFor && (
        <AnnotateImageDialog
          open={!!annotateFor}
          onOpenChange={(v) => { if (!v) setAnnotateFor(null); }}
          imageUrl={annotateFor.url}
          initialAnnotatedUrl={annotateFor.existing}
          taskId={annotateFor.id}
          studentId={annotateFor.studentId}
          onSaved={(url) => saveAnnotated(annotateFor.id, url)}
        />
      )}
    </>
  );
};

const GradeRow = ({ sub, grade, feedback, onSave }: {
  sub: any; grade: number | string; feedback: string;
  onSave: (sub: any, grade: string, feedback: string) => void;
}) => {
  const [g, setG] = useState<string>(grade === null ? "" : String(grade));
  const [f, setF] = useState<string>(feedback || "");
  const maxScore = sub.max_score != null && Number(sub.max_score) > 0 ? Number(sub.max_score) : undefined;
  return (
    <div className="flex flex-col md:flex-row gap-2 items-stretch md:items-end pt-2 border-t border-border/50">
      <div className="flex-1">
        <Label className="text-[10px]">คะแนน{maxScore != null ? ` (เต็ม ${maxScore})` : ""}</Label>
        <Input type="number" min={0} max={maxScore} step="0.01" value={g} onChange={(e) => setG(e.target.value)} placeholder="เช่น 10" className="h-8" />
      </div>
      <div className="flex-[2]">
        <Label className="text-[10px]">คำแนะนำ</Label>
        <Input value={f} onChange={(e) => setF(e.target.value)} placeholder="ความเห็นถึงนักเรียน" className="h-8" />
      </div>
      <Button size="sm" onClick={() => onSave(sub, g, f)}>บันทึกคะแนน</Button>
    </div>
  );
};

export default TeacherDashboard;
