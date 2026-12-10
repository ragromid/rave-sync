import { spawnSync } from 'node:child_process';

/**
 * Копирование текста в системный буфер обмена (Windows / macOS / Linux).
 */
export function copyToClipboard(text) {
  const value = String(text || '');
  if (!value) return false;

  const platform = process.platform;
  if (platform === 'win32') {
    const res = spawnSync('clip', [], { input: value, encoding: 'utf8' });
    return res.status === 0;
  }
  if (platform === 'darwin') {
    const res = spawnSync('pbcopy', [], { input: value, encoding: 'utf8' });
    return res.status === 0;
  }

  for (const [cmd, args] of [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']],
  ]) {
    const res = spawnSync(cmd, args, { input: value, encoding: 'utf8' });
    if (res.status === 0) return true;
  }
  return false;
}
