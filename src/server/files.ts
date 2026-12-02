import { constants } from 'node:fs';
import { open, opendir, realpath, stat as pathStat } from 'node:fs/promises';
import path from 'node:path';

function containsPath(root: string, target: string) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export class FileAccess {
  constructor(
    readonly roots: string[],
    readonly writableFiles = new Set<string>(),
  ) {}
  static async create(roots: string[], writableFiles: string[] = []) {
    if (!roots.length) throw new Error('At least one workspace folder is required.');
    const directories = await Promise.all(
      roots.map(async (root) => {
        const resolved = await realpath(root);
        if (!(await pathStat(resolved)).isDirectory())
          throw new Error(`Workspace root must be a folder: ${root}`);
        return resolved;
      }),
    );
    const files = writableFiles.map((file) => {
      if (!path.isAbsolute(file)) throw new Error('Writable files require absolute paths.');
      // Keep the configured canonical path even if the file is moved or deleted.
      return path.normalize(file);
    });
    return new FileAccess(directories, new Set(files));
  }
  private async resolve(input: string, kind: 'File' | 'Folder') {
    const roots = path.isAbsolute(input) ? this.roots.slice(0, 1) : this.roots;
    let missingError: NodeJS.ErrnoException | undefined;
    for (const [index, root] of roots.entries()) {
      const candidate = path.resolve(root, input);
      if (index > 0 && !containsPath(root, candidate)) continue;
      const resolved = await realpath(candidate).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        missingError ??= error;
      });
      if (resolved === undefined) continue;
      if (
        !(candidate === resolved && this.writableFiles.has(resolved)) &&
        !this.roots.some((root) => containsPath(root, resolved))
      )
        throw new Error(`${kind} is outside the configured workspace roots.`);
      return resolved;
    }
    throw missingError ?? new Error('At least one workspace folder is required.');
  }
  async directory(input: string) {
    const resolved = await this.resolve(input, 'Folder');
    if (
      this.writableFiles.has(resolved) &&
      !this.roots.some((root) => containsPath(root, resolved))
    )
      return;
    const info = await pathStat(resolved);
    if (!info.isDirectory()) return;
    const entries: { name: string; path: string; directory: boolean }[] = [];
    const dir = await opendir(resolved);
    for await (const entry of dir) {
      if (entries.length >= 2000) throw new Error('Folder exceeds the 2,000 entry limit.');
      if (!entry.isSymbolicLink() && (entry.isFile() || entry.isDirectory()))
        entries.push({
          name: entry.name,
          path: path.join(resolved, entry.name),
          directory: entry.isDirectory(),
        });
    }
    return {
      path: resolved,
      info,
      entries: entries.sort(
        (a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name),
      ),
    };
  }
  async open(input: string) {
    const resolved = await this.resolve(input, 'File');
    const handle = await open(
      resolved,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error('Only regular files can be viewed.');
      // Recheck the resolved path after opening (including parent symlinks).
      if ((await realpath(resolved)) !== resolved)
        throw new Error('File path changed while opening.');
      const current = await pathStat(resolved);
      if (current.dev !== stat.dev || current.ino !== stat.ino)
        throw new Error('File changed while opening.');
      return { handle, stat, path: resolved };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
}
