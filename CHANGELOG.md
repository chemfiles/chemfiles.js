# Changelog

## Unreleased (0.12.0-dev)

The bindings now track the development version of the chemfiles C++ library
(after 0.11.0-rc1).

### Added

- `BlobReader` reads a `File` or `Blob` inside a web worker without copying it
  into memory. Chemfiles reads the parts of the file it needs on demand, through
  Emscripten's `WORKERFS`. It is meant for files too large to copy: for files
  that fit in memory, `MemoryReader` is faster. Close it with `close()`, and do
  not modify the file while it is open.
- `BlobReader` reads ahead in the file, in windows of 4 KiB to 4 MiB which grow
  when the file is read in sequence and shrink when data is skipped. This makes
  counting the frames of an XTC file in a web worker about 25 times faster (2.3 s
  to 0.09 s for a 108 MB file of 10,002 frames), and decoding it faster by
  reducing the number of `FileReaderSync` calls.
- `MemoryReader` reads formats with in-memory I/O directly from the data it was
  given, without writing it to a file. Other formats (TRR, XTC, DCD, ...) read a
  private temporary file, which is deleted on `close()`. `path` now returns the
  filename as given, and `asUint8Array()` throws after `close()`.
- `ready()` can be awaited: without a callback, it returns a Promise. The WASM
  code is now compiled the first time `ready()` is called, not when the module
  is imported. Exceptions thrown by queued callbacks are logged, and the other
  callbacks still run. A failed load is retried by the next `ready()` call.
- ES module builds are available in `dist/chemfiles.mjs` (bundlers and browsers)
  and `dist/chemfiles.node.mjs` (node). Both have a default export as well as
  named exports. `package.json` has `module` and `exports` fields to select
  them. In node, `require` and `import` share one WASM instance.
- `Array3D.asFloat64Array()` returns a flat, zero-copy `Float64Array` view of
  `Frame.positions` and `Frame.velocities`. The view is valid until the frame's
  storage changes (resizing, adding or removing atoms, reading into the frame,
  or deleting it) or the WASM memory grows. Copy it with `.slice()` to keep the
  data.
- `Topology.atomNames()` and `Topology.atomTypes()` return the names and types
  of all atoms in one call. They also work on the topology returned by
  `Frame.topology()`. The cost grows linearly with the number of atoms.
- Opt-in tests reading XTC and DCD files larger than 4 GiB, with `Trajectory`
  in node and `BlobReader` in a browser worker (`npm run test:large` and
  `npm run test:large:web`, using files created by
  `scripts/generate-large-trajectory.ts`).

### Breaking changes

- `Frame.step` was renamed to `Frame.index`. This is always the index of the
  frame in the file; the simulation step (if available) is stored in the
  `"simulation_step"` frame property.
- `Trajectory.nsteps` was renamed to `Trajectory.size`.
- `Trajectory.readStep()` was renamed to `Trajectory.readAt()`.
- `addConfiguration()` was removed, since chemfiles no longer supports
  configuration files.
- `UnitCell.matrix` (and the `UnitCell` constructor taking a matrix) now store
  one cell vector per row instead of per column. Cells created from lengths and
  angles are now lower triangular instead of upper triangular.
- Atom, residue and frame properties are now returned sorted by name.
- Functions taking an index or a size now throw when given values larger than
  `2^32 - 1`, instead of silently truncating them.
- The WASM code is no longer loaded when the module is imported. Call
  `ready()` (or `await chemfiles.ready()`) before using chemfiles. Code that
  waited for loading in another way no longer works.
- `FS` and the internal `lib` export are proxy objects that exist before
  loading, instead of `undefined`. Accessing a property before `ready()` throws.
  Since they are constant bindings forwarding to the loaded module, they also
  work from ES module bundles.
- The `exports` map only allows the package entry points,
  `chemfiles/package.json` and `chemfiles/dist/*`. Other deep imports no longer
  resolve.

### Fixes

- chemfiles is compiled to use its stdio-based implementation for binary
  formats (TRR, XTC, DCD, ...) instead of mmap, which emscripten emulates by
  allocating and writing back 100MiB per open file.
- Residue ids larger than `2^31` or negative were not correctly passed to
  chemfiles.
- Result arrays (selection matches, bonds, angles, ...) are now allocated on
  the WASM heap instead of the WASM stack, which overflowed for large systems.
  The WASM stack size is also restored to 5MiB (newer emscripten defaults to
  64KiB).
- `Frame.positions` and `Frame.velocities` arrays stay valid when the WASM
  memory grows.
- Fixed WASM stack leaks when a function throws an exception.
- `require('chemfiles')` in node now loads the node bundle; bundlers use the
  `browser` field to get the web bundle.
