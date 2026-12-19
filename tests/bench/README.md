# Watertight benchmark

A reproducible benchmark that shows whether an engine change is a strict improvement: it runs the engine on a
corpus of public real-world meshes and on generated broken meshes with known ground truth, scores every output
with an independent referee, and compares two runs file by file.

The current state of the engine (the bug list to work from) is in [BASELINE.md](BASELINE.md).

## Quick start

```sh
node tests/bench/fetch.js        # download the public corpus (139 files, ~100 MB) into tests/bench/data/
node tests/bench/fuzz.js         # generate 100 broken meshes with ground truth into tests/bench/fuzz/ (~3 min)

node tests/bench/run.js --label mine-default --preset default   # ~6 min on 3 workers
node tests/bench/run.js --label mine-fill    --preset fill      # ~25 min on 3 workers (Fill interior hollows, 1 %)

node tests/bench/compare.js tests/bench/results/base-default.json tests/bench/results/mine-default.json
```

`--quick` on `run.js` runs a subset (38 corpus files, every 5th fuzz case) in a few minutes; quick runs compare
only with quick runs. Data, fuzz cases and results are not committed (`.gitignore`); `corpus.json` pins every
download to a commit and a sha256, and `fuzz.js` is deterministic, so everyone gets the same files.

### Proving a change is a strict improvement

Results are not committed, so produce the reference run on the same machine. The engine is one self-contained
file, so the base version can be benchmarked without switching branches:

```sh
git show main:src/engine.js > tests/bench/results/engine-main.js
node tests/bench/run.js --label base-default --engine tests/bench/results/engine-main.js
node tests/bench/run.js --label mine-default                       # src/engine.js of the working tree
node tests/bench/compare.js tests/bench/results/base-default.json tests/bench/results/mine-default.json
```

Repeat with `--preset fill`. `compare.js` exits with code 1 if any case regressed. Runtimes are measured on a
shared machine: run both sides with the same `--workers` and nothing else heavy running.

## Files

| file | what it does |
| --- | --- |
| `corpus.json` | the public corpus: id, source repository, commit, path, URL, sha256, triangle count, license note |
| `fetch.js` | downloads the corpus with curl (respects `HTTPS_PROXY`), verifies sha256, converts to binary STL |
| `convert.js` | OBJ / OFF / PLY (ascii and binary) / STL to binary STL (polygons fan-triangulated, float32) |
| `fuzz.js` | deterministic generator of broken game-model-like meshes with ground truth; `--selftest` checks it |
| `score.js` | the referee: scores one output STL (CLI and library) |
| `run.js` | runs engine + referee over corpus and fuzz cases in parallel child processes with a timeout |
| `worker.js` | one job (engine in-process, then the referee), used by run.js |
| `compare.js` | per-file diff of two result files: improvements, regressions, summary; exit 1 on regressions |
| `report.js` | Markdown bug list from result files (BASELINE.md is made with it) |
| `crosscheck.js` | runs `score.js` and `tools/verify_stl.py` on the same files and reports any disagreement |
| `lib/meshio.js` | STL/OBJ/OFF/PLY readers and the binary STL writer (shares no code with the engine) |

## The corpus

139 meshes from four public GitHub repositories, pinned to commits (see `corpus.json` for each URL and license
note):

- **CGAL** (`CGAL/cgal`): the mesh repair test data (holes, non-manifold vertices and edges, polygon soups,
  stitching, snapping), self-intersection and coplanar test cases from the boolean operations tests, degenerate
  meshes, and a set of clean CAD and scanned models as controls.
- **trimesh** (`mikedh/trimesh`): its test models, including multi-body files, double-sided faces
  (`chair_model`), a random triangle soup, CAD exports, and binary PLY.
- **common-3d-test-models** (`alecjacobson/common-3d-test-models`): the classic graphics models (bunny with its
  holes, beast, ogre with its 44 overlapping parts, Suzanne, the teapot, dragon, Buddha...), up to 270k triangles.
- **libigl tutorial data** (`libigl/libigl-tutorial-data`): open and closed models (face, snail, truck...).

Files that are pure open sheets with no volume at all (single triangles, flat patches) were left out: they have no
solid for a repair to produce. `trimesh-soup` (100 unrelated triangles) is kept with `expect: no-solid`: an empty
output is correct for it.

## The fuzz cases

