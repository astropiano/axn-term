import { useEffect, useRef, useState } from 'react';
import { THEME_EFFECT_ATTR, parseThemeEffect, type ThemeEffect as Effect } from '../themes';

interface Particle {
  x: number;
  y: number;
  r: number; // radius (snow) / length scale (rain)
  v: number; // fall speed, px/s
  phase: number; // sway phase (snow)
}

function spawn(effect: Effect, w: number, h: number, anywhere: boolean): Particle {
  const rain = effect.type === 'rain';
  return {
    x: Math.random() * (w + 80) - 40,
    y: anywhere ? Math.random() * h : -20 - Math.random() * 40,
    r: rain ? 0.6 + Math.random() * 0.6 : 0.8 + Math.random() * 2.2,
    v: rain ? 700 + Math.random() * 500 : 25 + Math.random() * 55,
    phase: Math.random() * Math.PI * 2,
  };
}

const STEP = 4; // px per drift column

/** Height of the drift at x, linearly interpolated between columns. */
function heightAt(pile: Float32Array, x: number): number {
  const f = Math.max(0, Math.min(pile.length - 1, x / STEP));
  const i = Math.floor(f);
  const j = Math.min(pile.length - 1, i + 1);
  return pile[i] + (pile[j] - pile[i]) * (f - i);
}

/** A flake lands: raise the columns around x, capped at `max`. */
function land(pile: Float32Array, x: number, amount: number, max: number) {
  const c = Math.round(x / STEP);
  for (let d = -2; d <= 2; d++) {
    const i = c + d;
    if (i >= 0 && i < pile.length) pile[i] = Math.min(max, pile[i] + amount / (1 + Math.abs(d)));
  }
}

/** Let steep spots slump into their neighbours so the drift stays soft. */
function settle(pile: Float32Array) {
  for (let i = 1; i < pile.length - 1; i++) {
    const avg = (pile[i - 1] + pile[i + 1]) / 2;
    if (pile[i] > avg + 1.5) pile[i] = avg + 1.5 + (pile[i] - avg - 1.5) * 0.5;
  }
}

/**
 * "Full enough": the drift averages ≥ 95% of `max`. `settle` keeps the
 * surface soft and roughly level, so this fires just before the drift
 * visually tops out — a couple of lagging columns don't hold it back.
 */
export function pileFull(pile: ArrayLike<number>, max: number): boolean {
  if (pile.length === 0) return false;
  let sum = 0;
  for (let i = 0; i < pile.length; i++) sum += pile[i];
  return sum / pile.length >= max * 0.95;
}

// ---------------------------------------------------------------------------
// The plow — a flat little municipal truck that sweeps the drift away
// ---------------------------------------------------------------------------

const PLOW_SPEED = 150; // px/s
const BEACON_PERIOD = 0.26; // s per beacon strobe

// The truck is a 1:1 port of ~/Pictures/truck.svg (mm space, facing left).
// plow.x tracks the moldboard's ground contact — mid-blade, where the
// cutting edge actually bites — so the sweep clears under the shovel.
const PLOW_SCALE = 0.75; // svg mm -> px — beefy enough to bite the drift
// Page-space anchors: layer transform translate(11.77481,-101.26094) baked in.
const BLADE_X = 32; // ~mid-shovel, page x — snow clears under the moldboard face
const TRUCK_FLOOR = 85.1; // wheel bottoms, page y
const TRUCK_PX = 225 * PLOW_SCALE; // total length, for spawn/exit margins
const BEACON = { x: 78.2, y: 104.4 }; // Blinklicht dome center, local space

interface Plow {
  /** Blade ground-contact x — the column the cutting edge is at. */
  x: number;
  dir: 1 | -1;
  /** Snow collected on the blade so far (column-px). */
  carried: number;
  /** Beacon clock. */
  t: number;
}

interface Spray {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  life: number;
}

/** Residual layer the plow leaves behind — the drift regrows from it. */
function plowBase(max: number): number {
  return Math.min(6, Math.max(2, max * 0.12));
}

/** One flattened Inkscape shape: fill, optional gradient/stroke/opacity,
 * ancestor transform, geometry as SVG `d` or primitive, `b` = Blinklicht. */
interface TruckShape {
  f: string;
  g?: [[number, string][], number[]];
  bb?: number[]; // shape bbox — resolves objectBoundingBox gradients
  o?: number;
  s?: string;
  sw?: number;
  m?: number[];
  d?: string;
  t?: 'r' | 'e' | 'c';
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  cx?: number;
  cy?: number;
  rx?: number;
  ry?: number;
  r?: number;
  b?: 1;
  warn?: 1; // rear warning plate — drawn as bold stripes
}

