/**
 * Gate for server routes that use the service-role key.
 *
 * The caller must send their Supabase access token (Authorization: Bearer …). It is verified
 * with Supabase Auth, then matched by email to an ACTIVE staff row with the Admin role.
 * The `limperial_legacy_session` cookie is NOT accepted: it only holds a UserID and can be forged.
 */
import { NextRequest, NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

const deny = (status: number, error: string) => NextResponse.json({ error }, { status });

/** Returns null when the caller is a verified Admin, otherwise the response to send back. */
export async function requireAdmin(request: NextRequest, adminClient: SupabaseClient): Promise<NextResponse | null> {
    const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') || '')?.[1];
    if (!token) return deny(401, 'Please sign in again to manage users.');

    const { data, error } = await adminClient.auth.getUser(token);
    const email = data?.user?.email?.trim().toLowerCase();
    if (error || !email) return deny(401, 'Your sign-in has expired. Please sign in again.');

    const { data: staff, error: staffError } = await adminClient.from('users').select('"Email", "Role", "Status"');
    if (staffError) return deny(503, 'Could not check your permissions. Please try again.');

    const isAdmin = (staff ?? []).some((u: any) =>
        String(u.Email || '').trim().toLowerCase() === email && u.Role === 'Admin' && u.Status === 'Active');
    return isAdmin ? null : deny(403, 'Only an Admin can manage users.');
}
