import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { createServer } from '../../src/daemon/server';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ClipboardResult } from '../../src/lib/clipboard';

const SHIM = resolve(import.meta.dir, '../../remote/xclip');
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const imageClipboard = async (): Promise<ClipboardResult> => ({
  type: 'image',
  format: 'png',
  data: PNG,
});
const emptyClipboard = async (): Promise<ClipboardResult> => ({ type: 'empty' });

describe('remote/xclip shim', () => {
  let tempDir: string;
  let sockPath: string;
  let realXclip: string;
  let server: { stop: () => Promise<void> } | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'mole-shim-'));
    sockPath = join(tempDir, 'clip.sock');
    // Stand-in for /usr/bin/xclip: echoes its argv so fallbacks are observable.
    realXclip = join(tempDir, 'real-xclip');
    writeFileSync(realXclip, '#!/usr/bin/env bash\necho "REAL_XCLIP $*"\nexit 1\n');
    chmodSync(realXclip, 0o755);
  });

  afterEach(async () => {
    if (server) await server.stop();
    server = undefined;
    rmSync(tempDir, { recursive: true, force: true });
  });

  // Must be async: the daemon server runs in this process and has to keep
  // serving while the shim's curl talks to it.
  async function runShim(args: string[]) {
    const proc = Bun.spawn(['bash', SHIM, ...args], {
      env: { ...process.env, MOLE_SOCKET: sockPath, MOLE_REAL_XCLIP: realXclip },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, code] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      proc.exited,
    ]);
    return { stdout: new Uint8Array(stdout), text: new TextDecoder().decode(stdout), code };
  }

  // Claude Code's Linux paste spawns ["xclip", "-selection", "clipboard", "-o", "-t", <type>].
  const ORDERS = {
    'legacy order (-t before -o)': (t: string) => ['-selection', 'clipboard', '-t', t, '-o'],
    'Claude Code order (-o before -t)': (t: string) => ['-selection', 'clipboard', '-o', '-t', t],
  };

  for (const [name, argv] of Object.entries(ORDERS)) {
    describe(name, () => {
      test('TARGETS query reports image/png when the clipboard has an image', async () => {
        server = await createServer(sockPath, imageClipboard);
        const r = await runShim(argv('TARGETS'));
        expect(r.code).toBe(0);
        expect(r.text).toBe('image/png\n');
      });

      test('image/png read returns the image bytes', async () => {
        server = await createServer(sockPath, imageClipboard);
        const r = await runShim(argv('image/png'));
        expect(r.code).toBe(0);
        expect(r.stdout).toEqual(PNG);
      });

      test('TARGETS query falls back to real xclip when the clipboard has no image', async () => {
        server = await createServer(sockPath, emptyClipboard);
        const r = await runShim(argv('TARGETS'));
        expect(r.text).toBe(`REAL_XCLIP ${argv('TARGETS').join(' ')}\n`);
      });
    });
  }

  test('falls back to real xclip when the daemon socket is missing', async () => {
    const args = ['-selection', 'clipboard', '-o', '-t', 'TARGETS'];
    const r = await runShim(args);
    expect(r.text).toBe(`REAL_XCLIP ${args.join(' ')}\n`);
  });

  test('passes non-clipboard selections through untouched', async () => {
    server = await createServer(sockPath, imageClipboard);
    const args = ['-selection', 'primary', '-o', '-t', 'TARGETS'];
    const r = await runShim(args);
    expect(r.text).toBe(`REAL_XCLIP ${args.join(' ')}\n`);
  });

  test('passes clipboard writes through untouched', async () => {
    server = await createServer(sockPath, imageClipboard);
    const args = ['-selection', 'clipboard', '-t', 'image/png', '-i'];
    const r = await runShim(args);
    expect(r.text).toBe(`REAL_XCLIP ${args.join(' ')}\n`);
  });
});
