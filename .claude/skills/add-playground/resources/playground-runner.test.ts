import { describe, expect, it } from 'vitest';

import { heapArgs } from './playground/runner.mjs';

// The runner's heap rule, on the text its sandbox's cgroup memory.max would hold.
describe('playground runner heap', () => {
  it("sets Node's heap to three quarters of the run's memory cap", () => {
    expect(heapArgs('8589934592\n')).toEqual(['--max-old-space-size=6144']);
  });

  it("leaves Node's default heap when there is no cap to read", () => {
    expect(heapArgs('max\n')).toEqual([]);
    expect(heapArgs(undefined)).toEqual([]);
  });
});
