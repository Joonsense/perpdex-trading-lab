// Fair offset model for one ordered venue pair (A, B): gap g = ln(midB / midA) in bp.
// A cross venue gap is mostly a persistent premium (different index / mark construction, funding pressure, collateral),
// so the tradable quantity is the deviation d = g − mu from the pair's own EWMA mean, scaled by its EW sigma, and only
// when an online AR(1) fit says d mean reverts fast enough (half life = −ln2 / ln phi).
// Logic sources (re-implemented, nothing downloaded): pairs trading / Ornstein-Uhlenbeck half life (Chan, "Algorithmic
// Trading" ch. 2), Hummingbot spot_perpetual_arbitrage (spread vs a threshold, here made relative to the pair's mean).
import { P } from './config.mjs';

const LN2 = Math.LN2;
const alphaOf = (dtMs, hlS) => 1 - Math.exp((-LN2 * dtMs) / (hlS * 1000));

export function makeBasis() {
  return { n: 0, mu: null, v: null, lastT: 0, ar: [], arT: 0, phi: null, hl_s: null, lastG: null, dv: null };
}

// one sample of the mid gap at time T (ms). Returns the model.
export function update(m, g, T, p = P) {
  if (!Number.isFinite(g)) return m;
  if (m.mu == null) { m.mu = g; m.v = 0; m.lastT = T; m.n = 1; m.arT = T; m.lastG = g; return m; }
  const dt = Math.max(1, T - m.lastT);
  const a = alphaOf(dt, p.mu_half_life_s), b = alphaOf(dt, p.var_half_life_s);
  const d = g - m.mu;
  m.mu += a * d;
  m.v = (1 - b) * (m.v + b * d * d);                 // EW variance of the deviation (West's incremental form)
  // EW variance of 1 s changes of the gap: the noise the gap shows over the hedge latency
  const dg = (g - m.lastG) / Math.sqrt(dt / 1000);
  m.dv = m.dv == null ? dg * dg : (1 - b) * m.dv + b * dg * dg;
  m.lastG = g; m.lastT = T; m.n++;
  if (T - m.arT >= p.ar_sample_ms) {
    m.ar.push(g - m.mu); m.arT = T;
    if (m.ar.length > p.ar_window) m.ar.shift();
    fitAR(m, p);
  }
  return m;
}

// phi = sum(d_t d_{t-1}) / sum(d_{t-1}^2) on the AR window; half life in seconds on the AR sample clock
export function fitAR(m, p = P) {
  const x = m.ar;
  if (x.length < p.ar_min) { m.phi = null; m.hl_s = null; return; }
  let num = 0, den = 0;
  for (let i = 1; i < x.length; i++) { num += x[i] * x[i - 1]; den += x[i - 1] * x[i - 1]; }
  const phi = den > 0 ? num / den : null;
  m.phi = phi;
  m.hl_s = phi == null ? null : phi <= 0 ? p.ar_sample_ms / 1000 : phi >= 1 ? Infinity : (-LN2 / Math.log(phi)) * (p.ar_sample_ms / 1000);
}

export const sigma = (m) => (m.v != null && m.v > 0 ? Math.sqrt(m.v) : null);
export const sigma1s = (m) => (m.dv != null && m.dv > 0 ? Math.sqrt(m.dv) : null);
export const ready = (m, p = P) => m.n >= p.warm_samples && sigma(m) != null && m.hl_s != null;

// z score of a gap against the model; and the expected gap after holdS seconds (partial reversion toward mu)
export function zOf(m, g) { const s = sigma(m); return s ? (g - m.mu) / s : null; }
export function expectedGap(m, g, holdS) {
  if (m.hl_s == null || !Number.isFinite(m.hl_s)) return g;  // no reversion evidence: assume the gap stays
  return m.mu + (g - m.mu) * Math.exp((-LN2 * holdS) / m.hl_s);
}
