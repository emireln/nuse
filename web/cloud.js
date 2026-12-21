import { createClient } from '@supabase/supabase-js';

const url = import.meta.env.VITE_NUSE_SUPABASE_URL;
const key = import.meta.env.VITE_NUSE_SUPABASE_PUBLISHABLE_KEY;
export const cloud = url && key ? createClient(url, key, {
  auth: { detectSessionInUrl: false, storageKey: 'nuse.auth', flowType: 'pkce' },
}) : null;

export function checked(result) {
  if (result.error) throw new Error(result.error.code ?? 'cloud');
  return result.data;
}
