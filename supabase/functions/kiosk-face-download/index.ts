// Kiosk face download — ให้ตู้ door ดึง descriptors ทั้งหมดได้แม้เป็น anon (bypass RLS ด้วย service_role)
// รองรับ:
//   ?meta=1     → คืนเฉพาะเวอร์ชัน (จำนวน + เวลาล่าสุด) ไว้เช็คว่าต้องโหลดใหม่ไหม (เบามาก)
//   ?images=1   → แนบภาพใบหน้าที่ลงทะเบียน (face_image) มาด้วย เพื่อเก็บลงเครื่องและใช้ประมวลผลในเครื่อง
//   ?staff=0    → ไม่ต้องเอาบุคลากร (ค่าเริ่มต้นคือเอามาด้วย)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { buildCorsHeaders } from "../_shared/cors.ts";
import { authorizeKioskFace } from "../_shared/kioskFaceAuth.ts";
const corsHeaders = buildCorsHeaders(["x-device-key"]);

const MAX_IMAGES_PER_PERSON = 2; // จำกัดขนาด payload — ใช้ภาพตัวแทนพอ

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const url = new URL(req.url);
    let body: any = {};
    if (req.method === "POST") { try { body = await req.json(); } catch { /* ignore */ } }
    const flag = (name: string, def = false) => {
      const q = url.searchParams.get(name);
      const v = q ?? (body?.[name] !== undefined ? String(body[name]) : null);
      if (v === null) return def;
      return v === "1" || v === "true";
    };
    const metaOnly = flag("meta");
    const withImages = flag("images");
    const withStaff = flag("staff", true);

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !serviceKey) throw new Error("server_not_configured");
    const admin = createClient(supabaseUrl, serviceKey);
    if (!(await authorizeKioskFace(req, admin))) {
      return new Response(JSON.stringify({ error: "unauthorized_device" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (body.auth_only === true) {
      return new Response(JSON.stringify({ authorized: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ── เวอร์ชันข้อมูล: จำนวนแถว + เวลาล่าสุด ให้ตู้เทียบว่าข้อมูลเปลี่ยนหรือยัง ──
    const isMissingTable = (err: any) => err?.code === "42P01" || err?.code === "PGRST205" || /does not exist|schema cache/i.test(String(err?.message || ""));
    const buildVersion = async () => {
      const { count: sCount, error: sErr } = await admin
        .from("student_face_descriptors").select("id", { count: "exact", head: true });
      if (sErr) throw sErr;
      let pCount = 0;
      const { count, error: pErr } = await (admin as any)
        .from("personnel_face_descriptors").select("id", { count: "exact", head: true });
      if (pErr) {
        if (!isMissingTable(pErr)) throw pErr;
      } else {
        pCount = count ?? 0;
      }
      const { data: latestRows, error: lErr } = await admin
        .from("student_face_descriptors").select("created_at")
        .order("created_at", { ascending: false }).limit(1);
      if (lErr) throw lErr;
      const latest = (latestRows as any[])?.[0]?.created_at ?? "";
      return { students: sCount ?? 0, staff: pCount, latest, version: `${sCount ?? 0}-${pCount}-${latest}` };
    };

    const readAllPaged = async (table: string, cols: string, optional = false): Promise<any[]> => {
      const out: any[] = [];
      for (let offset = 0; ; offset += 1000) {
        const { data: chunk, error } = await (admin as any)
          .from(table)
          .select(cols)
          .order("id", { ascending: true })
          .range(offset, offset + 999);
        if (error) {
          if (optional && isMissingTable(error)) return [];
          throw error;
        }
        const rows = (chunk as any[]) || [];
        out.push(...rows);
        if (rows.length < 1000) return out;
      }
    };

    if (metaOnly) {
      const version = await buildVersion();
      return new Response(JSON.stringify({ ...version }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const studentCols =
      "id, student_id, descriptor, quality_score" +
      (withImages ? ", face_image" : "") +
      ", students!inner(id, student_code, prefix, first_name, last_name, classrooms!students_classroom_id_fkey(name,grade_level))";

    const data = await readAllPaged("student_face_descriptors", studentCols);

    const map = new Map<string, any>();
    for (const row of data) {
      const sid = row.student_id;
      const s = row.students;
      const name = `${s.prefix || ""}${s.first_name || ""} ${s.last_name || ""}`.trim();
      const cls = s.classrooms ? `${s.classrooms.grade_level || ""}/${s.classrooms.name || ""}` : "-";
      const code = s.student_code || "";
      const existing = map.get(sid);
      if (existing) {
        existing.descriptors.push(row.descriptor as number[]);
        if (withImages && row.face_image && existing.images.length < MAX_IMAGES_PER_PERSON) existing.images.push(row.face_image);
      } else {
        map.set(sid, {
          studentId: sid, studentCode: code, name, classroom: cls,
          descriptors: [row.descriptor as number[]],
          images: withImages && row.face_image ? [row.face_image] : [],
          isStaff: false,
        });
      }
    }

    // ── บุคลากร ──
    if (withStaff) {
      const staffCols =
        "id, personnel_id, descriptor" + (withImages ? ", face_image" : "") +
        ", personnel!inner(id, prefix, first_name, last_name, employee_code, position)";
      const pData = await readAllPaged("personnel_face_descriptors", staffCols, true);
      for (const row of pData) {
        const pid = row.personnel_id;
        const p = row.personnel;
        const key = `staff:${pid}`;
        const existing = map.get(key);
        if (existing) {
          existing.descriptors.push(row.descriptor as number[]);
          if (withImages && row.face_image && existing.images.length < MAX_IMAGES_PER_PERSON) existing.images.push(row.face_image);
        } else {
          map.set(key, {
            studentId: pid,
            studentCode: p.employee_code || "",
            name: `${p.prefix || ""}${p.first_name || ""} ${p.last_name || ""}`.trim(),
            classroom: p.position || "บุคลากร",
            descriptors: [row.descriptor as number[]],
            images: withImages && row.face_image ? [row.face_image] : [],
            isStaff: true,
          });
        }
      }
    }

    const faces = Array.from(map.values());
    const version = await buildVersion();
    return new Response(JSON.stringify({ faces, count: faces.length, ...version }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e: any) {
    return new Response(JSON.stringify({ error: "internal_error" }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
