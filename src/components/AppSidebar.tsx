import { Fragment, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { GraduationCap, LayoutDashboard, User, Award, Megaphone, Users, CalendarDays, FolderOpen, FileText, Inbox, Heart, ClipboardList, Shield, BookOpenCheck, Calendar, X, Search, ChevronDown, BriefcaseBusiness, Sun, Recycle, Bell } from "lucide-react";
import { Sidebar, SidebarContent, SidebarHeader, SidebarGroup, SidebarGroupLabel, SidebarGroupContent, SidebarMenu, SidebarMenuItem, SidebarMenuButton, useSidebar } from "@/components/ui/sidebar";
import { SidebarAccountFooter } from "@/components/SidebarAccountFooter";
import { ViewModeSwitcher } from "@/components/ViewModeSwitcher";
import WidgetCustomizer from "@/components/dashboard/WidgetCustomizer";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { useLanguage } from "@/contexts/LanguageContext";
import { useUserRole } from "@/hooks/useUserRole";
import { useSystemSettings } from "@/hooks/useSystemSettings";
import { useModuleToggles } from "@/hooks/useModuleToggles";
import { getModuleKeyForPath } from "@/lib/moduleRegistry";
import { areaUrl, buildWorkAreas, dailyNavigationItems, findWorkArea, visibleWorkAreas, type NavigationItem } from "@/lib/navigation/workAreas";

export function AppSidebar() {
  const { toggleSidebar, setOpenMobile, isMobile } = useSidebar();
  const { lang } = useLanguage();
  const { role, isObserver } = useUserRole();
  const { appName, appShortName, schoolName, schoolLogo } = useSystemSettings();
  const { isModuleEnabled } = useModuleToggles();
  const { pathname } = useLocation();
  const [search, setSearch] = useState("");
  const [closedSections, setClosedSections] = useState<string[]>([]);
  const L = (th: string, en: string) => lang === "th" ? th : en;
  // แสดงชื่อบรืการสั้น ๆ บรรทัดเดียว (เช่น "BNG Smart School") โดยไม่แสดงชื่โรงเรียนยาวซ้ำ
  const brandTitle = (() => {
    const base = ((appName || appShortName || schoolName) || "").replace(/\s+/g, " ").trim();
    const latin = (base.match(/^[A-Za-z0-9][A-Za-z0-9&.,'’+\- ]*/) ?? [""])[0].trim();
    return latin.length >= 3 ? latin : base || "BNG Smart School";
  })();
  const areas = visibleWorkAreas(buildWorkAreas(lang), role, isModuleEnabled, isObserver);
  const activeArea = findWorkArea(areas, pathname);
  type CompactSection = { label: string; icon?: NavigationItem["icon"]; tone?: string; items: { to: string; icon: NavigationItem["icon"]; label: string; tone?: string }[] };
  const renderCompactSidebar = (sections: CompactSection[]) =>
    sections.map((s) => ({
      ...s,
      items: s.items.filter((item) => isModuleEnabled(getModuleKeyForPath(item.to))),
    }));
  const alumniSidebar = renderCompactSidebar([
    {
      label: L("ของฉัน", "My Account"),
      icon: User,
      tone: "academic",
      items: [
        { to: "/dashboard", icon: LayoutDashboard, label: L("หน้าหลัก", "Dashboard") },
        { to: "/dashboard/inbox", icon: Inbox, label: L("กล่องข้อความ", "Inbox") },
        { to: "/dashboard/profile", icon: User, label: L("โปรไฟล์ของฉัน", "My Profile") },
        { to: "/dashboard/portfolio", icon: Award, label: L("ผลงานของฉัน", "Portfolio") },
        { to: "/dashboard/settings/notifications", icon: Bell, label: L("ตั้งค่าการแจ้งเตือน", "Notification Settings") },
      ],
    },
    {
      label: L("โรงเรียน", "School"),
      icon: GraduationCap,
      tone: "general",
      items: [
        { to: "/dashboard/feed", icon: Megaphone, label: L("ฟีดโรงเรียน", "Feed") },
        { to: "/dashboard/members", icon: Users, label: L("สมาชิกโรงเรียน", "Members") },
        { to: "/dashboard/academic/calendar", icon: CalendarDays, label: L("ปฏิทินโรงเรียน", "Calendar") },
        { to: "/dashboard/hub/garbage", icon: Recycle, label: L("ธนาคารขยะ", "Garbage Bank") },
      ],
    },
    {
      label: L("เครื่องมือ", "Tools"),
      icon: FolderOpen,
      tone: "tools",
      items: [
        { to: "/dashboard/my-drive", icon: FolderOpen, label: L("Google Drive ของฉัน", "My Drive") },
        { to: "/dashboard/office", icon: FileText, label: L("ชุดเอกสาร Office", "Office Suite") },
      ],
    },
  ]);

  const parentSidebar = renderCompactSidebar([
    {
      label: L("ของฉัน", "My Account"),
      icon: User,
      tone: "academic",
      items: [
        { to: "/dashboard", icon: LayoutDashboard, label: L("หน้าหลัก", "Dashboard") },
        { to: "/dashboard/inbox", icon: Inbox, label: L("กล่องข้อความ", "Inbox") },
        { to: "/dashboard/profile", icon: User, label: L("โปรไฟล์ของฉัน", "My Profile") },
        { to: "/dashboard/feed", icon: Megaphone, label: L("ฟีดโรงเรียน", "Feed") },
      ],
    },
    {
      label: L("ลูกของฉัน", "My Child"),
      icon: Heart,
      tone: "student",
      items: [
        { to: "/dashboard/student/attendance", icon: ClipboardList, label: L("การมาเรียน", "Attendance") },
        { to: "/dashboard/student/grades", icon: BookOpenCheck, label: L("ผลการเรียน", "Grades") },
        { to: "/dashboard/student/behavior", icon: Shield, label: L("พฤติกรรม", "Behavior") },
        { to: "/dashboard/student/leave", icon: FileText, label: L("ยื่นใบลา", "Leave") },
        { to: "/dashboard/student/health-trend", icon: Heart, label: L("สุขภาพ", "Health") },
        { to: "/dashboard/homework", icon: BookOpenCheck, label: L("การบ้าน", "Homework") },
        { to: "/dashboard/academic/schedule", icon: Calendar, label: L("ตารางเรียน", "Schedule") },
        // Games hidden — backend functions deleted (quota) — restore from git if needed
        // { to: "/dashboard/games", icon: Gamepad2, label: L("เกมฮับ", "Games") },
      ],
    },
    {
      label: L("โรงเรียน", "School"),
      icon: GraduationCap,
      tone: "general",
      items: [
        { to: "/dashboard/academic/calendar", icon: CalendarDays, label: L("ปฏิทินโรงเรียน", "Calendar") },
      ],
    },
    {
      label: L("เครื่องมือ", "Tools"),
      icon: FolderOpen,
      tone: "tools",
      items: [
        { to: "/dashboard/my-drive", icon: FolderOpen, label: L("Google Drive ของฉัน", "My Drive") },
        { to: "/dashboard/office", icon: FileText, label: L("ชุดเอกสาร Office", "Office Suite") },
      ],
    },
  ]);




  // Concise main items

  // เครื่องมือและไฟล์ต่อจากโปรไฟล์ของฉันทุกบทบาท
  const compactBase = role === "parent" ? parentSidebar : role === "alumni" ? alumniSidebar : null;
  const compact = compactBase ? [compactBase[0], ...compactBase.filter(g => g.tone === "tools"), ...compactBase.slice(1).filter(g => g.tone !== "tools")] : null;
  const toolsArea = areas.find(a => a.key === "tools");
  const q = search.trim().toLowerCase();
  const shownAreas = areas.filter(a => `${a.label} ${a.groups.flatMap(g => g.items.map(i => i.title)).join(" ")}`.toLowerCase().includes(q));
  const dailyItems = dailyNavigationItems(areas).filter(i => i.title.toLowerCase().includes(q));
  const searchResults = areas.flatMap(a => a.groups.flatMap(g => g.items))
    .filter((item, index, all) => all.findIndex(i => i.url === item.url) === index)
    .filter(item => `${item.title} ${item.desc ?? ""}`.toLowerCase().includes(q));
  const onNavigate = () => { if (isMobile) setOpenMobile(false); };
  // ส ีประจำเมนู = ส ีของฝ ่ ่ายที่เมนูนั้ นส ั งก ต (เมนูเดี ยวก ั นใน "ใช ้ งานประจำว ั น"
  // ก ็ จะเป ็ นส ีเด ี ยวก ั นก ั บฝ ่ ่ายของม ั น)
  const toneByUrl = new Map<string, string>();
  areas.forEach(a => a.groups.forEach(g => g.items.forEach(i => { if (!toneByUrl.has(i.url)) toneByUrl.set(i.url, a.key); })));
  const menuItem = (item: { to: string; icon: NavigationItem["icon"]; label: string; tone?: string }, active = pathname === item.to) => (
    <Fragment key={item.to}><SidebarMenuItem className={item.tone ? `tone-${item.tone}` : undefined}><SidebarMenuButton asChild isActive={active} tooltip={item.label} className="side-item group/nav relative h-auto min-h-9 gap-2.5 rounded-lg px-2 py-1.5">
      <Link to={item.to} onClick={onNavigate} aria-current={active ? "page" : undefined}>
        <span className="side-chip flex h-6 w-6 shrink-0 items-center justify-center rounded-md"><item.icon className="h-3.5 w-3.5" /></span>
        <span className="min-w-0 flex-1 !whitespace-normal !overflow-visible break-words text-[13.5px] leading-[19px]">{item.label}</span>
      </Link>
    </SidebarMenuButton></SidebarMenuItem>{item.to === "/dashboard/profile" && (!isObserver && role === "admin") && <SidebarMenuItem><WidgetCustomizer sidebar /></SidebarMenuItem>}</Fragment>
  );
  const section = (key: string, label: string, Icon: NavigationItem["icon"], items: { to: string; icon: NavigationItem["icon"]; label: string; active?: boolean; tone?: string }[], tone?: string) => {
    if (!items.length) return null;
    const expanded = Boolean(q) || items.some(item => item.active || item.to === pathname) || !closedSections.includes(key);
    return <SidebarGroup key={key} className={cn("border-t border-sidebar-border/60 px-0 pb-2 pt-2.5", tone && `tone-${tone}`)}>
      <SidebarGroupLabel asChild className="mb-1 h-auto px-0">
        <Button variant="ghost" onClick={() => setClosedSections(current => current.includes(key) ? current.filter(value => value !== key) : [...current, key])} aria-expanded={expanded} aria-controls={`sidebar-section-${key}`} className="side-group-head h-auto min-h-8 w-full justify-start gap-2 rounded-lg px-2 py-1.5 text-[12.5px] font-semibold">
          <span className="side-chip flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px]"><Icon className="h-3 w-3" /></span><span className="min-w-0 flex-1 whitespace-normal text-left">{label}</span><span className="side-count text-[10px] font-normal tabular-nums">{items.length}</span><ChevronDown className={`h-3.5 w-3.5 shrink-0 transition-transform motion-reduce:transition-none ${expanded ? "" : "-rotate-90"}`} />
        </Button>
      </SidebarGroupLabel>
      <SidebarGroupContent id={`sidebar-section-${key}`} hidden={!expanded}><SidebarMenu className="gap-1">{items.map(item => menuItem(item, item.active ?? pathname === item.to))}</SidebarMenu></SidebarGroupContent>
    </SidebarGroup>;
  };
  return <Sidebar side="right" collapsible="offcanvas" className="border-l border-sidebar-border bg-sidebar">
    <SidebarHeader className="gap-2.5 border-b border-sidebar-border/70 px-3 pb-3 pt-3.5">
      <div className="flex items-center gap-2.5"><span className="side-brand-chip flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-sidebar-primary">{schoolLogo ? <img src={schoolLogo} alt="" className="h-full w-full rounded-lg object-cover" /> : <GraduationCap className="h-5 w-5" />}</span><div className="min-w-0 flex-1"><h2 title={appName} className="truncate text-[15px] font-semibold leading-6 !tracking-normal text-sidebar-foreground">{brandTitle}</h2></div><Button variant="ghost" size="icon" onClick={toggleSidebar} aria-label="ซ่อนเมนู" title={L("ซ่อนเมนู", "Hide menu")} className="h-7 w-7 shrink-0 text-sidebar-foreground/50 hover:bg-sidebar-accent hover:text-sidebar-foreground"><X className="h-4 w-4" /></Button></div>
      <div className="side-search relative"><Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-sidebar-foreground/45" /><Input aria-label="ค้นหาเมนู" placeholder={L("ค้นหาเมนู…", "Search menus…")} value={search} onChange={e => setSearch(e.target.value)} className="h-9 rounded-lg border-transparent pl-8 pr-8 text-[12.5px] text-sidebar-foreground placeholder:text-sidebar-foreground/45 focus-visible:ring-0" />{search && <Button variant="ghost" size="icon" aria-label={L("ล้างคำค้น", "Clear search")} onClick={() => setSearch("")} className="absolute right-1 top-1/2 h-7 w-7 -translate-y-1/2 text-sidebar-foreground/60 hover:bg-sidebar-accent hover:text-sidebar-foreground"><X className="h-3.5 w-3.5" /></Button>}</div>
    </SidebarHeader>
    <SidebarContent className="gap-1.5 px-2.5 py-3"><ViewModeSwitcher collapsed={false} />
      {compact ? compact.map((group, index) => section(`compact-${index}`, group.label, group.icon ?? FolderOpen, group.items.filter(i => i.label.toLowerCase().includes(q)), group.tone)) : <>
        <SidebarGroup className="px-0 pb-1.5 pt-0"><SidebarGroupContent><SidebarMenu className="gap-1">{[{ to: "/dashboard", label: L("หน้าหลัก", "Dashboard"), icon: LayoutDashboard, tone: "academic" }, { to: "/dashboard/inbox", label: L("กล่องข้อความ", "Inbox"), icon: Inbox, tone: "teaching" }, { to: "/dashboard/profile", label: L("โปรไฟล์ของฉัน", "My Profile"), icon: User, tone: "academic" }, ...(toolsArea ? [{ to: areaUrl("tools"), label: toolsArea.label, icon: toolsArea.icon, tone: "tools" }] : [])].filter(i => i.label.toLowerCase().includes(q)).map(i => menuItem(i))}</SidebarMenu></SidebarGroupContent></SidebarGroup>
        {q ? section("search", L("ผลการค้นหา", "Search results"), Search, searchResults.map(i => ({ to: i.url, label: i.title, icon: i.icon, tone: toneByUrl.get(i.url) }))) : <>
          {section("daily", L("ใช้งานประจำวัน", "Daily work"), Sun, dailyItems.map(i => ({ to: i.url, label: i.title, icon: i.icon, tone: toneByUrl.get(i.url) })), "daily")}
          {section("departments", L("ฝ่ายงานและบริการ", "Departments & services"), BriefcaseBusiness, shownAreas.filter(a => a.key !== "tools").map(a => ({ to: areaUrl(a.key), label: a.label, icon: a.icon, tone: a.key, active: activeArea?.key === a.key })), "academic")}
        </>}
        {!shownAreas.length && !dailyItems.length && q && ![L("หน้าหลัก", "Dashboard"), L("กล่องข้อความ", "Inbox"), L("โปรไฟล์ของฉัน", "My Profile")].some(label => label.toLowerCase().includes(q)) && <p role="status" className="p-3 text-center text-[12.5px] leading-5 text-sidebar-foreground/60">{L("ไม่พบเมนูที่ตรงกับคำค้น", "No matching menus")}</p>}
      </>}
    </SidebarContent><SidebarAccountFooter />
  </Sidebar>;
}
