// main.ts — Kociemba two-phase Rubik's Cube solver (3x3x3)
// For the make.fun bounty "Build the best Rubik's Cube solver".
//
// Usage:
//   node main.ts [case-dir-or-cube.txt ...]
//   - Each case is a cube.txt file holding one 54-letter Kociemba facelet
//     string (faces U R F D L B, in that order).
//   - If no arguments are given, cases are searched in $INPUT_DIR, then
//     ./input, ./cases, ./test_cases, then the current directory.
//   - If no case file is found and stdin is piped, one facelet string is
//     read from stdin and its solution is printed to stdout.
//   - Output: <output-root>/<id>/solution.txt, one line of space-separated
//     moves (U/R/F/D/L/B, U2/U' count as 1 move). Output root is
//     $OUTPUT_DIR, else /output if that directory exists, else ./output.
//     A copy is also written under ./output when that differs from the
//     primary root (best effort, failures ignored).
//   - Deterministic: no wall clock, no randomness; the same input always
//     produces byte-identical output.
//
// The solver is a from-scratch Kociemba two-phase implementation:
// phase 1 solves twist/flip/UD-slice (IDA* with three pruning tables),
// phase 2 solves corner/edge permutations (IDA* with two pruning tables).
// All tables are generated at startup (a few seconds) and kept in memory;
// nothing is read from disk except the case files, nothing is written
// except solution files. No network access.

import * as fs from 'node:fs';
import * as path from 'node:path';

// ---------------------------------------------------------------- moves
export const MOVE_NAMES: string[] = [
  'U', 'U2', "U'", 'R', 'R2', "R'",
  'F', 'F2', "F'", 'D', 'D2', "D'",
  'L', 'L2', "L'", 'B', 'B2', "B'",
];
const MOVE_FACE = [0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5];
const MOVE_AXIS = [0, 0, 0, 1, 1, 1, 2, 2, 2, 0, 0, 0, 1, 1, 1, 2, 2, 2];
// Phase 2 moves only: U U2 U' D D2 D' R2 L2 F2 B2
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

export const SOLVED_FACELETS =
  'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB';

const MOVE_INDEX: Record<string, number> = {};
MOVE_NAMES.forEach((n, i) => { MOVE_INDEX[n] = i; });
export function parseMove(name: string): number {
  const m = MOVE_INDEX[name];
  if (m === undefined) throw new Error(`unknown move: ${name}`);
  return m;
}
export function parseMoves(text: string): number[] {
  return text.trim().split(/\s+/).filter((s) => s.length > 0).map(parseMove);
}

// ---------------------------------------------------------------- cubie cube
export type Cube = { cp: number[]; co: number[]; ep: number[]; eo: number[] };

export function identityCube(): Cube {
  return { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
           ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
}

export function isSolved(c: Cube): boolean {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// Multiply: result = a after b (apply b first, then a).
export function mul(a: Cube, b: Cube): Cube {
  const cp = new Array<number>(8);
  const co = new Array<number>(8);
  const ep = new Array<number>(12);
  const eo = new Array<number>(12);
  for (let i = 0; i < 8; i++) { const p = b.cp[i]; cp[i] = a.cp[p]; co[i] = (a.co[p] + b.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { const p = b.ep[i]; ep[i] = a.ep[p]; eo[i] = (a.eo[p] + b.eo[i]) % 2; }
  return { cp, co, ep, eo };
}

// The six clockwise face turns (Kociemba's moveCube tables).
const MOVE_CUBES: Cube[] = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2],
    ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0],
    ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0],
    ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1],
    ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];

// All 18 moves: face turn, its square, its cube.
const MOVE18: Cube[] = [];
for (let f = 0; f < 6; f++) {
  const m1 = MOVE_CUBES[f];
  const m2 = mul(m1, m1);
  const m3 = mul(m2, m1);
  MOVE18.push(m1, m2, m3);
}

