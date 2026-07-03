import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Config } from './types';

export const DEFAULT_CONFIG: Config = {
  switchMinResetWaitMin: 30,
  pollMinIntervalS: 300,
  staleAfterMin: 30,
  tiebreakMargin: 5,
  warningPct: 75,
  criticalPct: 95,
  downgradeModel: 'opus',
  statuslinePassthrough: 'bun x ccusage statusline',
  statuslineTeePath: join(homedir(), '.onwatch/data/anthropic-statusline.json'),
  claudeCodeUaVersion: '2.1.199',
};
