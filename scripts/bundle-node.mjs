import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { unzipSync } from 'fflate';

export const bundledNodeVersion = '24.22.3';
// Published SHA-256 values from https://nodejs.org/dist/v24.22.3/SHASUMS256.txt.
const checksums = {
  'darwin-arm64': 'ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd',
  'darwin-x64': '977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7',
  'linux-arm64': '261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8',
  'linux-x64': '061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2',
  'win-arm64': 'b3cc74a295b39d4f273271e96f58c06dd2b35757ca12abec64c7d0598b434f14',
  'win-x64': 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f',
};

export async function bundleNode(stage, temporary) {
  const windows = process.platform === 'win32';
  const target = `${windows ? 'win' : process.platform}-${process.arch}`;
  const checksum = checksums[target];
  assert.ok(checksum, `No bundled Node.js distribution for ${target}.`);
  const distribution = `node-v${bundledNodeVersion}-${target}`;
  const archive = `${distribution}.${windows ? 'zip' : 'tar.gz'}`;
  const response = await fetch(`https://nodejs.org/dist/v${bundledNodeVersion}/${archive}`, {
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`Could not download ${archive}: HTTP ${response.status}.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    checksum,
    `Invalid ${archive} hash.`,
  );

  const executable = windows ? 'node.exe' : 'node';
  const runtime = join(stage, 'runtime');
  const license = `${distribution}/LICENSE`;
  const binary = `${distribution}/${windows ? executable : 'bin/node'}`;
  await mkdir(runtime);
  if (windows) {
    const entries = unzipSync(bytes, { filter: ({ name }) => name === binary || name === license });
    await writeFile(join(runtime, executable), entries[binary]);
    await writeFile(join(runtime, 'LICENSE'), entries[license]);
  } else {
    const download = join(temporary, archive);
    await writeFile(download, bytes);
    execFileSync('tar', ['-xzf', download, '-C', temporary, binary, license]);
    await cp(join(temporary, binary), join(runtime, executable));
    await cp(join(temporary, license), join(runtime, 'LICENSE'));
    await chmod(join(runtime, executable), 0o755);
  }
  return { target, executable };
}
