<img src="assets/readme-logo.png" alt="Tesseract logo" width="64" height="64" align="right">

# Tesseract

Preview local files beside your Codex chat. Inspect 3D scenes and CAD parts, explore robotics recordings, and browse archives, maps, media, and scientific data. Share a selected part, row, or timestamp with Codex.

![Tesseract’s 3D viewer showing a bench vise with its fixed jaw highlighted](assets/preview.png)

## Install in Codex Desktop

Use the ZIP for your operating system and CPU. Platform-labeled packages include the Node.js runtime that [Codex Desktop](https://developers.openai.com/codex/app) uses to start Tesseract. Older ZIPs on the [Releases page](https://github.com/nolantopper/Tesseract/releases) may still require a separate Node.js installation.

1. If you’re building the ZIP from source, use Node.js 22.12 or later. Run `npm ci` and then `npm run release`. The package for the build machine’s platform is written to `release/`.
2. Unzip the package. To register and install it with the [Codex CLI](https://developers.openai.com/codex/cli), run these commands from the extracted `tesseract` folder. You can also install it through a [local marketplace in Codex Desktop](https://developers.openai.com/plugins/build/plugins#install-a-local-plugin-manually).

   ```sh
   codex plugin marketplace add .
   codex plugin add tesseract@tesseract-local
   ```

3. Reopen Codex and start a local chat.

## Open a file

- **Use the picker.** Ask “Open Tesseract,” then select **Open file** or drop a file onto the panel.
- **Open from Codex.** Select a workspace file and choose **Open with Tesseract** when Codex offers it. Use the Tesseract picker if the file opens in a built-in viewer.
- **Ask for a file by name.** Try “Open `bench-vise.glb` in Tesseract.” Codex can open files in [Tesseract’s configured folders](#workspace-access), including the bundled samples.

## Work on a file with Codex

Double-click a part, row, map feature, or supported preview to share it with Codex. For recordings, double-click a frame, graph point, or message in a topic pane to share its timestamp. If the host offers **Copy reference**, you can paste that reference into chat.

- **3D models.** Drag to orbit, right-drag to pan, and scroll toward the cursor on mesh models. At close range, left-drag turns the camera in place. Use **Home** to fit the model again. Point clouds use the Codex accent color and stay 3 px wide as you zoom.
- **Shared parts.** In `bench-vise.glb`, Shift-click to build a selection, then double-click a selected part to share the group. Shared parts get a translucent highlight. Double-click a shared part again or remove its context in Codex to clear the highlight.
- **MCAP recordings.** Open `robot.mcap` and choose a topic to see a graph or sampled messages. On supported recordings, Codex can arrange camera, graph, and message panes with a shared playhead.
- **ZIPs and folders.** Use the breadcrumbs or arrow keys to navigate. Search ZIP entries by path and preview them without extracting the archive.
- **Simulation scenes.** Open `simulation` to browse the bundled USD workcell, URDF robot, SDF world, and MuJoCo XML. Open the containing workspace folder or ZIP when a scene uses linked files.
- **Fullscreen.** Use the expand icon or press **F** in panels that support resizing. Press **Escape** to return.

![Tesseract’s MCAP viewer showing two synchronized graphs above the topic table](assets/mcap-preview.png)

## Edit the open file

Open the file directly in the Codex sidebar. Where a format and file support an edit, the panel shows an edit control next to the selection or preview. Save writes the original file through Codex and updates the open preview. Native panels refresh on file-change notifications when Codex supports them. Older hosts check for workspace revisions or reread versioned native files at a rate based on file size, up to the usual preview limit. If a save hits a conflict, wait for the refresh or reopen the file before trying again. The file must have a writable Codex resource and fit within the 64 MiB save limit. Some editors have lower limits or require a specific encoding. Picker files and nested archive entries are preview sessions. GLB preview recolors can be exported with **Save copy** where the host supports downloads.

| Files                                                       | In-place edit                                                                                                                                                                                                                        |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GLB, glTF                                                   | Recolor a selected part. A solid recolor replaces its base color texture.                                                                                                                                                            |
| STEP/STP                                                    | Recolor a supported CAD face. Hold Option or Alt and click the face. Up to 8 MiB.                                                                                                                                                    |
| STL, OBJ, PLY, PCD                                          | Rotate supported geometry by 90°. Up to 8 MiB. PCD requires ASCII or uncompressed binary with no stored viewpoint.                                                                                                                   |
| MCAP                                                        | Rename a channel without changing its message payloads or timestamps.                                                                                                                                                                |
| ZIP, NPZ, TAR, GZ/GZIP/TGZ                                  | Rename supported entries. GZIP edits the stored filename.                                                                                                                                                                            |
| SQLite                                                      | Update a text or numeric value in a supported standalone table.                                                                                                                                                                      |
| GeoJSON, KML                                                | Rename a feature or placemark.                                                                                                                                                                                                       |
| NPY, classic NetCDF, HDF5                                   | Change a supported scalar array element.                                                                                                                                                                                             |
| ONNX, TFLite, Safetensors, GGUF                             | Edit the model description. TFLite needs an existing description field.                                                                                                                                                              |
| PNG, JPEG, WebP, GIF, SVG                                   | Rotate via stored orientation (PNG, JPEG), rotate and re-encode supported static WebP, change GIF animation timing, or set the SVG background.                                                                                       |
| TIFF, PSD, Radiance HDR, OpenEXR, DICOM, NIfTI, NRRD        | Rotate a classic TIFF page via orientation, darken the layers and composite of a supported 8-bit RGB PSD, adjust RGB exposure in supported HDR/EXR, invert uncompressed grayscale DICOM, or adjust NIfTI/NRRD intensity calibration. |
| MOV/QT, MP4, M4V, MKV, MKA, WebM, WEBA, MP3, WAV, OGG, FLAC | Trim supported tracks with codec-copy output. Available cut points depend on the tracks.                                                                                                                                             |
| UTF-8 text                                                  | Edit text up to 256 KiB.                                                                                                                                                                                                             |

The other formats below are currently preview-only in Tesseract. Codex’s native registration determines which editor receives a file.

## What you can preview

| Files                                                                    | Preview                                                                                         |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| STL, GLB, glTF, OBJ, PLY, PCD                                            | Orbit, pan, zoom, and part selection                                                            |
| STEP/STP, IGES/IGS, LAS/LAZ, VTK/VTU/VTP                                 | CAD geometry, point clouds, and supported scientific meshes                                     |
| USD, USDA, USDC, USDZ                                                    | Static meshes, primitives, points, transforms, material colors, and supported layer composition |
| URDF, SDF/world, MJCF, MuJoCo XML                                        | Static robot and world geometry, named parts, link transforms, and supported linked meshes      |
| Collada DAE                                                              | Geometry, material colors, and accessible image textures                                        |
| 3MF, AMF, FBX, 3DS, 3DM, BREP, DXF, IFC                                  | Static 3D geometry and DXF layers with orbit, selection, and visual chat context                |
| ZIP, TAR, GZ/GZIP/TGZ, NPZ, APK, CBZ, EAR, EPUB, IPA, JAR, KMZ, WAR, WHL | Browse entries and preview their contents                                                       |
| 7z, RAR, XZ, BZ2, ZST, ISO, CAB                                          | Browse archive entries and preview compressed files                                             |
| MCAP, ROS1 BAG                                                           | MCAP topic panes for cameras, graphs, and sampled messages. ROS1 BAG message playback.          |
| NPY, H5/HDF5, NC/NetCDF, E57                                             | Array data, dataset metadata, and E57 scan headers                                              |
| Parquet, SQLite                                                          | Table browsing, page filters, and shareable rows                                                |
| GeoJSON, KML, Shapefile                                                  | Offline feature maps and selectable attributes                                                  |
| TIFF/GeoTIFF, PSD, EXR, HDR                                              | Selectable pages, image bands, layers, and channels                                             |
| DICOM, NIfTI, NRRD                                                       | Uncompressed DICOM frames and orthogonal slices of scalar volumes                               |
| ONNX, TFLite, Safetensors, GGUF                                          | Inspect graph operators, tensor shapes, and supported metadata                                  |
| MOV/QT, M4V, MKV, 3GP/3G2, WEBA, MKA                                     | Video and audio playback when the host supports the codec                                       |
| AVI, MPEG, WMV, FLAC, AIFF                                               | Host playback or local FFmpeg preview, with shareable playback positions                        |
| MP4, WebM, MP3, WAV, OGG, PNG, JPEG, WebP, GIF, SVG, AVIF                | Media previews are also available through Tesseract’s file picker                               |
| Plain text and other files                                               | Text preview for readable UTF-8. Hexadecimal preview for unrecognized binaries.                 |

Most decoded previews cap input at 64 MiB. ZIPs and NPZs list up to 2,000 entries by reading the index, then load up to 64 MiB for the selected entry. Other archives cap the full expanded preview and omit links and special files. Model dependencies are limited to 64 files and 64 MiB total, read only from configured workspace roots or the opened archive. Standalone picker files need embedded assets. Large indexed MCAPs read a bounded camera window. Use **Open file** or drag and drop for a large file outside the configured workspace roots if the Codex file handoff reaches its size limit. E57 shows metadata, and the VTK viewer supports legacy POLYDATA and a subset of ASCII XML meshes.

For codecs the host cannot play, a local FFmpeg installation can convert the first 20 seconds from files up to 4 MiB. Set the MCP server's `TESSERACT_FFMPEG` environment variable to the absolute path if FFmpeg is outside its PATH. The output is a temporary preview. Video conversion uses H.264 and AAC, and audio conversion uses Opus.

The CAD importers show static geometry with supported materials. Rhino surfaces need stored render meshes. DXF previews cover common ASCII drawing entities grouped by layer. 3MF supports single-model packages. The Photoshop viewer displays stored composites and layer bitmaps. DICOM previews uncompressed frames and shares frame descriptions with chat. ONNX and TFLite expose operator connections in the inspection table, and Safetensors and GGUF expose metadata without loading tensor weights. Shapefile companions and detached NRRD data resolve within the containing folder or archive.

In a focused 3D preview, press **0** for perspective, **1** for front, **2** for right, **3** for back, **4** for left, **5** for top, or **6** for bottom. **Home** fits the model.

Option-click (Alt-click on Windows or Linux) selects a face in a mesh. Option-double-click adds or removes it from chat. Shared context includes the parent part, face index, hit coordinates, and surface normal.

Drag a movable link to pose hinge and slide joints in URDF, SDF link trees, and MuJoCo models. Drag the background to orbit. On the focused viewport, press Page Up or Page Down to choose a joint, use the arrow keys to move it, and press R to reset the pose. Chat can read the pose and move a joint with `set_joint`, in radians or meters, while the model is shared. Limits come from the file. Unbounded joints have a finite preview range. Simulation previews are kinematic, without physics, controllers, or plugins.

USD image textures use material colors and animations use their initial pose. Robot mesh imports preserve geometry and colors. Linked mesh image textures are omitted. Xacro and procedural MuJoCo models require preprocessing. Unsupported SDF placement frames, merged includes, scoped frames, and heightmaps report a specific error. MuJoCo `.xml` content is recognized through **Open file** or a folder preview. Ordinary XML keeps its Codex editor.

## Workspace access

Files picked or dropped into the panel are read by the viewer. For indexed inspection and agent-visible selections, explicitly grant the server a workspace folder. From the extracted package, run the commands below, then reopen Codex.

```sh
./runtime/node scripts/configure-plugin.mjs "/path/to/project"
codex plugin add tesseract@tesseract-local
```

On Windows, use `.\runtime\node.exe` and a Windows project path.

Pass multiple folder paths to configure multiple roots. The default configuration grants server-side access to the included samples. A workspace preview can reopen from its original path after the Tesseract server restarts, provided the file is still available in a configured folder.

## Develop

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, tests, and how a file reaches its viewer. `npm run release` writes a platform-labeled install ZIP and SHA-256 checksum to `release/`.

Tesseract’s source is available under the [MIT license](LICENSE). Bundled dependencies retain the licenses listed in [third-party notices](THIRD_PARTY.md).