// Every visible layer of ~/Pictures/truck.svg, in paint order.
const TRUCK: TruckShape[] = [
  {f:'#000000', m:[1,0,0,1,11.77481,-101.26094], d:'m 56.093076,114.93878 -0.130733,0.93042 -4.252262,22.67732 -0.06417,0.43364 -1.729394,14.16302 0.603258,11.35864 2.148046,9.69502 1.965217,0.41079 0.393044,1.3911 7.074781,2.44298 11.287892,0.87347 1.718934,-0.42818 29.682861,-0.97018 h 0.61796 0.61797 l -0.16208,-1.39032 88.88453,1.07599 V 154.85912 H 111.6506 l -10.50232,-3.38019 -1.848118,-36.15999 -0.410434,-6.05287 z'},
  {f:'#000000', m:[1,0,0,1,11.77481,-101.26094], d:'m 54.829558,175.30318 -6.02616,4.01197 v -18.89763 h 8.58094 z'},
  {f:'#1b1b1b', m:[1,0,0,1,11.77481,-101.26094], t:'c', cx:90.26, cy:172.31, r:14.0},
  {f:'#afafaf', s:'#dfdfdf', sw:0.3, m:[1,0,0,1,11.77481,-101.26094], t:'e', cx:89.98, cy:172.61, rx:7.63, ry:7.9},
  {f:'#c1c1c1', m:[1,0,0,1,11.77481,-101.26094], t:'e', cx:89.98, cy:172.61, rx:5.27, ry:5.31},
  {f:'#bababa', s:'#b0b0b0', sw:0.91358, m:[1,0,0,1,11.77481,-101.26094], t:'c', cx:89.98, cy:172.61, r:1.54},
  {f:'#1b1b1b', m:[1,0,0,1,102.26236,-101.26094], t:'c', cx:90.26, cy:172.31, r:14.0},
  {f:'#afafaf', s:'#dfdfdf', sw:0.3, m:[1,0,0,1,102.26236,-101.26094], t:'e', cx:89.98, cy:172.61, rx:7.63, ry:7.9},
  {f:'#c1c1c1', m:[1,0,0,1,102.26236,-101.26094], t:'e', cx:89.98, cy:172.61, rx:5.27, ry:5.31},
  {f:'#bababa', s:'#b0b0b0', sw:0.91358, m:[1,0,0,1,102.26236,-101.26094], t:'c', cx:89.98, cy:172.61, r:1.54},
  {f:'#bababa', s:'#b0b0b0', sw:0.592, m:[1,0,0,1,11.77481,-101.26094], t:'r', x:133.64, y:159.6, w:30.36, h:2.77},
  {f:'#bababa', s:'#b0b0b0', sw:0.592, m:[1,0,0,1,11.77481,-101.26094], t:'r', x:133.64, y:169.54, w:30.36, h:2.77},
  {f:'#bababa', s:'#b0b0b0', sw:0.592, m:[1,0,0,1,11.77481,-101.26094], t:'e', cx:126.24, cy:162.39, rx:3.22, ry:3.1},
  {f:'#bababa', s:'#b0b0b0', sw:0.592, m:[1,0,0,1,11.77481,-101.26094], t:'e', cx:126.24, cy:172.61, rx:3.22, ry:3.1},
  {f:'#bababa', s:'#b0b0b0', sw:0.592, m:[1,0,0,1,11.77481,-101.26094], t:'r', x:114.21, y:159.3, w:5.51, h:15.31},
  {f:'#bababa', s:'#b0b0b0', sw:0.514983, m:[0.99963,-0.02702,0.02702,0.99963,11.77481,-101.26094], t:'r', x:98.21, y:117.0, w:1.64, h:38.84},
  {f:'#1f1c22', s:'#c6c6c6', sw:0.592, m:[1,0,0,1,11.77481,-101.26094], t:'e', cx:102.03, cy:111.51, rx:0.95, ry:2.76},
  {f:'#2e3b41', m:[1,0,0,1,11.77481,-101.26094], d:'m 104.79055,177.91682 h 1.23593 l -0.32416,-13.36398 c 0,0 0.65734,-3.4389 -2.6089,-6.79819 -3.266243,-3.3593 -9.521651,-4.38281 -12.832039,-4.37806 -6.310546,-0.01 -12.86895,4.22483 -14.723023,9.12896 -1.854073,4.90412 -2.149607,16.80963 -2.149607,16.80963 1.221846,-0.25396 -3.343646,0.32581 1.718934,-0.42818 0,0 -0.929412,-10.00842 3.305405,-15.26911 4.234816,-5.26068 8.252295,-6.72737 11.848293,-6.41941 6.081829,0.52083 7.843063,1.80473 11.134907,5.41831 3.29184,3.61357 3.35262,8.615 3.35262,8.615 z'},
  {f:'#2e3b41', m:[1,0,0,1,11.77481,-101.26094], d:'m 64.015155,166.12854 9.655935,-0.29934 c 0,0 0.687229,-3.45121 1.758768,-5.04676 1.071538,-1.59556 4.380245,-4.71988 4.380245,-4.71988 l -16.423874,1.04453'},
  {f:'#2e3b41', m:[1,0,0,1,11.77481,-101.26094], d:'m 55.57634,156.06256 5.817041,0.44733 0.471652,3.06574 0.235826,18.86608 c 0,0 -6.760345,-1.89883 -7.074781,-2.44298 -0.314434,-0.54415 -0.393044,-1.3911 -0.393044,-1.3911 l -1.965217,-0.41079 v -9.644 l 1.25774,-4.42695 z'},
  {f:'#d4d49b', m:[1,0,0,1,11.77481,-101.26094], d:'m 55.969383,174.60763 3.773215,0.296 c 0,0 0.471655,-1.1614 -0.943303,-1.7287 -1.414957,-0.5673 -2.98713,-0.5673 -2.98713,-0.5673 z'},
  {f:'#d4d49b', m:[1,0,0,1,11.77481,-101.26094], d:'m 54.14029,165.59937 h 5.030954 c 0,0 0.26003,1.41704 -0.826963,3.98065 -1.086995,2.56361 -2.002949,1.96927 -2.002949,1.96927 l -1.886607,-0.94165 z'},
  {f:'#f07701', m:[1,0,0,1,11.77481,-101.26094], d:'m 61.157556,154.85911 28.186276,-2.75131 -0.594627,-36.2386 c -6.547765,0.40537 -19.480495,0.0141 -21.460171,1.72939 -1.729391,1.49357 -4.808618,12.62344 -5.188175,15.35172 -0.379557,2.72827 -1.100521,6.42289 -1.021911,10.11749 0.07861,3.69461 0.07861,11.79131 0.07861,11.79131 z'},
  {f:'#1f1c22', m:[1,0,0,1,11.77481,-101.26094], d:'m 64.773555,136.52589 c 0,0 4.175925,-0.51541 5.349341,-0.61144 1.47527,-0.12074 10.954776,-1.25778 12.078544,-1.41499 1.123764,-0.15722 2.087512,-0.94331 2.509639,-2.12244 0.422126,-1.17913 1.286822,-12.26295 0.972386,-12.57739 -0.314434,-0.31443 -0.864696,-0.78608 -2.672694,-0.9433 -1.808001,-0.15722 -11.005216,0.39304 -11.005216,0.39304 0,0 -3.301567,0.0786 -4.009044,0.70748 -0.707477,0.62887 -2.171564,5.5388 -2.515479,8.48974 -0.200002,1.71611 -0.707477,8.0793 -0.707477,8.0793 z'},
  {f:'#f07701', m:[1,0,0,1,11.77481,-101.26094], d:'m 89.278372,115.8692 0.594627,36.2386 11.275281,-0.62887 -1.830908,-35.82327 z'},
  {f:'#f07701', s:'#fda443', sw:0.192, m:[0.99982,-0.01913,0.01913,0.99982,11.77481,-101.26094], t:'r', x:87.54, y:138.41, w:8.94, h:9.59},
  {f:'#e56c09', m:[1,0,0,1,11.77481,-101.26094], d:'m 55.439642,155.50643 5.162067,-0.64732 0.10925,-15.94129 c 0,0 -1.887317,-0.52724 -2.744535,0.41607 -0.857216,0.9433 -2.121704,0.75603 -3.151243,0.64475 -1.02954,-0.11128 -3.169275,-0.99848 -3.169275,-0.99848 0,0 -1.965218,10.56224 -1.729393,14.16302 0.235826,3.60078 0.603259,11.35864 0.603259,11.35864 l 1.988239,-0.005 1.179862,-4.70465 z'},
  {f:'#1f1c22', m:[1,0,0,1,11.77481,-101.26094], d:'m 51.710083,138.54652 c 0,0 3.330178,1.14683 4.777903,1.00296 1.447724,-0.14386 1.460635,-0.7163 1.93157,-0.94895 0.470934,-0.23264 2.362802,0.0139 2.362802,0.0139 0,0 0.930593,-7.53172 1.458649,-9.75512 0.528056,-2.22339 4.160872,-11.78949 4.160872,-11.78949 0,0 -1.889981,-1.35699 -4.817914,-1.75088 -2.80281,-0.37706 -5.621622,0.55026 -5.621622,0.55026 0,0 -2.119811,8.9876 -2.508902,10.87748 -0.389094,1.88988 -1.743358,11.79984 -1.743358,11.79984 z'},
  {f:'#f07701', m:[1,0,0,1,11.77481,-101.26094], d:'m 99.30016,115.31894 -0.410436,-6.05287 c 0,0 -0.07861,-0.0489 -0.471652,-0.81054 -0.393044,-0.76163 -3.685299,-1.07607 -3.685299,-1.07607 l -30.273653,2.23555 c 0,0 -3.487613,0.3281 -4.893389,0.904 -1.405776,0.57591 -1.823533,1.23769 -2.299304,2.02642 -0.475771,0.78873 -1.173349,2.39335 -1.173349,2.39335 0,0 4.236335,-0.20032 6.000062,0.14471 1.763726,0.34504 4.308739,1.45716 4.308739,1.45716 0,0 3.111151,-0.31339 8.414773,-0.67146 5.303622,-0.35807 24.483508,-0.55025 24.483508,-0.55025 z'},
  {f:'#2e3b41', m:[0.99951,-0.03129,0.03129,0.99951,11.77481,-101.26094], t:'r', x:58.72, y:170.81, w:9.22, h:1.57},
  {f:'#2e3b41', m:[0.99951,-0.03129,0.03129,0.99951,11.77481,-101.26094], t:'r', x:58.58, y:175.03, w:9.22, h:1.57},
  {f:'#c14b07', m:[1.01578,0.0,0.0,0.99998,10.54945,-101.25786], t:'r', x:112.23, y:116.54, w:87.89, h:31.0},
  {f:'#1871d3', m:[1.01578,0.0,0.0,0.99998,10.54945,-101.25786], t:'r', x:112.23, y:110.84, w:87.89, h:5.71},
  {f:'#1871d3', s:'#1d6cbf', sw:0.99519, m:[1.01578,0.0,0.0,0.99998,10.54945,-101.25786], t:'r', x:121.72, y:117.59, w:22.55, h:27.75},
  {f:'#1871d3', s:'#1d6cbf', sw:0.99519, m:[1.01578,0.0,0.0,0.99998,10.54945,-101.25786], t:'r', x:144.86, y:117.59, w:22.55, h:27.75},
  {f:'#1871d3', s:'#1d6cbf', sw:0.99519, m:[1.01578,0.0,0.0,0.99998,10.54945,-101.25786], t:'r', x:168.39, y:117.59, w:22.55, h:27.75},
  {f:'#535152', m:[1.01578,0.0,0.0,0.99998,10.54945,-101.25786], d:'m 195.22347,153.71234 2.92758,9.80423 8.15932,-0.11117 -1.64163,-11.29713 -4.50491,-5.7133 z'},
  {f:'#17203b', m:[1.01578,0.0,0.0,0.99998,10.54945,-101.25786], t:'r', x:196.4, y:163.42, w:12.1, h:2.27},
  {f:'#000000', m:[1,0,0,1,11.77481,-101.26094], t:'r', x:197.47, y:154.86, w:2.69, h:5.87},
  {f:'#f68d0c', m:[1,0,0,1,11.77481,-101.26094], t:'r', x:112.73, y:146.39, w:89.37, h:8.46},
  {f:'grad', g:[[[0.0,'#ffffff'],[0.10656103,'#ffffff'],[0.10656103,'#ff0000'],[0.22896178,'#ff0000'],[0.22896178,'#ffffff'],[0.34332854,'#ffffff'],[0.34332854,'#ff0000'],[0.46525663,'#ff0000'],[0.46525663,'#ffffff'],[0.59734553,'#ffffff'],[0.59734553,'#ff3f3f'],[0.72022289,'#ff1f1f'],[0.72022289,'#ffffff'],[0.86483735,'#ffffff'],[0.86483735,'#ff0000'],[1.0,'#ff0000']],[0.0,0.0,1.0,0.0]], bb:[115.12,147.61,5.95,6.17], warn:1, m:[1,0,0,1,11.77481,-101.26094], t:'r', x:115.12, y:147.61, w:5.95, h:6.17},
  {f:'grad', g:[[[0.0,'#ffffff'],[0.10656103,'#ffffff'],[0.10656103,'#ff0000'],[0.22896178,'#ff0000'],[0.22896178,'#ffffff'],[0.34332854,'#ffffff'],[0.34332854,'#ff0000'],[0.46525663,'#ff0000'],[0.46525663,'#ffffff'],[0.59734553,'#ffffff'],[0.59734553,'#ff3f3f'],[0.72022289,'#ff1f1f'],[0.72022289,'#ffffff'],[0.86483735,'#ffffff'],[0.86483735,'#ff0000'],[1.0,'#ff0000']],[0.0,0.0,1.0,0.0]], bb:[194.11,147.54,5.95,6.17], warn:1, m:[1,0,0,1,11.77481,-101.26094], t:'r', x:194.11, y:147.54, w:5.95, h:6.17},
  {f:'#ff0000', m:[1,0,0,1,11.77481,-101.26094], d:'m 202.0972,154.85911 -1.3686,1.58393 v 2.27926 l 1.36859,2.01086 z'},
  {f:'#777370', m:[1,0,0,1,11.77481,-101.26094], t:'r', x:-1.41, y:141.5, w:1.41, h:45.8},
  {f:'#fffcfd', m:[1,0,0,1,11.77481,-101.26094], t:'r', x:-1.41, y:142.54, w:10.51, h:7.2},
  {f:'#d9621b', m:[1,0,0,1,11.77481,-101.26094], t:'r', x:-1.41, y:144.54, w:10.51, h:3.29},
  {f:'#777370', m:[1,0,0,1,45.79355,-94.25656], t:'r', x:-1.41, y:141.5, w:1.41, h:38.8},
  {f:'#fffcfd', m:[1,0,0,1,45.79355,-94.25656], t:'r', x:-1.41, y:142.54, w:10.51, h:7.2},
  {f:'#d9621b', m:[1,0,0,1,45.79355,-94.25656], t:'r', x:-1.41, y:144.54, w:10.51, h:3.29},
  {f:'#76655b', m:[1,0,0,1,11.77481,-101.26094], d:'m 40.354519,169.86634 -3.439308,-3.27195 -0.132014,-2.48741 -9.899028,-0.0507 -0.393044,-2.96077 13.863394,-0.67803 z'},
  {f:'#bc3f17', m:[1,0,0,1,11.77481,-101.26094], t:'r', x:40.35, y:160.42, w:8.45, h:18.9},
  {f:'grad', g:[[[0.0,'#bc3f17'],[1.0,'#ab1c03']],[-40.68,-179.32,-32.23,-179.32]], m:[-1.0,0.0,-0.0,-1.0,11.77481,-101.26094], t:'r', x:-40.35, y:-179.32, w:9.79, h:6.71},
  {f:'grad', g:[[[0.0,'#f68d0c'],[0.517452,'#f38307'],[0.66540641,'#9f5800']],[7.315,183.31,14.412,154.72]], s:'#e47d27', sw:0.592, m:[1,0,0,1,12.33066,-100.64951], d:'m -10.227591,178.94197 39.687499,9.87936 c 0,0 2.501312,-3.46114 4.557948,-8.77033 2.056636,-5.3092 1.778713,-9.98349 0.416887,-13.4103 -1.361826,-3.4268 -5.975359,-6.87919 -5.975359,-6.87919 l -40.688025,-9.09892 c 0,0 6.8369217,2.51015 8.1709554,7.98869 1.3340337,5.47853 0.3057162,8.11823 -0.7781861,11.63396 -1.0839023,3.51572 -5.3917193,8.65673 -5.3917193,8.65673 z'},
  {f:'#f6be19', s:'#ffee97', sw:0.092, m:[1,0,0,1,11.77481,-101.26094], d:'m 75.22851,107.37946 c 0,0 0.255479,-4.32348 0.294783,-4.67722 0.0393,-0.35374 1.741125,-1.3953 2.684428,-1.3953 0.943306,0 2.22127,0.44479 2.287571,0.8647 0.05896,0.37339 0.705336,4.81873 0.705336,4.81873', b:1},];