`fuzz.js` builds each case as a union of closed primitives — boxes (faces subdivided 1 to 4 times), cylinders,
UV spheres, tori, sealed hollow boxes, open cups — arbitrarily rotated, in families:

| family | what it is |
| --- | --- |
| overlap | random primitives, each placed with a point inside an earlier one (guaranteed overlap) |
| touching | boxes lying exactly flush on each other's faces (axis-aligned with power-of-two coordinates, so the faces coincide exactly in float32, or rotated) |
| coplanar | boxes sharing a face plane while overlapping, plus an exact copy of a part |
| nested | parts entirely inside another part, plus overlapping ones |
| hollow | a sealed hollow box with loose "cartridges" (small cylinders) inside, like a magazine in a grip |
| cup | an open cup with a foot |
| thin | thin plates (0.4 to 2 % of the size) and rods attached to a body |
| open-pieces | boxes with a missing face and cylinders without caps, like game assets |
| mixed | a random family per cluster |

Then the mesh is damaged, more with each difficulty level (1 to 5, 20 cases each): holes (single faces and patches
within one planar face, at most 2 faces on curved surfaces, never touching another hole so every hole stays a
separate recoverable loop), missing box faces and cylinder caps, flipped faces, whole parts inverted (only parts
whose surface is exposed), duplicated faces, T-junctions, corner jitter at 0.3 to 5 times the engine's weld
tolerance (1e-5 of the diagonal), zero-area slivers and needles, internal sheets, exact copies of parts, face
order shuffled. 15 % of the cases sit far from the origin (20 to 100 model sizes away) so float32 precision is
tight. Two to seven parts per cluster, one or two clusters.

Ground truth, in `fuzz/manifest.json`:

- **volume**: the volume of the union of the tessellated primitives (what a perfect repair gives). Every primitive
  is a union of convex polytopes, so point membership is exact; the volume is a stratified Monte Carlo estimate
  (80^3 cells x 6 passes) with a 1-sigma error bar, typically 0.01 to 0.1 % of the volume.
- **fillVolume**: the same with the sealed cavities filled; used for runs with Fill interior hollows.
- **shells**: separate solids plus sealed cavities (a cavity surface is a shell of its own).
  **fillShells**: separate solids not inside a cavity.
- Configurations whose union encloses a void that was not designed are rejected (flood fill on a 64^3 grid).

`node tests/bench/fuzz.js --selftest` checks the generator: every primitive mesh is closed, oriented and
intersection-free by the referee and its mesh volume matches the Monte Carlo volume of its convex pieces; and for
a sample of generated cases the undamaged parts measured by a different method (non-zero winding rule along
200x200 rays per axis in `score.js`) agree with the Monte Carlo truth (worst disagreement about 0.06 %).

## The referee (`score.js`)

It shares no code with the engine. Vertices are welded only when their float32 coordinates are bit-identical.

| metric | definition |
| --- | --- |
| `closed` | every undirected edge is used by exactly two faces |
| `openEdges`, `nonManifoldEdges` | edges used once / more than twice (edges of faces with a repeated corner included, as in verify_stl.py) |
| `sameDirEdges` | directed edges used twice (neighbouring faces wound inconsistently) |
| `oriented` | closed and `sameDirEdges` = 0 |
| `nonManifoldVertices` | vertices whose faces form more than one fan (e.g. two solids touching at a corner) |
| `manifold` | no non-manifold edges and no non-manifold vertices |
| `degenerateFaces` | area <= (1e-7 x bbox diagonal)^2, as in verify_stl.py |
| `duplicateFaces` | faces with the same three vertices as another face |
| `shells` | vertex-connected face components, as in verify_stl.py |
| `volume` | signed volume; only meaningful for closed, oriented meshes |
| `selfIntersections` | pairs of faces whose interiors cross: each face has corners on both sides of the other's plane by more than eps, and their segments on the planes' intersection line overlap by more than eps. eps = max(1e-9 x diagonal, 4 float32 steps at the largest coordinate), as in verify_stl.py. Pairs sharing one vertex are tested too (crossing beyond the shared corner); pairs sharing an edge cannot cross. Uniform hash grid, each pair tested once. Capped at 5 million pairs. |
| `coplanarOverlaps` | pairs of faces in the same plane (within eps) whose interiors overlap by more than eps (separating-axis test): folds, sheets lying on sheets, two shells pressed face to face. Exact duplicates are counted in `duplicateFaces` instead. |
| `clean` | closed, oriented, manifold, volume > 0, no degenerate faces, no crossings, no coplanar overlaps |
| `cleanVerify` | tools/verify_stl.py's notion of clean (no vertex-manifold or coplanar test) |
| `volumeError` | (volume - truth) / truth, when there is a ground truth |
| `volumeVsInput` | (volume - estimated input volume) / estimated input volume (see below) |
| `materialLost`, `materialAdded` | for a clean input: fraction of the input's volume missing from the output / output volume outside the input (125k stratified samples, non-zero winding rule) |
| `deviation.outToIn`, `deviation.inToOut` | 20k area-weighted random points (fixed seed) on one surface, distance to the other surface (BVH closest point), divided by the input's bbox diagonal: mean, p95, p99, max |

