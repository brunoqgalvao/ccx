import { describe, expect, test } from 'bun:test';
import {
  CLAUDE_MISSING_MESSAGE,
  ClaudeNotFoundError,
  fallbackClaudePaths,
  requireClaude,
  resolveClaude,
} from '../src/claudebin';

const HOME = '/home/tester';
const LOCAL = `${HOME}/.claude/local/claude`;

const none = { which: () => null, exists: () => false, home: HOME };

describe('resolveClaude', () => {
  test('prefers PATH and flags it as on-PATH', () => {
    const r = resolveClaude({ ...none, which: () => '/usr/local/bin/claude' });
    expect(r).toEqual({ path: '/usr/local/bin/claude', onPath: true });
  });

  test('falls back to the local install when PATH misses — the alias case', () => {
    const r = resolveClaude({ ...none, exists: (p) => p === LOCAL });
    expect(r).toEqual({ path: LOCAL, onPath: false });
  });

  test('falls back to ~/.local/bin', () => {
    const p = `${HOME}/.local/bin/claude`;
    expect(resolveClaude({ ...none, exists: (q) => q === p })).toEqual({ path: p, onPath: false });
  });

  test('PATH wins over an existing fallback', () => {
    const r = resolveClaude({ ...none, which: () => '/usr/local/bin/claude', exists: () => true });
    expect(r?.path).toBe('/usr/local/bin/claude');
  });

  test('prefers ~/.claude/local over ~/.local/bin when both exist', () => {
    expect(resolveClaude({ ...none, exists: () => true })?.path).toBe(LOCAL);
  });

  test('null when nothing is installed anywhere', () => {
    expect(resolveClaude(none)).toBeNull();
  });
});

describe('fallbackClaudePaths', () => {
  test('are absolute and rooted at the given home', () => {
    for (const p of fallbackClaudePaths(HOME)) expect(p.startsWith(`${HOME}/`)).toBe(true);
  });
});

describe('requireClaude', () => {
  test('returns the resolved path', () => {
    expect(requireClaude({ ...none, exists: (p) => p === LOCAL })).toBe(LOCAL);
  });

  test('throws ClaudeNotFoundError with remediation when unresolvable', () => {
    expect(() => requireClaude(none)).toThrow(ClaudeNotFoundError);
    try {
      requireClaude(none);
    } catch (e) {
      // the whole point of the error: it must name the alias trap and the fix
      expect((e as Error).message).toBe(CLAUDE_MISSING_MESSAGE);
      expect((e as Error).message).toContain('alias');
      expect((e as Error).message).toContain('export PATH="$HOME/.claude/local:$PATH"');
    }
  });
});
