// Seeded and reproducible. Each stream is named, so adding an org or a fault
// never shifts the random numbers of another stream.
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function fork(seed, label) {
  let h = (seed >>> 0) ^ 2166136261;
  for (const char of String(label)) h = Math.imul(h ^ char.charCodeAt(0), 16777619);
  return h >>> 0;
}

export const stream = (seed, label) => rng(fork(seed, label));
