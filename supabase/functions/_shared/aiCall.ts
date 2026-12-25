import { buildCouncilMessages } from "./councilPrompt.ts";
// AI call helper — providers loaded from DB (admin-managed) + Key Pool (gemini/groq/openrouter).
// Standalone: ทุก provider ใช้ api_key ของโรงเรียนเอง (ไม่มี Lovable AI gateway)
// Adds aiCouncil() for multi-model parallel analysis + synthesis.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { callWithPool, type PoolProvider } from "./keyPool.ts";
import { getSecret } from "./getSecret.ts";
import { secretKeys } from "./secretKeys.ts";
import { NO_LOVABLE_AI_MSG } from "./standalone.ts";
import { modelCandidates, isModelNotFound } from "./modelAliases.ts";
import { todayBangkokISO } from "./thaiDate.ts";
import { generateResponse } from "npm:@lovable.dev/ai-gateway@0.1.11";

const TIMEOUT_MSG = "AI ใช้เวลาตอบนานเกินไป กรุณาตรวจข้อความก่อนลองใหม่";
const isChat = (fn?: string) => !!fn?.startsWith("ai-chat");

function partText(c: any): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((x) => typeof x === "string" ? x : x?.type === "text" ? String(x.text || "") : "").join("\n");
  return "";
}

/** Final fallback for shared all-role chat when every school-owned provider fails or stalls. */
export async function lovableChatFallback(opts: AICallOpts): Promise<AIResult | null> {
  if (!isChat(opts.functionName) || opts.vision || !Deno.env.get("LOVABLE_API_KEY")) return null;
  const started = Date.now();
  try {
    const instructions = opts.messages.filter((m) => m.role === "system").map((m) => partText(m.content)).join("\n\n");
    const input = opts.messages.filter((m) => m.role !== "system")
      .map((m) => ({ role: m.role as "user" | "assistant", content: partText(m.content) }))
      .filter((m) => m.content.trim());
    const res: any = await generateResponse({ model: "openai/gpt-6-astra", instructions, input, max_output_tokens: opts.max_tokens ?? 1500 } as any);
    const content = typeof res?.output_text === "string" && res.output_text
      ? res.output_text
      : (res?.output ?? []).flatMap((o: any) => o?.content ?? []).filter((c: any) => c?.type === "output_text").map((c: any) => c.text).join("");
    await logUsage({ provider_id: null, provider_name: "lovable-ai", model: "openai/gpt-6-astra", function_name: opts.functionName,
      tokens_input: res?.usage?.input_tokens || 0, tokens_output: res?.usage?.output_tokens || 0, success: !!content,
      error_message: content ? undefined : "empty response", latency_ms: Date.now() - started, called_by: opts.userId });
    return content ? { content, provider: "lovable-ai", model: "openai/gpt-6-astra" } : null;
  } catch (e: any) {
    await logUsage({ provider_id: null, provider_name: "lovable-ai", model: "openai/gpt-6-astra", function_name: opts.functionName,
      tokens_input: 0, tokens_output: 0, success: false, error_message: String(e?.message || e), latency_ms: Date.now() - started, called_by: opts.userId });
    if (e?.name === "TimeoutError" || e?.code === "timeout") throw new Error(TIMEOUT_MSG);
    return null;
  }
}


export interface AIMessage {
  role: "system" | "user" | "assistant";
  content: any;
}

export interface AICallOpts {
  messages: AIMessage[];
  temperature?: number;
  max_tokens?: number;
  json?: boolean;
  vision?: boolean;
  functionName?: string; // for usage log
  userId?: string;
}

export interface AIResult {
  content: string;
  provider: string;
  model: string;
}

// Rough USD per 1K tokens (very approximate; used for admin dashboard estimates only)
const COST_TABLE: Record<string, { in: number; out: number }> = {
  "google/gemini-3.5-flash": { in: 0.00015, out: 0.0006 },
  "google/gemini-2.5-flash": { in: 0.000075, out: 0.0003 },
  "google/gemini-2.5-pro": { in: 0.00125, out: 0.005 },
  "openai/gpt-5": { in: 0.0025, out: 0.01 },
  "openai/gpt-5-mini": { in: 0.00015, out: 0.0006 },
  "openai/gpt-5-nano": { in: 0.00005, out: 0.0002 },
  "deepseek/deepseek-chat-v3.1:free": { in: 0, out: 0 },
  "qwen/qwen-2.5-72b-instruct:free": { in: 0, out: 0 },
  "qwen/qwen2.5-vl-72b-instruct:free": { in: 0, out: 0 },
};

