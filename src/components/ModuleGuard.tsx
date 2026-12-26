import { useEffect, useMemo, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useModuleToggles } from "@/hooks/useModuleToggles";
import { getModuleKeyForPath, MODULES } from "@/lib/moduleRegistry";
import ModuleLoader from "@/components/ModuleLoader";
import { Button } from "@/components/ui/button";

/**
 * Disabled modules are fully hidden: any direct link to them is redirected
 * silently, and every in-page link pointing at them is hidden via CSS.
 * Wraps route content inside DashboardLayout so disabled pages never mount.
 */
export function ModuleGuard({ children }: { children?: ReactNode }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { isModuleEnabled, disabledKeys, isReady, isPending, error, retry } = useModuleToggles();
  const routeKey = getModuleKeyForPath(pathname);
  const isDisabled = Boolean(routeKey && isReady && !isModuleEnabled(routeKey));

  useEffect(() => {
    if (isDisabled) navigate("/dashboard", { replace: true });
  }, [isDisabled, navigate]);

  const css = useMemo(() => {
    const sel: string[] = [];
    for (const m of MODULES) {
      if (!disabledKeys.has(m.key)) continue;
      for (const p of m.urlPrefixes) {
        sel.push(`a[href="${p}"]`, `a[href^="${p}/"]`, `a[href^="${p}?"]`);
      }
    }
    return sel.length ? `${sel.join(",")}{display:none!important}` : "";
  }, [disabledKeys]);

  const styleEl = css ? <style data-module-guard>{css}</style> : null;

  if (routeKey && isPending) {
    return (
      <>
        {styleEl}
        <ModuleLoader />
      </>
    );
  }

  if (routeKey && error) {
    return (
      <>
        {styleEl}
        <div className="flex min-h-[300px] flex-col items-center justify-center gap-3 text-center" role="alert">
          <p className="text-destructive">ตรวจสอบสถานะการเปิด-ปิดโมดูลไม่สำเร็จ</p>
          <Button variant="outline" onClick={() => { void retry?.(); }}>ลองใหม่</Button>
        </div>
      </>
    );
  }

  if (isDisabled) {
    return styleEl;
  }

  return (
    <>
      {styleEl}
      {children}
    </>
  );
}
