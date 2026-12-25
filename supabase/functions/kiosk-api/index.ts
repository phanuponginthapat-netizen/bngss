// ConnextedScan kiosk agent API — จุดเชื่อมระหว่างโปรแกรมสแกนหน้าในเครื่องกับระบบ BNGSS
// เส้นทางย่อย (ต่อท้าย /kiosk-api): /sync /attendance /embeddings /alert /visitor
//                                   /door-command /power-command /live /ping
//                                   /content /recent /today-stats (หน้าจอสแกนดึง CMS/หลังบ้าน)
// รับรองเครื่องด้วย header: x-device-key  (ดูรหัสเครื่องได้ที่หน้า "ตั้งค่าคีออส")
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { validateJpegSnapshot } from "../_shared/uploadValidation.ts";
import { scanTimestamp } from "../_shared/scanTimestamp.ts";
import { scanReceipt } from "../_shared/scanReceipt.ts";
import { scanLiveCounts } from "../_shared/scanLiveCounts.ts";
import { corsHeaders } from "../_shared/cors.ts";
import { evaluateSchoolScan, bangkokScanMinutes } from "../_shared/schoolScanPolicy.ts";
import { kioskMediaUrl as resolveKioskMedia } from "../_shared/kioskMedia.ts";
import { signDriveObjectUrl } from "../_shared/driveFileStore.ts";
const kioskMediaUrl = (db: any, raw: unknown, defaultBucket = "face-photos") =>
  resolveKioskMedia(db, raw, defaultBucket, signDriveObjectUrl);
import { facegateSaver, facegatePowerPlan } from "../_shared/facegatePolicy.ts";
import {activeVisitorFace,validFaceEmbedding} from '../_shared/facegateVisitor.ts';
import { fanout } from '../_shared/fanout.ts';
import { claimKioskNotification, releaseKioskNotification } from '../_shared/kioskNotificationCooldown.ts';
import { readDigestRows } from '../_shared/attendanceDigest.ts';
import { aggregatePublicClasses, type SchoolAttendanceRow, type SchoolScanRow } from '../_shared/publicAttendance.ts';
import { getPublicOrigin } from "../_shared/appConfig.ts";

const cors = { ...corsHeaders, "Access-Control-Allow-Headers": `${corsHeaders["Access-Control-Allow-Headers"] ?? "authorization, x-client-info, apikey, content-type"}, x-device-key` };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const admin = () => {
  const url=Deno.env.get('SUPABASE_URL'),key=Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if(!url||!key)throw new Error('configuration unavailable');
  return createClient(url,key);
};
async function allRows(db: any, table: string, columns: string) {
  const rows:any[]=[];
  for(let from=0;from<100000;from+=500){const {data,error}=await db.from(table).select(columns).order('id').range(from,from+499);if(error)throw error;if(!data)throw new Error('source unavailable');rows.push(...data);if(data.length<500)return rows;}
  throw new Error('source exceeds safe limit');
}

