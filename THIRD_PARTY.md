# Third-party software

Runtime dependencies are pinned by `package-lock.json`. Their license files and notices are in the corresponding package directories under `node_modules`. Notices for libraries distributed only in compiled viewer code are included under `licenses`.

| Component             | License and source                                                                                                                                                                                                                                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| occt-import-js 0.0.23 | LGPL 2.1. The [wrapper source and WASM build scripts](https://github.com/kovacsv/occt-import-js/tree/c2148e54b456b571238d35cac037d304053d64b2) use [this Open CASCADE source revision](https://github.com/Open-Cascade-SAS/OCCT/tree/d2abb6d844231cb8f29be6894440874a4700e4a5). The installed package contains the LGPL text. |
| laz-perf 0.0.7        | Apache 2.0. [Source and WASM build scripts](https://github.com/hobuinc/laz-perf/tree/d0d3047e05221421fa0b02b3da4e93797edb2c52). [License](licenses/laz-perf.txt).                                                                                                                                                             |
| h5wasm 0.10.3         | The install ZIP includes the license and HDF5 notices as `licenses/h5wasm.txt`. [Source](https://github.com/usnistgov/h5wasm).                                                                                                                                                                                                |

The bearing bracket, bench vise, robotics recording, video, and simulation scenes in `test/fixtures` are authored Tesseract fixtures. The install ZIP excludes the test fixtures.

Additional bundled decoders include [libarchive.js](https://github.com/nika-begiashvili/libarchivejs) and [libarchive](https://github.com/libarchive/libarchive), [XZ Decompress](https://github.com/httptoolkit/xz-decompress), [web-ifc](https://github.com/ThatOpen/engine_web-ifc) (MPL-2.0), and [rhino3dm](https://github.com/mcneel/rhino3dm) from Three.js. FFmpeg conversion uses the user's local executable.

[Mediabunny](https://github.com/Vanilagy/mediabunny) (MPL-2.0) packages MCAP camera frames into MP4 for playback. The install ZIP includes the source under `licenses/mediabunny-source` and the license in `licenses/mediabunny.txt`.

React DOM renders the viewer. Its MIT license is included as `licenses/react-dom.txt` in the install ZIP.

Face distance queries use three-mesh-bvh 0.10.0. [MIT license](licenses/three-mesh-bvh.txt).

[Manifold 3.2.1](https://github.com/elalish/manifold/tree/v3.2.1) provides the geometry worker’s Boolean operations. [Apache 2.0 license](licenses/manifold-3d.txt).

ag-psd 34.2.2 provides Photoshop file previews. [License](licenses/ag-psd.txt).

sql.js 1.17.0 provides SQLite previews and edits. [MIT license](licenses/sql.js.txt) and [authors](licenses/sql.js-authors.txt).

The test-only binary USD fixture comes from [OpenUSD](https://github.com/PixarAnimationStudios/OpenUSD/blob/release/pxr/usdValidation/bin/usdchecker/testenv/testUsdChecker/clean/geom.usdc), under the [Tomorrow Open Source Technology License 1.0](https://github.com/PixarAnimationStudios/OpenUSD/blob/release/LICENSE.txt). Its source metadata and license are retained in `test/fixtures/simulation`; it is excluded from the plugin ZIP.
