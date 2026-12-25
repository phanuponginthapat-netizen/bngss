// Auto-pull bundle from upstream URL and apply via system-update logic.
// Triggered by pg_cron every 6 hours, or manually by admin.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

import { corsHeadersWithCronAndMethods as corsHeaders } from "../_shared/cors.ts";
import { requireCronOrAdmin } from "../_shared/requireCron.ts";

const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...corsHeaders, "Content-Type": "application/json" } });

const ALLOWED_SUFFIXES = [
  ".supabase.co",
  ".supabase.in",
  ".githubusercontent.com",
];
const ALLOWED_EXACT_HOSTS = [
  "bngss.online",
  "www.bngss.online",
  "bngss.lovable.app",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
];
const MAX_BUNDLE_BYTES = 10 * 1024 * 1024;
const SECRET_SETTING_KEY_RE = /token|secret|password|api_?key|webhook|credential|private_?key|channel_category_routing/i;

function envAllowedHosts(): string[] {
  return [Deno.env.get("APP_URL"), Deno.env.get("PUBLIC_ORIGIN"), ...(Deno.env.get("ALLOWED_BUNDLE_ORIGINS") ?? "").split(",")]
    .map((v) => { try { return new URL((v ?? "").trim()).hostname.toLowerCase(); } catch { return ""; } })
    .filter(Boolean);
}