const bkkDate = (d = new Date()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok" }).format(d);

// ── ค่าตั้งค่าเริ่มต้นของตู้สแกน (ปรับได้ที่ school_settings → kiosk_config) ──
const DEFAULT_SETTINGS = {
  match_threshold: 0.45,
  detector_min_score: 0.5,
  min_face_coverage: 0.0,
  next_person_delay_seconds: 2,
  duplicate_cooldown_minutes: 300,
  require_liveness: true,
  geometry_weight: 0.3,
  geometry_min_score: 0.45,
  checkin_only_mode: true,
  auto_update_enabled: true,
  visitor_mode: false,
  late_after: "08:30",
  voice_welcome_text: "ยินดีต้อนรับ",
  voice_denied_text: "ท่านไม่ใช่บุคลากรหรือนักเรียนของเรา กรุณาติดต่อเจ้าหน้าที่",
  voice_duplicate_text: "บันทึกเวลาไปแล้ว",
  door_enabled: false,
  door_open_seconds: 5,
  door_angle_down: 10,
  door_angle_up: 100,
  door_move_step: 3,
  door_move_delay_ms: 12,
  door_hold_power: true,
  door_buzzer_enabled: false,
  door_use_relay: false,
  door_invert_servo: false,
  door_deny_alarm: true,
};

type Device = { id: string; device_id: string; name: string; default_direction: string; meta: Record<string,unknown> };

async function authDevice(req: Request, db: ReturnType<typeof admin>): Promise<Device | null> {
  const key = req.headers.get("x-device-key")?.trim();
  if (!key) return null;
  const { data, error } = await db
    .from("kiosk_devices")
    .select("id, device_id, name, default_direction, is_active, meta")
    .eq("device_key", key)
    .maybeSingle();
  if (error) throw error;
  if (!data || (data as any).is_active === false) return null;
  return {
    id: (data as any).id,
    device_id: (data as any).device_id,
    name: (data as any).name || (data as any).device_id,
    default_direction: (data as any).default_direction || "in",
    meta: data.meta && typeof data.meta==='object'?data.meta:{},
  };
}

// A scanner whose row was removed keeps calling with its stored key. Record it
// (throttled per key) so an admin can re-link it from the device page; the key
// itself never authorizes anything until an admin approves it.
const unknownKeySeen = new Map<string, number>();
async function noteUnknownKey(req: Request, db: ReturnType<typeof admin>, route: string) {
  const key = req.headers.get("x-device-key")?.trim() ?? "";
  if (key.length < 16 || key.length > 128) return;
  const now = Date.now();
  if (now - (unknownKeySeen.get(key) ?? 0) < 60_000) return;
  if (unknownKeySeen.size > 500) unknownKeySeen.clear();
  unknownKeySeen.set(key, now);
  let platform: string | null = null, agentVersion: string | null = null;
  if (route === "sync") {
    const b = await req.clone().json().catch(() => null) as any;
    if (b && typeof b === "object") {
      platform = typeof b.platform === "string" ? b.platform : null;
      agentVersion = typeof b.agent_version === "string" ? b.agent_version : null;
    }
  }
  const { error } = await db.rpc("record_kiosk_unknown_key", {
    _key: key, _route: route,
    _ip: (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || null,
    _user_agent: req.headers.get("user-agent"),
    _platform: platform, _agent_version: agentVersion,
  });
  if (error) console.error("[kiosk-api] record unknown key failed", error.message);
}

async function loadSettings(db: ReturnType<typeof admin>) {
  const { data, error } = await db
    .from("school_settings")
    .select("setting_key, setting_value")
    .in("setting_key", ["kiosk_config", "face_scan_mode_cutoff", "face_scan_entry_window", "face_scan_exit_window", "face_liveness_enabled", "clock_late_threshold", "clock_in_end"]);
  if (error) throw error;
  const school = Object.fromEntries((data ?? []).map(row => [row.setting_key, row.setting_value]));
  let v: any = school.kiosk_config ?? {};
  if (typeof v === "string") v = JSON.parse(v);
  return { ...DEFAULT_SETTINGS, ...(v && typeof v === "object" ? v : {}),
    face_scan_mode_cutoff: school.face_scan_mode_cutoff ?? "12:00",
    face_scan_entry_window: school.face_scan_entry_window ?? "",
    face_scan_exit_window: school.face_scan_exit_window ?? "",
    require_liveness: v?.require_liveness ?? (school.face_liveness_enabled !== "false"),
    next_person_delay_seconds: 2,
    late_after: school.clock_late_threshold ?? DEFAULT_SETTINGS.late_after,
    clock_in_end: school.clock_in_end ?? school.clock_late_threshold ?? DEFAULT_SETTINGS.late_after,
  };
}

/** เก็บภาพใบหน้าที่สแกนได้ลง Google Drive (ผ่าน cold_storage_registry) แล้วคืนพาธส่วนตัว */
async function storeSnapshot(db: ReturnType<typeof admin>, snapshot: string | null, personId: string) {
  if (!snapshot) return null;
  try {
    const bytes = validateJpegSnapshot(snapshot);
    const path = `scans/${bkkDate()}/${personId}-${Date.now()}.jpg`;
    const { putDriveObject } = await import("../_shared/driveFileStore.ts");
    await putDriveObject(db, {
      bucket: "face-photos",
      path,
      bytes,
      contentType: "image/jpeg",
      upsert: false,
    });
    // เก็บเฉพาะพาธส่วนตัว — ลิงก์ชั่วคราวหมดอายุได้ และใช้ไม่ได้ข้ามเครื่องหรือหลังเปลี่ยน backend
    return path;
  } catch {
    return null;
  }
}


const staffCardHits = new Map<string, { n: number; reset: number }>();
function staffCardRateOk(id: string) {
  const now = Date.now(), e = staffCardHits.get(id);
  if (!e || e.reset < now) { staffCardHits.set(id, { n: 1, reset: now + 60_000 }); return true; }
  return ++e.n <= 10;
}
const STAFF_ROLES = ["admin", "director", "teacher", "staff"];
/** Card QR → active personnel or admin account only; students and parents are always rejected. */
async function resolveStaffCard(db: ReturnType<typeof admin>, raw: string): Promise<{ name: string; role: string } | null> {
  const p = raw.match(/\/p\/([^/?#\s]+)/i);
  const token = p ? decodeURIComponent(p[1]) : raw;
  const uuid = token.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0]?.toLowerCase();
  const code = !uuid && /^[A-Za-z0-9_\-./]{2,64}$/.test(token) ? token : null;
  if (!uuid && !code) return null;
  const q = db.from("personnel").select("id,user_id,status,first_name,last_name");
  const { data: rows, error } = uuid ? await q.or(`id.eq.${uuid},user_id.eq.${uuid}`).limit(2) : await q.eq("employee_code", code!).limit(2);
  if (error) throw error;
  const person = (rows ?? []).find((r: any) => !r.status || r.status === "active");
  const userId = person?.user_id ?? uuid ?? null;
  let role = person ? "staff" : "";
  if (userId) {
    const { data: roles, error: roleError } = await db.from("user_roles").select("role").eq("user_id", userId);
    if (roleError) throw roleError;
    const roleNames = (roles ?? []).map((r: any) => String(r.role));
    if (roleNames.includes("observer")) return null;
    const found = roleNames.find((r: string) => STAFF_ROLES.includes(r));
    if (found) role = found;
    else if (!person) return null;
  }
  if (!role) return null;
  const name = person ? `${person.first_name ?? ""} ${person.last_name ?? ""}`.trim() : "ผู้ดูแลระบบ";
  return { name: name || "บุคลากร", role };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  const url = new URL(req.url);
  const route = url.pathname.replace(/^.*\/kiosk-api\/?/, "").replace(/\/+$/, "") || "ping";
  const db = admin();

  try {
    if (route === "ping") return json({ ok: true, service: "kiosk-api", server_time: new Date().toISOString() });

    // ── Public card routes (no device key): Safe Browser notebooks without a key ──
    if (route === "staff-card-check" || route === "register-device-card") {
      const pub = await req.json().catch(() => ({} as any));
      const ip = (req.headers.get("x-forwarded-for") || "unknown").split(",")[0].trim();
      if (!staffCardRateOk(`pub:${ip}`)) return json({ error: "rate_limited" }, 429);
      const raw = typeof pub?.qr === "string" ? pub.qr.trim() : "";
      if (!raw || raw.length > 500) return json({ error: "invalid card" }, 400);
      if (route === "register-device-card") {
        // Reject short guessable employee_code for minting permanent device_key unless caller has admin/director JWT.
        const hasUuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(raw);
        if (!hasUuid) {
          const authBearer = req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? "";
          let jwtAdmin = false;
          if (authBearer) {
            const { data: uData } = await db.auth.getUser(authBearer);
            if (uData?.user) {
              const { data: rRows } = await db.from("user_roles").select("role").eq("user_id", uData.user.id);
              const rList = (rRows ?? []).map((r: any) => String(r.role));
              jwtAdmin = !rList.includes("observer") && rList.some((r: string) => r === "admin" || r === "director");
            }
          }
          if (!jwtAdmin) {
            return json({ ok: false, error: "ลงทะเบียนเครื่องต้องใช้บัตรที่มีรหัส UUID หรือเข้าสู่ระบบผู้ดูแลระบบ" }, 403);
          }
        }
      }
      const staff = await resolveStaffCard(db, raw);
      if (route === "staff-card-check") {
        // Confirms only that a card belongs to active staff — the exit guard on
        // unregistered student notebooks. Returns no data beyond the staff name.
        console.log("[kiosk-api] staff-card-check", ip, staff ? "allowed" : "denied");
        if (!staff) return json({ ok: false, error: "not_staff" }, 403);
        return json({ ok: true, name: staff.name });
      }
      // register-device-card: only an admin/director card may register a machine.
      if (!staff || !["admin", "director"].includes(staff.role)) {
        return json({ ok: false, error: "ลงทะเบียนเครื่องต้องใช้บัตรผู้บริหารหรือผู้ดูแลระบบ" }, 403);
      }
      const machineName = String(pub?.name || "").trim().slice(0, 60);
      if (!machineName) return json({ error: "กรุณาตั้งชื่อเครื่อง" }, 400);
      const deviceKey = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
      const { data: dev, error: derr } = await db.from("kiosk_devices").insert({
        device_id: `safe-${Date.now().toString(36)}`,
        device_key: deviceKey,
        name: `SAFE-${machineName}`,
        platform: "Safe Browser (Windows)",
      }).select("id, device_id").single();
      if (derr || !dev) throw derr ?? new Error("device insert failed");
      console.log("[kiosk-api] register-device-card", dev.device_id, machineName, "by", staff.name);
      return json({ ok: true, device_key: deviceKey, device_id: dev.device_id });
    }

    let device: Device | null = null;
    try {
      device = await authDevice(req, db);
    } catch (authErr) {
      console.error("[kiosk-api] authDevice db error", authErr);
      return json({ error: "auth_unavailable" }, 503);
    }
    if (!device) {
      await noteUnknownKey(req, db, route);
      return json({ error: "invalid device key" }, 401);
    }

    const body = await req.json().catch(() => ({} as any));
    const settings = await loadSettings(db);

    // Device keys remain server-side authorization, never Realtime credentials.
    // Stream contains no identity or photos; clients re-read through this API.
    if (route === "receipt-stream") {
      const encoder = new TextEncoder();
      let channel: ReturnType<typeof db.channel> | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let expiry: ReturnType<typeof setTimeout> | undefined;
      let closed = false;
      let end: () => void = () => {};
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        if (expiry) clearTimeout(expiry);
        req.signal.removeEventListener("abort", end);
        if (channel) void db.removeChannel(channel);
      };
      const stream = new ReadableStream({
        start(controller) {
          end = () => { cleanup(); try { controller.close(); } catch { /* disconnected */ } };
          const emit = (event: string) => {
            if (!closed) try { controller.enqueue(encoder.encode(`event: ${event}\ndata: {}\n\n`)); } catch { end(); }
          };
          channel = db.channel(`device-receipts-${crypto.randomUUID()}`)
            .on("postgres_changes", {event:"*",schema:"public",table:"face_scan_logs"}, () => emit("receipt"))
            .on("postgres_changes", {event:"*",schema:"public",table:"attendance"}, () => emit("receipt"))
            .on("postgres_changes", {event:"*",schema:"public",table:"kiosk_agent_alerts",filter:"kind=eq.staff_pass"}, () => emit("receipt"))
            .subscribe(status => {
              if (status === "SUBSCRIBED") emit("ready");
              else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") end();
            });
          heartbeat = setInterval(() => emit("heartbeat"), 15000);
          // Rotate to revalidate active device keys and stay below worker lifetime.
          expiry = setTimeout(end, 90000);
          req.signal.addEventListener("abort", end, {once:true});
          if (req.signal.aborted) end();
        },
        cancel() { cleanup(); },
      });
      return new Response(stream, {headers:{...cors,"Content-Type":"text/event-stream","Cache-Control":"no-store","X-Accel-Buffering":"no"}});
    }

    if (route === "update-release") {
      if (body.platform !== "windows" && body.platform !== "linux") return json({ error: "invalid platform" }, 400);
      const windows = body.platform === "windows";
      const manifestName = windows ? "release-facegate-windows.json" : "facegate-version.json";
      let manifestText: string | null = null;
      const { data: manReg } = await db.from("cold_storage_registry")
        .select("drive_file_id").eq("bucket_name", "app-downloads").eq("file_path", manifestName).maybeSingle();
      if (manReg?.drive_file_id) {
        const { downloadFile } = await import("../_shared/googleDrive.ts");
        const dr = await downloadFile(manReg.drive_file_id);
        if (dr.ok) manifestText = await dr.text();
      }
      if (!manifestText) {
        const { data: blob, error } = await db.storage.from("app-downloads").download(manifestName);
        if (error || !blob) throw new Error("release unavailable");
        manifestText = await blob.text();
      }
      const manifest = JSON.parse(manifestText);
      const file = windows ? manifest.files?.find((f: any) => f.name === "FaceGateSetup.exe") : manifest;
      if (!file || !/^[a-f0-9]{64}$/.test(file.sha256 ?? "")) throw new Error("verified release unavailable");
      let downloadUrl: string;
      if (windows) {
        const parsed = new URL(file.url);
        if (parsed.protocol !== "https:" || parsed.hostname !== "github.com" || parsed.pathname !== "/phanuponginthapat-netizen/bngss/releases/download/facegate-windows-latest/FaceGateSetup.exe") throw new Error("invalid release URL");
        downloadUrl = parsed.href;
      } else {
        if (!/^facegate-agent-v[\w.\-]+\.zip$/.test(manifest.fileName ?? "")) throw new Error("invalid release file");
        const driveUrl = await signDriveObjectUrl(db, "app-downloads", manifest.fileName, 3600).catch(() => null);
        if (driveUrl) {
          downloadUrl = driveUrl;
        } else {
          const signed = await db.storage.from("app-downloads").createSignedUrl(manifest.fileName, 3600);
          if (signed.error || !signed.data?.signedUrl) throw new Error("download unavailable");
          downloadUrl = signed.data.signedUrl;
        }
      }
      return json({ enabled: settings.auto_update_enabled !== false, version: String(manifest.version).replace(/^v/, ""), sha256: file.sha256, url: downloadUrl });
    }

    // ── หน้าจอสแกน (PC FaceGate + แท็บเล็ต): แบรนด์/ข้อความจาก CMS และหลังบ้าน ──
    if (route === "content") {
      const keys = ["app_name", "school_name", "school_short_name", "school_logo", "school_logo_512",
        "theme_primary_color", "theme_accent_color", "primary_color", "theme_color", "school_motto", "school_name_en"];
      const [{ data: cms }, { data: school }] = await Promise.all([
        db.from("cms_settings").select("key, value").in("key", keys),
        db.from("schools").select("school_name, short_name, logo_url").eq("is_active", true).limit(1).maybeSingle(),
      ]);
      const m: Record<string, string> = {};
      ((cms as any[]) ?? []).forEach((r) => { if (r?.value) m[r.key] = String(r.value); });
      const sc: any = school ?? {};
      const kioskText = Object.fromEntries(
        Object.entries(settings).filter(([k, v]) => /^(kiosk_|news_|theme_)/.test(k) && (typeof v === "string" || typeof v === "boolean")),
      );
      const publicOrigin = await getPublicOrigin().catch(() => "https://bngss.online");
      return json({
        ...kioskText,
        school_name: m.school_name || sc.school_name || "",
        brand_name: m.app_name || m.school_short_name || sc.short_name || "",
        school_motto: m.school_motto || "",
        school_name_en: m.school_name_en || "",
        logo_url: m.school_logo_512 || m.school_logo || sc.logo_url || "",
        theme_primary: (settings as any).theme_primary || m.theme_primary_color || m.primary_color || m.theme_color || undefined,
        theme_accent: (settings as any).theme_accent || m.theme_accent_color || undefined,
        admin_url: `${publicOrigin}/dashboard/admin/facegate`,
        server_time: new Date().toISOString(),
      });
    }

    if (route === "recent" || route === "today-stats" || route === "receipt-state") {
      const today = bkkDate();
      if (route === "today-stats") {
        const startUtc = new Date(`${today}T00:00:00+07:00`).toISOString();
        const clock = new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Bangkok", hour12: false, hourCycle: "h23" });
        const [staffRows, totalStudents, totalStaff, rosterRows, attendanceRows, scanRows] = await Promise.all([
          readDigestRows<{person_id:string|null}>((a,b)=>db.from("kiosk_agent_alerts").select("person_id").eq("kind","staff_pass").gte("created_at",startUtc).lt("created_at",new Date(Date.parse(startUtc)+86400000).toISOString()).order("id").range(a,b)),
          db.from("students").select("id",{count:"exact",head:true}).eq("status","active"),
          db.from("personnel").select("id",{count:"exact",head:true}).eq("status","active"),
          // สถิติรายชั้นใช้การรวมแบบเดียวกับหน้าแรกโรงเรียนเป๊ะ ๆ
          readDigestRows<{ id: string; gender: string | null; classrooms: { grade_level: string | null; name: string | null; reference_grade_level: string | null } | null }>((a, b) => db.from("students").select("id,gender,classrooms!students_classroom_id_fkey(grade_level,name,reference_grade_level)").eq("status", "active").order("id").range(a, b)),
          readDigestRows<SchoolAttendanceRow>((a, b) => db.from("attendance").select("student_id,status,attendance_date").is("subject_id", null).eq("attendance_date", today).order("id").range(a, b)),
          readDigestRows<SchoolScanRow>((a, b) => db.from("face_scan_logs").select("student_id,scan_date,scan_time,created_at,scan_type").in("scan_type", ["entry", "assembly"]).eq("scan_date", today).order("id").range(a, b)),
        ]);
        for(const result of [totalStudents,totalStaff]) if(result.error) throw result.error;
        const roster = rosterRows.map(s => ({ id: s.id, gender: s.gender, className: s.classrooms?.reference_grade_level || s.classrooms?.grade_level || s.classrooms?.name || "ยังไม่จัดชั้น" }));
        const grouped = aggregatePublicClasses(roster, [today], attendanceRows, scanRows, today, clock, settings.late_after, (settings as any).clock_in_end || settings.late_after);
        const classes = grouped.map(c => {
          const d = c.daily[0];
          return { name: c.name, rosterMale: c.rosterMale, rosterFemale: c.rosterFemale, male: c.maleDaily[0], female: c.femaleDaily[0], total: c.rosterTotal, present: d?.present ?? 0, late: d?.late ?? 0,
            leave: d?.leave ?? 0, absent: d?.absent ?? 0, unrecorded: d?.unrecorded ?? 0, evidence: d?.evidence ?? false };
        });
        const absentStudents = classes.some(c => c.evidence) ? classes.reduce((sum, c) => sum + c.absent, 0) : null;
        const publicOrigin = await getPublicOrigin().catch(() => "https://bngss.online");
        return json({ ...facegateSaver(settings), ...scanLiveCounts(classes,staffRows),
          total_students:totalStudents.count,total_staff:totalStaff.count,absent_students:absentStudents,absent_staff:null,
          classes,
          server_time: new Date().toISOString(), visitor_register_enabled: (settings as any).visitor_register_enabled===true,
          visitor_url: `${publicOrigin}/visit` });
      }
      const { data: logs, error: logsError } = await db.from("face_scan_logs")
        .select("id, student_id, scan_time, scan_type, captured_face_url, device_label, students(prefix, first_name, last_name, student_code, photo_url, classrooms!students_classroom_id_fkey(name))")
        .eq("scan_date", today).order("scan_time", { ascending: false }).order("id").limit(12);
      if (logsError) throw logsError;
      const ids = [...new Set((logs ?? []).map((l: any) => l.student_id).filter(Boolean))];
      const { data: faces, error: faceError } = ids.length
        ? await db.from("student_face_descriptors").select("student_id, face_image").in("student_id", ids).order("quality_score", { ascending: false, nullsFirst: false }).order("id")
        : { data: [], error: null };
      if (faceError) throw faceError;
      const avatars = new Map<string, string>();
      for (const face of faces ?? []) {
        if (!avatars.has(face.student_id)) {
          const image = await kioskMediaUrl(db, face.face_image);
          if (image) avatars.set(face.student_id, image);
        }
      }
      const items = await Promise.all(((logs as any[]) ?? []).map(async (l) => {
        const snapshotUrl = await kioskMediaUrl(db, l.captured_face_url);
        return {
          receipt_id: l.id, student_id: l.student_id, person_type: "student", student_code: l.students?.student_code || "", device_name: l.device_label,
          name: `${l.students?.prefix ?? ""}${l.students?.first_name ?? ""} ${l.students?.last_name ?? ""}`.trim() || "นักเรียน",
          detail: l.students?.classrooms?.name ?? "",
          scanned_at: l.scan_time,
          direction: l.scan_type === "exit" ? "out" : "in",
          snapshot_url: snapshotUrl,
          avatar_url: snapshotUrl || avatars.get(l.student_id) || await kioskMediaUrl(db, l.students?.photo_url) || null,
        };
      }));
      const {data:staffLogs,error:staffError} = await db.from("kiosk_agent_alerts")
        .select("id,person_id,note,created_at,snapshot_url,device_name")
        .eq("kind","staff_pass").gte("created_at",`${today}T00:00:00+07:00`)
        .lt("created_at",new Date(new Date(`${today}T00:00:00+07:00`).getTime()+86400000).toISOString())
        .order("created_at",{ascending:false}).order("id").limit(12);
      if (staffError) throw staffError;
      const staffItems = await Promise.all((staffLogs??[]).map(async l => ({
        receipt_id:l.id,student_id:l.person_id,person_type:"staff",student_code:"",device_name:l.device_name,
        name:l.note||"บุคลากร",detail:"บุคลากร",scanned_at:l.created_at,direction:null,avatar_url:null,
        snapshot_url:await kioskMediaUrl(db,l.snapshot_url),
      })));
      const recentItems = [...items,...staffItems].sort((a,b)=>Date.parse(b.scanned_at)-Date.parse(a.scanned_at)||a.receipt_id.localeCompare(b.receipt_id)).slice(0,12);
      const receiptRows = route === "receipt-state" ? await readDigestRows<{student_id:string;scan_type:string}>((a,b)=>db.from("face_scan_logs").select("student_id,scan_type").eq("scan_date",today).in("scan_type",["entry","assembly","exit"]).order("id").range(a,b)) : [];
      const media:any[]=[];
      for(let from=0;;from+=500){
        const {data,error}=await db.from("facegate_broadcast_media").select("id,title,storage_path,media_type,duration_seconds").eq("is_active",true).order("sort_order").order("id").range(from,from+499);
        if(error)throw error;
        media.push(...(data??[])); if((data??[]).length<500)break;
      }
      const broadcast_media=await Promise.all(media.map(async item=>{
        const driveUrl = await signDriveObjectUrl(db, "face-photos", item.storage_path, 3600).catch(() => null);
        if (driveUrl) return {...item, url: driveUrl};
        const {data,error}=await db.storage.from("face-photos").createSignedUrl(item.storage_path,3600);
        if(error)throw error;
        return {...item,url:data.signedUrl};
      }));
      return json({
        broadcast_media,
        display: {
          voice_enabled: (settings as any).voice_enabled !== false,
          voice_volume: (settings as any).voice_volume ?? 1,
          voice_rate: (settings as any).voice_rate ?? 1,
          mirror: (settings as any).kiosk_mirror !== false,
          rotate: (settings as any).kiosk_camera_rotate ?? 0,
          live_view: (settings as any).live_view_enabled !== false,
          show_recent: (settings as any).kiosk_show_recent !== false,
          news_enabled: Boolean((settings as any).news_text ?? (settings as any).kiosk_news),
          news_text: String((settings as any).news_text ?? (settings as any).kiosk_news ?? ""),
        },
        items: recentItems, scan_date: today,
        scans: receiptRows.map(r=>({student_id:r.student_id,direction:r.scan_type==="exit"?"out":"in"})),
        server_time: new Date().toISOString(),
      });
    }

    // ── ดึงข้อมูลลงเครื่อง (รายชื่อ + ใบหน้า + ค่าตั้งค่า) ────────────────
    if (route === "sync") {
      const known: Record<string, string> = (body?.known && typeof body.known === "object") ? body.known : {};
      const incremental = Object.keys(known).length > 0;

      const {error:heartbeatError}=await db.from("kiosk_devices").update({
        last_seen_at: new Date().toISOString(),
        status: "online",
        ...(typeof body?.agent_version === "string" ? { agent_version: body.agent_version.slice(0, 40) } : {}),
        ...(typeof body?.platform === "string" ? { platform: body.platform.slice(0, 80) } : {}),
        ...(typeof body?.disk_free_mb === "number" ? { disk_free_mb: Math.max(0, Math.round(body.disk_free_mb)) } : {}),
        ...(typeof body?.camera_ok === "boolean" ? { camera_ok: body.camera_ok } : {}),
        ...(typeof body?.door_ok === "boolean" ? { door_ok: body.door_ok } : {}),
        ...(typeof body?.health_note === "string" ? { health_note: body.health_note.slice(0, 300) } : {}),
        ...((body?.voice_progress&&typeof body.voice_progress==='object')||(body?.face_sync&&typeof body.face_sync==='object')?{meta:{...(device.meta??{}),...(body?.voice_progress&&typeof body.voice_progress==='object'?{voice_progress:body.voice_progress}:{}),...(body?.face_sync&&typeof body.face_sync==='object'?{face_sync:{faces_loaded:Number(body.face_sync.faces_loaded)||0,people_loaded:Number(body.face_sync.people_loaded)||0,last_sync_at:typeof body.face_sync.last_sync_at==='string'?body.face_sync.last_sync_at.slice(0,40):null,last_error:typeof body.face_sync.last_error==='string'?body.face_sync.last_error.slice(0,200):null,reported_at:new Date().toISOString()}}:{})}}:{}),
      }).eq("id", device.id);
      if(heartbeatError)throw heartbeatError;

      const [studentRows, personnel, sFaces, pFaces, visitorRows] = await Promise.all([
        allRows(db,'students','id,student_code,prefix,first_name,last_name,status,photo_url,classrooms!students_classroom_id_fkey(name,grade_level)'),
        allRows(db,'personnel','id,employee_code,prefix,first_name,last_name,status'),
        allRows(db,'student_face_descriptors','id,student_id,descriptor,metrics,created_at,face_image'),
        allRows(db,'personnel_face_descriptors','id,personnel_id,descriptor,metrics,created_at,face_image'),
        allRows(db,'visitor_logs','id,visitor_name,check_in,check_out,face_consent,face_approved_at,face_embedding,face_geometry,photo_url,face_samples'),
      ]);
      const students=studentRows.filter(s=>s.status==='active');
      const visitors=(settings as any).visitor_register_enabled===true?visitorRows.filter(v=>activeVisitorFace(v,bkkDate())):[];

      const people = [
        ...await Promise.all(((students as any[]) ?? []).map(async (s) => ({
          id: s.id,
          student_code: s.student_code ?? "",
          full_name: `${s.prefix ?? ""}${s.first_name ?? ""} ${s.last_name ?? ""}`.trim(),
          nickname: null,
          class_room: s.classrooms?.name || s.classrooms?.grade_level || "-",
          person_type: "student",
          is_active: true,
          avatar_url: await kioskMediaUrl(db, s.photo_url) || await kioskMediaUrl(db, (sFaces ?? []).find((f: any) => f.student_id === s.id && /^data:image\//.test(f.face_image || ""))?.face_image),
        }))),
        ...((personnel as any[]) ?? []).filter((p) => (p.status ?? "active") === "active").map((p) => ({
          id: p.id,
          student_code: p.employee_code ?? "",
          full_name: `${p.prefix ?? ""}${p.first_name ?? ""} ${p.last_name ?? ""}`.trim(),
          nickname: null,
          class_room: "บุคลากร",
          person_type: "staff",
          is_active: true,
        })),
        ...visitors.map(v=>({id:v.id,student_code:'',full_name:v.visitor_name,person_type:'visitor',is_active:true,class_room:'ผู้มาติดต่อ',avatar_url:v.photo_url})),
      ];

      const rows = [
        ...((sFaces as any[]) ?? []).map((f) => ({ id: f.id, owner: f.student_id, ...f })),
        ...((pFaces as any[]) ?? []).map((f) => ({ id: f.id, owner: f.personnel_id, ...f })),
        ...visitors.flatMap(v=>Array.isArray(v.face_samples)?v.face_samples.filter((sample:any)=>validFaceEmbedding(sample.descriptor)).map((sample:any,i:number)=>({id:`${v.id}:${i}`,owner:v.id,descriptor:sample.descriptor,metrics:{geometry:null},created_at:v.face_approved_at})) : validFaceEmbedding(v.face_embedding)?[{id:v.id,owner:v.id,descriptor:v.face_embedding,metrics:{geometry:v.face_geometry},created_at:v.face_approved_at}]:[]),
      ].filter((f) => people.some(p=>p.id===f.owner)&&validFaceEmbedding(f.descriptor));

      const version = (f: any) => String(f.created_at ?? "");
      const embeddings = await Promise.all(rows
        .filter((f) => !incremental || known[f.id] !== version(f))
        .map(async (f) => ({
          id: f.id,
          student_id: f.owner,
          embedding: f.descriptor,
          geometry: (f.metrics && typeof f.metrics === "object" ? f.metrics.geometry ?? null : null),
          version: version(f),
          reference_image: f.face_image ? await kioskMediaUrl(db, f.face_image) : null,
        })));
      const liveIds = new Set(rows.map((f) => f.id));
      const removed = incremental ? Object.keys(known).filter((id) => !liveIds.has(id)) : [];

      const scanDate = bkkDate();
      const scanRows = await readDigestRows<{student_id: string; scan_type: string}>((a,b) => db.from("face_scan_logs").select("student_id,scan_type").eq("scan_date", scanDate).in("scan_type", ["entry", "assembly", "exit"]).order("id").range(a,b));
      return json({
        scan_date: scanDate, scans: scanRows.map(row => ({student_id: row.student_id, direction: row.scan_type === "exit" ? "out" : "in"})),
        device: { id: device.device_id, name: device.name, default_direction: device.default_direction },
        settings,
        students: people,
        embeddings,
        removed,
        incremental,
        total_embeddings: rows.length,
        pending: visitors.filter(v=>!validFaceEmbedding(v.face_embedding)&&v.photo_url).map(v=>({id:v.id,student_id:v.id,url:v.photo_url})),
        server_time: new Date().toISOString(),
      });
    }

    // ── บันทึกผลสแกน ─────────────────────────────────────────────────────
    if (route === "attendance") {
      let capturedAt: Date;
      try { capturedAt = scanTimestamp(body?.scanned_at); }
      catch { return json({ error: "invalid_scan_time", message: "เวลาสแกนไม่ถูกต้อง กรุณาตรวจนาฬิกาเครื่อง" }, 400); }
      const personId = String(body?.student_id ?? "");
      const confidence = Number(body?.confidence ?? 0);
      const isQr = body?.method === "qr";
      if (!/^[0-9a-f-]{36}$/i.test(personId)) return json({ error: "invalid body" }, 400);
      const {data:visitor,error:visitorError}=await db.from('visitor_logs').select('id,visitor_name,check_in,check_out,face_consent,face_approved_at').eq('id',personId).maybeSingle();
      if(visitorError)throw visitorError;
      if(visitor){
        if((settings as any).visitor_register_enabled!==true||!activeVisitorFace(visitor,bkkDate()))return json({result:'denied',message:'ทะเบียนผู้มาติดต่อหมดอายุ'},403);
        if(body.direction==='out'){const {error}=await db.from('visitor_logs').update({check_out:new Date().toISOString()}).eq('id',personId).is('check_out',null);if(error)throw error;}
        return json({result:'ok',visitor:true,name:visitor.visitor_name,speak:'บันทึกผู้มาติดต่อแล้ว',next_delay_seconds:2});
      }

      const requested = body?.direction === "out" ? "out" : body?.direction === "in" ? "in" : device.default_direction === "out" ? "out" : device.default_direction === "in" ? "in" : undefined;
      const scanPolicy = evaluateSchoolScan(settings, bangkokScanMinutes(capturedAt), requested);
      const direction = scanPolicy.direction;
      if (!scanPolicy.allowed) return json({ result: "denied", message: scanPolicy.reason, speak: scanPolicy.reason, next_delay_seconds: 1 });
      const geometryScore = typeof body?.geometry_score === "number" ? body.geometry_score : null;
      const delay = Number(settings.next_person_delay_seconds) || 5;

      const geometryMin = Number(settings.geometry_min_score) || 0;
      if (!isQr && geometryScore !== null && geometryMin > 0 && geometryScore < geometryMin) {
        return json({
          result: "denied",
          message: "สัดส่วนใบหน้าไม่ตรงกับข้อมูลที่ลงทะเบียนไว้ กรุณาสแกนอีกครั้ง",
          speak: "กรุณาสแกนอีกครั้ง",
          next_delay_seconds: delay,
        });
      }

      const { data: student, error: studentError } = await db
        .from("students")
        .select("id, student_code, prefix, first_name, last_name, status")
        .eq("id", personId).maybeSingle();
      if (studentError) throw studentError;

      let name = "";
      let isStaff = false;
      if (student) {
        if (((student as any).status ?? "active") !== "active") {
          return json({ result: "denied", message: "บัญชีนี้ถูกระงับการใช้งาน", speak: settings.voice_denied_text, next_delay_seconds: delay });
        }
        name = `${(student as any).prefix ?? ""}${(student as any).first_name ?? ""} ${(student as any).last_name ?? ""}`.trim();
      } else {
        const { data: staff, error: staffError } = await db
          .from("personnel").select("id, prefix, first_name, last_name, status").eq("id", personId).maybeSingle();
        if (staffError) throw staffError;
        if (staff && staff.status !== "active") return json({ result: "denied", message: "บัญชีนี้ไม่ได้ปฏิบัติงานแล้ว", next_delay_seconds: delay });
        if (!staff) {
          return json({ result: "denied", message: "ไม่พบข้อมูลในระบบ", speak: settings.voice_denied_text, next_delay_seconds: delay });
        }
        isStaff = true;
        name = `${(staff as any).prefix ?? ""}${(staff as any).first_name ?? ""} ${(staff as any).last_name ?? ""}`.trim();
      }

      // กันสแกนซ้ำ (ช่วงเวลาตั้งค่าได้)
      const cooldownMin = Number(settings.duplicate_cooldown_minutes) || 0;
      if (!isStaff && cooldownMin > 0) {
        const since = new Date(capturedAt.getTime() - cooldownMin * 60_000).toISOString();
        const { data: recent, error: recentError } = await db
          .from("face_scan_logs")
          .select("id, scan_time")
          .eq("student_id", personId)
          .eq("scan_type", direction === "out" ? "exit" : "entry")
          .eq("scan_date", bkkDate(capturedAt))
          .gte("scan_time", since)
          .lte("scan_time", capturedAt.toISOString())
          .limit(1);
        if (recentError) throw recentError;
        if ((recent as any[])?.length) {
          return json({
            result: "duplicate",
            student_id: personId,
            name,
            message: `${name} บันทึกเวลาไปแล้ววันนี้`,
            speak: settings.voice_duplicate_text,
            next_delay_seconds: delay,
          });
        }
      }

      const snapshotUrl = await storeSnapshot(db, typeof body?.snapshot === "string" ? body.snapshot : null, personId);

      if (isStaff) {
        // บุคลากรยังไม่มีตารางลงเวลาเฉพาะ — บันทึกเป็นประวัติการผ่านประตูไว้ก่อน
        const { error } = await db.from("kiosk_agent_alerts").insert({
          ...(body?.scanned_at ? {id: await scanReceipt(device.device_id, personId, capturedAt.toISOString(), direction)} : {}),
          device_id: device.device_id, device_name: device.name,
          kind: "staff_pass", snapshot_url: snapshotUrl, note: name, person_id: personId, created_at: capturedAt.toISOString(),
        });
        if (error?.code === "23505") return json({result: "duplicate", student_id: personId, name});
        if (error) throw error;
      } else {
        const now = capturedAt;
        const { error } = await db.from("face_scan_logs").insert({
          student_id: personId,
          scan_date: bkkDate(now),
          scan_time: now.toISOString(),
          scan_type: direction === "out" ? "exit" : "entry",
          confidence: isQr ? null : Number.isFinite(confidence) ? confidence : null,
          device_label: device.name,
          entry_method: isQr ? "qr" : "face",
          geometry_score: isQr ? null : geometryScore,
          match_engine: isQr ? "student-card-qr" : "connexted-arcface",
          captured_face_url: snapshotUrl,
        });
        if (error) {
          // ซ้ำกับรายการของวันนี้ (unique ต่อวัน) — ถือว่าบันทึกไปแล้ว ไม่ใช่ข้อผิดพลาด
          if ((error as any).code === "23505") {
            return json({
              result: "duplicate", student_id: personId, name,
              message: `${name} บันทึกเวลาไปแล้ววันนี้`,
              speak: settings.voice_duplicate_text,
              next_delay_seconds: delay,
            });
          }
          console.error("[kiosk-api] attendance insert failed", error.message);
          return json({ error: "insert_failed" }, 500);
        }
      }

      return json({
        result: "ok",
        student_id: personId,
        name,
        direction,
        confidence,
        message: direction === "out" ? `${name} บันทึกเวลาออกแล้ว` : `${name} บันทึกเวลาเข้าเรียบร้อย`,
        speak: direction === "out" ? `เดินทางปลอดภัย ${name}` : `${settings.voice_welcome_text} ${name}`,
        next_delay_seconds: delay,
      });
    }

    // ── ส่งค่าใบหน้าที่คำนวณในเครื่องกลับมาเก็บ ───────────────────────────
    if (route === "embeddings") {
      const items = Array.isArray(body?.results) ? body.results : Array.isArray(body?.items) ? body.items : [];
      let saved = 0;
      for (const it of items) {
        const id = String(it?.face_id ?? it?.id ?? "");
        const emb = it?.embedding;
        if (!/^[0-9a-f-]{36}$/i.test(id))continue;
        const {data:visitor,error:visitorError}=await db.from('visitor_logs').select('id,check_in,check_out,face_consent,face_approved_at').eq('id',id).maybeSingle();
        if(visitorError)throw visitorError;
        if(visitor&&activeVisitorFace(visitor,bkkDate())){
          const patch=it.error?{face_error:String(it.error).slice(0,200)}:validFaceEmbedding(emb)?{face_embedding:emb,face_geometry:it.geometry??null,face_error:null}:null;
          if(!patch)continue;const {error}=await db.from('visitor_logs').update(patch).eq('id',id);if(error)throw error;saved++;continue;
        }
        if(!validFaceEmbedding(emb))continue;
        const patch: any = { descriptor: emb, model_version: "w600k_mbf" };
        if (it?.geometry && typeof it.geometry === "object") patch.metrics = { geometry: it.geometry };
        const { error } = await db.from("student_face_descriptors").update(patch).eq("id", id);
        if (!error) saved += 1;
      }
      return json({ ok: true, saved });
    }

    // ── คนแปลกหน้า ───────────────────────────────────────────────────────
    if (route === "alert") {
      const snapshotUrl = await storeSnapshot(db, typeof body?.snapshot === "string" ? body.snapshot : null, "unknown");
      const { count,error:countError } = await db
        .from("kiosk_agent_alerts")
        .select("id", { count: "exact", head: true })
        .eq("device_id", device.device_id)
        .eq("kind", "unknown_face")
        .gte("created_at", new Date(Date.now() - 10 * 60_000).toISOString());
      if(countError)throw countError;
      const escalated=(count??0)>=3||Number(body.attempts)>=5;
      const {data:alert,error:alertError}=await db.from("kiosk_agent_alerts").insert({
        device_id: device.device_id, device_name: device.name,
        kind: "unknown_face", snapshot_url: snapshotUrl,
        note: typeof body?.message === "string" ? body.message.slice(0, 300) : typeof body?.note==='string'?body.note.slice(0,300):null,
      }).select('id').single();
      if(alertError)throw alertError;
      const claim = await claimKioskNotification(db, device.device_id, 'unknown_face');
      if (!claim) return json({ ok: true, escalated, notification_sent: false, notification_suppressed: true });
      const response=await fanout({roles:['admin','director'],title:escalated?'FaceGate: พบการสแกนไม่ทราบชื่อซ้ำ':'FaceGate: ไม่พบใบหน้าในทะเบียน',body:`เครื่อง ${device.name} กรุณาตรวจสอบบุคคลหน้าประตู`,type:'facegate_alert',severity:escalated?'critical':'warning',reference_id:alert.id,reference_type:'kiosk_agent_alerts',url:'/dashboard/admin/facegate?tab=alerts',channels:['in_app','push','line'],dedup_key:claim.key},db);
      const delivery = response?.ok ? await response.json().catch(() => null) : null;
      const sent = delivery?.ok === true && (Number(delivery.in_app) > 0 || Number(delivery.push) > 0 || delivery.line_deferred === true || delivery.gchat_deferred === true);
      if (!sent) await releaseKioskNotification(db, claim);
      return json({ ok: true, escalated, notification_sent: sent });
    }

    // ── ผู้มาติดต่อ ──────────────────────────────────────────────────────
    if (route === "visitor") {
      const snapshotUrl = await storeSnapshot(db, typeof body?.snapshot === "string" ? body.snapshot : null, "visitor");
      const {error}=await db.from('kiosk_agent_alerts').insert({device_id:device.device_id,device_name:device.name,kind:'visitor_unregistered',snapshot_url:snapshotUrl,note:'ผู้มาติดต่อยังไม่ได้ลงทะเบียน กรุณาแจ้งเจ้าหน้าที่'});
      if(error)throw error;
      return json({
        result: "ok", visitor: true,
        message: "บันทึกผู้มาติดต่อแล้ว กรุณาติดต่อเจ้าหน้าที่",
        speak: "บันทึกผู้มาติดต่อแล้ว",
        next_delay_seconds: 2,
      });
    }

    // ── BNG Safe Browser (Windows kiosk) ─────────────────────────────────
    if (route === "browser-heartbeat") {
      const {error}=await db.from("kiosk_devices").update({
        last_seen_at:new Date().toISOString(), status:"online", door_ok:false, camera_ok:null,
        platform:String(body?.platform??"Safe Browser (Windows)").slice(0,80),
        agent_version:String(body?.agent_version??"").slice(0,40)||null,
        health_note:String(body?.health_note??"").slice(0,300)||null,
        ...(typeof body?.disk_free_mb==="number"?{disk_free_mb:Math.max(0,Math.round(body.disk_free_mb))}:{}),
      }).eq("id",device.id);
      if(error)throw error;
      return json({ok:true});
    }
    if (route === "staff-card") {
      const purpose = body?.purpose === "shutdown" ? "shutdown" : body?.purpose === "exit" ? "exit" : null;
      const raw = typeof body?.qr === "string" ? body.qr.trim() : "";
      if (!purpose || !raw || raw.length > 500) return json({ error: "invalid card" }, 400);
      if (!staffCardRateOk(device.id)) return json({ error: "rate_limited" }, 429);
      const staff = await resolveStaffCard(db, raw);
      console.log("[kiosk-api] staff-card", device.device_id, purpose, staff ? "allowed" : "denied");
      if (!staff) return json({ ok: false, error: "not_staff" }, 403);
      return json({ ok: true, purpose, name: staff.name, role: staff.role });
    }

    // ── คำสั่งค้างถึงเครื่อง ─────────────────────────────────────────────
    if(route==='command-result'){
      if(typeof body.id!=='string'||!/^[0-9a-f-]{36}$/i.test(body.id)||!['completed','failed','scheduled'].includes(body.status))return json({error:'invalid result'},400);
      const {data,error}=await db.from('kiosk_commands').update({completed_at:new Date().toISOString(),result_status:body.status,result_detail:String(body.detail??'').slice(0,300)}).eq('id',body.id).eq('device_id',device.device_id).not('consumed_at','is',null).select('id');
      if(error)throw error;if(!data?.length)return json({error:'command unavailable'},404);return json({ok:true});
    }
    if (route === "door-command" || route === "power-command") {
      const kind = route === "door-command" ? "door" : "power";
      const { data, error:commandError } = await db
        .from("kiosk_commands")
        .select("id, action, payload")
        .eq("device_id", device.device_id).eq("kind", kind)
        .is("consumed_at", null)
        .gt("expires_at",new Date().toISOString())
        .order("created_at", { ascending: true }).limit(1);
      if(commandError)throw commandError;
      const cmd = (data as any[])?.[0];
      const plan = kind === "power" ? facegatePowerPlan(settings, (() => { const t = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Bangkok", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date()).split(":"); return Number(t[0]) * 60 + Number(t[1]); })()) : {};
      if (!cmd) return json({ command: null, ...plan });
      const { data: consumed, error: consumeError } = await db
        .from("kiosk_commands")
        .update({ consumed_at: new Date().toISOString() })
        .eq("id", cmd.id)
        .is("consumed_at", null)
        .select("id");
      if (consumeError) throw consumeError;
      if (!consumed?.length) return json({ command: null, ...plan });
      return json({ ...plan, command_id:cmd.id, command: cmd.action, action: cmd.action, ...(cmd.payload ?? {}) });
    }

    // ── ภาพสดหน้าตู้ ─────────────────────────────────────────────────────
    if (route === "live") {
      const image = typeof body?.image === "string" ? body.image.slice(0, 900_000) : null;
      if (!image) return json({ ok: false }, 400);
      const {error:liveError}=await db.from("kiosk_live_frames").upsert(
        { device_id: device.device_id, image, updated_at: new Date().toISOString() },
        { onConflict: "device_id" },
      );
      if(liveError)throw liveError;
      return json({ ok: true });
    }

    return json({ error: "unknown route", route }, 404);
  } catch (e) {
    console.error("[kiosk-api]", route, e);
    return json({ error: "server_error" }, 500);
  }
});