function estimateCost(model: string, inTok: number, outTok: number): number {
  const c = COST_TABLE[model];
  if (!c) return 0;
  return +(((inTok / 1000) * c.in) + ((outTok / 1000) * c.out)).toFixed(6);
}

function getServiceClient() {
  return createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );
}

interface ProviderRow {
  id: string;
  name: string;
  provider_type: string;
  base_url: string;
  api_key: string | null;
  model: string;
  priority: number;
  enabled: boolean;
  supports_vision: boolean;
  supports_json: boolean;
  monthly_call_limit: number | null;
  extra_headers: Record<string, string> | null;
}

async function loadProviders(vision: boolean): Promise<ProviderRow[]> {
  try {
    const sb = getServiceClient();
    const { data } = await sb
      .from("ai_providers")
      .select("*")
      .eq("enabled", true)
      .order("priority", { ascending: true });
    if (!data) return [];
    let list = (data as ProviderRow[]).filter((p) => !vision || p.supports_vision);

    // Enforce monthly_call_limit: drop providers that hit cap this month
    const withLimits = list.filter((p) => p.monthly_call_limit && p.monthly_call_limit > 0);
    if (withLimits.length) {
      const monthStart = new Date(`${todayBangkokISO().slice(0, 7)}-01T00:00:00+07:00`).toISOString();
      const ids = withLimits.map((p) => p.id);
      const tally: Record<string, number> = {};
      for (let from = 0; ; from += 1000) {
        const { data: counts, error: cntErr } = await sb
          .from("ai_usage_logs")
          .select("provider_id")
          .gte("created_at", monthStart)
          .in("provider_id", ids)
          .order("id")
          .range(from, from + 999);
        if (cntErr) throw cntErr;
        for (const r of counts || []) {
          if ((r as any).provider_id) tally[(r as any).provider_id] = (tally[(r as any).provider_id] || 0) + 1;
        }
        if (!counts || counts.length < 1000) break;
      }
      list = list.filter((p) => {
        if (!p.monthly_call_limit || p.monthly_call_limit <= 0) return true;
        return (tally[p.id] || 0) < p.monthly_call_limit;
      });
    }
    return list;
  } catch {
    return [];
  }
}

async function resolveApiKey(p: ProviderRow): Promise<string | undefined> {
  // Standalone: ไม่รองรับ provider แบบ Lovable AI แล้ว
  if (p.provider_type === "lovable") return undefined;
  // For everything else, use the api_key column directly (admin pastes vendor key)
  if (p.api_key && p.api_key.trim()) return p.api_key.trim();
  // Optional env fallbacks for common providers
  if (p.provider_type === "openrouter") return (await getSecret(secretKeys.openrouter)) || undefined;
  if (p.provider_type === "openai") return (await getSecret(secretKeys.openai)) || undefined;
  if (p.provider_type === "deepseek") return (await getSecret(secretKeys.deepseek)) || undefined;
  if (p.provider_type === "groq") return (await getSecret(secretKeys.groq)) || undefined;
  if (p.provider_type === "gemini" || p.provider_type === "google") return (await getSecret(secretKeys.gemini)) || undefined;
  if (p.provider_type === "dashscope") return (await getSecret(secretKeys.dashscope)) || undefined;
  return undefined;
}

async function logUsage(opts: {
  provider_id: string | null;
  provider_name: string;
  model: string;
  function_name?: string;
  tokens_input: number;
  tokens_output: number;
  success: boolean;
  error_message?: string;
  latency_ms: number;
  called_by?: string;
}) {
  try {
    const sb = getServiceClient();
    await sb.from("ai_usage_logs").insert({
      provider_id: opts.provider_id,
      provider_name: opts.provider_name,
      model: opts.model,
      function_name: opts.function_name,
      tokens_input: opts.tokens_input,
      tokens_output: opts.tokens_output,
      estimated_cost: estimateCost(opts.model, opts.tokens_input, opts.tokens_output),
      success: opts.success,
      error_message: opts.error_message?.slice(0, 500),
      latency_ms: opts.latency_ms,
      called_by: opts.called_by,
    });
  } catch (_) { /* ignore log failure */ }
}

