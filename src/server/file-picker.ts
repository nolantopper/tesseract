import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const pickLocalFile =
  process.platform === 'darwin'
    ? async (signal: AbortSignal, matchingOriginal = false) => {
        const prompt = matchingOriginal
          ? 'Select the original file to save this edit'
          : 'Open a file in Tesseract';
        const { stdout } = await run(
          '/usr/bin/osascript',
          [
            '-e',
            `try
  return POSIX path of (choose file with prompt "${prompt}")
on error number -128
  return ""
end try`,
          ],
          { signal, timeout: 120_000, maxBuffer: 16 * 1024 },
        );
        return stdout.replace(/\n$/, '') || undefined;
      }
    : undefined;
