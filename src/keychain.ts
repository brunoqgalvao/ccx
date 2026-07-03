export interface Keychain {
  read(service: string): Promise<string | null>;
  write(service: string, value: string): Promise<void>;
  remove(service: string): Promise<void>;
}

export const LIVE_SERVICE = 'Claude Code-credentials';
export const vaultService = (name: string) => `ccx-vault-${name}`;

export function escapeSecurityArg(value: string): string {
  if (value.includes('\n') || value.includes('\r')) {
    throw new Error('keychain values must not contain newlines');
  }
  return '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

export function realKeychain(user: string = process.env.USER ?? ''): Keychain {
  return {
    async read(service) {
      const p = Bun.spawn(
        ['security', 'find-generic-password', '-s', service, '-a', user, '-w'],
        { stdout: 'pipe', stderr: 'ignore' },
      );
      const out = await new Response(p.stdout).text();
      return (await p.exited) === 0 ? out.replace(/\n$/, '') : null;
    },
    async write(service, value) {
      const cmd =
        `add-generic-password -U -a ${escapeSecurityArg(user)}` +
        ` -s ${escapeSecurityArg(service)} -w ${escapeSecurityArg(value)}\n`;
      const p = Bun.spawn(['security', '-i'], {
        stdin: new TextEncoder().encode(cmd),
        stdout: 'ignore',
        stderr: 'pipe',
      });
      if ((await p.exited) !== 0) {
        const err = await new Response(p.stderr).text();
        throw new Error(`keychain write failed for ${service}: ${err.trim()}`);
      }
    },
    async remove(service) {
      const p = Bun.spawn(
        ['security', 'delete-generic-password', '-s', service, '-a', user],
        { stdout: 'ignore', stderr: 'ignore' },
      );
      await p.exited;
    },
  };
}
