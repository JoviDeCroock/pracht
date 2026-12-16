/** Nearest-rank percentiles. Keep small samples honest by retaining the range. */
export function latency(samples) {
  if (!samples.length) throw new Error("Expected latency samples");
  const ordered = Array.from(samples).sort((a, b) => a - b);
  const at = (fraction) => Number(ordered[Math.ceil(fraction * ordered.length) - 1].toFixed(3));
  return { minMs: Number(ordered[0].toFixed(3)), p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1) };
}
