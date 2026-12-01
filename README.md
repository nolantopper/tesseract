# Tesseract <picture><source media="(prefers-color-scheme: dark)" srcset="assets/readme-logo-dark.png"><img src="assets/readme-logo.png" align="right" width="32" height="40" alt=""></picture>

Preview local files beside your Codex chat. Inspect 3D scenes and CAD parts, explore robotics recordings, and browse archives, maps, media, and scientific data. Share a selected part, row, or timestamp with Codex, and ask it to preview and save edits to supported files.

![Tesseract’s 3D viewer showing a bench vise with its fixed jaw highlighted](assets/preview.png)

## Install in Codex Desktop

**[Download Tesseract for Mac (Apple silicon)](https://github.com/nolantopper/tesseract/releases/download/v0.7.28/tesseract-0.7.28-darwin-arm64.zip).** The ZIP includes Node.js. [Latest release](https://github.com/nolantopper/Tesseract/releases/latest)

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

- **3D models.** Drag to orbit, right-drag to pan, and scroll toward the cursor on mesh models. At close range, left-drag turns the camera in place. Use **Home** to fit the model again. You can also ask Codex to zoom in or out, fit the whole model, or focus on a named part. Point clouds use the Codex accent color and stay 3 px wide as you zoom.
- **Shared parts.** In `bench-vise.glb`, Shift-click to build a selection, then double-click a selected part to share the group. Shared parts get a translucent highlight. Double-click a shared part again or remove its context in Codex to clear the highlight.
- **MCAP recordings.** Open `robot.mcap` and choose a topic to see a graph or sampled messages. On supported recordings, Codex can arrange camera, graph, and message panes with a shared playhead.
- **ZIPs and folders.** Use the breadcrumbs or arrow keys to navigate. Search ZIP entries by path and preview them without extracting the archive.
- **Simulation scenes.** Open `simulation` to browse the bundled USD workcell, URDF robot, SDF world, and MuJoCo XML. Open the containing workspace folder or ZIP when a scene uses linked files.
- **Fullscreen.** Use the expand icon or press **F** in panels that support resizing. Press **Escape** to return.

![Tesseract’s MCAP viewer showing two synchronized graphs above the topic table](assets/mcap-preview.png)

## Edit the open file

Click into a writable Markdown, HTML, CSS, JavaScript, or other UTF‑8 text preview and type. Changes save automatically after a short pause, and the editor keeps your cursor in place. This also works for supported text entries in a writable ZIP. Direct text edits support files up to 256 KiB and preserve the original line endings and UTF‑8 byte order mark.

Open the file directly in the Codex sidebar and describe the edit in chat. Native panels refresh on file-change notifications when Codex supports them. Older hosts check for workspace revisions or reread versioned native files at a rate based on file size, up to the usual preview limit. If someone changes the file on disk during an edit, Tesseract keeps the unsaved edit in the panel. Use **Save copy** where downloads are available. Finish or discard the edit before opening another file in the same panel.

Saving to the original requires a writable Codex resource and supports up to 64 MiB. Some editors have lower limits or require a specific encoding. Files opened in the picker are preview sessions. You can also use **Save copy** for GLB preview recolors where the host supports downloads.

### Edit with Codex

In a Codex file tab with agent tools enabled, select the part or item you want to edit and describe the change. For example, open `bench-vise.glb`, select a jaw, and ask “Duplicate this jaw, move the copy 20 mm to the right, and make it blue.” Edits save automatically to the writable file once the edited preview loads. A compact status in the bottom-right shows progress without resizing the preview. Ask to see a draft before saving when you want to review the result first. The review supports **Save**, **Save copy**, and **Discard** where available.

- **GLB and glTF scenes.** Move, rotate, scale, rename, duplicate, hide, or change the material of selected nodes. Codex can stage several scene operations as one edit. Plain closed GLB triangle meshes also support a cylindrical cut.
- **STL meshes.** Ask Codex to trim a mesh along a plane, add or subtract a box or sphere, or drill a cylindrical cut. Use model coordinates for placement. To drill or set a plane parallel to a face, Option-click (Alt-click on Windows or Linux) the face and describe the edit. Codex can use the model bounds for placement and apply successive edits. Geometry edits support closed ASCII and standard binary STL meshes up to 16 MiB and 50,000 triangles. Drafts are saved as binary STL.
- **STL inspection and repair.** Ask Codex to inspect a mesh for open boundaries, winding errors, nonmanifold geometry, or disconnected parts. Codex can preview repairs to face winding, small planar openings, invalid triangles, and isolated fragments. Specify the maximum hole perimeter or fragment triangle count when removing geometry or closing holes.
- **STL fabrication edits.** Ask Codex to split a closed solid and export both capped halves in a ZIP, drill a rectangular pattern centered on a selected face, or add, subtract, or intersect a second STL from a configured workspace folder. Subtraction supports approximate clearance. Codex can also simplify to a triangle budget within a stated surface tolerance, or hollow a solid with an approximate wall thickness and specified drain holes. Set distances in model units. Hollowing and clearance use a bounded signed-distance grid and report its resolution.
- **OBJ meshes.** Ask Codex to translate, rotate, or uniformly scale an OBJ while keeping its faces, UVs, groups, and material references. A single plain triangle mesh also supports the STL inspection, repair, and fabrication tools, with results saved as OBJ. Solid edits require an outward-facing closed mesh with no UVs, materials, or authored normals and have the same 16 MiB and 50,000-triangle limits as STL.
- **STEP and STP.** Ask Codex to export the whole model or a selected part as binary STL in millimeters, optionally with a specified tessellation deflection. Reopen the copy for mesh edits. Native STEP edits support part and face color and product names. Mesh export preserves the original STEP and supports up to 8 MiB of input and 50,000 output triangles.
- **USD and USDZ scenes.** Add geometric primitives or triangle meshes, duplicate a part or group as static geometry, or remove and restore parts. Select a prim to move, rotate, scale independently on X, Y, and Z, resize, hide, or recolor it. Ask Codex to list the scene's materials and assign one to a mesh or primitive. Resize applies to supported primitives and display color applies to unbound geometry. Edits to a USDZ with a binary root retain the original layer and bundled assets.
- **Combine models in USDZ.** With a USDZ scene open, ask “Add `chair.usdz` to this scene and show me the draft.” The source file must be in a configured workspace folder. Codex embeds its layers and bundled assets, corrects the model's units and up axis, and places it in the scene. Select the imported chair and ask for another copy to reuse the same embedded model with its own placement. Self-contained USD files also work as sources. If a model has several top-level prims and no default, specify which prim to import.
- **USD mesh cuts.** Ask Codex to inspect a mesh's local bounds, trim it along a plane, drill a hole, or add or subtract a box or sphere. These edits apply to closed, static triangle meshes with subdivision disabled and no topology-dependent attributes such as UVs or authored normals. They keep the mesh prim and its transform in the scene.
- **MCAP recordings.** Open the recording in a writable Codex file tab and ask “Rename the MCAP topic `/joint_states` to `/arm/joint_states`.” The renamed topic appears in the table and the recording saves automatically.
- **External edits.** Codex can preview a same-format replacement created by another tool in a configured workspace folder. This works for files whose formats have no built-in editor. The replacement saves in the original file’s tab once its preview loads. Ask to review it first if you want to check the result before saving.

| Files                                                       | In-place edit                                                                                                                                                                                                                        |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GLB, glTF                                                   | Recolor a selected part. A solid recolor replaces its base color texture.                                                                                                                                                            |
| STEP/STP                                                    | Recolor a CAD face or supported part, or rename a STEP product. Hold Option or Alt and click to select a face. Up to 8 MiB.                                                                                                          |
| STL                                                         | Translate, uniformly scale, or rotate ASCII and binary meshes by any angle around a coordinate axis. Up to 8 MiB.                                                                                                                    |
| USDA, text USD, USDZ                                        | Add, duplicate, remove, restore, transform, resize, hide, recolor, or reassign materials on supported parts. Up to 64 MiB.                                                                                                           |
| OBJ                                                         | Translate, uniformly scale, or rotate vertices and normals about a coordinate axis. Up to 8 MiB for these transforms.                                                                                                                |
| PLY, PCD                                                    | Rotate supported geometry by 90°. Up to 8 MiB. PCD requires ASCII or uncompressed binary with no stored viewpoint.                                                                                                                   |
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

### More format-specific edits

| Files                                                    | What you can ask Codex to do                                                                                                                                                 |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| USDC                                                     | Move a prim or change a supported primitive dimension when the crate stores a unique, uncompressed numeric value.                                                            |
| URDF, SDF, MJCF                                          | Set joint limits or place named simulation elements in their authored coordinate frames.                                                                                     |
| 3MF, AMF, DAE                                            | Position a 3MF build item, change AMF units, or correct a Collada document’s meters per unit.                                                                                |
| IFC, DXF, IGES                                           | Rename an IFC object by Express ID, recolor a DXF layer, or label an IGES directory entity.                                                                                  |
| FBX, 3DS, Rhino 3DM, BREP                                | Rename an ASCII FBX model or a Rhino object, translate a 3DS mesh, change its document scale, or position an elementary BREP location.                                       |
| LAS, LAZ, VTK, VTP, VTU, E57                             | Translate supported point coordinates or rename an E57 scan.                                                                                                                 |
| Shapefile, Parquet, NPZ                                  | Shift a shape or a dataset in its native coordinates, edit Parquet key/value metadata, or change a value in a named NumPy array. Shapefile edits apply to the open SHP file. |
| MCAP, ROS1 bag                                           | Trim MCAP by absolute log time and channel. Rename an uncompressed ROS1 topic using a name of the same encoded length.                                                       |
| ZIP, CBZ                                                 | Add, replace, or remove a member of an ordinary unsigned archive. New contents can be text or binary.                                                                        |
| XZ, Bzip2, Zstandard, ISO                                | Replace text in a compressed stream, rename an entry in a supported compressed TAR, or set an ISO volume label.                                                              |
| 7z, RAR, CAB                                             | Rename an entry in supported archive layouts with a same-length name.                                                                                                        |
| PNG, JPEG, WebP, SVG, GIF, AVIF                          | Crop, resize, or flip a supported static bitmap, adjust an SVG viewBox or GIF playback speed, or rotate a supported AVIF.                                                    |
| MP4, M4V, MOV, 3GP, 3G2, MPEG                            | Rotate a video track or set the display aspect ratio of supported MPEG streams.                                                                                              |
| WAV, AIFF, AVI, WMV and supported audio/video containers | Adjust PCM gain, trim AIFF, or edit a supported container’s title.                                                                                                           |

Small UTF-8 source files such as USDA, glTF, OBJ, GeoJSON, SVG and robot XML also support direct source edits. For a change that needs another format writer, Codex can stage its output in the original tab. Advanced callers can stage checked byte insertions, deletions and replacements. Byte edits require the caller to update format-specific offsets and checksums.

Codex’s native registration determines which editor receives a file.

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

In a focused 3D preview, press **0** for perspective, **1** for front, **2** for right, **3** for back, **4** for left, **5** for top, or **6** for bottom. **Home** fits the model. Axes start hidden in every 3D preview, including STEP/STP, GLB, glTF, OBJ, and STL. Ask Codex to show the X, Y, and Z axes in the top-right corner or at the model origin, or to hide them again.

Option-click (Alt-click on Windows or Linux) selects a face in a mesh. Shift-Option-click (Shift-Alt-click) a second face and ask Codex for the shortest distance between them. Codex reports the measurement in chat using the current pose and displayed mesh. Option-double-click adds or removes a face from chat. Shared context includes the parent part, face index, hit coordinates, and surface normal.

Drag a movable link to pose hinge and slide joints in URDF, SDF link trees, and MuJoCo models. Drag the background to orbit. On the focused viewport, press Page Up or Page Down to choose a joint, use the arrow keys to move it, and press R to reset the pose. Chat can read the pose and move a joint with `set_joint`, in radians or meters, while the model is shared. Limits come from the file. Unbounded joints have a finite preview range. Simulation previews are kinematic, without physics, controllers, or plugins.

USD image textures use material colors and animations use their initial pose. Robot mesh imports preserve geometry and colors. Linked mesh image textures are omitted. Xacro and procedural MuJoCo models require preprocessing. Unsupported SDF placement frames, merged includes, scoped frames, and heightmaps report a specific error. MuJoCo `.xml` content is recognized through **Open file** or a folder preview. Ordinary XML keeps its Codex editor.

## Workspace access

To let Codex browse a project folder, open files by path, and inspect selections, give Tesseract access to the folder. From the extracted `tesseract` folder, run the commands below, then reopen Codex.

```sh
./runtime/node scripts/configure-plugin.mjs "/path/to/project"
codex plugin add tesseract@tesseract-local
```

On Windows, use `.\runtime\node.exe` and a Windows project path.

Pass multiple folder paths to give Tesseract access to more than one folder. Tesseract looks for relative paths in the supplied order, followed by the bundled samples. Use an absolute path to choose a specific file if several folders contain the same name. A workspace preview can reopen from its original path after Tesseract restarts, provided the file is still in a configured folder.

## Develop

To build an install ZIP for your platform, use Node.js 22.12 or later and run `npm ci` followed by `npm run release` from a source checkout. The ZIP and its SHA-256 checksum are written to `release/`. Unzip it and run the two `codex` commands from the [installation steps](#install-in-codex-desktop) in the extracted `tesseract` folder.

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, tests, and how a file reaches its viewer.

Tesseract’s source is available under the [MIT license](LICENSE). Bundled dependencies retain the licenses listed in [third-party notices](THIRD_PARTY.md).
