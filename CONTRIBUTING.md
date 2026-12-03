# Contributing to Tesseract

Use Node.js 22.12 or later. Run these commands from a source checkout:

```sh
npm ci
npx playwright install chromium
npm run format:check
npm run typecheck
npm run build
npm test
npm run test:browser
```

Run `npm run format` to apply the project's formatting. To preview changes in Codex Desktop, build the install ZIP with `npm run release` and follow the [desktop instructions](README.md#install-in-codex-desktop).

## Follow a file through the viewer

1. Codex matches the extension in [file-entrypoint.ts](src/shared/file-entrypoint.ts) to a viewer registered by [mcp.ts](src/server/mcp.ts).
2. [backend.ts](src/client/backend.ts) reads the file through the host-supplied resource. Indexed workspace inspection goes through the configured roots enforced by [files.ts](src/server/files.ts). The file picker uses the browser's access to the selected file.
3. [formats.ts](src/shared/formats.ts) identifies the file. [registry.ts](src/client/registry.ts) selects a viewer, which can pass bounded bytes to a worker for parsing. A selection tied to a workspace artifact can be returned to Codex.

For a new format, add a small reproducible fixture and exercise the path a user will take to open it. Follow the [style guide](STYLE_GUIDE.md) for viewer UI changes.

## Camera fixtures

`test/fixtures/cameras.mcap` contains two synthetic H.264 camera feeds. The default camera checks use that fixture. To regenerate it, use Node.js 22.15 or later and FFmpeg with `libx264`:

```sh
npx tsx scripts/generate-camera-fixture.ts
```

Set `TESSERACT_FFMPEG` to an executable path if FFmpeg is outside your PATH. The optional DreamTac regression uses a local file under the Git-ignored `samples/external/` directory.

## Check the release

Run `npm run release` on the target platform to build a ZIP for that operating system and CPU. The script downloads the pinned Node.js distribution, checks its SHA-256 digest, and packages the executable and license. The smoke test starts the staged MCP server with the bundled runtime on an isolated PATH. The Apple silicon CI job also verifies the checksum, unpacks the ZIP, starts the packaged server, and uploads the verified ZIP and checksum as workflow artifacts.

From the source checkout, run `node scripts/check-release.mjs /path/to/extracted/tesseract` to repeat the unpacked server check on the target platform.

The same run writes `tesseract-<version>.mcpb`, the Claude Desktop extension, and its checksum. It uses Claude’s own Node.js, so one file serves every platform. Attach it to the release with the ZIP. Before publishing, open it with Claude Desktop, fully restart Claude, and repeat checks 1 and 3 below in the Code tab.

Before publishing the Apple silicon ZIP, install that ZIP on a clean Codex Desktop setup using the [desktop instructions](README.md#install-in-codex-desktop). Repeat the checks after upgrading from the previous public version when one is available.

1. Open [the bench vise fixture](test/fixtures/artifacts/bench-vise.glb) in Tesseract. Orbit the model and double-click a part. Confirm the selected part appears in chat context.
2. Open a copy of `bench-vise.glb` from the Codex file sidebar. Ask Codex to recolor a part and show the draft before saving. Check that **Save copy** leaves the original unchanged. Save the draft and reopen the file to check the change.
3. Open [the MCAP fixture](test/fixtures/artifacts/robot.mcap) in Tesseract. Open a topic and double-click a graph point or message. Confirm the shared context has the expected topic and timestamp.
4. Open the Tesseract picker and preview a file outside the configured folders. For file registration changes, also check that the changed format opens and renders in the native file panel.
