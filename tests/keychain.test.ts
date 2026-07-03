import { describe, expect, test } from 'bun:test';
import { escapeSecurityArg } from '../src/keychain';

describe('escapeSecurityArg', () => {
  test('wraps in double quotes', () => {
    expect(escapeSecurityArg('abc')).toBe('"abc"');
  });
  test('escapes double quotes and backslashes (JSON blob survives)', () => {
    const blob = '{"claudeAiOauth":{"accessToken":"sk-ant\\"x"}}';
    expect(escapeSecurityArg(blob)).toBe('"{\\"claudeAiOauth\\":{\\"accessToken\\":\\"sk-ant\\\\\\"x\\"}}"');
  });
  test('rejects newlines (would break the one-command-per-line protocol)', () => {
    expect(() => escapeSecurityArg('a\nb')).toThrow();
  });
});
