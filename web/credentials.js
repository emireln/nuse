export function validateCredentials(form, signup) {
  const email = String(form.get('email') ?? '').trim();
  const password = String(form.get('password') ?? '');
  if (signup && password !== String(form.get('confirmPassword') ?? '')) {
    return { error:'passwordMismatch' };
  }
  return { credentials:{ email,password } };
}

export async function authenticate(auth, mode, credentials) {
  const signup = mode === 'signUp';
  const { data, error } = await (signup ? auth.signUp(credentials) : auth.signInWithPassword(credentials));
  if (error) return { error:error.code ?? 'cloudError' };
  if (data?.session) return { session:data.session };
  // Supabase can return an obfuscated signup result for an existing account.
  if (signup && data?.user?.identities?.length === 0) return { error:'accountExists' };
  return { error:signup ? 'confirmAccountEmail' : 'cloudError' };
}
// Remove only the Supabase session and its companion entries on this device.
// A failed token revocation must not leave the desktop signed in locally.
export async function signOutLocally(auth, storage) {
  try { await auth.signOut({ scope:'local' }); }
  catch { /* The local session is still removed below. */ }
  finally {
    const keys = Array.from({ length:storage.length }, (_, index) => storage.key(index));
    for (const key of keys) {
      if (key === 'nuse.auth' || key?.startsWith('nuse.auth-')) storage.removeItem(key);
    }
  }
}
