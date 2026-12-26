import { useState, useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Settings, GraduationCap, CalendarDays, MapPin, Save, Mail, Shield, Power, LayoutDashboard, Globe, Server } from "lucide-react";
import { useLanguage } from "@/contexts/LanguageContext";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { swal } from "@/lib/swal";
import { ALL_GRADE_LEVELS } from "@/lib/gradeOrder";
import SemesterSettingsPage from "./SemesterSettingsPage";
import SchoolLocationPage from "./SchoolLocationPage";
import SystemSettingsPage from "./SystemSettingsPage";
import FieldVisibilityPage from "./FieldVisibilityPage";
import ModuleTogglesPage from "./ModuleTogglesPage";
import DashboardShortcutsAdminPage from "./DashboardShortcutsAdminPage";
import BrowserShortcutsAdminPage from "./BrowserShortcutsAdminPage";
import { uploadDirectorSignature } from "@/lib/directorSignature";
import { resolveDirectorSignature } from "@/lib/signatureImage";
import { applyDynamicBranding } from "@/lib/dynamicManifest";
import { useModuleToggles } from "@/hooks/useModuleToggles";

function GeneralSchoolSettings() {
  const qc = useQueryClient();
  const { data: schoolSettings = [] } = useQuery({
    queryKey: ["school_settings"],
    queryFn: async () => {
      const { data } = await supabase.from("school_settings").select("*");
      return data || [];
    },
  });
  const getSetting = (key: string) =>
    (schoolSettings as any[]).find((s) => s.setting_key === key)?.setting_value || "";

  const [gradeStart, setGradeStart] = useState("ป.1");
  const [gradeEnd, setGradeEnd] = useState("ม.6");
  const [terminalGrades, setTerminalGrades] = useState<string[]>(["ป.6", "ม.3", "ม.6"]);
  const [emailDomain, setEmailDomain] = useState("@bng.ac.th");
  const [directorSig, setDirectorSig] = useState("");
  const [schoolSeal, setSchoolSeal] = useState("");
  const [uploadingSig, setUploadingSig] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if ((schoolSettings as any[]).length > 0) {
      setGradeStart(getSetting("grade_range_start") || "ป.1");
      setGradeEnd(getSetting("grade_range_end") || "ม.6");
      setEmailDomain(getSetting("email_domain") || "@bng.ac.th");
      try {
        setTerminalGrades(JSON.parse(getSetting("terminal_grades") || '["ป.6","ม.3","ม.6"]'));
      } catch {
        setTerminalGrades(["ป.6", "ม.3", "ม.6"]);
      }
    }
  }, [schoolSettings]);

  // โหลดลายเซ็น/ตราประทับจาก cms_settings
  const { data: cmsBranding } = useQuery({
    queryKey: ["cms_branding_sig"],
    queryFn: async () => {
      const { data, error } = await supabase.from("cms_settings").select("key,value").in("key", ["director_signature", "director_signature_url","school_seal_url"]);
      if (error) throw error;
      const m: Record<string,string> = {}; (data||[]).forEach((r:any)=> m[r.key]=r.value);
      setDirectorSig(resolveDirectorSignature(m));
      setSchoolSeal(m.school_seal_url||"");
      return m;
    }
  });

  const uploadSig = async (file: File, key: string, setter: (v:string)=>void) => {
    if (key === "director_signature_url") {
      if (uploadingSig) return;
      setUploadingSig(true);
      try {
        const url = await uploadDirectorSignature(file);
        setter(url);
        await qc.invalidateQueries({ queryKey: ["cms_settings_bulk"] });
        await qc.invalidateQueries({ queryKey: ["cms_branding_sig"] });
        await applyDynamicBranding();
        swal.toast.success("บันทึกลายเซ็นพื้นหลังโปร่งใสแล้ว");
      } catch (error) {
        swal.error(error instanceof Error ? error.message : "บันทึกลายเซ็นไม่สำเร็จ");
      } finally { setUploadingSig(false); }
      return;
    }
    if (file.size > 2*1024*1024) { swal.toast.error("ไฟล์ต้องไม่เกิน 2MB"); return; }
    setUploadingSig(true);
    const ext = file.name.split(".").pop()||"png";
    const path = `signatures/${key}_${Date.now()}.${ext}`;
    const { error: upErr } = await supabase.storage.from("cms-images").upload(path, file, { upsert:true, contentType:file.type });
    if (upErr) { setUploadingSig(false); swal.error(upErr.message); return; }
    const { data } = supabase.storage.from("cms-images").getPublicUrl(path);
    const url = data.publicUrl;
    const { error } = await supabase.from("cms_settings").upsert({ key, value: url } as any, { onConflict:"key" });
    setUploadingSig(false);
    if (error) { swal.error(error.message); return; }
    setter(url); swal.toast.success("อัปโหลดแล้ว");
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const updates = [
        { setting_key: "grade_range_start", setting_value: gradeStart },
        { setting_key: "grade_range_end", setting_value: gradeEnd },
        { setting_key: "terminal_grades", setting_value: JSON.stringify(terminalGrades) },
        { setting_key: "email_domain", setting_value: emailDomain },
      ];
      const { error } = await supabase.from("school_settings").upsert(updates, { onConflict: "setting_key" });
      if (error) throw error;
      swal.toast.success("บันทึกการตั้งค่าเรียบร้อย");
      qc.invalidateQueries({ queryKey: ["school_settings"] });
    } catch (e: any) {
      swal.error(e.message || "บันทึกไม่สำเร็จ");
    }
    setSaving(false);
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <GraduationCap className="w-4 h-4 text-primary" /> ระดับชั้นที่เปิดสอน
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 gap-3 max-w-md">
            <div>
              <Label>เปิดสอนตั้งแต่ระดับ</Label>
              <Select value={gradeStart} onValueChange={setGradeStart}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {ALL_GRADE_LEVELS.map((g) => <SelectItem key={g} value={g}>{g}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label>ถึงระดับ</Label>
              <Select value={gradeEnd} onValueChange={setGradeEnd}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {ALL_GRADE_LEVELS.map((g) => <SelectItem key={g} value={g}>{g}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">ระดับชั้นที่จบการศึกษา (ศิษย์เก่า)</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-xs text-muted-foreground mb-3">
            เลือกระดับชั้นที่ถือว่าจบหลักสูตร เมื่อกด "จบการศึกษาอัตโนมัติ" ระบบจะย้ายนักเรียนในชั้นเหล่านี้ไปเป็นศิษย์เก่า
          </p>
          <div className="flex flex-wrap gap-2">
            {ALL_GRADE_LEVELS.map((g) => (
              <Badge
                key={g}
                variant={terminalGrades.includes(g) ? "default" : "outline"}
                className="cursor-pointer"
                onClick={() =>
                  setTerminalGrades((prev) =>
                    prev.includes(g) ? prev.filter((x) => x !== g) : [...prev, g]
                  )
                }
              >
                {g}
              </Badge>
            ))}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <Mail className="w-4 h-4 text-primary" /> โดเมนอีเมลของโรงเรียน
          </CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-xs text-muted-foreground mb-2">
            กำหนดส่วนท้ายอีเมลสำหรับสร้างบัญชีผู้ใช้ เช่น @bng.ac.th
          </p>
          <Input
            value={emailDomain}
            onChange={(e) => setEmailDomain(e.target.value)}
            placeholder="@bng.ac.th"
            className="max-w-md"
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle className="text-base">ลายเซ็นดิจิทัล + ตราประทับ</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <p className="text-xs text-muted-foreground">อัปโหลดลายเซ็น ผอ. และตราโรงเรียน — จะฝังลงในฟอร์มราชการ (ปพ.5, นร./กสศ.01) อัตโนมัติ</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="border rounded p-3 space-y-2">
              <Label>ลายเซ็น ผอ.</Label>
              {directorSig && <img src={directorSig} alt="sig" className="h-20 object-contain border bg-white" />}
              <Input type="file" accept="image/*" disabled={uploadingSig} onChange={e=> e.target.files?.[0] && uploadSig(e.target.files[0],"director_signature_url", setDirectorSig)} />
            </div>
            <div className="border rounded p-3 space-y-2">
              <Label>ตราประทับโรงเรียน</Label>
              {schoolSeal && <img src={schoolSeal} alt="seal" className="h-20 object-contain border bg-white" />}
              <Input type="file" accept="image/*" disabled={uploadingSig} onChange={e=> e.target.files?.[0] && uploadSig(e.target.files[0],"school_seal_url", setSchoolSeal)} />
            </div>
          </div>
        </CardContent>
      </Card>

      <div className="flex justify-end">
        <Button onClick={handleSave} disabled={saving} size="lg">
          <Save className="w-4 h-4 mr-2" />
          {saving ? "กำลังบันทึก..." : "บันทึกการตั้งค่า"}
        </Button>
      </div>
    </div>
  );
}

export default function SchoolSettingsPage() {
  const { lang } = useLanguage();
  const [sp, setSp] = useSearchParams();
  const { isModuleEnabled, isReady, isPending, error, retry } = useModuleToggles();

  const locationEnabled = isModuleEnabled("school_location");
  const fieldsEnabled = isModuleEnabled("field_visibility");
  const browserShortcutsEnabled = isModuleEnabled("safe_browser");

  const gatedTabs = new Set(["location", "fields", "browser-shortcuts"]);
  const requestedTab = sp.get("tab") || "general";
  const allowedTabs = new Set(["general", "system", "year", "modules", "dashboard-shortcuts"]);
  if (locationEnabled) allowedTabs.add("location");
  if (fieldsEnabled) allowedTabs.add("fields");
  if (browserShortcutsEnabled) allowedTabs.add("browser-shortcuts");

  const waitingForGatedTab = gatedTabs.has(requestedTab) && isPending;
  const errorForGatedTab = gatedTabs.has(requestedTab) && Boolean(error);
  const tab = allowedTabs.has(requestedTab) ? requestedTab : "general";

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-foreground flex items-center gap-2">
          <Settings className="w-6 h-6 text-primary" />
          {lang === "th" ? "ตั้งค่าโรงเรียน" : "School Settings"}
        </h1>
        <p className="text-sm text-muted-foreground">
          {lang === "th"
            ? "รวมการตั้งค่าโรงเรียนทั้งหมดไว้ที่เดียว: ระบบ · ระดับชั้น · ปีการศึกษา · GPS · ฟิลด์ · โมดูล · ปุ่มลัด"
            : "All school-wide settings in one place: system, grades, year, GPS, fields, modules, shortcuts"}
        </p>
      </div>

      <Tabs
        value={tab}
        onValueChange={(v) => {
          if (!allowedTabs.has(v)) return;
          const next = new URLSearchParams(sp);
          next.set("tab", v);
          setSp(next, { replace: true });
        }}
      >
        <TabsList className="flex flex-wrap h-auto">
          <TabsTrigger value="general" className="gap-1">
            <GraduationCap className="w-4 h-4" /> {lang === "th" ? "ทั่วไป" : "General"}
          </TabsTrigger>
          <TabsTrigger value="system" className="gap-1">
            <Server className="w-4 h-4" /> {lang === "th" ? "ระบบ & Cloud" : "System"}
          </TabsTrigger>
          <TabsTrigger value="year" className="gap-1">
            <CalendarDays className="w-4 h-4" /> {lang === "th" ? "ปีการศึกษา" : "Academic Year"}
          </TabsTrigger>
          {locationEnabled && (
            <TabsTrigger value="location" className="gap-1">
              <MapPin className="w-4 h-4" /> {lang === "th" ? "ตำแหน่ง GPS" : "Location"}
            </TabsTrigger>
          )}
          {fieldsEnabled && (
            <TabsTrigger value="fields" className="gap-1">
              <Shield className="w-4 h-4" /> {lang === "th" ? "ฟิลด์โปรไฟล์" : "Field Visibility"}
            </TabsTrigger>
          )}
          <TabsTrigger value="modules" className="gap-1">
            <Power className="w-4 h-4" /> {lang === "th" ? "โมดูล" : "Modules"}
          </TabsTrigger>
          <TabsTrigger value="dashboard-shortcuts" className="gap-1">
            <LayoutDashboard className="w-4 h-4" /> {lang === "th" ? "ปุ่มลัด Dashboard" : "Dashboard Tiles"}
          </TabsTrigger>
          {browserShortcutsEnabled && (
            <TabsTrigger value="browser-shortcuts" className="gap-1">
              <Globe className="w-4 h-4" /> {lang === "th" ? "ปุ่มลัด Browser" : "Browser Tiles"}
            </TabsTrigger>
          )}
        </TabsList>

        {waitingForGatedTab ? (
          <div className="py-12 text-center text-sm text-muted-foreground">กำลังโหลด...</div>
        ) : errorForGatedTab ? (
          <div className="flex min-h-[200px] flex-col items-center justify-center gap-3 text-center" role="alert">
            <p className="text-destructive">ตรวจสอบสถานะการเปิด-ปิดโมดูลไม่สำเร็จ</p>
            <Button variant="outline" onClick={() => { void retry?.(); }}>ลองใหม่</Button>
          </div>
        ) : (
          <>
            <TabsContent value="general" className="mt-4">
              <GeneralSchoolSettings />
            </TabsContent>
            <TabsContent value="system" className="mt-4">
              <SystemSettingsPage />
            </TabsContent>
            <TabsContent value="year" className="mt-4">
              <SemesterSettingsPage />
            </TabsContent>
            {isReady && locationEnabled && (
              <TabsContent value="location" className="mt-4">
                <SchoolLocationPage />
              </TabsContent>
            )}
            {isReady && fieldsEnabled && (
              <TabsContent value="fields" className="mt-4">
                <FieldVisibilityPage />
              </TabsContent>
            )}
            <TabsContent value="modules" className="mt-4">
              <ModuleTogglesPage />
            </TabsContent>
            <TabsContent value="dashboard-shortcuts" className="mt-4">
              <DashboardShortcutsAdminPage />
            </TabsContent>
            {isReady && browserShortcutsEnabled && (
              <TabsContent value="browser-shortcuts" className="mt-4">
                <BrowserShortcutsAdminPage />
              </TabsContent>
            )}
          </>
        )}
      </Tabs>
    </div>
  );
}
