import { authorizeCaller } from "../_shared/callerAuth.ts";
import { pushOne } from "../_shared/webPush.ts";
import { sendFcm } from "../_shared/fcmPush.ts";
import { corsHeaders } from "../_shared/cors.ts";
import { makeAdmin } from "../_shared/supabaseAdmin.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const admin = makeAdmin();

    // SECURITY: admin users, internal service calls, or database triggers (cron secret) only.
    const caller = await authorizeCaller(req, corsHeaders, { roles: ["admin"], allowCron: true });
    if (caller instanceof Response) return caller;

    const { title, body, url, tag } = await req.json();
    if (!title) {
      return new Response(JSON.stringify({ error: "title required" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const subs: any[] = [];
    for (let offset = 0; ; offset += 1000) {
      const { data: chunk, error } = await admin
        .from("push_subscriptions")
        .select("id,endpoint,p256dh,auth,provider,device_token")
        .order("id", { ascending: true })
        .range(offset, offset + 999);
      if (error) throw error;
      const rows = chunk ?? [];
      subs.push(...rows);
      if (rows.length < 1000) break;
    }
    if (!subs.length) {
      return new Response(JSON.stringify({ sent: 0, total: 0 }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    let sent = 0, failed = 0;
    const errors: string[] = [];
    const CHUNK = 50;
    for (let i = 0; i < subs.length; i += CHUNK) {
      await Promise.all(subs.slice(i, i + CHUNK).map(async (s: any) => {
        const isFcm = s.provider === "fcm" && !!s.device_token;
        const r = isFcm
          ? await sendFcm(s.device_token, { title, body, url, tag })
          : await pushOne(s, { title, body, url, tag });
        if (r.ok) sent++;
        else {
          failed++;
          if (r.gone) {
            const { error: delErr } = await admin.from("push_subscriptions").delete().eq("id", s.id);
            if (delErr) console.warn("send-push-broadcast delete sub failed:", s.id, delErr.message);
          }
          if (!r.skipped && r.error && errors.length < 5) errors.push(`${r.status ?? "?"}: ${r.error}`);
        }
      }));
    }

    return new Response(JSON.stringify({ sent, failed, total: subs.length, errors }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err?.message || String(err) }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