Ground truth for corpus files is derived from the input only when the input is unambiguous:

- input clean and every shell faces the right way for its nesting depth: truth volume = input volume, truth
  shells = input shells (a clean solid must come out unchanged);
- input closed and consistently oriented but self-intersecting (overlapping parts): truth volume = the volume
  where the winding number is non-zero (the union), estimated with 200x200 rays per axis; no shell truth;
- otherwise no truth. Runs with Fill interior hollows use no volume truth for the corpus (filling adds material by
  design) but still check `materialLost` for clean inputs.

The estimated input volume (`volumeVsInput`) uses the same ray casting: the exact volume for clean inputs, the
winding rule for consistently oriented inputs, the parity rule otherwise. For open or inconsistently wound inputs
it is only a rough reference and is never used to decide a regression.

### How far the referee can be trusted

- Topology metrics (`closed`, `openEdges`, `nonManifoldEdges`, `sameDirEdges`, `degenerateFaces`, `shells`,
  `volume`) agree exactly with `tools/verify_stl.py` on every file checked (`crosscheck.js`, run on the corpus
  inputs up to 12k triangles and on benchmark outputs).
- Every crossing pair found was confirmed with exact rational arithmetic (BigInt) on a sample of 12 files
  including 3,000-crossing outputs, and a brute-force all-pairs test found the same pairs as the grid. The count is
  a lower bound on exact crossings: crossings shallower than eps (a few float32 steps) are treated as touching, on
  purpose, because a float32 file cannot represent them.
- `selfIntersections` is at least verify_stl.py's `penetrating_pairs`; it is higher when crossing pairs share a
  vertex (verify_stl.py skips those).
- `coplanarOverlaps` depends on the eps tolerance by nature: faces closer than eps to the same plane are treated as
  coplanar. It is reported separately so it can be weighed separately.
- Fuzz ground truth has a Monte Carlo error bar (stored per case); `compare.js` never calls a volume change a
  regression unless it exceeds 3 sigma and 0.2 percentage points.
- Surface deviation is a sampled estimate (20k points per direction): small differences in `max` are noise, so
  comparisons use p99 with a tolerance.

## Regressions (`compare.js`)

A case regresses when any of these holds (constants at the top of `compare.js`):

| rule | threshold |
| --- | --- |
| status | A finished, B crashed, timed out, failed to score, or is missing |
| closed, manifold, oriented, clean, volume > 0 | true in A, false in B |
| `selfIntersections`, `coplanarOverlaps`, `degenerateFaces`, `openEdges`, `nonManifoldEdges`, `nonManifoldVertices` | any increase |
| volume error vs ground truth | abs error grows by more than max(0.2 percentage points, 3 sigma of the truth) |
| shells vs ground truth | farther from the truth |
| material lost (clean inputs) | grows by more than 0.2 % of the input volume |
| surface deviation p99 (either direction) | grows by more than max(0.2 % of the diagonal, 50 %) |
| runtime | more than 25 % slower and more than 2 s slower (`--slow-factor`, `--slow-min-ms`) |

Improvements are the mirror image. A case can improve one metric and regress another; it counts as a regression.

## Runtime

On 4 cores (3 workers): the default run takes about 6 minutes, the Fill interior hollows run about 25 minutes
(filling is much slower per file). `--quick` takes about 1.5 and 6 minutes. The per-file repair time limit is
300 s (`--timeout`); scoring has its own limit of 600 s.
