# Tesseract <picture><source media="(prefers-color-scheme: dark)" srcset="assets/readme-logo-dark.png"><img src="assets/readme-logo.png" align="right" width="32" height="40" alt=""></picture>

Preview local files beside your Codex chat. Inspect 3D scenes and CAD parts, explore robotics recordings, and browse archives, maps, media, and scientific data. Share a selected part, row, or timestamp with Codex, and ask it to preview and save edits to supported files.

![Tesseract’s 3D viewer showing a bench vise with its fixed jaw highlighted](assets/preview.png)

## Install in Codex Desktop

**[Download Tesseract for Mac (Apple silicon)](https://github.com/nolantopper/tesseract/releases/download/v0.8.0/tesseract-0.8.0-darwin-arm64.zip).** The ZIP includes Node.js. [Latest release](https://github.com/nolantopper/Tesseract/releases/latest)

1. Unzip the download and keep the extracted `tesseract` folder for updates.
2. With the Codex CLI installed, paste this into Terminal. Adjust the first line if you unzipped the folder somewhere other than Downloads. [Codex CLI setup](https://developers.openai.com/codex/cli)

   ```sh
   cd ~/Downloads/tesseract &&
     codex plugin marketplace add . &&
     codex plugin add tesseract@tesseract-local
   ```

3. Reopen Codex, start a local chat, and ask “Open `bench-vise.glb` in Tesseract.”

For another platform, [build an install ZIP from source](#develop).

To update, unzip the new download and replace the old `tesseract` folder at the same path. If you set up custom workspace folders, repeat the [workspace access steps](#workspace-access). Otherwise, run `codex plugin add tesseract@tesseract-local` again and reopen Codex. Reopen any Tesseract file tabs to load the updated viewer.

## Open a file

- **Use the picker.** Ask “Open Tesseract,” then select **Open file** or drop a file onto the panel. You can pick files from any folder.
- **Open from Codex.** Select a workspace file and choose **Open with Tesseract** when Codex offers it. Use the Tesseract picker if the file opens in a built-in viewer.
- **Ask for a file by name.** Try “Open `bench-vise.glb` in Tesseract.” Codex can open files in [Tesseract’s configured folders](#workspace-access), including the bundled samples.

## Work on a file with Codex

Double-click a part, row, map feature, or supported preview to share it with Codex. For recordings, double-click a frame, graph point, or message in a topic pane to share its timestamp. If the host offers **Copy reference**, you can paste that reference into chat.

- **3D models.** Drag to orbit, right-drag to pan, and scroll toward the cursor on mesh models. Inside a mesh, left-drag turns the camera in place by default. Use **Home** to fit the model again. You can also ask Codex to zoom in or out, fit the whole model, or focus on a named part. Point clouds use the Codex accent color and stay 3 px wide as you zoom.
- **Shared parts.** In `bench-vise.glb`, Shift-click to build a selection, then double-click a selected part to share the group. Shared parts get a translucent highlight. Double-click a shared part again or remove its context in Codex to clear the highlight.
- **MCAP recordings.** Open `robot.mcap` and choose a topic to see a graph or sampled messages. On supported recordings, Codex can arrange camera, graph, and message panes with a shared playhead.
- **ZIPs and folders.** Use the breadcrumbs or arrow keys to navigate. Search ZIP entries by path and preview them without extracting the archive.
- **Simulation scenes.** Open `simulation` to browse the bundled USD workcell, URDF robot, SDF world, and MuJoCo XML. Open the containing workspace folder or ZIP when a scene uses linked files.
- **Fullscreen.** Use the expand icon or press **F** in panels that support resizing. Press **Escape** to return.

![Tesseract’s MCAP viewer showing two synchronized graphs above the topic table](assets/mcap-preview.png)

## Edit the open file

Open the file in a writable Tesseract tab in Codex. Type directly in a text preview, or select the item you want to change and describe the edit in chat. Text saves after a short pause. Most chat edits save once the updated preview loads.

Codex defaults to file replacement for agent edits. It makes a working copy in the same format and previews the result in the original Tesseract tab. Writable tabs save the replacement over the original after the preview loads. Read-only tabs hold it as a draft. During model edits, Tesseract keeps the camera and restores the selection when it can match the edited part or face. Replacement drafts for archive entries resolve companion files inside the original archive.

You can also ask Codex to use a shared fast edit. The open file determines which fast commands are available, including **transform**, **rename**, **recolor**, **replace text**, **set a value**, **trim**, and **replace an archive entry**.

Ask Codex to edit a URDF or MuJoCo model in Tesseract. To type the changes yourself, ask Codex to open the file as XML in Tesseract. Well-formed XML autosaves to the original file. Source editing supports UTF-8 files up to 256 KiB with consistent line endings. Use **Preview model** to see the updated scene.

Say “show me a draft before saving” to review the edit. You can ask Codex to save, export a copy, or discard the draft. If autosave fails or the original is read-only, Codex reports it in chat and lets you decide what to do with the preview.

Saving to a writable Codex file resource supports up to 64 MiB. Individually configured text files support edits up to 256 KiB. Some edits require a specific file layout. Exporting a copy from a read-only preview requires host download support. Codex may open some image and media files in its built-in viewer.

## Formats, preview controls, and fast edits

Use the preview directly or ask Codex to change the view. View commands leave the file on disk untouched. The optional fast edits below use the open file’s existing writer. Codex uses [same-format replacement](#edit-the-open-file) by default.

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

Media trims preserve the encoded tracks. Available cut points depend on the tracks. Tesseract can also apply checked byte edits, export STEP geometry as STL, and export both halves of an STL or OBJ split as a ZIP.

Most decoded previews cap input at 64 MiB. ZIPs and NPZs list up to 2,000 entries by reading the index, then load up to 64 MiB for the selected entry. Other archives cap the full expanded preview and omit links and special files. Model dependencies are limited to 64 files and 64 MiB total, read only from configured workspace roots or the opened archive. Standalone picker files need embedded assets. Large indexed MCAPs read a bounded camera window. Use **Open file** or drag and drop for a large file outside the configured workspace roots if the Codex file handoff reaches its size limit. E57 shows metadata, and the VTK viewer supports legacy POLYDATA and a subset of ASCII XML meshes.

For codecs the host cannot play, a local FFmpeg installation can convert the first 20 seconds from files up to 4 MiB. Set the MCP server's `TESSERACT_FFMPEG` environment variable to the absolute path if FFmpeg is outside its PATH. The output is a temporary preview. Video conversion uses H.264 and AAC, and audio conversion uses Opus.

The CAD importers show static geometry with supported materials. Rhino surfaces need stored render meshes. DXF previews cover common ASCII drawing entities grouped by layer. 3MF supports single-model packages. The Photoshop viewer displays stored composites and layer bitmaps. DICOM previews uncompressed frames and shares frame descriptions with chat. ONNX and TFLite expose operator connections in the inspection table, and Safetensors and GGUF expose metadata without loading tensor weights. Shapefile companions and detached NRRD data resolve within the containing folder or archive.

In a focused 3D preview, press **0** for perspective, **1** for front, **2** for right, **3** for back, **4** for left, **5** for top, or **6** for bottom. **Home** fits the model. **Escape** clears the selection or shows all parts after isolation. Ask Codex to orbit, pan, focus on a part, or isolate it and then show all visible parts again. These controls change the preview. Ask Codex to show the X, Y, and Z axes in the top-right corner or at the model origin, or to hide them again. In chat, ask Codex to change the scroll-to-zoom speed or choose how dragging turns the camera. “Pivot only” turns in place everywhere, “orbit only” circles the target everywhere, and “auto” pivots inside a mesh and orbits outside. The default is 1× speed and auto mode. These settings apply to the open preview.

Option-click (Alt-click on Windows or Linux) selects a face in a mesh. Shift-Option-click (Shift-Alt-click) a second face and ask Codex for the shortest distance between them. Codex reports the measurement in chat using the current pose and displayed mesh. Option-double-click adds or removes a face from chat. Shared context includes the parent part, face index, hit coordinates, and surface normal.

Drag a movable link to pose hinge and slide joints in URDF, SDF link trees, and MuJoCo models. Drag the background to orbit. On the focused viewport, press Page Up or Page Down to choose a joint, use the arrow keys to move it, and press R to reset the pose. Chat can read the pose and move a joint with `set_joint`, in radians or meters, while the model is shared. Limits come from the file. Unbounded joints have a finite preview range. Simulation previews are kinematic, without physics, controllers, or plugins.

USDZ previews load embedded PNG and JPEG textures for supported materials. USD animations use their initial pose. Robot mesh imports preserve geometry and colors. Linked mesh image textures are omitted. Xacro and procedural MuJoCo models require preprocessing. Unsupported SDF placement frames, merged includes, scoped frames, and heightmaps report a specific error. Tesseract recognizes MuJoCo `.xml` scenes by the `<mujoco>` root. Ordinary XML keeps its Codex editor.

## Workspace access

To let Codex browse a project folder, open files by path, and inspect selections, give Tesseract access to the folder. From the extracted `tesseract` folder, run the commands below, then reopen Codex.

```sh
./runtime/node scripts/configure-plugin.mjs "/path/to/project"
codex plugin add tesseract@tesseract-local
```

On Windows, use `.\runtime\node.exe` and a Windows project path.

Pass multiple folder paths to give Tesseract access to more than one folder. Tesseract looks for relative paths in the supplied order, followed by the bundled samples. Use an absolute path to choose a specific file if several folders contain the same name. A workspace preview can reopen from its original path after Tesseract restarts, provided the file is still in a configured folder.

To let the agent open a text file directly in Tesseract’s autosaving editor, pass its absolute path with `--write-file` when configuring the plugin. You can repeat the option for other files and include any folders you want available for browsing in the same command.

```sh
./runtime/node scripts/configure-plugin.mjs --write-file "/path/to/example.html"
codex plugin add tesseract@tesseract-local
```

After reopening Codex, ask the agent to open the file for editing in Tesseract. This grants access to the specified UTF-8 file up to 256 KiB. If the file changes on disk before a save, the editor keeps your draft and reports the conflict.

## Develop

To build an install ZIP for your platform, use Node.js 22.12 or later and run `npm ci` followed by `npm run release` from a source checkout. The ZIP and its SHA-256 checksum are written to `release/`. Unzip it and run the two `codex` commands from the [installation steps](#install-in-codex-desktop) in the extracted `tesseract` folder.

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, tests, and how a file reaches its viewer.

Tesseract’s source is available under the [MIT license](LICENSE). Bundled dependencies retain the licenses listed in [third-party notices](THIRD_PARTY.md).
