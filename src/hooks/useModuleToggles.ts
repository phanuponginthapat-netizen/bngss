import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";

const QUERY_KEY = ["module-toggles", "disabled_modules"];

async function fetchDisabled(): Promise<Set<string>> {
  const { data, error } = await supabase
    .from("school_settings")
    .select("setting_value")
    .eq("setting_key", "disabled_modules")
    .maybeSingle();
  if (error) throw error;
  if (!data?.setting_value) return new Set();
  const raw = typeof data.setting_value === "string"
    ? JSON.parse(data.setting_value)
    : data.setting_value;
  if (!Array.isArray(raw)) {
    throw new Error("Invalid disabled_modules setting format");
  }
  return new Set(raw.filter((x): x is string => typeof x === "string"));
}

export function useModuleToggles() {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: QUERY_KEY,
    queryFn: fetchDisabled,
    staleTime: 5 * 60_000,
  });

  // Realtime: refresh when admin changes the setting
  useEffect(() => {
    const ch = supabase
      .channel(`module-toggles-rt-${Math.random().toString(36).slice(2)}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "school_settings", filter: "setting_key=eq.disabled_modules" },
        () => qc.invalidateQueries({ queryKey: QUERY_KEY }),
      )
      .subscribe();
    return () => { supabase.removeChannel(ch); };
  }, [qc]);

  const set = query.data ?? new Set<string>();
  return {
    disabledKeys: set,
    isReady: query.isSuccess,
    isPending: query.isPending,
    isError: query.isError,
    error: query.error,
    retry: query.refetch,
    isModuleEnabled: (key?: string | null) => {
      if (!key) return true;
      if (!query.isSuccess) return false;
      return !set.has(key);
    },
  };
}

export async function saveDisabledModules(keys: string[]) {
  const payload = JSON.stringify(Array.from(new Set(keys)));
  const { error } = await supabase
    .from("school_settings")
    .upsert(
      { setting_key: "disabled_modules", setting_value: payload, updated_at: new Date().toISOString() },
      { onConflict: "setting_key" },
    );
  if (error) throw error;
}
