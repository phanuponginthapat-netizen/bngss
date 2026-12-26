import { useEffect, useState } from "react";
import { Outlet, useNavigate, Link, useLocation } from "react-router-dom";
import { SidebarProvider, useSidebar } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/AppSidebar";
import { ModuleGuard } from "@/components/ModuleGuard";
import { LanguageToggle } from "@/components/LanguageToggle";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { supabase } from "@/integrations/supabase/client";
import { useLanguage } from "@/contexts/LanguageContext";
import { useUserRole } from "@/hooks/useUserRole";
import { LogOut, User, Settings, Shield, Inbox, PanelLeft, MoreVertical, GraduationCap } from "lucide-react";
import NotificationDropdown from "@/components/NotificationDropdown";
import { toast } from "sonner";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { useSystemSettings } from "@/hooks/useSystemSettings";
import { useGlobalRealtime } from "@/hooks/useGlobalRealtime";
import { useIdlePrefetch } from "@/hooks/useIdlePrefetch";
import { useLinkPreload } from "@/hooks/useLinkPreload";
import FirstLoginSetup from "@/pages/FirstLoginSetup";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import BackButton from "@/components/BackButton";
import { MobileBottomNav } from "@/components/mobile";
import EnablePushBanner from "@/components/EnablePushBanner";
import ObserverBanner from "@/components/ObserverBanner";
import { useAuthSession } from "@/hooks/useAuthSession";
// CommandPalette removed to prevent cross-role access via global search
import NotificationHighlightScroller from "@/components/NotificationHighlightScroller";
import OfflineIndicator from "@/components/OfflineIndicator";
import PWAInstallButton from "@/components/PWAInstallButton";
import AiChatBubble from "@/components/ai/AiChatBubble";
import { useIdleLogout } from "@/hooks/useIdleLogout";
import { useSessionKeepAlive } from "@/hooks/useSessionKeepAlive";
import { useRadixOverlayCleanup } from "@/hooks/useRadixOverlayCleanup";
import { useForceLogoutListener } from "@/hooks/useForceLogoutListener";
import OnboardingTour from "@/components/OnboardingTour";
import { resolveProfileImageUrl } from "@/lib/profileImageUrl";
import HeaderClock from "@/components/HeaderClock";
import DarkModeToggle from "@/components/DarkModeToggle";
import SystemLoader from "@/components/SystemLoader";
import ModuleLoader from "@/components/ModuleLoader";
import WorkAreaBreadcrumb from "@/components/WorkAreaBreadcrumb";
import { Suspense } from "react";

/** ปุ่ม avatar ที่ toggle sidebar (แทน dropdown เดิม) */
function AvatarSidebarToggle({ avatarUrl, fullName, userEmail }: { avatarUrl: string | null; fullName: string; userEmail: string }) {
  const { toggleSidebar, state, isMobile, openMobile } = useSidebar();
  const { lang } = useLanguage();
  const isOpen = isMobile ? openMobile : state === "expanded";
  const aria = isOpen
    ? (lang === "th" ? "ซ่อนแถบเมนู" : "Hide sidebar")
    : (lang === "th" ? "แสดงแถบเมนู" : "Show sidebar");
  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={toggleSidebar}
      aria-label={aria}
      aria-expanded={isOpen}
      title={fullName || userEmail}
      data-tour="avatar-toggle"
      className="h-9 w-9 rounded-full p-0 hover:bg-card shrink-0"
    >
      {avatarUrl ? (
        <img src={avatarUrl} alt="" className="w-8 h-8 rounded-full object-cover ring-2 ring-primary/30" />
      ) : (
        <span className="w-8 h-8 rounded-full bg-primary/10 ring-2 ring-primary/30 flex items-center justify-center">
          <User className="w-4 h-4 text-primary" />
        </span>
      )}
    </Button>
  );
}


