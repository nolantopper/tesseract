import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { constants } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import { detectFormat, formatProbeSize } from '../shared/formats.js';
import { decodeTextSource, textLimit } from '../shared/text-source.js';
import { fileReplacementLimit, type DroppedFileMatch } from '../shared/workspace-edit.js';
import type { Artifact, Selection } from '../shared/types.js';
import { selectionKey } from '../shared/view.js';
import { FileAccess } from './files.js';
import { inspectMcap } from './mcap.js';
import { fileRevision, replaceFile } from './replace-file.js';

export class ArtifactStore {
  readonly artifacts = new Map<string, Artifact>();
  private readonly dependencies = new Map<string, Artifact>();
  readonly selections = new Map<string, Selection>();
  private readonly writeGrants = new Map<string, { revision: string; token: string }>();
  private readonly pickedFiles = new Map<string, string>();
  latestId?: string;
  constructor(readonly files: FileAccess) {}
  async inspect(input: string): Promise<Artifact> {
    const directory = await this.files.directory(input);
    if (directory) {
      const existing = [...this.artifacts.values()].find((a) => a.path === directory.path);
      const artifact: Artifact = {
        id: existing?.id ?? randomUUID(),
        path: directory.path,
        name: basename(directory.path),
        size: 0,
        modified: directory.info.mtimeMs,
        revision: createHash('sha256').update(JSON.stringify(directory.entries)).digest('hex'),
        format: {
          id: 'folder',
          label: 'Folder',
          extensions: [],
          mime: 'inode/directory',
          kind: 'container',
        },
        entries: directory.entries,
      };
      this.register(artifact);
      return artifact;
    }
    return this.inspectFile(input);
  }
  async inspectDependency(input: string) {
    return this.inspectFile(input, undefined, undefined, undefined, this.dependencies);
  }
  async inspectPickedFile(input: string, match?: DroppedFileMatch, signal?: AbortSignal) {
    return this.inspectFile(await realpath(input), randomUUID(), match, signal);
  }
  private register(artifact: Artifact) {
    if (this.artifacts.size >= 128 && !this.artifacts.has(artifact.id)) {
      const first = this.artifacts.keys().next().value!;
      this.artifacts.delete(first);
      this.selections.delete(first);
      this.writeGrants.delete(first);
      this.pickedFiles.delete(first);
    }
    this.artifacts.set(artifact.id, artifact);
  }
  private async inspectFile(
    input: string,
    pickedId?: string,
    match?: DroppedFileMatch,
    signal?: AbortSignal,
    registry = this.artifacts,
  ): Promise<Artifact> {
    const file = await (pickedId ? this.files.openCanonicalFile(input) : this.files.open(input));
    try {
      const revision = fileRevision(file.stat);
      if (match) {
        const mismatch =
          'The selected file does not match the dropped preview. Select the original file.';
        if (
          basename(file.path).normalize() !== match.name.normalize() ||
          file.stat.size !== match.size ||
          match.size > fileReplacementLimit
        )
          throw new Error(mismatch);
        const hash = createHash('sha256');
        if (match.size) {
          const stream = file.handle.createReadStream({
            start: 0,
            end: match.size - 1,
            autoClose: false,
            signal,
          });
          for await (const chunk of stream) hash.update(chunk);
        }
        if (
          hash.digest('hex') !== match.sha256 ||
          fileRevision(await file.handle.stat()) !== revision
        )
          throw new Error(mismatch);
      }
      signal?.throwIfAborted();
      const existing = pickedId
        ? this.artifacts.get(pickedId)
        : [...registry.values()].find((a) => a.path === file.path && !this.pickedFiles.has(a.id));
      if (existing?.revision === revision) return existing;
      const head = Buffer.alloc(Math.min(formatProbeSize(file.path), file.stat.size));
      await file.handle.read(head, 0, head.length, 0);
      const artifact: Artifact = {
        id: pickedId ?? existing?.id ?? randomUUID(),
        path: file.path,
        name: basename(file.path),
        size: file.stat.size,
        modified: file.stat.mtimeMs,
        revision,
        format: detectFormat(file.path, head),
      };
      if (artifact.format.kind === 'mcap') {
        try {
          artifact.mcap = await inspectMcap(file.handle, file.stat.size);
        } catch (error) {
          artifact.warning = error instanceof Error ? error.message : 'Cannot inspect MCAP.';
        }
      }
      signal?.throwIfAborted();
      if (registry === this.dependencies) {
        if (!registry.has(artifact.id) && registry.size >= 128)
          registry.delete(registry.keys().next().value!);
        registry.set(artifact.id, artifact);
      } else this.register(artifact);
      if (pickedId) this.pickedFiles.set(pickedId, file.path);
      this.selections.delete(artifact.id);
      return artifact;
    } finally {
      await file.handle.close();
    }
  }
  async get(id: string, reopenPath?: string) {
    const picked = this.pickedFiles.get(id);
    if (picked) return this.inspectFile(picked, id);
    const path = this.artifacts.get(id)?.path ?? reopenPath;
    if (!path) throw new Error('Artifact is no longer registered. Open it again.');
    return this.inspect(path);
  }
  private editLimit(artifact: Artifact, textOnly: boolean) {
    const limit = textOnly ? textLimit : fileReplacementLimit;
    if (artifact.entries || artifact.size > limit || (textOnly && artifact.format.id !== 'text'))
      throw new Error(
        textOnly
          ? 'Direct text editing requires a text file up to 256 KiB.'
          : 'File replacement requires a regular file up to 64 MiB.',
      );
    return limit;
  }
  async openEditableFile(artifact: Artifact, textOnly = false) {
    if (!this.files.writableFiles.has(artifact.path))
      throw new Error('This file has not been configured for direct editing.');
    this.editLimit(artifact, textOnly);
    await access(artifact.path, constants.W_OK);
    if (textOnly) {
      const bytes = await this.read(artifact.id, 0, artifact.size, artifact.revision);
      decodeTextSource(Uint8Array.from(bytes).buffer);
    }
  }
  async grantWrite(id: string, revision: string) {
    const artifact = await this.get(id);
    if (artifact.id !== id || artifact.revision !== revision)
      throw new Error('The file changed. Read the open file again before editing.');
    this.editLimit(artifact, false);
    if (!this.files.canGrantWrite(artifact.path, this.pickedFiles.has(id)))
      throw new Error('This file is in a read-only preview location.');
    await access(artifact.path, constants.W_OK);
    await access(dirname(artifact.path), constants.W_OK);
    const existing = this.writeGrants.get(id);
    if (existing?.revision === revision) return existing.token;
    const token = randomUUID();
    this.writeGrants.set(id, { revision, token });
    return token;
  }
  checkWriteAccess(id: string, revision: string, token?: string) {
    const registered = this.artifacts.get(id);
    if (!registered) throw new Error('Artifact is no longer registered. Open it again.');
    const grant = this.writeGrants.get(id);
    const picked = this.pickedFiles.has(id);
    if (
      (picked || !this.files.writableFiles.has(registered.path)) &&
      (!token ||
        grant?.token !== token ||
        grant.revision !== revision ||
        !this.files.canGrantWrite(registered.path, picked))
    )
      throw new Error('This edit has no write grant for the original file.');
    return registered;
  }
  async saveEditableFile(
    id: string,
    revision: string,
    bytes: Buffer,
    textOnly = false,
    token?: string,
  ) {
    const registered = this.checkWriteAccess(id, revision, token);
    const path = registered.path;
    const current = await this.get(id);
    if (current.path !== path || current.revision !== revision) return { conflict: true };
    const limit = this.editLimit(current, textOnly);
    if (bytes.byteLength > limit) throw new Error('The replacement exceeds the file edit limit.');
    if (textOnly) decodeTextSource(Uint8Array.from(bytes).buffer);
    const format = detectFormat(path, bytes.subarray(0, formatProbeSize(path)));
    if (format.id !== current.format.id) throw new Error('The edit changed the file format.');

    await access(path, constants.W_OK);
    const original = await this.files.openCanonicalFile(path);
    try {
      if (
        fileRevision(original.stat) !== revision ||
        !(await replaceFile(path, original.handle, original.stat, bytes))
      )
        return { conflict: true };
    } finally {
      await original.handle.close();
    }
    return { artifact: await this.get(id) };
  }
  async read(id: string, offset: number, length: number, revision: string) {
    const a = this.dependencies.get(id) ?? (await this.get(id));
    if (a.revision !== revision) throw new Error('Artifact changed. Refresh the viewer.');
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 0 ||
      length > 1024 * 1024 ||
      offset > a.size
    )
      throw new Error('Invalid byte range (maximum 1 MiB).');
    const file = await (this.pickedFiles.has(id)
      ? this.files.openCanonicalFile(a.path)
      : this.files.open(a.path));
    try {
      if (fileRevision(file.stat) !== revision)
        throw new Error('Artifact changed. Refresh the viewer.');
      const data = Buffer.alloc(Math.min(length, a.size - offset));
      const { bytesRead } = await file.handle.read(data, 0, data.length, offset);
      if (fileRevision(await file.handle.stat()) !== revision)
        throw new Error('Artifact changed. Refresh the viewer.');
      return data.subarray(0, bytesRead);
    } finally {
      await file.handle.close();
    }
  }
  async select(selection: Selection) {
    const a = await this.get(selection.artifactId);
    if (a.revision !== selection.revision)
      throw new Error('Selection belongs to an older artifact revision.');
    if (selection.kind === 'object' && a.format.kind !== 'model')
      throw new Error('Object selection requires a model.');
    if (selection.parts) {
      const ids = new Set(selection.parts.map(selectionKey));
      if (selection.kind !== 'object' || ids.size !== selection.parts.length)
        throw new Error('Select distinct parts of a model.');
    }
    if (selection.kind === 'time') {
      if (!a.mcap || selection.timestampNs === undefined)
        throw new Error('Time selection requires an MCAP recording.');
      const time = BigInt(selection.timestampNs);
      if (time < BigInt(a.mcap.startTime) || time > BigInt(a.mcap.endTime))
        throw new Error('Timestamp is outside the recording.');
      if (
        selection.channelId !== undefined &&
        !a.mcap.topics.some((t) => t.id === selection.channelId)
      )
        throw new Error('Unknown channel.');
    }
    const canonical = { ...selection, path: a.path };
    this.selections.set(a.id, canonical);
    this.latestId = a.id;
    return canonical;
  }

  async clearSelection(artifactId: string, revision: string) {
    const artifact = await this.get(artifactId);
    if (artifact.revision !== revision)
      throw new Error('Selection belongs to an older artifact revision.');
    this.selections.delete(artifact.id);
  }
}
