import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuthSession } from "@/hooks/useAuthSession";
import { setReadOnly } from "@/lib/readOnlyMode";
import { authRoleRead } from "@/lib/authRoleRead";

export type AppRole =
  | "admin"
  | "teacher"
  | "student"
  | "director"
  | "alumni"
  | "parent"
  | "observer";

const VIEW_MODE_KEY = "view_mode_override";

async function fetchUserRoles(userId: string): Promise<AppRole[]> {
  const { data, error } = await supabase
    .from("user_roles")
    .select("role")
    .eq("user_id", userId);

  return authRoleRead({ data, error }).map((r) => r.role as AppRole);
}

function readOverride(): "admin" | "teacher" | null {
  if (typeof window === "undefined") return null;
  const v = window.localStorage.getItem(VIEW_MODE_KEY);
  return v === "teacher" || v === "admin" ? v : null;
}

/**
 * Central role hook.
 * - `role` = effective role after view-mode override (used across UI)
 * - `realRole` = actual primary role from user_roles
 * - `isObserver` = true if user has the "observer" role (ศน. read-only)
 *   Observer accounts get a secondary "director" role for broad SELECT
 *   visibility; UI role is reported as "director" so sidebar shows all
 *   admin/director sections, and setReadOnly(true) blocks every mutating
 *   HTTP request via a global fetch interceptor.
 */
export function useUserRole() {
  const { isReady, user } = useAuthSession();
  const userId = user?.id ?? null;

  const rolesQuery = useQuery({
    queryKey: ["user-roles", userId],
    enabled: isReady && !!userId,
    queryFn: async () => {
      if (!userId) throw new Error("ไม่พบบัญชีผู้ใช้");
      return fetchUserRoles(userId);
    },
    staleTime: 5 * 60 * 1000,
    retryOnMount: false, // Shared guards must not restart a failed read on every mount.
  });

  const roles: AppRole[] = userId && rolesQuery.isSuccess ? rolesQuery.data : [];
  const isObserver = roles.includes("observer");

  // Toggle the global read-only fetch interceptor whenever observer status changes
  useEffect(() => {
    setReadOnly(isObserver);
  }, [isObserver]);

  // Pick primary role. Observer → director (so RLS-visible + full nav).
  // Priority order matches previous behavior for non-observer accounts.
  const priority: AppRole[] = [
    "admin",
    "director",
    "teacher",
    "parent",
    "student",
    "alumni",
    "observer",
  ];
  const primary = priority.find((r) => roles.includes(r)) ?? null;
  const realRole: AppRole | null = isObserver ? "director" : primary;

  // Detect "teacher who is also admin" for view-mode toggle.
  // Only real teaching positions (ครู/ครูผู้สอน) count — เจ้าหน้าที่/ICT/อุปกรณ์ระบบ
  // with an admin role must not be shown the teacher view toggle.
  const teacherAdminQuery = useQuery({
    queryKey: ["is-teacher-admin", userId],
    enabled: isReady && !!userId && realRole === "admin",
    staleTime: 10 * 60 * 1000,
    queryFn: async () => {
      const { data: personnel } = await supabase
        .from("personnel")
        .select("id, position")
        .eq("user_id", userId!)
        .eq("status", "active")
        .maybeSingle();
      if (!personnel) return false;
      // Real teaching positions always count
      if (["ครู", "ครูผู้สอน"].includes(personnel.position ?? "")) return true;
      // Anyone (e.g. ICT Talent, เจ้าหน้าที่) who actually has teaching
      // periods in the timetable counts as a teacher too
      const { data: latest } = await supabase
        .from("schedules")
        .select("academic_year, semester")
        .eq("teacher_id", personnel.id)
        .order("academic_year", { ascending: false })
        .order("semester", { ascending: false })
        .limit(1);
      const term = latest?.[0];
      if (!term) return false;
      const { count } = await supabase
        .from("schedules")
        .select("id", { count: "exact", head: true })
        .eq("teacher_id", personnel.id)
        .eq("academic_year", term.academic_year)
        .eq("semester", term.semester);
      return (count || 0) > 0;
    },
  });
  const isTeacherAdmin = realRole === "admin" && !!teacherAdminQuery.data;

  const [override, setOverride] = useState<"admin" | "teacher" | null>(readOverride);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === VIEW_MODE_KEY) setOverride(readOverride());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const role: AppRole | null =
    isTeacherAdmin && override === "teacher" ? "teacher" : realRole;

  const loading = !isReady || (!!userId && rolesQuery.isPending);

  const isAdmin = role === "admin";
  const isDirector = role === "director";
  const isTeacher = role === "teacher";
  const isStudent = role === "student";
  const isAlumni = role === "alumni";
  const isParent = role === "parent";

  // Real capability flags (independent of view-mode override).
  // Use these for security-critical UI gates so a teacher-admin previewing
  // as "teacher" doesn't lose admin controls that the DB would still permit.
  const hasAdminPower = roles.includes("admin");
  const hasDirectorPower = roles.includes("director") || isObserver;

  return {
    role,
    realRole,
    isTeacherAdmin,
    loading,
    rolesError: rolesQuery.error,
    retryRoles: rolesQuery.refetch,
    userId,
    isAdmin,
    isDirector,
    isTeacher,
    isStudent,
    isAlumni,
    isParent,
    isObserver,
    readOnly: isObserver,
    hasAdminPower,
    hasDirectorPower,
    // Backward compat (always false now)
    isSuperAdmin: false,
    isAreaAdmin: false,
    isSchoolAdmin: false,
  };
}

