import type { Deps } from './deps';
import type { Severity } from './types';

const RANK: Record<Severity, number> = { normal: 0, warning: 1, critical: 2 };
const THROTTLE_MS = 60 * 60_000;
const GAUGE_NAME: Record<string, string> = {
  session: '5h session', weekly_all: 'weekly', weekly_scoped: 'scoped weekly',
};

export function checkAndNotify(d: Deps): void {
  const now = d.now();
  let dirty = false;
  for (const [name, account] of Object.entries(d.state.accounts)) {
    for (const gauge of account.snapshot?.gauges ?? []) {
      const key = `${name}:${gauge.kind}${gauge.scopeModel ? `:${gauge.scopeModel}` : ''}`;
      const prev = d.state.notifier.lastSeverity[key] ?? 'normal';
      if (gauge.severity === prev) continue;
      if (RANK[gauge.severity] > RANK[prev]) {
        const lastAt = d.state.notifier.lastNotified[key];
        const inWindow = lastAt !== undefined && now.getTime() - Date.parse(lastAt) < THROTTLE_MS;
        // escalations PAST the severity we last notified about bypass the throttle
        const lastNotifiedSev = d.state.notifier.lastNotifiedSeverity[key] ?? 'normal';
        if (!inWindow || RANK[gauge.severity] > RANK[lastNotifiedSev]) {
          const scope = gauge.scopeModel ? ` (${gauge.scopeModel})` : '';
          d.notify(
            `ccx: ${name} ${gauge.severity}`,
            `${GAUGE_NAME[gauge.kind]}${scope} at ${Math.round(gauge.percent)}%, resets ${new Date(gauge.resetsAt).toLocaleTimeString()}`,
          );
          d.state.notifier.lastNotified[key] = now.toISOString();
          d.state.notifier.lastNotifiedSeverity[key] = gauge.severity;
        }
      }
      d.state.notifier.lastSeverity[key] = gauge.severity;
      dirty = true;
    }
  }
  if (dirty) d.saveState(d.state);
}

export function osascriptNotify(title: string, message: string): void {
  Bun.spawn(
    ['osascript', '-e', `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)}`],
    { stdout: 'ignore', stderr: 'ignore' },
  );
}
