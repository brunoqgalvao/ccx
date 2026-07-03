export interface OauthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // epoch ms
}

export function parseTokens(blob: string): OauthTokens | null {
  try {
    const o = JSON.parse(blob)?.claudeAiOauth;
    if (typeof o?.accessToken !== 'string' || typeof o?.refreshToken !== 'string') return null;
    return { accessToken: o.accessToken, refreshToken: o.refreshToken, expiresAt: o.expiresAt ?? 0 };
  } catch {
    return null;
  }
}

export function patchTokens(blob: string, tokens: OauthTokens): string {
  const j = JSON.parse(blob);
  j.claudeAiOauth = { ...j.claudeAiOauth, ...tokens };
  return JSON.stringify(j);
}

export async function sha256hex(s: string): Promise<string> {
  const h = new Bun.CryptoHasher('sha256');
  h.update(s);
  return h.digest('hex');
}
