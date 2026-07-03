import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Deps } from './deps';
import { checkAndNotify } from './notifier';
import { isStale } from './picker';
import { mergeStatusline, parseStatusline } from './snapshots';
import { pollAccount } from './usage';
import type { Config, Gauge, State } from './types';

const GAUGE_LABEL: Record<Gauge['kind'], string> = { session: '5h', weekly_all: 'wk', weekly_scoped: 'F' };
const ORDER: Gauge['kind'][] = ['session', 'weekly_all', 'weekly_scoped'];

function severityMark(gauge: Gauge): string {
  if (gauge.severity === 'critical' || gauge.isActive) return '✗';
  if (gauge.severity === 'warning') return '!';
  return '';
}

export function buildSegment(state: State, cfg: Config, now: Date): string {
  const parts = Object.entries(state.accounts).map(([name, account]) => {
    const marker = state.activeAccount === name ? '⚡' : '';
    if (account.needsLogin) return `${marker}${name} ⚠login`;
    if (!account.snapshot) return `${marker}${name} —`;
    const gauges = [...account.snapshot.gauges]
      .sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))
      .map((gauge) => `${GAUGE_LABEL[gauge.kind]}${Math.round(gauge.percent)}%${severityMark(gauge)}`)
      .join(' ');
    const stale = isStale(account.snapshot, cfg, now) ? '?' : '';
    return `${marker}${name} ${gauges}${stale}`;
  });
  return parts.join(' │ ');
}

function teeRaw(raw: string, path: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = join(dirname(path), `.ccx-tee-${process.pid}.tmp`);
    writeFileSync(tmp, raw);
    renameSync(tmp, path);
  } catch {
    // tee is best-effort; onwatch falls back to API polling
  }
}

async function runPassthrough(cmd: string, raw: string): Promise<string> {
  if (!cmd.trim()) return '';
  try {
    const p = Bun.spawn(['sh', '-c', cmd], {
      stdin: new TextEncoder().encode(raw),
      stdout: 'pipe',
      stderr: 'ignore',
    });
    const out = await new Response(p.stdout).text();
    await p.exited;
    return out.replace(/\n$/, '');
  } catch {
    return '';
  }
}

export async function runStatusline(d: Deps): Promise<void> {
  const raw = await Bun.stdin.text();
  teeRaw(raw, d.cfg.statuslineTeePath);

  let input: unknown = null;
  try { input = JSON.parse(raw); } catch { /* render-only mode */ }

  if (input && d.state.activeAccount && d.state.accounts[d.state.activeAccount]) {
    const account = d.state.accounts[d.state.activeAccount];
    account.snapshot = mergeStatusline(account.snapshot, parseStatusline(input, d.cfg), d.now());
    d.saveState(d.state);
    // parked accounts: at most one sparse poll per interval, piggybacked here
    for (const name of Object.keys(d.state.accounts)) {
      if (name !== d.state.activeAccount) await pollAccount(d, name);
    }
    checkAndNotify(d);
  }

  const rendered = await runPassthrough(d.cfg.statuslinePassthrough, raw);
  const segment = buildSegment(d.state, d.cfg, d.now());
  console.log(rendered ? `${rendered} ${segment}` : segment);
}
