// Server-issued opaque cache scope, never a raw invite code or bearer token.
export function accountCacheKey(base: string, binding?: string): string | null {
  return binding && /^[A-Za-z0-9_-]{43}$/.test(binding) ? `${base}.${binding}` : null;
}
