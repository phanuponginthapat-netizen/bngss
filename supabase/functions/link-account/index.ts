import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

import { corsHeaders } from "../_shared/cors.ts";

const FAIL_WINDOW_MS = 15 * 60_000;
const FAIL_MAX = 5;
const failMap = new Map<string, { count: number; resetAt: number }>();

function isFailBlocked(userId: string): boolean {
  const now = Date.now();
  const entry = failMap.get(userId);
  if (!entry || entry.resetAt < now) return false;
  return entry.count >= FAIL_MAX;
}
function recordFail(userId: string): void {
  const now = Date.now();
  if (failMap.size > 2000) failMap.clear();
  const entry = failMap.get(userId);
  if (!entry || entry.resetAt < now) failMap.set(userId, { count: 1, resetAt: now + FAIL_WINDOW_MS });
  else entry.count += 1;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;

    // Verify user
    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user }, error: userErr } = await userClient.auth.getUser();
    if (userErr || !user) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const deny = (error: string, status = 403) => new Response(JSON.stringify({ error }), {
      status, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

    const supabase = createClient(supabaseUrl, serviceKey);
    const { data: currentRoles, error: currentRolesErr } = await supabase
      .from('user_roles')
      .select('role')
      .eq('user_id', user.id);
    if (currentRolesErr) return deny('role_check_failed', 500);
    if ((currentRoles ?? []).some((r: any) => r.role === 'observer')) {
      return deny('observer_read_only', 403);
    }

    if (isFailBlocked(user.id)) return deny('rate_limited', 429);

    const { code, line_id, verify } = await req.json().catch(() => ({}));
    // A session alone does not prove identity: require a confirmed email address.
    if (!user.email || !user.email_confirmed_at) return deny('email_not_confirmed');
    if (!code || typeof code !== 'string' || code.trim().length < 2) {
      return new Response(JSON.stringify({ error: 'Invalid code' }), {
        status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const trimmed = code.trim();

    // Check if code already linked to another user
    let foundType: 'personnel' | 'student' | null = null;
    let recordId: string | null = null;
    let alreadyMine = false;
    let firstName: string | null = null;
    let lastName: string | null = null;

    // Try personnel first
    const { data: personnel, error: perErr } = await supabase
      .from('personnel')
      .select('id, user_id, first_name, last_name, email')
      .eq('employee_code', trimmed)
      .eq('status', 'active')
      .maybeSingle();
    if (perErr) return deny('lookup_failed', 500);

    if (personnel) {
      if (personnel.user_id && personnel.user_id !== user.id) {
        recordFail(user.id);
        return deny('code_already_linked', 409);
      }
      // Staff accounts link only to the email the school registered for that staff member.
      const registered = String(personnel.email || '').trim().toLowerCase();
      if (!registered || registered !== user.email.trim().toLowerCase()) {
        recordFail(user.id);
        return deny('email_mismatch');
      }
      foundType = 'personnel';
      recordId = personnel.id;
      alreadyMine = personnel.user_id === user.id;
      firstName = personnel.first_name;
      lastName = personnel.last_name;
    } else {
      const { data: student, error: stuErr } = await supabase
        .from('students')
        .select('id, auth_user_id, first_name, last_name, national_id')
        .eq('student_code', trimmed)
        .eq('status', 'active')
        .maybeSingle();
      if (stuErr) return deny('lookup_failed', 500);

      if (student) {
        if (student.auth_user_id && student.auth_user_id !== user.id) {
          recordFail(user.id);
          return deny('code_already_linked', 409);
        }
        // Students prove identity with the last 4 digits of their national ID.
        const nid = String(student.national_id || '').replace(/\D/g, '');
        if (nid.length < 4) return deny('needs_admin');
        if (String(verify || '').replace(/\D/g, '') !== nid.slice(-4)) {
          recordFail(user.id);
          return deny('verify_failed');
        }
        foundType = 'student';
        recordId = student.id;
        alreadyMine = student.auth_user_id === user.id;
        firstName = student.first_name;
        lastName = student.last_name;
      }
    }

    if (!foundType || !recordId) {
      recordFail(user.id);
      return deny('code_not_found', 404);
    }

    // Link record to user (atomic race guard prevents overwriting another user's link)
    if (foundType === 'personnel') {
      if (!alreadyMine) {
        const { data: linked, error: linkErr } = await supabase
          .from('personnel')
          .update({ user_id: user.id })
          .eq('id', recordId)
          .is('user_id', null)
          .select('id');
        if (linkErr) return deny('link_failed', 500);
        if (!linked?.length) return deny('code_already_linked', 409);
      }

      // Make sure user has role: teacher (don't downgrade admin/director)
      if ((currentRoles ?? []).length === 0) {
        const { error: insRoleErr } = await supabase.from('user_roles').insert({ user_id: user.id, role: 'teacher' });
        if (insRoleErr && insRoleErr.code !== '23505') return deny('role_assign_failed', 500);
      }
    } else {
      if (!alreadyMine) {
        const { data: linked, error: linkErr } = await supabase
          .from('students')
          .update({ auth_user_id: user.id })
          .eq('id', recordId)
          .is('auth_user_id', null)
          .select('id');
        if (linkErr) return deny('link_failed', 500);
        if (!linked?.length) return deny('code_already_linked', 409);
      }

      if ((currentRoles ?? []).length === 0) {
        const { error: insRoleErr } = await supabase.from('user_roles').insert({ user_id: user.id, role: 'student' });
        if (insRoleErr && insRoleErr.code !== '23505') return deny('role_assign_failed', 500);
      }
    }

    // Update profile
    const profileUpdate: Record<string, unknown> = {
      account_linked: true,
      linked_at: new Date().toISOString(),
      google_email: user.email,
      first_name: firstName,
      last_name: lastName,
    };
    if (foundType === 'personnel') profileUpdate.employee_code = trimmed;
    else profileUpdate.student_code = trimmed;
    if (line_id) profileUpdate.line_id = String(line_id).trim();

    const { error: profErr } = await supabase.from('profiles').update(profileUpdate).eq('id', user.id);
    if (profErr) return deny('profile_update_failed', 500);

    failMap.delete(user.id);
    return new Response(JSON.stringify({
      success: true,
      type: foundType,
      first_name: firstName,
      last_name: lastName,
    }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  } catch (error) {
    console.error('link-account error:', error);
    return new Response(JSON.stringify({ error: 'internal_error' }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