// Lazy — Path2D doesn't exist outside the browser (e.g. the unit tests).
let truckPaths: (Path2D | null)[] | null = null;
function getTruckPaths() {
  truckPaths ??= TRUCK.map((sh) => (sh.d ? new Path2D(sh.d) : null));
  return truckPaths;
}

/**
 * The truck in strict side view, drawn from the truck.svg shape table. In
 * svg space it faces left with the cutting edge's ground contact at
 * (BLADE_X, TRUCK_FLOOR); the transform anchors that point at
 * (`plow.x`, `groundY`) and mirrors the truck for right-going passes.
 * Exported for the storybook showcase.
 */
export function drawPlow(
  ctx: CanvasRenderingContext2D,
  plow: { x: number; dir: 1 | -1; t: number },
  groundY: number,
  heapH: number,
  snow: string,
) {
  const { dir, t } = plow;
  const lit = Math.floor(t / BEACON_PERIOD) % 2 === 0;

  ctx.save();
  ctx.translate(plow.x + dir * BLADE_X * PLOW_SCALE, groundY - TRUCK_FLOOR * PLOW_SCALE);
  ctx.scale(-dir * PLOW_SCALE, PLOW_SCALE);

  for (let i = 0; i < TRUCK.length; i++) {
    const sh = TRUCK[i];
    const p = getTruckPaths()[i];
    ctx.save();
    if (sh.m) ctx.transform(sh.m[0], sh.m[1], sh.m[2], sh.m[3], sh.m[4], sh.m[5]);
    if (sh.b) {
      // The single Blinklicht dome: strobing amber, with a glow while lit.
      if (lit) {
        // Wide halo + hot core — a real rotator throws light across the cab.
        const g = ctx.createRadialGradient(BEACON.x, BEACON.y, 0, BEACON.x, BEACON.y, 16);
        g.addColorStop(0, 'rgba(255,190,40,0.75)');
        g.addColorStop(0.45, 'rgba(255,170,20,0.28)');
        g.addColorStop(1, 'rgba(255,170,20,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(BEACON.x, BEACON.y, 16, 0, Math.PI * 2);
        ctx.fill();
        const core = ctx.createRadialGradient(BEACON.x, BEACON.y, 0, BEACON.x, BEACON.y, 5.5);
        core.addColorStop(0, 'rgba(255,240,170,0.95)');
        core.addColorStop(1, 'rgba(255,210,60,0)');
        ctx.fillStyle = core;
        ctx.beginPath();
        ctx.arc(BEACON.x, BEACON.y, 5.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = lit ? '#ffef9e' : '#8a6d22';
      ctx.globalAlpha = lit ? 1 : 0.75;
      if (p) ctx.fill(p);
      ctx.restore();
      continue;
    }
    ctx.globalAlpha = sh.o ?? 1;
    if (sh.warn) {
      // Red/white warning plate: white base + two fat diagonal stripes —
      // the svg's 16-stop gradient blurs to mud at this size.
      ctx.fillStyle = '#fffcfd';
      ctx.fillRect(sh.x!, sh.y!, sh.w!, sh.h!);
      ctx.fillStyle = '#c9261c';
      ctx.save();
      ctx.beginPath();
      ctx.rect(sh.x!, sh.y!, sh.w!, sh.h!);
      ctx.clip();
      ctx.translate(sh.x! + sh.w! * 0.3, sh.y! + sh.h! * 0.5);
      ctx.rotate(Math.PI / 4.6);
      ctx.fillRect(-1.1, -6, 2.4, 12);
      ctx.fillRect(2.3, -6, 2.4, 12);
      ctx.restore();
      ctx.restore();
      continue;
    }
    if (sh.f === 'grad' && sh.g) {
      const [stops, v] = sh.g;
      // objectBoundingBox vectors map onto the shape's own bbox.
      const [x1, y1, x2, y2] = sh.bb
        ? [sh.bb[0] + v[0] * sh.bb[2], sh.bb[1] + v[1] * sh.bb[3], sh.bb[0] + v[2] * sh.bb[2], sh.bb[1] + v[3] * sh.bb[3]]
        : v;
      const lg = ctx.createLinearGradient(x1, y1, x2, y2);
      for (const [o, c] of stops) lg.addColorStop(o, c);
      ctx.fillStyle = lg;
    } else {
      ctx.fillStyle = sh.f;
    }
    if (p) {
      ctx.fill(p);
      if (sh.s) {
        ctx.strokeStyle = sh.s;
        ctx.lineWidth = sh.sw ?? 0.5;
        ctx.stroke(p);
      }
    } else if (sh.t === 'r') {
      ctx.fillRect(sh.x!, sh.y!, sh.w!, sh.h!);
      if (sh.s) {
        ctx.strokeStyle = sh.s;
        ctx.lineWidth = sh.sw ?? 0.5;
        ctx.strokeRect(sh.x!, sh.y!, sh.w!, sh.h!);
      }
    } else if (sh.t === 'e' || sh.t === 'c') {
      ctx.beginPath();
      ctx.ellipse(sh.cx!, sh.cy!, sh.rx ?? sh.r!, sh.ry ?? sh.r!, 0, 0, Math.PI * 2);
      ctx.fill();
      if (sh.s) {
        ctx.strokeStyle = sh.s;
        ctx.lineWidth = sh.sw ?? 0.5;
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // Headlight: a warm pool of light thrown ahead of the cab (page space).
  const head = ctx.createRadialGradient(58, 68, 0, 58, 68, 13);
  head.addColorStop(0, 'rgba(255,240,190,0.5)');
  head.addColorStop(0.5, 'rgba(255,225,140,0.16)');
  head.addColorStop(1, 'rgba(255,225,140,0)');
  ctx.fillStyle = head;
  ctx.beginPath();
  ctx.arc(58, 68, 13, 0, Math.PI * 2);
  ctx.fill();

  // Rear: the red smear of the tail lamp at the end of the orange rail
  // (the lamp itself is the svg's red wedge shape).
  const tail = ctx.createRadialGradient(213, 56, 0, 213, 56, 10);
  tail.addColorStop(0, 'rgba(255,70,45,0.7)');
  tail.addColorStop(0.4, 'rgba(255,55,35,0.28)');
  tail.addColorStop(1, 'rgba(255,55,35,0)');
  ctx.fillStyle = tail;
  ctx.beginPath();
  ctx.arc(213, 56, 10, 0, Math.PI * 2);
  ctx.fill();

  // The windrow: snow the blade has collected, banked up the moldboard's
  // face and curling over its lip — page space, so it hugs the board.
  if (heapH > 0.5) {
    const hp = (heapH / PLOW_SCALE) * (1 + 0.05 * Math.sin(plow.t * 7));
    const wp = Math.min(34, hp * 1.8);
    const gy = TRUCK_FLOOR;
    const bx = 22; // where the heap meets the board's face — mid-moldboard
    ctx.save();
    ctx.fillStyle = snow;
    ctx.beginPath();
    ctx.moveTo(bx - wp * 2.1, gy);
    ctx.quadraticCurveTo(bx - wp * 1.1, gy - hp * 0.85, bx - wp * 0.45, gy - hp);
    ctx.quadraticCurveTo(bx - wp * 0.12, gy - hp * 1.02, bx - 1, gy - hp * 0.72);
    ctx.quadraticCurveTo(bx + 2, gy - hp * 0.32, bx, gy);
    ctx.closePath();
    ctx.fill();
    // The roll-over: a shaded ridge where the snow curls onto the board.
    ctx.strokeStyle = 'rgba(30,50,80,0.25)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(bx - wp * 0.55, gy - hp * 0.97);
    ctx.quadraticCurveTo(bx - wp * 0.2, gy - hp * 0.9, bx - 2, gy - hp * 0.68);
    ctx.stroke();
    // Churn: clumps riding up the heap and into the roll.
    ctx.fillStyle = snow;
    for (let c = 0; c < 3; c++) {
      const ph = (plow.t * 1.4 + c / 3) % 1;
      ctx.globalAlpha = 0.55 * Math.sin(Math.PI * ph);
      ctx.beginPath();
      ctx.arc(bx - wp * (1.6 - ph * 1.2), gy - hp * (0.12 + ph * 0.8) - Math.sin(ph * Math.PI) * 1.5, 1.1 + ph * 0.8, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // Flurry inside the moldboard's scoop — flakes tumbling in the curve.
  ctx.save();
  ctx.fillStyle = snow;
  for (let f = 0; f < 5; f++) {
    const a = plow.t * 4.2 + (f * Math.PI * 2) / 5;
    const wob = 1 + 0.25 * Math.sin(plow.t * 3 + f * 2.1);
    ctx.globalAlpha = 0.65 + 0.3 * Math.sin(a * 2);
    ctx.beginPath();
    ctx.arc(16 + Math.cos(a) * 9 * wob, 66 + Math.sin(a) * 7 * wob, 0.7 + (f % 3) * 0.3, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  ctx.restore();
}

/**
 * Falling snow or rain painted over the window. Purely decorative: ignores
 * the pointer, stops under `prefers-reduced-motion`, and idles while the
 * window is hidden. With `effect.ground` the snow piles up along the bottom
 * edge — and once the drift is completely full, a little snowplow sweeps it
 * down to a thin layer that starts collecting again.
 *
 * `pileSeed` (0–1, stories only) pre-fills the drift — 1 starts it full so
 * the plow arrives right away.
 */
export function ThemeEffectCanvas({
  effect,
  pileSeed = 0.3,
}: {
  effect: Effect;
  pileSeed?: number;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext('2d');
    if (!effect || !el || !ctx) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let w = 0;
    let h = 0;
    let parts: Particle[] = [];
    const max = effect.ground;
    const base = plowBase(max);
    let pile = new Float32Array(0);
    let plow: Plow | null = null;
    let plowDir: 1 | -1 = 1;
    let spray: Spray[] = [];
    let fullCheckAt = 0;
    const resize = () => {
      w = window.innerWidth;
      h = window.innerHeight;
      el.width = w * dpr;
      el.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (max > 0) {
        // Start with an uneven base so the ground shows at once; the noise
        // fades out as the seed nears 1 so a seeded full drift really is full.
        pile = Float32Array.from({ length: Math.ceil(w / STEP) + 1 }, (_, i) =>
          Math.min(
            max,
            max *
              (pileSeed +
                (1 - pileSeed) * (0.1 * Math.sin(i / 9) + 0.05 * Math.sin(i / 3.1))),
          ),
        );
      }
      const count = Math.min(600, Math.round(((w * h) / 10000) * effect.density));
      while (parts.length < count) parts.push(spawn(effect, w, h, true));
      parts.length = Math.min(parts.length, count);
      plow = null;
      spray = [];
    };
    resize();
    window.addEventListener('resize', resize);

    const rain = effect.type === 'rain';
    const wind = rain ? 120 : 0; // rain slants; snow sways instead
    let last = performance.now();
    let raf = 0;
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min((now - last) / 1000, 0.05);
      last = now;
      ctx.clearRect(0, 0, w, h);
      ctx.globalAlpha = effect.opacity;
      ctx.fillStyle = effect.color;
      ctx.strokeStyle = effect.color;
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        p.y += p.v * dt;
        if (rain) {
          p.x += wind * dt;
          ctx.lineWidth = p.r;
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(p.x - (wind / p.v) * 14, p.y - 14);
          ctx.stroke();
        } else {
          p.phase += dt * 0.8;
          p.x += Math.sin(p.phase) * 14 * dt;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
          ctx.fill();
        }
        if (!rain && max > 0 && p.y > h - heightAt(pile, p.x)) {
          land(pile, p.x, p.r * 2, max);
          parts[i] = spawn(effect, w, h, false);
        } else if (p.y > h + 20 || p.x > w + 60) parts[i] = spawn(effect, w, h, false);
      }
      if (max > 0) {
        settle(pile);
        ctx.globalAlpha = Math.min(1, effect.opacity + 0.15);
        ctx.beginPath();
        ctx.moveTo(0, h);
        for (let i = 0; i < pile.length; i++) ctx.lineTo(i * STEP, h - pile[i]);
        ctx.lineTo(w, h);
        ctx.closePath();
        ctx.fill();

        // Full drift → the plow sweeps it down to the thin residual layer,
        // coming in from a random side each time.
        if (!plow && now - fullCheckAt > 300) {
          fullCheckAt = now;
          if (pileFull(pile, max)) {
            plowDir = Math.random() < 0.5 ? 1 : -1;
            plow = { x: plowDir === 1 ? -TRUCK_PX : w + TRUCK_PX, dir: plowDir, carried: 0, t: 0 };
          }
        }
        if (plow) {
          plow.t += dt;
          const tip = plow.x;
          plow.x += plow.dir * PLOW_SPEED * dt;
          // Everything the blade tip just crossed falls to the thin layer;
          // the removed snow rides ahead of the blade as a windrow.
          const from = Math.max(0, Math.min(plow.dir === 1 ? tip : plow.x, w));
          const to = Math.max(0, Math.min(plow.dir === 1 ? plow.x : tip, w));
          for (let cx = Math.floor(from / STEP); cx <= Math.ceil(to / STEP); cx++) {
            if (cx >= pile.length) break;
            if (pile[cx] > base) {
              plow.carried += pile[cx] - base;
              pile[cx] = base;
            }
          }
          // A puff of kicked-up snow off the blade.
          if (to - from > 0.01 && Math.random() < 0.85) {
            spray.push({
              x: tip,
              y: h - base - 2,
              vx: plow.dir * (50 + Math.random() * 90),
              vy: -(45 + Math.random() * 60),
              r: 0.8 + Math.random() * 1.6,
              life: 0.45,
            });
          }
          // The roostertail jetting off the moldboard's top lip.
          if (to - from > 0.01 && Math.random() < 0.5) {
            spray.push({
              x: plow.x + plow.dir * 13.5,
              y: h - base - 26,
              vx: plow.dir * (80 + Math.random() * 120),
              vy: -(80 + Math.random() * 110),
              r: 0.7 + Math.random() * 1.4,
              life: 0.55,
            });
          }
          const heapH = Math.min(max * 0.85, plow.carried / 14);
          drawPlow(ctx, plow, h - base, heapH, effect.color);
          if (plow.dir === 1 ? plow.x - TRUCK_PX > w : plow.x + TRUCK_PX < 0) plow = null;
        }
        ctx.globalAlpha = effect.opacity;
        ctx.fillStyle = effect.color;
        for (let i = spray.length - 1; i >= 0; i--) {
          const s = spray[i];
          s.life -= dt;
          s.vy += 260 * dt;
          s.x += s.vx * dt;
          s.y += s.vy * dt;
          if (s.life <= 0 || s.y > h) {
            spray.splice(i, 1);
            continue;
          }
          ctx.globalAlpha = effect.opacity * Math.min(1, s.life * 3);
          ctx.beginPath();
          ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    };
    const start = () => {
      last = performance.now();
      raf = requestAnimationFrame(frame);
    };
    const onVisibility = () => {
      cancelAnimationFrame(raf);
      if (!document.hidden) start();
    };
    document.addEventListener('visibilitychange', onVisibility);
    if (!document.hidden) start();

    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('resize', resize);
      ctx.clearRect(0, 0, w, h);
    };
  }, [effect, pileSeed]);

  if (!effect) return null;
  return (
    <canvas
      ref={canvas}
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-[5] h-full w-full"
    />
  );
}

/** The app's effect layer — driven by the active theme's resolved `ui.effect`. */
export function ThemeEffect() {
  const [effect, setEffect] = useState<Effect | undefined>(() =>
    parseThemeEffect(document.documentElement.getAttribute(THEME_EFFECT_ATTR)),
  );

  useEffect(() => {
    const root = document.documentElement;
    const read = () => setEffect(parseThemeEffect(root.getAttribute(THEME_EFFECT_ATTR)));
    const mo = new MutationObserver(read);
    mo.observe(root, { attributes: true, attributeFilter: [THEME_EFFECT_ATTR] });
    return () => mo.disconnect();
  }, []);

  if (!effect) return null;
  return <ThemeEffectCanvas effect={effect} />;
}
