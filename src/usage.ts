import type { Deps } from './deps';
import { parseTokens } from './creds';
import { LIVE_SERVICE, vaultService } from './keychain';
import { refreshParked } from './vault';

const EXPIRY_MARGIN_MS = 60_000;

export async function pollAccount(d: Deps, name: string, opts: { force?: boolean } = {}): Promise<void> {
  const account = d.state.accounts[name];
  if (!account || account.needsLogin) return;

  const last = account.lastPoll ? Date.parse(account.lastPoll) : 0;
  if (!opts.force && d.now().getTime() - last < d.cfg.pollMinIntervalS * 1000) return;

  const isActive = d.state.activeAccount === name;
  const service = isActive ? LIVE_SERVICE : vaultService(name);

  const readTokens = async () => {
    const blob = await d.kc.read(service);
    return blob ? parseTokens(blob) : null;
  };

  let tokens = await readTokens();
  if (!tokens) return;

  if (!isActive && tokens.expiresAt && tokens.expiresAt < d.now().getTime() + EXPIRY_MARGIN_MS) {
    if (!(await refreshParked(d, name)).ok) {
      // back off; polling with the dead token would 401 → second refresh → duplicate notification
      account.lastPoll = d.now().toISOString();
      d.saveState(d.state);
      return;
    }
    tokens = await readTokens();
    if (!tokens) return;
  }

  account.lastPoll = d.now().toISOString(); // set even on failure: honors min interval as backoff

  let result = await d.api.fetchUsage(tokens.accessToken);
  if (!result.ok && result.status === 401 && !isActive) {
    if ((await refreshParked(d, name)).ok) {
      tokens = await readTokens();
      if (tokens) result = await d.api.fetchUsage(tokens.accessToken);
    }
  }
  if (result.ok) {
    account.snapshot = {
      fetchedAt: d.now().toISOString(),
      source: 'poll',
      model: account.snapshot?.model,
      gauges: result.gauges,
    };
  }
  d.saveState(d.state);
}

export async function refreshAllSnapshots(d: Deps, opts: { force?: boolean } = {}): Promise<void> {
  for (const name of Object.keys(d.state.accounts)) {
    await pollAccount(d, name, opts);
  }
}