export async function aiCall(opts: AICallOpts): Promise<AIResult> {
  let providers = await loadProviders(!!opts.vision);
  if (isChat(opts.functionName)) providers = providers.filter(p => ["groq", "gemini", "google"].includes(p.provider_type));
  // Speed: for text chat try Groq first, then lighter Gemini models (flash often stalls under load).
  if (isChat(opts.functionName) && !opts.vision) {
    const rank = (p: any) => (p.provider_type === "groq" ? 0 : /lite/i.test(String(p.model || "")) ? 1 : 2);
    providers = [...providers].sort((x, y) => rank(x) - rank(y));
  }

  // Hard fallback if DB empty or no providers configured (Standalone: ไม่ใช้ Lovable AI)
  if (providers.length === 0) {
    // ถ้าไม่มี provider ใน DB เลย ให้ตกไปใช้ Key Pool ด้านล่าง (openai/gemini/groq/openrouter)
  }

  const errors: string[] = [];
  for (const p of providers) {
    const key = await resolveApiKey(p);
    if (!key) {
      errors.push(`${p.name}: missing API key`);
      continue;
    }
    // โมเดลหลัก + โมเดลสำรอง (กันโมเดลถูกยกเลิก -> 404 model_not_found)
    const candidates = modelCandidates(p.provider_type, p.model);
    for (const useModel of candidates) {
      const started = Date.now();
      try {
        const body: any = {
          model: useModel,
          messages: opts.messages,
          temperature: opts.temperature ?? 0.7,
        };
        if (opts.max_tokens) body.max_tokens = opts.max_tokens;
        // Only request JSON mode if provider supports it (default true for unknown/legacy rows)
        if (opts.json && p.supports_json !== false) body.response_format = { type: "json_object" };

        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
          ...(p.extra_headers || {}),
        };
        // OpenRouter recommends these
        if (p.provider_type === "openrouter") {
          headers["HTTP-Referer"] = headers["HTTP-Referer"] || (Deno.env.get("APP_URL") || "https://school.local");
          headers["X-Title"] = headers["X-Title"] || "School System";
        }

        const r = await fetch(p.base_url, {
          method: "POST",
          signal: AbortSignal.timeout(isChat(opts.functionName) ? 10000 : 60000),
          headers,
          body: JSON.stringify(body),
        });
        const latency = Date.now() - started;

        if (!r.ok) {
          const t = await r.text();
          const msg = `${p.name}(${useModel}):${r.status}:${t.slice(0, 200)}`;
          errors.push(msg);
          await logUsage({
            provider_id: p.id === "default" ? null : p.id,
            provider_name: p.name,
            model: useModel,
            function_name: opts.functionName,
            tokens_input: 0,
            tokens_output: 0,
            success: false,
            error_message: msg,
            latency_ms: latency,
            called_by: opts.userId,
          });
          if (isModelNotFound(r.status, t)) continue; // ลองโมเดลสำรองถัดไป
          break; // ปัญหา key/quota — ข้ามไป provider ถัดไป
        }
        const data = await r.json();
        const content = data?.choices?.[0]?.message?.content;
        const usage = data?.usage || {};
        if (!content) {
          errors.push(`${p.name}(${useModel}): empty content`);
          continue;
        }

        await logUsage({
          provider_id: p.id === "default" ? null : p.id,
          provider_name: p.name,
          model: useModel,
          function_name: opts.functionName,
          tokens_input: usage.prompt_tokens || 0,
          tokens_output: usage.completion_tokens || 0,
          success: true,
          latency_ms: latency,
          called_by: opts.userId,
        });

        return { content, provider: p.name, model: useModel };
      } catch (e: any) {
        if ((e?.name === "TimeoutError" || e?.name === "AbortError") && !isChat(opts.functionName)) {
          throw new Error(TIMEOUT_MSG);
        }
        const msg = `${p.name}(${useModel}): exception ${e?.message || e}`;
        errors.push(msg);
        await logUsage({
          provider_id: p.id === "default" ? null : p.id,
          provider_name: p.name,
          model: useModel,
          function_name: opts.functionName,
          tokens_input: 0,
          tokens_output: 0,
          success: false,
          error_message: msg,
          latency_ms: Date.now() - started,
          called_by: opts.userId,
        });
        continue;
      }
    }
  }


  // === Final fallback: Key Pool (openai → gemini → groq → openrouter) ===
  const poolOrder: PoolProvider[] = isChat(opts.functionName) ? ["groq", "gemini"] : ["openai", "gemini", "groq", "openrouter"];
  for (const p of poolOrder) {
    try {
      const r = await callWithPool(p, {
        messages: opts.messages,
        temperature: opts.temperature,
        max_tokens: opts.max_tokens,
        json: opts.json,
        vision: opts.vision,
        functionName: opts.functionName,
        userId: opts.userId,
      });
      return { content: r.content, provider: `pool:${p}`, model: r.model };
    } catch (e: any) {
      if (String(e?.message || "").includes("AI ใช้เวลาตอบนานเกินไป") && !isChat(opts.functionName)) throw e;
      errors.push(`pool:${p}: ${e?.message || e}`);
      continue;
    }
  }

  // สรุป error ให้ผู้ใช้อ่านเข้าใจ (ภาษาไทย) พร้อมรายละเอียดสำหรับ admin
  const joined = errors.join(" | ");
  const lower = joined.toLowerCase();
  let reason = "";
  if (errors.length === 0) {
    reason = opts.vision
      ? "ไม่มี AI provider ที่รองรับ Vision/OCR — admin ต้องเปิดใช้งาน provider ที่ supports_vision=true หรือเพิ่ม key ที่ /dashboard/admin/ai-key-pool"
      : "ไม่มี AI provider ที่เปิดใช้งานและมี API key — admin โปรดตั้งค่าที่ /dashboard/admin/ai-providers หรือ /dashboard/admin/ai-key-pool";
  } else if (lower.includes("insufficient balance") || lower.includes("quota") || lower.includes("402") || lower.includes("429")) {
    reason = "AI ใช้งานไม่ได้ชั่วคราว: เครดิต/โควตาของ API key หมด — admin โปรดเติมเครดิตหรือเพิ่ม key สำรองที่ /dashboard/admin/ai-key-pool";
  } else if (lower.includes("missing api key") || lower.includes("no active")) {
    reason = "AI ใช้งานไม่ได้: ยังไม่มี API key ที่ใช้งานได้ — admin โปรดเพิ่ม key ที่ /dashboard/admin/ai-key-pool";
  } else if (lower.includes("no longer available") || lower.includes("does not exist") || lower.includes("model_not_found")) {
    reason = "AI ใช้งานไม่ได้: โมเดลที่ตั้งค่าไว้ถูกยกเลิกโดยผู้ให้บริการ — admin โปรดแก้ชื่อโมเดลที่ /dashboard/admin/ai-providers";
  } else {
    reason = "AI ใช้งานไม่ได้ชั่วคราว โปรดลองใหม่อีกครั้ง";
  }
  const hint = reason;
  if (errors.length === 0) console.warn(NO_LOVABLE_AI_MSG);
  console.error("aiCall failed:", joined);
  throw new Error(hint);

}

