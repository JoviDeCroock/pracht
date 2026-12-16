import { expect, it } from "vitest";
import { latency } from "./latency.mjs";

it("reports nearest ranks without reordering observations", () => {
  const values = Float64Array.from({ length: 20 }, (_, i) => 20 - i);
  expect(latency(values)).toEqual({ minMs: 1, p50Ms: 10, p95Ms: 19, maxMs: 20 });
  expect(values[0]).toBe(20);
});

it("reports one sample and rejects missing measurements", () => {
  expect(latency([0.12345])).toEqual({ minMs: 0.123, p50Ms: 0.123, p95Ms: 0.123, maxMs: 0.123 });
  expect(() => latency([])).toThrow("Expected latency samples");
});
