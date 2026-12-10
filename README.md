# Tesseract <picture><source media="(prefers-color-scheme: dark)" srcset="assets/readme-logo-dark.png"><img src="assets/readme-logo.png" align="right" width="32" height="40" alt=""></picture>

Add an extra dimension to your agent. Explore 3D models, recordings, and more beside your Codex or Claude chat.

![Codex chat beside Tesseract, displaying the Smithsonian’s orange Bell X-1 aircraft scan](assets/preview.png)

3D scan by the Smithsonian’s National Air and Space Museum (CC0). [Bell X-1 collection record](https://3d.si.edu/object/3d/6c69a6bb-55e6-4356-8725-120ff7f8d652)

## Install in Codex Desktop

**[Download Tesseract for Mac (Apple silicon)](https://github.com/nolantopper/tesseract/releases/latest).** Choose the `darwin-arm64.zip` asset.

1. Unzip the download and keep the extracted `tesseract` folder for updates.
2. With the Codex CLI installed, paste this into Terminal. Adjust the first line if you unzipped the folder somewhere other than Downloads. [Codex CLI setup](https://developers.openai.com/codex/cli)

   ```sh
   cd ~/Downloads/tesseract &&
     codex plugin marketplace add . &&
     codex plugin add tesseract@tesseract-local
   ```

3. Reopen Codex and start a local chat.

For another platform, [build an install ZIP from source](#develop).

To update, unzip the new download and replace the old `tesseract` folder at the same path. If you set up custom workspace folders, repeat the [workspace access steps](#workspace-access). Otherwise, run `codex plugin add tesseract@tesseract-local` again and reopen Codex. Reopen any Tesseract file tabs to load the updated viewer.

## Install in Claude Desktop

Tesseract also runs in Claude Desktop’s Code tab as an extension.

1. Download the `.mcpb` asset from the [latest release](https://github.com/nolantopper/tesseract/releases/latest) and open it with Claude Desktop.
2. In the Code tab, Claude can open files in the session’s folder right away. To open files from other folders by name, or from a chat, open **Settings → Desktop app → Extensions**, choose **Tesseract**, then **Configure**, and add the folders. The file picker works without any.
3. To add the Tesseract skill to Claude Code, paste this into Terminal.

   ```sh
   claude plugin marketplace add nolantopper/tesseract &&
     claude plugin install tesseract@tesseract
   ```

In Claude, ask **“Open Tesseract”** or ask Claude to open a file by name. Claude can read what you select or share, move the preview, and make the edits described below. A shared selection clears once Claude has read it. To move a preview into the side panel, use the arrow in its header row. **Open with Tesseract** file tabs are available in Codex. The Claude Code terminal has no Tesseract panel.

## Open a file

Ask your agent to open a file by name, or ask **“Open Tesseract”** and choose **Open file** or drop a file onto the panel. Claude can open files in the session’s folder. Codex can open files in a [configured folder](#workspace-access).

In Codex, you can also open a supported workspace file and choose **Open with Tesseract** when it appears. If Codex opens the file in a built-in viewer or the option is missing, ask **“Open Tesseract”**.

Open a self-contained USDZ directly. For a USD scene with separate textures or layers, open the containing folder or ZIP, then select the root USD file. Geometry appears first while textures load. Choose **Cancel** in the loading overlay to stop a model preview.

## Work on a file with your agent

- **Inspect a model.** Drag to orbit, right-drag to pan, and scroll to zoom. To frame the whole model again, ask your agent to fit it in the viewer. Shift-click several parts, then double-click one to share the group with chat.
- **Explore a recording.** Open an MCAP file, choose a topic, and double-click a graph point, frame, or message to share that moment. Camera and graph panes use the same playhead.
- **Browse a folder or ZIP.** Use breadcrumbs or arrow keys to open entries. For a scene with linked meshes or textures, open its containing folder or ZIP so Tesseract can find the other files.

![Tesseract’s MCAP viewer showing two synchronized graphs above the topic table](assets/mcap-preview.png)

## Edit the open file

Describe the change in chat. For example, select a part and ask your agent to rename it. Tesseract previews the edit and autosaves to the original when it has write access. Say **“Show me a draft before saving”** to review it first. If the original changes or a save fails, you can still export the draft.

In a writable text preview, type directly and changes save after a short pause. For URDF or MuJoCo, ask **“Open this model as XML.”** Valid XML autosaves. Choose **Preview model** to return to 3D.

On macOS, choosing a file in the picker lets you edit it in the same tab. If you dropped the file, Tesseract asks you to select the matching original on the first edit. Files chosen with the browser picker are preview-only.

## Formats, preview controls, and fast edits

Tesseract previews 3D and CAD models, robotics recordings, images, audio, video, archives, maps, tables, and scientific data. You can ask your agent to rename a model part, trim a recording, change a table cell, or replace an archive entry. Available edits depend on the format.

<details>
<summary>Browse formats, controls, and supported edits</summary>

| File type                              | Preview controls                                                                                                        | Shared fast edits                                                                                                                   |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| GLB, glTF                              | 3D camera, parts, and faces                                                                                             | Move, rotate, scale, rename, or recolor a part. Replace UTF-8 glTF text.                                                            |
| STL, OBJ                               | 3D camera, parts, and faces                                                                                             | Move, rotate, or uniformly scale geometry up to 8 MiB. Replace UTF-8 OBJ text.                                                      |
| USD, USDA, USDZ                        | 3D camera, parts, and faces                                                                                             | Move, rotate, scale, or recolor a supported prim. Replace UTF-8 USDA text.                                                          |
| STEP, STP                              | 3D camera, parts, and CAD surfaces                                                                                      | Rename a product or recolor a part or surface. Up to 8 MiB.                                                                         |
| PLY, PCD                               | 3D camera and point or mesh selection                                                                                   | Rotate 90° up to 8 MiB. PCD requires ASCII or uncompressed binary with no stored viewpoint.                                         |
| LAS, LAZ, VTK, VTP, VTU                | 3D camera and point or mesh selection                                                                                   | Move supported point coordinates.                                                                                                   |
| IFC, IGES, FBX, 3DM                    | 3D camera and parts                                                                                                     | Rename a supported object or entity. Replace UTF-8 IFC text.                                                                        |
| 3DS                                    | 3D camera and parts                                                                                                     | Move a mesh.                                                                                                                        |
| URDF, SDF, WORLD, MJCF                 | 3D camera, parts, and joint pose                                                                                        | Replace UTF-8 source text.                                                                                                          |
| DAE, BREP, BRP                         | 3D camera and parts                                                                                                     | Replace UTF-8 source text.                                                                                                          |
| USDC, 3MF, AMF, DXF                    | 3D camera and parts                                                                                                     | —                                                                                                                                   |
| PNG, JPEG, WebP, AVIF, TIFF            | Zoom, pan, fit, actual size, and page selection where available                                                         | Rotate supported images.                                                                                                            |
| SVG                                    | Zoom, pan, fit, and actual size                                                                                         | Replace UTF-8 source text.                                                                                                          |
| GIF, PSD, EXR, HDR, DICOM, NIfTI, NRRD | Zoom, pan, fit, actual size, and layer, frame, or slice selection where available                                       | —                                                                                                                                   |
| MP4, M4V, MOV, QT                      | Play, pause, seek, loop, playback range, volume, and frame stepping where supported                                     | Trim, rotate, or change the title.                                                                                                  |
| 3GP, 3G2                               | Shared video controls                                                                                                   | Rotate a video track.                                                                                                               |
| AVI, WMV, ASF                          | Shared video controls                                                                                                   | Change the title.                                                                                                                   |
| MPEG                                   | Shared video controls                                                                                                   | —                                                                                                                                   |
| MKV, WebM, MKA, WEBA, MP3, OGG, FLAC   | Shared media playback controls                                                                                          | Trim supported tracks or change the title.                                                                                          |
| WAV, AIFF, AIF, AIFC                   | Shared audio playback controls                                                                                          | Trim supported audio.                                                                                                               |
| MCAP, ROS1 BAG                         | Shared recording playback, plus MCAP camera and topic layouts or decoded ROS1 message stepping                          | Rename a topic. MCAP can also trim by log time and channel. ROS1 rename requires an uncompressed bag and the same name byte length. |
| SQLite, Parquet                        | Sort or filter the visible page, jump to a row, select a cell, and choose visible columns                               | Change a supported SQLite cell or a Parquet metadata value.                                                                         |
| NumPy NPY, NetCDF, HDF5                | Choose a dataset and inspect a flat index range                                                                         | Change a supported scalar element.                                                                                                  |
| GeoJSON, KML, Shapefile                | Pan, zoom, fit, and inspect a feature and its attributes                                                                | Rename a GeoJSON or KML feature, replace its UTF-8 source text, or move a Shapefile feature.                                        |
| ONNX, TFLite, Safetensors, GGUF        | Browse graphs, operators, tensors, and metadata                                                                         | Change the model description. TFLite requires an existing description field.                                                        |
| ZIP, CBZ, NPZ, TAR, GZIP               | Filter entries, open files and nested archives, and navigate with breadcrumbs. Open an NPZ member to inspect its array. | Rename ZIP, TAR, or NPZ entries or the stored GZIP filename. Replace a ZIP or CBZ entry or change an NPZ scalar.                    |
| XZ, Bzip2, Zstandard                   | Shared archive controls                                                                                                 | Replace an exact match in a supported compressed text stream or rename an entry in a supported compressed TAR.                      |
| 7z, RAR, CAB, ISO                      | Shared archive controls                                                                                                 | Rename a supported 7z, RAR, or CAB entry with the same byte length or change the ISO volume label.                                  |
| Other ZIP packages and folders         | Shared archive and folder navigation                                                                                    | —                                                                                                                                   |
| UTF-8 text and E57 metadata            | Find, go to a line, and wrap                                                                                            | Replace UTF-8 text up to 256 KiB or rename an E57 scan.                                                                             |
| Unknown binaries                       | Inspect up to 512 bytes at an absolute offset and copy the displayed bytes as hex                                       | —                                                                                                                                   |

</details>

<details>
<summary>Viewer shortcuts and common limits</summary>

- **Frame a 3D model.** With the viewer focused, press the **Home** key to fit the whole model in view.
- **Change the angle.** Press **0** for perspective or **1–6** for standard views. Press **Escape** to clear a selection.
- **Go fullscreen.** Press **F** in panels that support it and **Escape** to exit.
- **Large 3D scenes.** Tesseract budgets 512 MiB for estimated scene memory, including geometry buffers, materials, and scene objects. Scenes with many small parts can open when they fit this budget. Model inputs can be up to 128 MiB, with up to 6 million vertices. The model and its linked files share a 256 MiB budget. Expanded USDZ packages also have a 256 MiB limit. Individual decoders may have lower limits.
- **USD textures.** The preview loads up to 512 textures and scales them down when their combined size exceeds 67,108,864 decoded pixels. This affects preview resolution only.
- **Other large files.** Scientific raster previews allow 128 MiB of input and 16,777,216 pixels per frame. SQLite inputs and Parquet page reads allow 128 MiB, with a separate 64 MiB Parquet decode budget. For larger audio or video files, use **Open file** or drag and drop.
- **Edit a file.** Same-format replacements support up to 64 MiB. The text editor supports UTF‑8 files up to 256 KiB.

</details>

## Workspace access

In Codex, set up folder access if you want it to browse a folder or open its files by name. You can use the file picker right after installing Tesseract. In Claude, add folders in the extension’s settings as described in [Install in Claude Desktop](#install-in-claude-desktop).

From the extracted `tesseract` folder, run these commands with your folder path.

```sh
./runtime/node scripts/configure-plugin.mjs "/path/to/project"
codex plugin add tesseract@tesseract-local
```

Reopen Codex. On Windows, use `.\runtime\node.exe` and a Windows folder path.

To allow direct editing of a single file, use `--write-file "/full/path/to/file"` in the first command. You can use it with or without folder paths. Each run replaces the previous configuration, so include every folder and file you want to keep.

## Develop

To build an install ZIP for your platform, use Node.js 22.12 or later and run `npm ci` followed by `npm run release` from a source checkout. The ZIP for Codex, the `.mcpb` extension for Claude, and their SHA-256 checksums are written to `release/`. For Codex, unzip the ZIP and run the two `codex` commands from the [installation steps](#install-in-codex-desktop) in the extracted `tesseract` folder. For Claude, open the `.mcpb` with Claude Desktop.

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, tests, and how a file reaches its viewer.

Tesseract’s source is available under the [MIT license](LICENSE). Bundled dependencies retain the licenses listed in [third-party notices](THIRD_PARTY.md).