export function applyMove(c: Cube, m: number): Cube {
  return mul(c, MOVE18[m]);
}

export function applyMoves(c: Cube, moves: number[]): Cube {
  let cur = c;
  for (const m of moves) cur = applyMove(cur, m);
  return cur;
}

// ---------------------------------------------------------------- facelets
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const CORNER_COLOR = [
  ['U', 'R', 'F'], ['U', 'F', 'L'], ['U', 'L', 'B'], ['U', 'B', 'R'],
  ['D', 'F', 'R'], ['D', 'L', 'F'], ['D', 'B', 'L'], ['D', 'R', 'B'],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [34, 25], [30, 43], [28, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
const EDGE_COLOR = [
  ['U', 'R'], ['U', 'F'], ['U', 'L'], ['U', 'B'],
  ['D', 'R'], ['D', 'F'], ['D', 'L'], ['D', 'B'],
  ['F', 'R'], ['F', 'L'], ['B', 'L'], ['B', 'R'],
];

export function toCubie(facelets: string): Cube {
  if (facelets.length !== 54) throw new Error(`facelet string must have 54 chars, got ${facelets.length}`);
  const f = facelets.split('');
  const c = identityCube();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    for (let j = 0; j < 3; j++) {
      if (f[CORNER_FACELET[i][j]] === 'U' || f[CORNER_FACELET[i][j]] === 'D') { ori = j; break; }
    }
    const col1 = f[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = f[CORNER_FACELET[i][(ori + 2) % 3]];
    let found = false;
    for (let j = 0; j < 8; j++) {
      if (col1 === CORNER_COLOR[j][1] && col2 === CORNER_COLOR[j][2]) {
        c.cp[i] = j; c.co[i] = ori; found = true; break;
      }
    }
    if (!found) throw new Error(`invalid corner at position ${i}`);
  }
  for (let i = 0; i < 12; i++) {
    let found = false;
    for (let j = 0; j < 12; j++) {
      if (f[EDGE_FACELET[i][0]] === EDGE_COLOR[j][0] && f[EDGE_FACELET[i][1]] === EDGE_COLOR[j][1]) {
        c.ep[i] = j; c.eo[i] = 0; found = true; break;
      }
      if (f[EDGE_FACELET[i][0]] === EDGE_COLOR[j][1] && f[EDGE_FACELET[i][1]] === EDGE_COLOR[j][0]) {
        c.ep[i] = j; c.eo[i] = 1; found = true; break;
      }
    }
    if (!found) throw new Error(`invalid edge at position ${i}`);
  }
  return c;
}

export function toFacelets(c: Cube): string {
  const f = new Array<string>(54);
  // Centers never move.
  f[4] = 'U'; f[13] = 'R'; f[22] = 'F'; f[31] = 'D'; f[40] = 'L'; f[49] = 'B';
  for (let i = 0; i < 8; i++) {
    const j = c.cp[i];
    const ori = c.co[i];
    for (let n = 0; n < 3; n++) f[CORNER_FACELET[i][(n + ori) % 3]] = CORNER_COLOR[j][n];
  }
  for (let i = 0; i < 12; i++) {
    const j = c.ep[i];
    const ori = c.eo[i];
    for (let n = 0; n < 2; n++) f[EDGE_FACELET[i][(n + ori) % 2]] = EDGE_COLOR[j][n];
  }
  return f.join('');
}

// ---------------------------------------------------------------- combinatorics
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const CNK: number[][] = [];
for (let n = 0; n <= 12; n++) {
  CNK[n] = new Array<number>(13).fill(0);
  CNK[n][0] = 1;
  if (n > 0) CNK[n][n] = 1;
  for (let k = 1; k < n; k++) CNK[n][k] = CNK[n - 1][k - 1] + CNK[n - 1][k];
}

function permRank(arr: number[]): number {
  let r = 0;
  const n = arr.length;
  for (let i = 0; i < n; i++) {
    let cnt = 0;
    for (let j = i + 1; j < n; j++) if (arr[j] < arr[i]) cnt++;
    r += cnt * FACT[n - 1 - i];
  }
  return r;
}

function permUnrank(rank: number, n: number): number[] {
  const items: number[] = [];
  for (let i = 0; i < n; i++) items.push(i);
  const out: number[] = [];
  let r = rank;
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const idx = Math.floor(r / f);
    r %= f;
    out.push(items.splice(idx, 1)[0]);
  }
  return out;
}

// ---------------------------------------------------------------- coordinates
export function getTwist(c: Cube): number {
  let r = 0;
  for (let i = 0; i < 7; i++) r = r * 3 + c.co[i];
  return r;
}
export function setTwist(c: Cube, t: number): void {
  let s = 0;
  for (let i = 6; i >= 0; i--) { c.co[i] = t % 3; s += c.co[i]; t = Math.floor(t / 3); }
  c.co[7] = (3 - (s % 3)) % 3;
}
export function getFlip(c: Cube): number {
  let r = 0;
  for (let i = 0; i < 11; i++) r = r * 2 + c.eo[i];
  return r;
}
export function setFlip(c: Cube, f: number): void {
  let s = 0;
  for (let i = 10; i >= 0; i--) { c.eo[i] = f % 2; s += c.eo[i]; f = Math.floor(f / 2); }
  c.eo[11] = (2 - (s % 2)) % 2;
}
// UD-slice coordinate for phase 1: which 4 of the 12 edge positions hold
// the slice edges, as (494 - combinadic rank) so the solved cube has
// slice 0. Only the combination matters in phase 1 (the order of the
// slice edges is a separate phase-2 coordinate, getSlicePerm).
export function getSlice(c: Cube): number {
  const pos: number[] = [];
  for (let i = 0; i < 12; i++) if (c.ep[i] >= 8) pos.push(i);
  let rank = 0;
  for (let k = 0; k < 4; k++) rank += CNK[pos[k]][k + 1];
  return 494 - rank;
}
export function setSlice(c: Cube, s: number): void {
  const rank0 = 494 - s;
  const pos: number[] = [0, 0, 0, 0];
  let r = rank0;
  let maxP = 11;
  for (let k = 3; k >= 0; k--) {
    let p = 0;
    for (let cand = maxP; cand >= 0; cand--) {
      if (CNK[cand][k + 1] <= r) { p = cand; break; }
    }
    pos[k] = p;
    r -= CNK[p][k + 1];
    maxP = p - 1;
  }
  const used = new Set<number>(pos);
  const ud = [0, 1, 2, 3, 4, 5, 6, 7];
  const sl = [8, 9, 10, 11];
  let ui = 0, si = 0;
  for (let i = 0; i < 12; i++) c.ep[i] = used.has(i) ? sl[si++] : ud[ui++];
}
export function getCornerPerm(c: Cube): number { return permRank(c.cp); }
export function setCornerPerm(c: Cube, v: number): void { c.cp = permUnrank(v, 8); }
export function getEdgePermUD(c: Cube): number { return permRank(c.ep.slice(0, 8)); }
export function setEdgePermUD(c: Cube, v: number): void {
  const p = permUnrank(v, 8);
  for (let i = 0; i < 8; i++) c.ep[i] = p[i];
}
export function getSlicePerm(c: Cube): number {
  return permRank(c.ep.slice(8, 12).map((x) => x - 8));
}
export function setSlicePerm(c: Cube, v: number): void {
  const p = permUnrank(v, 4);
  for (let i = 0; i < 4; i++) c.ep[8 + i] = 8 + p[i];
}

// ---------------------------------------------------------------- tables
export type Tables = {
  twistMove: Int16Array; flipMove: Int16Array; sliceMove: Int16Array;
  cornerMove: Int32Array; edgeMove: Int32Array; slicePermMove: Int16Array;
  twistFlipPrun: Int8Array; sliceTwistPrun: Int8Array; sliceFlipPrun: Int8Array;
  sliceCornerPrun: Int8Array; sliceEdgePrun: Int8Array;
};

function buildMoveTables(): Pick<Tables, 'twistMove' | 'flipMove' | 'sliceMove' | 'cornerMove' | 'edgeMove' | 'slicePermMove'> {
  const twistMove = new Int16Array(2187 * 18);
  const flipMove = new Int16Array(2048 * 18);
  const sliceMove = new Int16Array(495 * 18);
  for (let t = 0; t < 2187; t++) {
    const c = identityCube(); setTwist(c, t);
    for (let m = 0; m < 18; m++) twistMove[t * 18 + m] = getTwist(applyMove(c, m));
  }
  for (let f = 0; f < 2048; f++) {
    const c = identityCube(); setFlip(c, f);
    for (let m = 0; m < 18; m++) flipMove[f * 18 + m] = getFlip(applyMove(c, m));
  }
  for (let s = 0; s < 495; s++) {
    const c = identityCube(); setSlice(c, s);
    for (let m = 0; m < 18; m++) sliceMove[s * 18 + m] = getSlice(applyMove(c, m));
  }
  const cornerMove = new Int32Array(40320 * 10);
  const edgeMove = new Int32Array(40320 * 10);
  const slicePermMove = new Int16Array(24 * 10);
  for (let p = 0; p < 40320; p++) {
    const c = identityCube(); setCornerPerm(c, p);
    for (let j = 0; j < 10; j++) cornerMove[p * 10 + j] = getCornerPerm(applyMove(c, P2_MOVES[j]));
  }
  for (let p = 0; p < 40320; p++) {
    const c = identityCube(); setEdgePermUD(c, p);
    for (let j = 0; j < 10; j++) edgeMove[p * 10 + j] = getEdgePermUD(applyMove(c, P2_MOVES[j]));
  }
  for (let p = 0; p < 24; p++) {
    const c = identityCube(); setSlicePerm(c, p);
    for (let j = 0; j < 10; j++) slicePermMove[p * 10 + j] = getSlicePerm(applyMove(c, P2_MOVES[j]));
  }
  return { twistMove, flipMove, sliceMove, cornerMove, edgeMove, slicePermMove };
}

function buildTables(): Tables {
  const t0 = Date.now();
  const mt = buildMoveTables();
  const { twistMove, flipMove, sliceMove, cornerMove, edgeMove, slicePermMove } = mt;

  // twist+flip pruning table: index = twist*2048 + flip
  const twistFlipPrun = new Int8Array(2187 * 2048).fill(-1);
  {
    const q = new Int32Array(2187 * 2048);
    let h = 0, t = 0;
    twistFlipPrun[0] = 0; q[t++] = 0;
    let depth = 0;
    while (h < t) {
      const end = t; depth++;
      while (h < end) {
        const cur = q[h++];
        const tw = cur >>> 11, fl = cur & 2047;
        const tb = tw * 18, fb = fl * 18;
        for (let m = 0; m < 18; m++) {
          const idx = (twistMove[tb + m] << 11) | flipMove[fb + m];
          if (twistFlipPrun[idx] === -1) { twistFlipPrun[idx] = depth; q[t++] = idx; }
        }
      }
      if (depth > 20) break;
    }
  }
  // slice+twist pruning table: index = slice*2187 + twist
  const sliceTwistPrun = new Int8Array(495 * 2187).fill(-1);
  {
    const q = new Int32Array(495 * 2187);
    let h = 0, t = 0;
    sliceTwistPrun[0] = 0; q[t++] = 0;
    let depth = 0;
    while (h < t) {
      const end = t; depth++;
      while (h < end) {
        const cur = q[h++];
        const s = Math.floor(cur / 2187), tw = cur % 2187;
        const sb = s * 18, tb = tw * 18;
        for (let m = 0; m < 18; m++) {
          const idx = sliceMove[sb + m] * 2187 + twistMove[tb + m];
          if (sliceTwistPrun[idx] === -1) { sliceTwistPrun[idx] = depth; q[t++] = idx; }
        }
      }
      if (depth > 20) break;
    }
  }
  // slice+flip pruning table: index = slice*2048 + flip
  const sliceFlipPrun = new Int8Array(495 * 2048).fill(-1);
  {
    const q = new Int32Array(495 * 2048);
    let h = 0, t = 0;
    sliceFlipPrun[0] = 0; q[t++] = 0;
    let depth = 0;
    while (h < t) {
      const end = t; depth++;
      while (h < end) {
        const cur = q[h++];
        const s = cur >>> 11, fl = cur & 2047;
        const sb = s * 18, fb = fl * 18;
        for (let m = 0; m < 18; m++) {
          const idx = (sliceMove[sb + m] << 11) | flipMove[fb + m];
          if (sliceFlipPrun[idx] === -1) { sliceFlipPrun[idx] = depth; q[t++] = idx; }
        }
      }
      if (depth > 20) break;
    }
  }
  // phase 2: slice-perm + corner-perm, index = slicePerm*40320 + cornerPerm
  const sliceCornerPrun = new Int8Array(24 * 40320).fill(-1);
  {
    const q = new Int32Array(24 * 40320);
    let h = 0, t = 0;
    sliceCornerPrun[0] = 0; q[t++] = 0;
    let depth = 0;
    while (h < t) {
      const end = t; depth++;
      while (h < end) {
        const cur = q[h++];
        const sp = Math.floor(cur / 40320), cp = cur % 40320;
        const sb = sp * 10, cb = cp * 10;
        for (let j = 0; j < 10; j++) {
          const idx = slicePermMove[sb + j] * 40320 + cornerMove[cb + j];
          if (sliceCornerPrun[idx] === -1) { sliceCornerPrun[idx] = depth; q[t++] = idx; }
        }
      }
      if (depth > 20) break;
    }
  }
  // phase 2: slice-perm + UD-edge-perm, index = slicePerm*40320 + edgePerm
  const sliceEdgePrun = new Int8Array(24 * 40320).fill(-1);
  {
    const q = new Int32Array(24 * 40320);
    let h = 0, t = 0;
    sliceEdgePrun[0] = 0; q[t++] = 0;
    let depth = 0;
    while (h < t) {
      const end = t; depth++;
      while (h < end) {
        const cur = q[h++];
        const sp = Math.floor(cur / 40320), ep = cur % 40320;
        const sb = sp * 10, eb = ep * 10;
        for (let j = 0; j < 10; j++) {
          const idx = slicePermMove[sb + j] * 40320 + edgeMove[eb + j];
          if (sliceEdgePrun[idx] === -1) { sliceEdgePrun[idx] = depth; q[t++] = idx; }
        }
      }
      if (depth > 20) break;
    }
  }
  console.error(`tables built in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  return {
    twistMove, flipMove, sliceMove, cornerMove, edgeMove, slicePermMove,
    twistFlipPrun, sliceTwistPrun, sliceFlipPrun, sliceCornerPrun, sliceEdgePrun,
  };
}

let TABLES: Tables | null = null;
export function getTables(): Tables {
  if (!TABLES) TABLES = buildTables();
  return TABLES;
}

// ---------------------------------------------------------------- search
class SearchAbort extends Error {}

type SolverOpts = {
  phase1NodeLimit: number;
  phase2NodeLimit: number;
  phase1MaxDepth: number;
  phase2MaxDepth: number;
  phase1Solutions: number;
};

const DEFAULT_OPTS: SolverOpts = {
  phase1NodeLimit: 300_000,
  phase2NodeLimit: 800_000,
  phase1MaxDepth: 12,
  phase2MaxDepth: 18,
  phase1Solutions: 30,
};

class Solver {
  private T: Tables;
  private nodes = 0;
  private nodeLimit = 0;
  private aborted = false;
  private p1Sols: number[][] = [];
  private p1MaxSols = 1;
  private p2Sol: number[] | null = null;

  constructor(tables: Tables) { this.T = tables; }

  private h1(t: number, f: number, s: number): number {
    const T = this.T;
    const a = T.twistFlipPrun[t * 2048 + f];
    const b = T.sliceTwistPrun[s * 2187 + t];
    const c = T.sliceFlipPrun[s * 2048 + f];
    return Math.max(a, b, c);
  }

  private h2(cp: number, ep: number, sp: number): number {
    const T = this.T;
    const a = T.sliceCornerPrun[sp * 40320 + cp];
    const b = T.sliceEdgePrun[sp * 40320 + ep];
    return Math.max(a, b);
  }

  // Find up to maxSols phase-1 solutions of minimal depth (<= maxDepth).
  phase1(t: number, f: number, s: number, maxDepth: number, maxSols: number, nodeLimit: number): number[][] {
    this.p1Sols = [];
    this.p1MaxSols = maxSols;
    this.nodes = 0; this.nodeLimit = nodeLimit; this.aborted = false;
    const h0 = this.h1(t, f, s);
    for (let d = h0; d <= maxDepth && this.p1Sols.length < maxSols && !this.aborted; d++) {
      const path: number[] = [];
      this.dfs1(t, f, s, d, path, -1, -1);
    }
    return this.p1Sols;
  }

  private dfs1(t: number, f: number, s: number, maxDepth: number, path: number[], prevFace: number, prevAxis: number): boolean {
    if (this.aborted) return true;
    if (++this.nodes > this.nodeLimit) { this.aborted = true; return true; }
    const T = this.T;
    const h = this.h1(t, f, s);
    if (h === 0) {
      this.p1Sols.push([...path]);
      return this.p1Sols.length >= this.p1MaxSols;
    }
    if (path.length + h > maxDepth) return false;
    for (let m = 0; m < 18; m++) {
      const face = MOVE_FACE[m];
      const axis = MOVE_AXIS[m];
      if (face === prevFace) continue;
      if (axis === prevAxis && face < prevFace) continue;
      path.push(m);
      if (this.dfs1(T.twistMove[t * 18 + m], T.flipMove[f * 18 + m], T.sliceMove[s * 18 + m], maxDepth, path, face, axis)) return true;
      path.pop();
      if (this.aborted) return true;
    }
    return false;
  }

  // Minimal phase-2 solution (<= maxDepth) or null.
  phase2(cp: number, ep: number, sp: number, maxDepth: number, nodeLimit: number): number[] | null {
    this.p2Sol = null;
    this.nodes = 0; this.nodeLimit = nodeLimit; this.aborted = false;
    const h0 = this.h2(cp, ep, sp);
    for (let d = h0; d <= maxDepth && !this.p2Sol && !this.aborted; d++) {
      const path: number[] = [];
      this.dfs2(cp, ep, sp, d, path, -1, -1);
    }
    return this.p2Sol;
  }

  private dfs2(cp: number, ep: number, sp: number, maxDepth: number, path: number[], prevFace: number, prevAxis: number): boolean {
    if (this.aborted) return true;
    if (++this.nodes > this.nodeLimit) { this.aborted = true; return true; }
    const T = this.T;
    const h = this.h2(cp, ep, sp);
    if (h === 0) { this.p2Sol = [...path]; return true; }
    if (path.length + h > maxDepth) return false;
    for (let j = 0; j < 10; j++) {
      const m = P2_MOVES[j];
      const face = MOVE_FACE[m];
      const axis = MOVE_AXIS[m];
      if (face === prevFace) continue;
      if (axis === prevAxis && face < prevFace) continue;
      path.push(m);
      if (this.dfs2(T.cornerMove[cp * 10 + j], T.edgeMove[ep * 10 + j], T.slicePermMove[sp * 10 + j], maxDepth, path, face, axis)) return true;
      path.pop();
      if (this.aborted) return true;
    }
    return false;
  }

  solve(cube: Cube, opts: SolverOpts = DEFAULT_OPTS): number[] {
    const t = getTwist(cube), f = getFlip(cube), s = getSlice(cube);
    if (t === 0 && f === 0 && s === 0) return [];
    let best: number[] | null = null;
    const tryOpts = (o: SolverOpts): number[] | null => {
      const h1v = this.h1(t, f, s);
      let extraTried = false;
      for (let d1 = h1v; d1 <= o.phase1MaxDepth; d1++) {
        const sols = this.phase1(t, f, s, d1, o.phase1Solutions, o.phase1NodeLimit);
        if (sols.length === 0) continue;
        for (const p1 of sols) {
          if (best && p1.length >= best.length) continue;
          const c2 = applyMoves(cube, p1);
          const cp = getCornerPerm(c2), ep = getEdgePermUD(c2), sp = getSlicePerm(c2);
          const maxD2 = Math.min(o.phase2MaxDepth, 26 - p1.length);
          const p2 = this.phase2(cp, ep, sp, maxD2, o.phase2NodeLimit);
          if (p2) {
            const total = [...p1, ...p2];
            if (!best || total.length < best.length) best = total;
            if (best.length <= 20) return best;
          }
        }
        if (best) {
          // One deeper phase-1 depth sometimes shortens phase 2; try it once.
          if (!extraTried && d1 < o.phase1MaxDepth) { extraTried = true; continue; }
          return best;
        }
      }
      return best;
    };
    let result = tryOpts(opts);
    if (!result) {
      // Relaxed second pass with bigger budgets.
      result = tryOpts({
        phase1NodeLimit: 2_000_000,
        phase2NodeLimit: 5_000_000,
        phase1MaxDepth: 14,
        phase2MaxDepth: 20,
        phase1Solutions: 5,
      });
    }
    if (!result) throw new Error('no solution found within node budgets');
    return result;
  }
}

// Merge adjacent moves on the same face (U+U -> U2, U+U' -> cancel, ...).
// The two phases are searched independently, so the junction can hold
// such pairs. The resulting cube state is identical; deterministic.
export function simplifyMoves(moves: number[]): number[] {
  const out: number[] = [];
  for (const m of moves) {
    const face = MOVE_FACE[m];
    const power = (m % 3) + 1; // 1, 2 or 3 quarter turns
    const top = out[out.length - 1];
    if (top !== undefined && MOVE_FACE[top] === face) {
      const p2 = ((top % 3) + 1 + power) % 4;
      out.pop();
      if (p2 !== 0) out.push(face * 3 + (p2 - 1));
    } else {
      out.push(m);
    }
  }
  return out;
}

export function solveFacelets(facelets: string): { moves: number[]; text: string } {
  const cube = toCubie(facelets);
  const solver = new Solver(getTables());
  const raw = solver.solve(cube);
  const moves = simplifyMoves(raw);
  // Self-check: the solution must really solve the cube.
  if (!isSolved(applyMoves(cube, moves))) throw new Error('internal error: solution does not solve the cube');
  return { moves, text: moves.map((m) => MOVE_NAMES[m]).join(' ') };
}

// ---------------------------------------------------------------- CLI
type CaseInfo = { id: string; file: string };

function collectFromDir(dir: string, depth: number, out: CaseInfo[]): void {
  if (depth > 5) return;
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === 'output' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) collectFromDir(p, depth + 1, out);
    else if (e.isFile() && e.name === 'cube.txt') out.push({ id: path.basename(dir), file: p });
    else if (e.isFile() && e.name.endsWith('.txt')) {
      try {
        const s = fs.readFileSync(p, 'utf8').trim();
        if (/^[URFDLB]{54}$/.test(s)) out.push({ id: path.basename(e.name, '.txt'), file: p });
      } catch { /* ignore */ }
    }
  }
}

function dedupeIds(cases: CaseInfo[]): CaseInfo[] {
  const seen = new Map<string, number>();
  return cases.map((c) => {
    const n = (seen.get(c.id) ?? 0) + 1;
    seen.set(c.id, n);
    return n === 1 ? c : { id: `${c.id}-${n}`, file: c.file };
  });
}

function findCases(): CaseInfo[] {
  const args = process.argv.slice(2).filter((a) => !a.startsWith('-'));
  const out: CaseInfo[] = [];
  for (const a of args) {
    try {
      const st = fs.statSync(a);
      if (st.isDirectory()) collectFromDir(a, 0, out);
      else if (st.isFile()) {
        if (a.endsWith('cube.txt')) out.push({ id: path.basename(path.dirname(a)), file: a });
        else {
          const s = fs.readFileSync(a, 'utf8').trim();
          if (/^[URFDLB]{54}$/.test(s)) out.push({ id: path.basename(a, path.extname(a)), file: a });
        }
      }
    } catch { /* ignore bad args */ }
  }
  if (out.length > 0) return dedupeIds(out);
  const dirs: string[] = [];
  if (process.env.INPUT_DIR) dirs.push(process.env.INPUT_DIR);
  dirs.push('./input', './cases', './test_cases', '.');
  for (const d of dirs) collectFromDir(d, 0, out);
  return dedupeIds(out);
}

function resolveOutputRoot(): string {
  if (process.env.OUTPUT_DIR) return process.env.OUTPUT_DIR;
  try {
    if (fs.statSync('/output').isDirectory()) return '/output';
  } catch { /* fall through */ }
  return './output';
}

function writeSolution(outRoot: string, id: string, text: string): void {
  const content = text.length > 0 ? text + '\n' : '';
  const dir = path.join(outRoot, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'solution.txt'), content);
  // Best-effort mirror under ./output when it differs from the primary root.
  if (path.resolve(outRoot) !== path.resolve('./output')) {
    try {
      const dir2 = path.join('./output', id);
      fs.mkdirSync(dir2, { recursive: true });
      fs.writeFileSync(path.join(dir2, 'solution.txt'), content);
    } catch { /* ignore */ }
  }
}

function main(): void {
  const t0 = Date.now();
  const cases = findCases();
  if (cases.length === 0) {
    // Stdin fallback: one facelet string on stdin -> solution on stdout.
    if (!process.stdin.isTTY) {
      let data = '';
      try { data = fs.readFileSync(0, 'utf8').trim(); } catch { /* ignore */ }
      const m = data.match(/[URFDLB]{54}/);
      if (m) {
        const res = solveFacelets(m[0]);
        process.stdout.write(res.text + '\n');
        return;
      }
    }
    console.error('no cases found: pass a directory or cube.txt file, or put cases under ./input');
    process.exit(1);
  }
  const outRoot = resolveOutputRoot();
  console.error(`solving ${cases.length} case(s), output -> ${outRoot}`);
  for (const c of cases) {
    const facelets = fs.readFileSync(c.file, 'utf8').trim();
    if (!/^[URFDLB]{54}$/.test(facelets)) {
      console.error(`${c.id}: invalid facelet string in ${c.file}, skipping`);
      continue;
    }
    const t1 = Date.now();
    const res = solveFacelets(facelets);
    writeSolution(outRoot, c.id, res.text);
    console.error(`${c.id}: ${res.moves.length} moves in ${((Date.now() - t1) / 1000).toFixed(2)}s`);
  }
  console.error(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

const invokedAsMain = process.argv[1] != null &&
  (process.argv[1].endsWith('main.ts') || process.argv[1].endsWith('main.js'));
if (invokedAsMain) main();