function isAllowedUrl(u: string): boolean {
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
    if (host.includes(":") || host.startsWith("[")) return false;
    if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
    if (ALLOWED_EXACT_HOSTS.includes(host) || envAllowedHosts().includes(host)) return true;
    return ALLOWED_SUFFIXES.some((s) => host.endsWith(s));
  } catch { return false; }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  const denied = await requireCronOrAdmin(req, corsHeaders);
  if (denied) return denied;

  try {
    const supaUrl = Deno.env.get("SUPABASE_URL")!;
    const srv = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(supaUrl, srv);

    const body = await req.json().catch(() => ({}));
    const onlyId: string | undefined = body.id;

    // Load active subscriptions
    let q = admin.from("upstream_subscription").select("*").eq("auto_pull", true);
    if (onlyId) q = admin.from("upstream_subscription").select("*").eq("id", onlyId);
    const { data: subs, error: subErr } = await q;
    if (subErr) return json({ error: subErr.message }, 500);

    const results: any[] = [];
    let anyFailed = false;
    for (const sub of subs || []) {
      const url = sub.bundle_url as string;
      if (!isAllowedUrl(url)) {
        anyFailed = true;
        const { error: uErr } = await admin.from("upstream_subscription").update({
          last_status: "error", last_error: "url not allowed", last_pulled_at: new Date().toISOString(),
        }).eq("id", sub.id);
        if (uErr) console.error("upstream_subscription update failed:", uErr.message);
        results.push({ id: sub.id, status: "error", error: "url not allowed" });
        continue;
      }

      try {
        const r = await fetch(url, {
          headers: { "Cache-Control": "no-cache" },
          redirect: "error",
          signal: AbortSignal.timeout(20_000),
        });
        if (!r.ok) throw new Error(`fetch ${r.status}`);
        const contentLen = Number(r.headers.get("content-length") || 0);
        if (contentLen > MAX_BUNDLE_BYTES) throw new Error("bundle too large");
        const rawText = await r.text();
        if (new TextEncoder().encode(rawText).byteLength > MAX_BUNDLE_BYTES) throw new Error("bundle too large");
        const bundle = JSON.parse(rawText);
        const version = bundle?.version || "";

        if (sub.last_version && sub.last_version === version) {
          const { error: uErr } = await admin.from("upstream_subscription").update({
            last_status: "up_to_date", last_error: null, last_pulled_at: new Date().toISOString(),
          }).eq("id", sub.id);
          if (uErr) throw new Error(`subscription update failed: ${uErr.message}`);
          results.push({ id: sub.id, status: "up_to_date", version });
          continue;
        }

        // Inline upsert using the SAME SYNC_TABLES whitelist as system-update, stripping secret settings
        const SYNC_TABLES: { table: string; pk: string[]; filter?: (row: any) => boolean; sanitize?: (row: any) => any }[] = [
          {
            table: "school_settings",
            pk: ["id"],
            filter: (row) => !SECRET_SETTING_KEY_RE.test(String(row?.setting_key ?? row?.key ?? "")),
          },
          { table: "cms_settings", pk: ["key"], filter: (row) => row?.is_public === true && !SECRET_SETTING_KEY_RE.test(String(row?.key ?? "")) },
          { table: "cms_pages", pk: ["slug"] },
          { table: "cms_menu_items", pk: ["id"] },
          { table: "app_secrets", pk: ["key"], sanitize: (r) => ({ key: r.key, description: r.description, category: r.category }) },
          { table: "news_posts", pk: ["id"] },
          { table: "academic_events", pk: ["id"] },
          { table: "subjects", pk: ["id"] },
          { table: "classrooms", pk: ["id"] },
          { table: "assessment_criteria", pk: ["id"] },
          { table: "subject_indicators", pk: ["id"] },
          { table: "google_chat_webhooks", pk: ["id"], sanitize: (r) => ({ id: r.id, name: r.name, category: r.category, enabled: r.enabled }) },
          { table: "district_api_keys", pk: ["id"], sanitize: (r) => ({ id: r.id, name: r.name, scopes: r.scopes, enabled: r.enabled }) },
        ];

        const report: Record<string, any> = {};
        if (!bundle?.tables || typeof bundle.tables !== "object") throw new Error("invalid bundle");
        for (const t of SYNC_TABLES) {
          const rows: any[] = bundle.tables[t.table];
          if (!Array.isArray(rows) || rows.length === 0) { report[t.table] = { upserted: 0 }; continue; }
          const filtered = t.filter ? rows.filter(t.filter) : rows;
          if (filtered.length === 0) { report[t.table] = { upserted: 0, skipped: rows.length }; continue; }
          const payload = filtered.map((row) => (t.sanitize ? t.sanitize(row) : row));
          const { error } = await admin.from(t.table).upsert(payload, { onConflict: t.pk.join(",") });
          report[t.table] = error ? { upserted: 0, error: error.message } : { upserted: payload.length };
        }

        const hasErr = Object.values(report).some((r: any) => r.error);
        if (hasErr) anyFailed = true;
        const { error: cbErr } = await admin.from("config_bundles").insert({
          version: version || new Date().toISOString(),
          source_url: url,
          content: { tables: Object.keys(report), report },
          applied_at: new Date().toISOString(),
          status: hasErr ? "partial" : "applied",
          notes: JSON.stringify({ via: "auto-pull", report }),
        });
        if (cbErr) throw new Error(`config_bundles insert failed: ${cbErr.message}`);

        const { error: upErr } = await admin.from("upstream_subscription").update({
          last_version: version,
          last_status: hasErr ? "partial" : "applied",
          last_error: hasErr ? "some tables failed" : null,
          last_pulled_at: new Date().toISOString(),
        }).eq("id", sub.id);
        if (upErr) throw new Error(`subscription update failed: ${upErr.message}`);

        results.push({ id: sub.id, status: hasErr ? "partial" : "applied", version, report });
      } catch (e: any) {
        anyFailed = true;
        const { error: uErr } = await admin.from("upstream_subscription").update({
          last_status: "error", last_error: e?.message || "pull failed", last_pulled_at: new Date().toISOString(),
        }).eq("id", sub.id);
        if (uErr) console.error("upstream_subscription error update failed:", uErr.message);
        results.push({ id: sub.id, status: "error", error: e?.message });
      }
    }

    return json({ ok: !anyFailed, results }, anyFailed ? 500 : 200);
  } catch (e: any) {
    console.error("auto-pull-bundle error:", e);
    return json({ error: e?.message || "internal_error" }, 500);
  }
});
