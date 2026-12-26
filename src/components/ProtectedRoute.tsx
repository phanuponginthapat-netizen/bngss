import { useEffect } from "react";
import { useUserRole, AppRole } from "@/hooks/useUserRole";
import { Navigate, useLocation } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuthSession } from "@/hooks/useAuthSession";
import SystemLoader from "@/components/SystemLoader";
import { taskLoginUrl } from "@/lib/navigation/taskEntry";
import { Button } from "@/components/ui/button";

interface ProtectedRouteProps {
  children: React.ReactNode;
  allowedRoles?: AppRole[];
  blockObserver?: boolean;
}

const ProtectedRoute = ({ children, allowedRoles, blockObserver }: ProtectedRouteProps) => {
  const { isReady, session } = useAuthSession();
  const { role, realRole, loading, userId, isTeacherAdmin, isObserver, rolesError, retryRoles } = useUserRole();
  const location = useLocation();

  // If a teacher-admin previewing as "teacher" enters an admin-only route,
  // snap the view back to admin so UI capability flags match route access.
  useEffect(() => {
    if (!allowedRoles || !isTeacherAdmin) return;
    const adminOnly = allowedRoles.includes("admin") && !allowedRoles.includes("teacher");
    if (adminOnly && role === "teacher" && realRole === "admin") {
      try {
        window.localStorage.removeItem("view_mode_override");
        window.dispatchEvent(new StorageEvent("storage", { key: "view_mode_override" }));
      } catch {}
    }
  }, [allowedRoles, isTeacherAdmin, role, realRole]);



  // Check if user has linked their account (only matters for OAuth users)
  const { data: profile, isLoading: profileLoading, error: profileError, refetch: retryProfile } = useQuery({
    queryKey: ["profile-link-status", userId],
    enabled: isReady && !!userId,
    queryFn: async () => {
      if (!userId) return null;
      const { data, error } = await supabase
        .from("profiles")
        .select("account_linked, employee_code, student_code")
        .eq("id", userId)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
    staleTime: 60 * 1000,
  });

  if (!isReady || loading || (userId && profileLoading)) {
    return <SystemLoader />;
  }

  if (!session || !userId) {
    return <Navigate to={taskLoginUrl(location.pathname + location.search)} replace />;
  }

  if (rolesError || profileError) {
    return <div className="flex min-h-[300px] flex-col items-center justify-center gap-3" role="alert">
      <p>อ่านข้อมูลบัญชีไม่สำเร็จ คุณยังไม่ได้ออกจากระบบ</p>
      <Button variant="outline" onClick={() => { void retryRoles(); void retryProfile(); }}>ลองใหม่</Button>
    </div>;
  }

  // Admin-level roles bypass account linking requirement
  const isAdminRole = role === "admin" || role === "director";
  const provider = session.user.app_metadata?.provider;
  const needsOauthLinking = provider && provider !== "email";

  // Force account linking only for OAuth users with no linked school record yet.
  const hasCode = Boolean(profile?.employee_code || profile?.student_code);
  const linked = profile?.account_linked === true || hasCode;
  if (!isAdminRole && needsOauthLinking && !linked && !hasCode && location.pathname !== "/link-account") {
    return <Navigate to="/link-account" replace />;
  }

  if (!role) {
    // Allow link-account page even without role
    if (location.pathname === "/link-account") return <>{children}</>;
    // ส่ง reason ไปด้วย เพื่อให้หน้า login ออกจากระบบและแจ้งเตือน แทนการวนกลับมาที่นี่ไม่รู้จบ
    return <Navigate to="/login?reason=no_role" replace />;
  }

  if (blockObserver && isObserver) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] text-center">
        <h2 className="text-2xl font-bold text-destructive mb-2">ไม่มีสิทธิ์เข้าถึง</h2>
        <p className="text-muted-foreground">สิทธิ์ผู้สังเกตการณ์ไม่สามารถเข้าหน้าตั้งค่าผู้ดูแลระบบได้</p>
      </div>
    );
  }

  if (allowedRoles && !allowedRoles.includes(role) && !(realRole && allowedRoles.includes(realRole))) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] text-center">
        <h2 className="text-2xl font-bold text-destructive mb-2">ไม่มีสิทธิ์เข้าถึง</h2>
        <p className="text-muted-foreground">คุณไม่มีสิทธิ์เข้าถึงหน้านี้ กรุณาติดต่อผู้ดูแลระบบ</p>
      </div>
    );
  }

  return <>{children}</>;
};

export default ProtectedRoute;
