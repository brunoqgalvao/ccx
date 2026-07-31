import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Claude Code's local installer writes `alias claude="$HOME/.claude/local/claude"` into
 *  the user's rc file rather than putting the binary on PATH. Aliases are an interactive-shell
 *  construct: `Bun.spawn` never sees them. So a machine where typing `claude` works fine can
 *  still fail every ccx launch — these are the install locations to fall back to. */
export function fallbackClaudePaths(home: string = homedir()): string[] {
  return [
    join(home, '.claude/local/claude'),
    join(home, '.local/bin/claude'),
  ];
}

export interface ResolveOpts {
  which?: (cmd: string) => string | null;
  exists?: (path: string) => boolean;
  home?: string;
}

export interface Resolved {
  path: string;
  /** false when the binary was found only via a fallback location — ccx works either way,
   *  but tools that shell out to `claude` without this fallback will not. */
  onPath: boolean;
}

export function resolveClaude(opts: ResolveOpts = {}): Resolved | null {
  const which = opts.which ?? ((cmd: string) => Bun.which(cmd));
  const exists = opts.exists ?? existsSync;
  const onPath = which('claude');
  if (onPath) return { path: onPath, onPath: true };
  const fallback = fallbackClaudePaths(opts.home).find(exists);
  return fallback ? { path: fallback, onPath: false } : null;
}

export const CLAUDE_MISSING_MESSAGE = [
  'claude not found.',
  '  If `claude` works when you type it, it is a shell alias — aliases do not exist in',
  '  subprocesses. Put the binary on PATH instead, in ~/.zshrc:',
  '    export PATH="$HOME/.claude/local:$PATH"',
  '  Not installed at all? https://claude.com/claude-code',
].join('\n');

export class ClaudeNotFoundError extends Error {
  constructor() {
    super(CLAUDE_MISSING_MESSAGE);
    this.name = 'ClaudeNotFoundError';
  }
}

/** Resolve or throw with remediation. Callers spawn this path instead of the bare name
 *  'claude', so an aliased-only install still launches. */
export function requireClaude(opts: ResolveOpts = {}): string {
  const found = resolveClaude(opts);
  if (!found) throw new ClaudeNotFoundError();
  return found.path;
}
