import type { Deps } from './deps';
import { parseTokens, patchTokens, sha256hex } from './creds';
import { LIVE_SERVICE, vaultService } from './keychain';

export type OwnerResult =
  | { kind: 'owned'; name: string }
  | { kind: 'foreign'; uuid: string }
  | { kind: 'unresolved' }
  | { kind: 'empty' };

export async function resolveOwner(d: Deps): Promise<OwnerResult> {
  let blob = await d.kc.read(LIVE_SERVICE);
  if (!blob) return { kind: 'empty' };
  let tokens = parseTokens(blob);
  if (!tokens) return { kind: 'unresolved' };

  const hash = await sha256hex(tokens.refreshToken);
  for (const [name, a] of Object.entries(d.state.accounts)) {
    if (a.refreshTokenHash === hash) return { kind: 'owned', name };
  }

  let profile = await d.api.fetchProfile(tokens.accessToken);
  if (!profile.ok && profile.status === 401) {
    // live access token expired: refresh the live slot's own pair in place, then retry
    const refreshed = await d.api.refreshTokens(tokens.refreshToken);
    if (refreshed.ok) {
      blob = patchTokens(blob, refreshed.tokens);
      await d.kc.write(LIVE_SERVICE, blob);
      tokens = refreshed.tokens;
      profile = await d.api.fetchProfile(tokens.accessToken);
    }
  }
  if (!profile.ok) return { kind: 'unresolved' };

  for (const [name, a] of Object.entries(d.state.accounts)) {
    if (a.accountUuid === profile.uuid) return { kind: 'owned', name };
  }
  return { kind: 'foreign', uuid: profile.uuid };
}

export async function syncBack(d: Deps): Promise<{ ok: boolean; reason?: string }> {
  const owner = await resolveOwner(d);
  if (owner.kind === 'empty') {
    d.state.syncPending = false;
    d.saveState(d.state);
    return { ok: true };
  }
  if (owner.kind === 'foreign') {
    return { ok: false, reason: `live slot holds an unknown account (${owner.uuid}) — run \`ccx import <name>\`` };
  }
  if (owner.kind === 'unresolved') {
    d.state.syncPending = true;
    d.saveState(d.state);
    return { ok: false, reason: 'ownership unresolved (offline?) — sync deferred' };
  }
  const blob = (await d.kc.read(LIVE_SERVICE))!;
  await d.kc.write(vaultService(owner.name), blob);
  const tokens = parseTokens(blob)!;
  d.state.accounts[owner.name].refreshTokenHash = await sha256hex(tokens.refreshToken);
  d.state.activeAccount = owner.name;
  d.state.syncPending = false;
  d.saveState(d.state);
  return { ok: true };
}

export async function activate(d: Deps, name: string): Promise<{ ok: boolean; reason?: string }> {
  const sync = await syncBack(d);
  if (!sync.ok) {
    // GUARD: never clobber a live slot whose rotated tokens aren't captured anywhere.
    return { ok: false, reason: `swap aborted: ${sync.reason}` };
  }
  const blob = await d.kc.read(vaultService(name));
  if (!blob) return { ok: false, reason: `no vault entry for "${name}" — run \`ccx import ${name}\`` };
  await d.kc.write(LIVE_SERVICE, blob);
  const tokens = parseTokens(blob);
  if (tokens && d.state.accounts[name]) {
    d.state.accounts[name].refreshTokenHash = await sha256hex(tokens.refreshToken);
  }
  d.state.activeAccount = name;
  d.saveState(d.state);
  return { ok: true };
}

export async function importAccount(d: Deps, name: string, opts: { force?: boolean } = {}): Promise<{ ok: boolean; reason?: string }> {
  let blob = await d.kc.read(LIVE_SERVICE);
  if (!blob) return { ok: false, reason: 'live slot empty — log in with `claude` first' };
  let tokens = parseTokens(blob);
  if (!tokens) return { ok: false, reason: 'live slot credentials unparseable' };

  let profile = await d.api.fetchProfile(tokens.accessToken);
  if (!profile.ok && profile.status === 401) {
    const refreshed = await d.api.refreshTokens(tokens.refreshToken);
    if (refreshed.ok) {
      blob = patchTokens(blob, refreshed.tokens);
      await d.kc.write(LIVE_SERVICE, blob);
      tokens = refreshed.tokens;
      profile = await d.api.fetchProfile(tokens.accessToken);
    }
  }
  if (!profile.ok) return { ok: false, reason: 'cannot reach the profile endpoint to identify this account' };

  // token-loss guard: overwriting a name that is bound to a DIFFERENT account destroys
  // that account's only stored token pair
  const existing = d.state.accounts[name];
  if (existing?.accountUuid && existing.accountUuid !== profile.uuid && !opts.force) {
    return {
      ok: false,
      reason: `"${name}" is already bound to a different account (${existing.email}); re-run with --force to overwrite its vault entry`,
    };
  }

  await d.kc.write(vaultService(name), blob);
  d.state.accounts[name] = {
    ...(d.state.accounts[name] ?? {}),
    accountUuid: profile.uuid,
    email: profile.email,
    refreshTokenHash: await sha256hex(tokens.refreshToken),
    needsLogin: false,
  };
  d.state.activeAccount = name;
  d.state.syncPending = false;
  d.saveState(d.state);
  return { ok: true };
}

export async function refreshParked(d: Deps, name: string): Promise<{ ok: boolean; reason?: string }> {
  if (name === d.state.activeAccount) {
    return { ok: false, reason: 'active account tokens are managed by Claude Code' };
  }
  const blob = await d.kc.read(vaultService(name));
  if (!blob) return { ok: false, reason: `no vault entry for "${name}"` };
  const tokens = parseTokens(blob);
  if (!tokens) return { ok: false, reason: 'vault entry unparseable' };

  const refreshed = await d.api.refreshTokens(tokens.refreshToken);
  if (!refreshed.ok) {
    if (refreshed.invalidGrant) {
      d.state.accounts[name].needsLogin = true;
      d.saveState(d.state);
      d.notify('ccx: re-login needed', `Account "${name}" refresh token is dead. Log in with claude, then \`ccx import ${name}\`.`);
      return { ok: false, reason: 'invalid_grant — account needs interactive re-login' };
    }
    return { ok: false, reason: 'token refresh failed (network?)' };
  }
  await d.kc.write(vaultService(name), patchTokens(blob, refreshed.tokens));
  d.state.accounts[name].refreshTokenHash = await sha256hex(refreshed.tokens.refreshToken);
  d.state.accounts[name].needsLogin = false;
  d.saveState(d.state);
  return { ok: true };
}
