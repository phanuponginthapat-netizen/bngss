import { useState, useMemo } from "react";
import { csvCell } from "@/lib/csvCell";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Download, Loader2, FileSpreadsheet } from "lucide-react";
import { todayBangkok } from "@/lib/dateBE";

const DATA_SOURCES = [
  { value: "students", label: "นักเรียน", table: "students", columns: ["id", "student_code", "first_name", "last_name", "classroom_id", "gender", "date_of_birth", "status"] },
  { value: "attendance", label: "การเข้าแถว", table: "attendance", columns: ["id", "student_id", "attendance_date", "status", "period", "notes", "academic_year", "semester", "subject_id", "late_minutes"] },
  { value: "scores", label: "ผลการเรียน", table: "student_scores", columns: ["id", "student_code", "student_name", "subject_id", "assignment_score", "midterm_score", "final_score", "attendance_score", "total_score", "grade", "grade_point", "academic_year", "semester"] },
  { value: "personnel", label: "บุคลากร", table: "personnel", columns: ["id", "employee_code", "first_name", "last_name", "position", "department", "phone"] },
];

const GRADE_LEVELS = ["ป.1", "ป.2", "ป.3", "ป.4", "ป.5", "ป.6", "ม.1", "ม.2", "ม.3", "ม.4", "ม.5", "ม.6"];

function toCSV(rows: Record<string, unknown>[], cols: string[]): string {
  const header = cols.join(",");
  const lines = rows.map((r) =>
    cols.map((c) => {
      const v = r[c];
      return csvCell(v);
    }).join(",")
  );
  return [header, ...lines].join("\n");
}