// ============================================================
// aiCouncil — runs multiple pool providers in parallel, then asks
// a synthesizer model to merge their analyses into the best answer.
// Use for high-stakes / complex tasks where breadth + cross-check matter.
// ============================================================
export interface CouncilOpts extends AICallOpts {
  providers?: PoolProvider[];
  synthesizer?: PoolProvider;
  synthesize?: boolean;
}

export interface CouncilResult extends AIResult {
  panel: Array<{ provider: string; model: string; content: string; ok: boolean; error?: string }>;
}

export async function aiCouncil(opts: CouncilOpts): Promise<CouncilResult> {
  const providers = isChat(opts.functionName) ? ["groq", "gemini"] as PoolProvider[] : opts.providers || ["openai", "gemini", "groq", "openrouter"];
  const synth = isChat(opts.functionName) ? "gemini" : opts.synthesizer || "openai";

  const results = await Promise.all(providers.map(async (p) => {
    try {
      const r = await callWithPool(p, {
        messages: opts.messages,
        temperature: opts.temperature ?? 0.4,
        max_tokens: opts.max_tokens,
        json: false,
        vision: opts.vision,
        functionName: opts.functionName,
        userId: opts.userId,
      });
      return { provider: `pool:${p}`, model: r.model, content: r.content, ok: true as const };
    } catch (e: any) {
      return { provider: `pool:${p}`, model: "", content: "", ok: false as const, error: String(e?.message || e) };
    }
  }));

  const successes = results.filter((r) => r.ok);
  if (successes.length === 0) {
    if (results.some(r => r.error?.includes("AI ใช้เวลาตอบนานเกินไป"))) {
      throw new Error("AI ใช้เวลาตอบนานเกินไป กรุณาตรวจข้อความก่อนลองใหม่");
    }
    const single = await aiCall(opts);
    return { ...single, panel: results };
  }
  if (opts.synthesize === false || successes.length === 1) {
    const best = successes[0];
    return { content: best.content, provider: best.provider, model: best.model, panel: results };
  }

  const synthMessages = buildCouncilMessages(opts.messages, successes);

  try {
    const merged = await callWithPool(synth, {
      messages: synthMessages,
      temperature: 0.3,
      max_tokens: opts.max_tokens,
      functionName: opts.functionName,
      userId: opts.userId,
    });
    return { content: merged.content, provider: `council:${synth}`, model: merged.model, panel: results };
  } catch {
    const best = successes[0];
    return { content: best.content, provider: best.provider, model: best.model, panel: results };
  }
}

