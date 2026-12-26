import { Suspense, ComponentType, LazyExoticComponent } from "react";
import { useSearchParams } from "react-router-dom";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { LucideIcon } from "lucide-react";
import { useUserRole, type AppRole } from "@/hooks/useUserRole";
import { useModuleToggles } from "@/hooks/useModuleToggles";

export type HubTab = {
  key: string;
  label: string;
  icon: LucideIcon;
  Component: LazyExoticComponent<ComponentType<any>> | ComponentType<any>;
  roles?: AppRole[];
  moduleKey?: string;
  hideForObserver?: boolean;
};

type Props = {
  title: string;
  subtitle?: string;
  icon: LucideIcon;
  tabs: HubTab[];
};

export default function TabHubPage({ title, subtitle, icon: Icon, tabs }: Props) {
  const [sp, setSp] = useSearchParams();
  const { role, realRole, isObserver, loading: roleLoading } = useUserRole();
  const { isModuleEnabled, isPending: modulesPending, error: modulesError, retry: retryModules } = useModuleToggles();
  const effectiveRole = role ?? realRole;
  const hasModuleGatedTab = tabs.some((t) => Boolean(t.moduleKey));

  const visibleTabs = tabs.filter((t) => {
    if (t.hideForObserver && isObserver) return false;
    if (t.roles && (!effectiveRole || !t.roles.includes(effectiveRole))) return false;
    if (t.moduleKey && !isModuleEnabled(t.moduleKey)) return false;
    return true;
  });

  const requested = sp.get("tab");
  const active = visibleTabs.some((t) => t.key === requested)
    ? requested!
    : visibleTabs[0]?.key ?? "";

  const setTab = (v: string) => {
    if (!visibleTabs.some((t) => t.key === v)) return;
    const next = new URLSearchParams(sp);
    next.set("tab", v);
    setSp(next, { replace: true });
  };

  if (roleLoading || (hasModuleGatedTab && modulesPending)) {
    return (
      <div className="space-y-4">
        <div>
          <h1 className="text-2xl font-bold text-foreground flex items-center gap-2">
            <Icon className="w-6 h-6 text-primary" />
            {title}
          </h1>
          {subtitle && <p className="text-sm text-muted-foreground">{subtitle}</p>}
        </div>
        <div className="text-center py-12 text-muted-foreground text-sm">กำลังโหลด...</div>
      </div>
    );
  }

  if (hasModuleGatedTab && modulesError) {
    return (
      <div className="space-y-4">
        <div>
          <h1 className="text-2xl font-bold text-foreground flex items-center gap-2">
            <Icon className="w-6 h-6 text-primary" />
            {title}
          </h1>
          {subtitle && <p className="text-sm text-muted-foreground">{subtitle}</p>}
        </div>
        <div className="flex min-h-[240px] flex-col items-center justify-center gap-3 text-center" role="alert">
          <p className="text-destructive">ตรวจสอบสถานะการเปิด-ปิดโมดูลไม่สำเร็จ</p>
          <Button variant="outline" onClick={() => { void retryModules?.(); }}>ลองใหม่</Button>
        </div>
      </div>
    );
  }

  if (visibleTabs.length === 0) {
    return (
      <div className="space-y-4">
        <div>
          <h1 className="text-2xl font-bold text-foreground flex items-center gap-2">
            <Icon className="w-6 h-6 text-primary" />
            {title}
          </h1>
          {subtitle && <p className="text-sm text-muted-foreground">{subtitle}</p>}
        </div>
        <div className="flex flex-col items-center justify-center min-h-[240px] text-center">
          <h2 className="text-xl font-bold text-destructive mb-2">ไม่มีสิทธิ์เข้าถึง</h2>
          <p className="text-muted-foreground">ไม่มีแท็บที่เปิดใช้งานหรือคุณไม่มีสิทธิ์เข้าถึงหน้านี้</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold text-foreground flex items-center gap-2">
          <Icon className="w-6 h-6 text-primary" />
          {title}
        </h1>
        {subtitle && <p className="text-sm text-muted-foreground">{subtitle}</p>}
      </div>

      <Tabs value={active} onValueChange={setTab}>
        <TabsList className="flex flex-wrap h-auto justify-start">
          {visibleTabs.map((t) => (
            <TabsTrigger key={t.key} value={t.key} className="gap-1.5">
              <t.icon className="w-4 h-4" />
              <span>{t.label}</span>
            </TabsTrigger>
          ))}
        </TabsList>

        {visibleTabs.map((t) => {
          const C = t.Component;
          return (
            <TabsContent key={t.key} value={t.key} className="mt-4">
              <Suspense
                fallback={
                  <div className="text-center py-12 text-muted-foreground text-sm">
                    กำลังโหลด...
                  </div>
                }
              >
                <C />
              </Suspense>
            </TabsContent>
          );
        })}
      </Tabs>
    </div>
  );
}