const DashboardLayout = () => {
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => { window.scrollTo({ top: 0, behavior: "instant" }); }, [location.pathname]);
  const { t, lang } = useLanguage();
  const { isReady, session } = useAuthSession();
  const [userEmail, setUserEmail] = useState("");
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [fullName, setFullName] = useState("");
  const [needsSetup, setNeedsSetup] = useState<boolean | null>(null);
  const [studentClassroom, setStudentClassroom] = useState<string | null>(null);
  const { role, userId, loading: roleLoading, rolesError, retryRoles } = useUserRole();
  const { appName, schoolLogo } = useSystemSettings();
  useGlobalRealtime();
  useIdlePrefetch();
  useLinkPreload();
  useForceLogoutListener({ userId, role, classroom: studentClassroom });
  // ออกจากระบบอัตโนมัติเมื่อไม่มีการใช้งาน 2 ชม. (เฉพาะ desktop browser — ยกเว้น PWA/มือถือ/kiosk)
  useIdleLogout(!!session);
  // รักษา session ให้อยู่รอดบนมือถือ/PWA — refresh token เมื่อกลับมา visible + reconnect realtime
  useSessionKeepAlive(!!session);
  // กวาด pointer-events / scroll-lock ที่ Radix ทิ้งค้างตอน navigate ระหว่างที่ overlay เปิด
  useRadixOverlayCleanup();
  // FCM: ถ้า token ตอนแอปเปิดก่อนล็อกอิน ให้บันทึกทันทีที่เข้า dashboard
  useEffect(() => {
    if (!userId) {
      // Do not leave the whole dashboard on an endless loading screen when
      // the session has no matching profile/role. ProtectedRoute will send
      // the user back to login with a visible result.
      if (isReady && !roleLoading) setNeedsSetup(false);
      return;
    }
    import("@/lib/fcmPush").then(({ flushPendingFcmToken }) => flushPendingFcmToken()).catch(() => {});
  }, [userId]);

  // load classroom for students so force-logout broadcasts can target class
  useEffect(() => {
    if (!userId || role !== "student") { setStudentClassroom(null); return; }
    supabase
      .from("students")
      .select("classrooms!students_classroom_id_fkey(name)")
      .eq("auth_user_id", userId)
      .maybeSingle()
      .then(({ data }) => {
        setStudentClassroom((data as any)?.classrooms?.name ?? null);
      });
  }, [userId, role, isReady, roleLoading]);


  useEffect(() => {
    if (!isReady) return;
    if (!session) {
      navigate("/login", { replace: true });
      return;
    }
    setUserEmail(session.user.email || "");
  }, [isReady, session, navigate]);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    // Admin / alumni are exempt from first-login setup,
    // but still need profile data (avatar + name) loaded for the header.
    const exempt = role === "admin" || role === "director" || role === "alumni";
    if (exempt) {
      setNeedsSetup(false);
      supabase
        .from("profiles")
        .select("avatar_url, first_name, last_name, nickname")
        .eq("id", userId)
        .maybeSingle()
        .then(async ({ data }) => {
          if (data) {
            setAvatarUrl(await resolveProfileImageUrl(data.avatar_url));
            const name = data.first_name ? (data.nickname ? `${data.first_name} (${data.nickname})` : data.first_name) : (data.nickname || "");
            setFullName(name || "");
          }
        });
      return;
    }

    // Check if first login setup is needed
    const checkFirstLogin = async () => {
      try {
        const { data: profile, error: profileError } = await supabase
          .from("profiles")
          .select("avatar_url, first_name, last_name, nickname, pdpa_accepted_at")
          .eq("id", userId)
          .maybeSingle();
        if (profileError) throw profileError;
        if (cancelled) return;

        if (profile) {
          setAvatarUrl(await resolveProfileImageUrl(profile.avatar_url));
          if (cancelled) return;
          const name = profile.first_name ? (profile.nickname ? `${profile.first_name} (${profile.nickname})` : profile.first_name) : (profile.nickname || "");
          setFullName(name || "");

          // Setup needed if: missing name or no PDPA consent (no forced password)
          const needsName = !profile.first_name;
          const needsPdpa = !(profile as any).pdpa_accepted_at;
          if (needsName || needsPdpa) {
            const { data: setting, error: settingError } = await supabase
              .from("school_settings")
              .select("setting_value")
              .eq("setting_key", `first_login_done_${userId}`)
              .maybeSingle();
            if (settingError) throw settingError;
            if (cancelled) return;
            setNeedsSetup(needsPdpa || !setting?.setting_value);
          } else {
            setNeedsSetup(false);
          }
        } else {
          setNeedsSetup(true);
        }
      } catch (error) {
        console.error("Unable to check first-login setup", error);
        // Profile setup must not block the entire authenticated application.
        if (!cancelled) setNeedsSetup(false);
      }
    };
    
    void checkFirstLogin();
    return () => { cancelled = true; };
  }, [userId, role]);

  const handleLogout = async () => {
    try {
      const { logAudit } = await import("@/lib/auditLog");
      await logAudit({ action: "logout" });
    } catch {}
    await supabase.auth.signOut();
    navigate("/login");
  };

  const roleBadgeMap: Record<string, { label: string; variant: "default" | "secondary" | "outline" | "destructive" }> = {
    admin: { label: lang === "th" ? "ผู้ดูแลระบบ" : "Admin", variant: "destructive" },
    director: { label: lang === "th" ? "ผู้อำนวยการ" : "Director", variant: "default" },
    teacher: { label: lang === "th" ? "ครู" : "Teacher", variant: "secondary" },
    student: { label: lang === "th" ? "นักเรียน" : "Student", variant: "outline" },
    alumni: { label: lang === "th" ? "ศิษย์เก่า" : "Alumni", variant: "outline" },
    
  };

  if (isReady && session && rolesError) {
    return <div className="flex min-h-screen flex-col items-center justify-center gap-3" role="alert">
      <p>อ่านข้อมูลบัญชีไม่สำเร็จ คุณยังไม่ได้ออกจากระบบ</p>
      <Button variant="outline" onClick={() => { void retryRoles(); }}>ลองใหม่</Button>
    </div>;
  }

  if (!isReady || roleLoading || (!!userId && !!role && needsSetup === null)) {
    return <SystemLoader />;
  }

  if (needsSetup && userId && role !== "admin" && role !== "director" && role !== "alumni") {
    return (
      <FirstLoginSetup
        userId={userId}
        onComplete={() => {
          setNeedsSetup(false);
          // Refresh profile data
          supabase
            .from("profiles")
            .select("avatar_url, first_name, last_name, nickname")
            .eq("id", userId)
            .maybeSingle()
            .then(async ({ data }) => {
              if (data) {
                setAvatarUrl(await resolveProfileImageUrl(data.avatar_url));
                const name = data.first_name ? (data.nickname ? `${data.first_name} (${data.nickname})` : data.first_name) : (data.nickname || "");
                setFullName(name || "");
              }
            });
        }}
      />
    );
  }

  const badge = role ? roleBadgeMap[role] : null;

  return (
    <SidebarProvider>
      <div className="mobile-app-shell flex min-h-screen min-h-[100svh] w-full bg-background">
        <main className="flex-1 flex flex-col min-w-0">

          <header
            className="mobile-app-header sticky top-0 z-40 flex items-center gap-2 sm:gap-3 border-b border-border/40 bg-card/80 backdrop-blur-xl px-2 sm:px-6 shrink-0 shadow-[0_1px_20px_-8px_hsl(var(--primary)/0.15)]"
            style={{
              paddingTop: "env(safe-area-inset-top)",
              paddingLeft: "max(env(safe-area-inset-left), 0.5rem)",
              paddingRight: "max(env(safe-area-inset-right), 0.5rem)",
              minHeight: "calc(3.5rem + env(safe-area-inset-top))",
            }}
          >



            {location.pathname !== "/dashboard" && (
              <BackButton />
            )}
            <Link to="/dashboard" className="md:hidden flex min-w-0 flex-1 items-center gap-2 font-semibold" aria-label={appName}>
              {schoolLogo ? (
                <img src={schoolLogo} alt="" className="h-8 w-8 shrink-0 rounded-md object-contain" />
              ) : (
                <GraduationCap className="h-7 w-7 shrink-0 text-primary" aria-hidden />
              )}
              <span className="truncate text-sm">{appName}</span>
            </Link>

            {/* Desktop brand lockup — CMS logo + school name */}
            <Link
              to="/dashboard"
              className="hidden md:flex items-center gap-3 ml-1 pl-2 pr-4 py-1.5 rounded-2xl group relative overflow-hidden"
              aria-label={appName}
            >
              {/* soft gradient wash */}
              <span
                aria-hidden
                className="absolute inset-0 opacity-70 group-hover:opacity-100 transition-opacity"
                style={{
                  background:
                    "linear-gradient(120deg, hsl(var(--primary)/0.12), hsl(var(--accent)/0.10) 55%, transparent)",
                }}
              />
              {/* logo puck */}
              <span className="relative flex items-center justify-center w-10 h-10 rounded-xl bg-card shadow-[0_4px_16px_-6px_hsl(var(--primary)/0.45)] ring-1 ring-primary/20 overflow-hidden">
                {schoolLogo ? (
                  <img
                    src={schoolLogo}
                    alt=""
                    className="w-9 h-9 object-contain"
                    draggable={false}
                    onContextMenu={(e) => e.preventDefault()}
                  />
                ) : (
                  <span className="w-9 h-9 rounded-lg gradient-primary" aria-hidden />
                )}
              </span>
              {/* text lockup */}
              <span className="relative flex flex-col leading-tight">
                <span
                  className="text-[15px] font-bold tracking-tight whitespace-nowrap"
                  style={{
                    backgroundImage:
                      "linear-gradient(90deg, hsl(var(--primary)), hsl(var(--accent)))",
                    WebkitBackgroundClip: "text",
                    WebkitTextFillColor: "transparent",
                  }}
                >
                  {appName}
                </span>
                <span className="text-[11px] font-medium text-muted-foreground/80 tracking-wide whitespace-nowrap">
                  {lang === "th" ? "ระบบบริหารจัดการโรงเรียนอัจฉริยะ" : "Smart School Management"}
                </span>
              </span>
            </Link>




            <div className="hidden flex-1 md:block" />
            <div className="mobile-header-actions flex shrink-0 items-center gap-1 rounded-full bg-muted/40 border border-border/50 px-1 py-1 backdrop-blur-sm">
              <div className="hidden items-center gap-1 md:flex">
              <HeaderClock />
              <span className="w-px h-6 bg-border/60 mx-1 hidden md:block" />
              <OfflineIndicator />
              <PWAInstallButton />
              <LanguageToggle />
              <DarkModeToggle />
              </div>
              <NotificationDropdown />

              <AvatarSidebarToggle avatarUrl={avatarUrl} fullName={fullName} userEmail={userEmail} />
              <DropdownMenu>
                <DropdownMenuTrigger asChild><Button variant="ghost" size="icon" className="md:hidden" aria-label={lang === "th" ? "ตัวเลือกแอป" : "App options"}><MoreVertical className="h-5 w-5" /></Button></DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56">
                  <DropdownMenuLabel>{lang === "th" ? "ตัวเลือกแอป" : "App options"}</DropdownMenuLabel>
                  <div className="flex items-center justify-around border-y py-2"><LanguageToggle /><DarkModeToggle /><OfflineIndicator /></div>
                  <DropdownMenuItem onSelect={() => navigate("/dashboard/settings/notifications")}><Settings className="mr-2 h-4 w-4" />{lang === "th" ? "ตั้งค่าการแจ้งเตือน" : "Notification settings"}</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </header>
          <div
            className="mobile-app-content flex-1 min-w-0 overflow-x-hidden p-3 sm:p-6 pb-[calc(env(safe-area-inset-bottom)+7rem)] md:pb-6"
            style={{ scrollPaddingBottom: "calc(env(safe-area-inset-bottom) + 6rem)" }}
          >

            <EnablePushBanner />
            <ObserverBanner />
            <ErrorBoundary label="DashboardContent">
              <ModuleGuard>
                <NotificationHighlightScroller />
                <WorkAreaBreadcrumb />
                <div key={location.pathname} className="animate-fade-in-up">
                  <Suspense fallback={<ModuleLoader />}>
                    <Outlet />
                  </Suspense>
                </div>
              </ModuleGuard>
            </ErrorBoundary>

          </div>
          <MobileBottomNav />
          <AiChatBubble />
        </main>
        <AppSidebar />
        {/* CommandPalette disabled — global search removed for access-control safety */}
        <OnboardingTour />
      </div>
    </SidebarProvider>
  );
};

export default DashboardLayout;
