import { useEffect, useState } from "react";
import { useCmsValue } from "@/hooks/useCmsSettings";
import { fetchAppDownloadsJson, resolveStorageUrl } from "@/lib/storageUrl";

/**
 * ไฟล์ติดตั้งโปรแกรมตู้สแกนหน้า (FaceGate)
 *
 * รุ่นล่าสุด = ไฟล์ที่ GitHub Actions "Build FaceGate Agent" สร้างไว้ในพื้นที่เก็บ
 * (manifest หน้า: app-downloads/facegate-version.json)
 * ถ้ายังไม่เคยสร้าง หรืออ่าน manifest ไม่ได้ → กลับไปใช้ไฟล์ที่แพ็กไว้ในโปรเจกต์
 */

/** ไฟล์ติดตั้งที่แพ็กไว้ในโปรเจกต์ — เปิดได้ทันทีโดยไม่ต้องรอ Actions */
export const FACEGATE_BUNDLED_URL = "/downloads/facegate-agent-installer.zip";

export interface FacegateRelease {
  version?: string;
  build?: number | string;
  fileName?: string;
  url?: string;
  sha256?: string;
  sizeBytes?: number;
  releasedAt?: string;
  notes?: string;
}

const SUCCESS_TTL_MS = 10 * 60_000;
const FAILURE_TTL_MS = 30_000;

/** ตัวติดตั้ง Windows (FaceGateSetup.exe) จาก GitHub Releases — ใช้ก่อน zip ถ้ามี */
let cachedExe: { value: FacegateRelease | null; exp: number } | null = null;
let pendingExe: Promise<FacegateRelease | null> | null = null;
async function fetchWindowsInstaller(): Promise<FacegateRelease | null> {
  if (cachedExe && cachedExe.exp > Date.now()) return cachedExe.value;
  if (pendingExe) return pendingExe;
  pendingExe = (async () => {
    try {
      const m = await fetchAppDownloadsJson<any>("release-facegate-windows.json");
      const file = Array.isArray(m?.files) ? m.files.find((f: any) => /\.exe$/i.test(f?.name || "")) : null;
      const value: FacegateRelease | null =
        typeof file?.url === "string" && file.url.startsWith("http")
          ? {
              url: file.url,
              fileName: typeof file.name === "string" && file.name ? file.name : "FaceGateSetup.exe",
              sha256: typeof file.sha256 === "string" ? file.sha256 : undefined,
              sizeBytes: typeof file.sizeBytes === "number" ? file.sizeBytes : undefined,
              version: String(m.version || "").replace(/^v/, ""),
              releasedAt: typeof m.releasedAt === "string" ? m.releasedAt : undefined,
            }
          : null;
      cachedExe = { value, exp: Date.now() + (value ? SUCCESS_TTL_MS : FAILURE_TTL_MS) };
      return value;
    } catch {
      cachedExe = { value: null, exp: Date.now() + FAILURE_TTL_MS };
      return null;
    } finally {
      pendingExe = null;
    }
  })();
  return pendingExe;
}

let cached: { value: FacegateRelease | null; exp: number } | null = null;
let pending: Promise<FacegateRelease | null> | null = null;

export async function fetchFacegateRelease(): Promise<FacegateRelease | null> {
  if (cached && cached.exp > Date.now()) return cached.value;
  if (pending) return pending;
  pending = (async () => {
    try {
      const m = await fetchAppDownloadsJson<FacegateRelease>("facegate-version.json");
      if (m && typeof m.url === "string" && m.url.startsWith("http")) {
        // ลิงก์ใน manifest อาจเป็น public path ของ bucket private → แปลงเป็น signed URL
        const value = { ...m, url: await resolveStorageUrl("app-downloads", m.url) };
        cached = { value, exp: Date.now() + SUCCESS_TTL_MS };
        return value;
      }
      cached = { value: null, exp: Date.now() + FAILURE_TTL_MS };
      return null;
    } catch {
      cached = { value: null, exp: Date.now() + FAILURE_TTL_MS };
      return null;
    } finally {
      pending = null;
    }
  })();
  return pending;
}

/** ลิงก์ดาวน์โหลดโปรแกรมตู้สแกนพร้อมเวอร์ชัน — ใช้ร่วมกันทั้งหน้าแนะนำและหน้าตั้งค่า */
export function useFacegateRelease() {
  const override = useCmsValue("facegate_agent_url");
  const [release, setRelease] = useState<FacegateRelease | null>(
    cached && cached.exp > Date.now() ? cached.value : null,
  );
  const [exe, setExe] = useState<FacegateRelease | null>(
    cachedExe && cachedExe.exp > Date.now() ? cachedExe.value : null,
  );

  useEffect(() => {
    let alive = true;
    fetchFacegateRelease().then((m) => {
      if (alive) setRelease(m);
    });
    fetchWindowsInstaller().then((m) => {
      if (alive) setExe(m);
    });
    return () => {
      alive = false;
    };
  }, []);

  const custom = override.trim();
  const useExe = Boolean(!custom && exe?.url);
  return {
    /** ลิงก์ที่ควรใช้ (ผู้ดูแลใส่เองก่อน แล้วค่อยลิงก์จาก Actions แล้วจึงไฟล์ในโปรเจกต์) */
    url: custom || exe?.url || release?.url || FACEGATE_BUNDLED_URL,
    release: useExe ? exe : release,
    fileName: useExe ? (exe?.fileName || "FaceGateSetup.exe") : (release?.fileName || "facegate-agent-installer.zip"),
    version: (useExe ? exe?.version : release?.version) ?? "",
    /** เป็นตัวติดตั้ง .exe สำหรับ Windows */
    isExe: useExe,
    /** เป็นรุ่นที่ Actions สร้างล่าสุด (ไม่ใช่ไฟล์ตั้งต้นในโปรเจกต์) */
    isBuilt: Boolean(!custom && (exe?.url || release?.url)),
  };
}
