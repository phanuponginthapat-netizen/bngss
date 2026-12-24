// Temporary read-only bridge: pulls exact-timestamp student scans from the retired
// Lovable Cloud backend (kiosk-api/receipt-state) into this Supabase project until
// every kiosk and staff browser has moved over. Never mutates the source backend,
// never saves expiring URLs, and never fabricates missing scan_time values.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { corsHeaders } from "../_shared/cors.ts";
import { requireCronOrAdmin } from "../_shared/requireCron.ts";
import { recordInvocationMeter } from "../_shared/driveFileStore.ts";

const DEFAULT_LEGACY_API = "https://dlkyxvhnnffblerwedjz.supabase.co/functions/v1/kiosk-api/receipt-state";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const cors = {
  ...corsHeaders,
  "Access-Control-Allow-Headers": `${corsHeaders["Access-Control-Allow-Headers"] ?? "authorization, x-client-info, apikey, content-type"}, x-cron-secret`,
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

function bangkokDateOf(iso: string): string | null {
  const dt = new Date(iso);
  if (!Number.isFinite(dt.getTime())) return null;
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok" }).format(dt);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  const denied = await requireCronOrAdmin(req, cors);
  if (denied) return denied;

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) return json({ error: "missing backend env" }, 500);

  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
  await recordInvocationMeter(admin, 1);

  const legacyUrl = (Deno.env.get("LEGACY_KIOSK_API_URL") || DEFAULT_LEGACY_API).trim();
  const { data: devices, error: devErr } = await admin
    .from("kiosk_devices")
    .select("device_id, device_key")
    .eq("is_active", true)
    .not("device_key", "is", null)
    .order("last_seen_at", { ascending: false })
    .limit(5);
  if (devErr) return json({ error: devErr.message }, 500);

  const keys = (devices ?? []).map((d: any) => String(d.device_key || "").trim()).filter(Boolean);
  if (keys.length === 0) {
    return json({ ok: true, skipped: true, reason: "no_device_keys" });
  }

  let payload: any = null;
  let lastStatus = 0;
  for (const key of keys) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        const res = await fetch(legacyUrl, {
          method: "GET",
          headers: { "x-device-key": key },
          signal: controller.signal,
        });
        lastStatus = res.status;
        if (res.ok) {
          payload = await res.json();
          break;
        }
        // Auth failure means this key is no longer accepted; try the next device key.
        if (res.status === 401 || res.status === 403) continue;
        // 404/410/5xx means the legacy backend is retired or temporarily down — stop quietly.
        return json({ ok: true, skipped: true, reason: "legacy_unavailable", status: res.status });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return json({
        ok: true,
        skipped: true,
        reason: "legacy_unreachable",
        detail: String((err as Error)?.name || "fetch_error"),
      });
    }
  }

  if (!payload || typeof payload !== "object") {
    return json({ ok: true, skipped: true, reason: "legacy_auth_rejected", status: lastStatus });
  }

  const scanDate = typeof payload.scan_date === "string" && DATE_RE.test(payload.scan_date)
    ? payload.scan_date
    : null;
  const items: any[] = Array.isArray(payload.items) ? payload.items : [];
  const scans: any[] = Array.isArray(payload.scans) ? payload.scans : [];

  const candidates = items
    .filter((item) =>
      item?.person_type === "student" &&
      typeof item.receipt_id === "string" && UUID_RE.test(item.receipt_id) &&
      typeof item.student_id === "string" && UUID_RE.test(item.student_id) &&
      typeof item.scanned_at === "string" && bangkokDateOf(item.scanned_at) !== null
    )
    .map((item) => ({
      id: item.receipt_id,
      student_id: item.student_id,
      scan_date: bangkokDateOf(item.scanned_at)!,
      scan_time: new Date(item.scanned_at).toISOString(),
      scan_type: item.direction === "out" ? "exit" : "entry",
      device_label: String(item.device_name || "legacy-sync").slice(0, 120),
      entry_method: "face",
      captured_face_url: null,
      confidence: null,
    }));

  let inserted = 0;
  let skippedUnknownStudent = 0;
  if (candidates.length > 0) {
    const candidateIds = candidates.map((c) => c.id);
    const studentIds = [...new Set(candidates.map((c) => c.student_id))];
    const [{ data: existingRows, error: exErr }, { data: validStudents, error: stErr }] = await Promise.all([
      admin.from("face_scan_logs").select("id").in("id", candidateIds),
      admin.from("students").select("id").in("id", studentIds),
    ]);
    if (exErr) return json({ error: exErr.message }, 500);
    if (stErr) return json({ error: stErr.message }, 500);

    const existingIds = new Set((existingRows ?? []).map((r: any) => r.id));
    const studentSet = new Set((validStudents ?? []).map((s: any) => s.id));
    const toInsert = candidates.filter((c) => {
      if (!studentSet.has(c.student_id)) {
        skippedUnknownStudent++;
        return false;
      }
      return !existingIds.has(c.id);
    });

    if (toInsert.length > 0) {
      const { error: insErr } = await admin
        .from("face_scan_logs")
        .upsert(toInsert, { onConflict: "id", ignoreDuplicates: true });
      if (insErr) return json({ error: insErr.message }, 500);
      inserted = toInsert.length;
    }
  }

  let missingWithoutTimestamp = 0;
  if (scanDate && scans.length > 0) {
    const legacyKeys = new Set(
      scans
        .filter((s) => typeof s?.student_id === "string" && UUID_RE.test(s.student_id))
        .map((s) => `${s.student_id}:${s.direction === "out" ? "out" : "in"}`),
    );
    const presentKeys = new Set<string>();
    for (let from = 0; ; from += 500) {
      const { data, error } = await admin
        .from("face_scan_logs")
        .select("student_id, scan_type")
        .eq("scan_date", scanDate)
        .in("scan_type", ["entry", "assembly", "exit"])
        .order("id")
        .range(from, from + 499);
      if (error) return json({ error: error.message }, 500);
      for (const r of data ?? []) {
        presentKeys.add(`${r.student_id}:${r.scan_type === "exit" ? "out" : "in"}`);
      }
      if (!data || data.length < 500) break;
    }
    for (const k of legacyKeys) {
      if (!presentKeys.has(k)) missingWithoutTimestamp++;
    }
  }

  if (inserted > 0 || missingWithoutTimestamp > 0) {
    console.log(
      `[sync-legacy-scans] date=${scanDate} inserted=${inserted} missing_no_ts=${missingWithoutTimestamp} legacy_total=${scans.length}`,
    );
  }

  return json({
    ok: true,
    scan_date: scanDate,
    items_seen: candidates.length,
    inserted,
    skipped_unknown_student: skippedUnknownStudent,
    legacy_scans_total: scans.length,
    missing_without_timestamp: missingWithoutTimestamp,
  });
});