export default function ReportBuilderPage() {
  const [source, setSource] = useState(DATA_SOURCES[0].value);
  const [selectedCols, setSelectedCols] = useState<string[]>(DATA_SOURCES[0].columns.slice(0, 5));
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [gradeLevel, setGradeLevel] = useState<string>("all");

  const currentSource = useMemo(() => DATA_SOURCES.find((s) => s.value === source)!, [source]);

  const toggleCol = (col: string) => {
    setSelectedCols((prev) => (prev.includes(col) ? prev.filter((c) => c !== col) : [...prev, col]));
  };

  const selectAllCols = () => setSelectedCols([...currentSource.columns]);
  const clearCols = () => setSelectedCols([]);

  const { data: rows = [], isLoading, error } = useQuery({
    queryKey: ["report-builder", source, dateFrom, dateTo, gradeLevel],
    queryFn: async () => {
      let classroomIds: string[] | null = null;
      let gradeStudentIds: string[] | null = null;
      let gradeStudentCodes: string[] | null = null;

      if (gradeLevel !== "all" && (source === "students" || source === "attendance" || source === "scores")) {
        const { data: clsData, error: clsErr } = await supabase
          .from("classrooms")
          .select("id")
          .eq("grade_level", gradeLevel);
        if (clsErr) throw clsErr;
        classroomIds = (clsData || []).map((c) => c.id);
        if (classroomIds.length === 0) return [];

        if (source === "attendance" || source === "scores") {
          const { data: stData, error: stErr } = await supabase
            .from("students")
            .select("id, student_code")
            .in("classroom_id", classroomIds);
          if (stErr) throw stErr;
          gradeStudentIds = (stData || []).map((s) => s.id).filter(Boolean);
          gradeStudentCodes = (stData || []).map((s) => s.student_code).filter(Boolean) as string[];
          if (source === "attendance" && gradeStudentIds.length === 0) return [];
          if (source === "scores" && gradeStudentCodes.length === 0) return [];
        }
      }

      let q = (supabase.from(currentSource.table as any) as any).select("*").limit(500);

      if (source === "students" && classroomIds) {
        q = q.in("classroom_id" as any, classroomIds);
      }
      if (source === "attendance") {
        if (gradeStudentIds) q = q.in("student_id" as any, gradeStudentIds);
        if (dateFrom) q = q.gte("attendance_date" as any, dateFrom);
        if (dateTo) q = q.lte("attendance_date" as any, dateTo);
      }
      if (source === "scores") {
        if (gradeStudentCodes) q = q.in("student_code" as any, gradeStudentCodes);
        if (dateFrom) {
          const rawYear = Number(dateFrom);
          if (Number.isFinite(rawYear) && rawYear > 0) {
            const ceYear = rawYear > 2400 ? rawYear - 543 : rawYear;
            q = q.gte("academic_year" as any, ceYear);
          }
        }
      }
      if (source === "personnel" && gradeLevel !== "all") {
        q = q.eq("department" as any, gradeLevel);
      }

      const { data, error: qErr } = await q;
      if (qErr) throw qErr;
      return (data || []) as Record<string, unknown>[];
    },
  });

  const exportCSV = () => {
    if (!rows.length || !selectedCols.length) return;
    const csv = toCSV(rows, selectedCols);
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `report_${source}_${todayBangkok()}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-2">
        <FileSpreadsheet className="h-6 w-6" />
        <h1 className="text-2xl font-bold">รายงานแบบกำหนดเอง</h1>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>เลือกแหล่งข้อมูล</CardTitle>
          <CardDescription>เลือกตาราง คอลัมน์ และตัวกรองสำหรับรายงาน</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label>แหล่งข้อมูล</Label>
              <Select
                value={source}
                onValueChange={(v) => {
                  setSource(v);
                  const src = DATA_SOURCES.find((s) => s.value === v)!;
                  setSelectedCols(src.columns.slice(0, 5));
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {DATA_SOURCES.map((s) => (
                    <SelectItem key={s.value} value={s.value}>{s.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label>ระดับชั้น/แผนก</Label>
              <Select value={gradeLevel} onValueChange={setGradeLevel}>
                <SelectTrigger>
                  <SelectValue placeholder="ทั้งหมด" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">ทั้งหมด</SelectItem>
                  {GRADE_LEVELS.map((g) => (
                    <SelectItem key={g} value={g}>{g}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {(source === "attendance" || source === "scores") && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>{source === "scores" ? "ปีการศึกษา" : "วันที่เริ่ม"}</Label>
                <Input
                  type={source === "scores" ? "number" : "date"}
                  value={dateFrom}
                  onChange={(e) => setDateFrom(e.target.value)}
                  placeholder={source === "scores" ? "เช่น 2567" : ""}
                />
              </div>
              {source === "attendance" && (
                <div className="space-y-2">
                  <Label>วันที่สิ้นสุด</Label>
                  <Input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
                </div>
              )}
            </div>
          )}

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label>คอลัมน์ที่ต้องการแสดง</Label>
              <div className="flex gap-2">
                <Button variant="ghost" size="sm" onClick={selectAllCols}>เลือกทั้งหมด</Button>
                <Button variant="ghost" size="sm" onClick={clearCols}>ล้าง</Button>
              </div>
            </div>
            <div className="flex flex-wrap gap-3">
              {currentSource.columns.map((col) => (
                <label key={col} className="flex items-center gap-1.5 text-sm">
                  <Checkbox
                    checked={selectedCols.includes(col)}
                    onCheckedChange={() => toggleCol(col)}
                  />
                  {col}
                </label>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <div>
            <CardTitle>ตัวอย่างข้อมูล</CardTitle>
            <CardDescription>{rows.length} รายการ</CardDescription>
          </div>
          <Button onClick={exportCSV} disabled={!rows.length || !selectedCols.length || isLoading}>
            {isLoading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Download className="mr-2 h-4 w-4" />}
            ส่งออก CSV
          </Button>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="flex justify-center py-12"><Loader2 className="h-8 w-8 animate-spin text-muted-foreground" /></div>
          ) : error ? (
            <p role="alert" className="text-center text-destructive py-12">โหลดข้อมูลไม่สำเร็จ: {(error as any)?.message || "กรุณาลองใหม่"}</p>
          ) : rows.length === 0 ? (
            <p className="text-center text-muted-foreground py-12">ไม่มีข้อมูล</p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    {selectedCols.map((col) => (
                      <TableHead key={col}>{col}</TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.slice(0, 100).map((row, i) => (
                    <TableRow key={i}>
                      {selectedCols.map((col) => (
                        <TableCell key={col}>{row[col] == null ? "-" : String(row[col])}</TableCell>
                      ))}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {rows.length > 100 && (
                <p className="text-xs text-muted-foreground text-center mt-2">
                  แสดง 100 จาก {rows.length} รายการ
                </p>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
