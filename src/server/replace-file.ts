import { spawnSync } from 'node:child_process';
import { constants, lstatSync, realpathSync, renameSync, type Stats } from 'node:fs';
import { mkdtemp, open, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export function fileRevision(stat: Stats) {
  return `${stat.ino}-${stat.size}-${stat.mtimeMs}-${stat.ctimeMs}`;
}

function currentFile(path: string, original: Stats) {
  const latest = lstatSync(path, { throwIfNoEntry: false });
  return (
    latest?.isFile() &&
    latest.dev === original.dev &&
    fileRevision(latest) === fileRevision(original) &&
    realpathSync(path) === path
  );
}

function copyMetadataAndData(original: Stats, fd: number, destination: string) {
  const mac = process.platform === 'darwin';
  // Both sources identify the already-open inode, even if someone changes its pathname.
  const source = mac ? `/.vol/${original.dev}/${original.ino}` : '/proc/self/fd/3';
  const args = mac
    ? ['-cp', source, destination]
    : ['--preserve=mode,ownership,timestamps,xattr', '--reflink=auto', '--', source, destination];
  const result = spawnSync('/bin/cp', args, {
    stdio: ['ignore', 'ignore', 'pipe', fd],
    encoding: 'utf8',
  });
  if (result.status !== 0 || result.stderr)
    throw new Error(
      'Could not preserve the original file metadata. The draft is available to export.',
    );
}

export async function replaceFile(
  path: string,
  handle: FileHandle,
  original: Stats,
  bytes: Buffer,
) {
  if (!currentFile(path, original)) return false;
  if (original.size === bytes.length && (await handle.readFile()).equals(bytes))
    return currentFile(path, original);
  if (original.nlink !== 1)
    throw new Error(
      'This file has multiple hard links. Export a copy to keep the linked originals intact.',
    );
  const directory = await mkdtemp(join(dirname(path), '.tesseract-'));
  const temporary = join(directory, 'replacement');
  try {
    if (process.platform === 'win32') {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600, flush: true });
      if (!currentFile(path, original)) return false;
      // ReplaceFileW carries over creation time, the DACL and alternate data streams.
      const program = join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
      const result = spawnSync(
        program,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '[IO.File]::Replace($env:TESSERACT_STAGED_FILE,$env:TESSERACT_ORIGINAL_FILE,[NullString]::Value,$false); if (!$?) { exit 1 }',
        ],
        {
          env: { ...process.env, TESSERACT_STAGED_FILE: temporary, TESSERACT_ORIGINAL_FILE: path },
          windowsHide: true,
        },
      );
      if (result.status !== 0)
        throw new Error('Could not replace the file with its original metadata.');
    } else {
      copyMetadataAndData(original, handle.fd, temporary);
      const copy = await stat(temporary);
      if (copy.uid !== original.uid || copy.gid !== original.gid || copy.mode !== original.mode)
        throw new Error('Could not preserve the original ownership or permissions.');
      // Write to the metadata-bearing copy so the filesystem applies ordinary write
      // semantics (size, modification time and invalidation of privileged attributes).
      const staged = await open(
        temporary,
        constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW,
      );
      try {
        await staged.writeFile(bytes);
        await staged.sync();
      } finally {
        await staged.close();
      }
      if (!currentFile(path, original)) return false;
      renameSync(temporary, path);
    }
    return true;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
