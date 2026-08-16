import { describe, expect, it, vi } from "vitest";

import { backoffDelayMs, withRetry } from "../src/retry.js";

/** Deterministic retry options: no real sleeping, no real randomness. */
function options(overrides: Partial<Parameters<typeof withRetry>[1]> = {}) {
  return {
    maxAttempts: 3,
    baseDelayMs: 100,
    maxDelayMs: 1_000,
    isRetryable: () => true,
    sleep: async () => {},
    random: () => 1,
    ...overrides,
  };
}

describe("backoffDelayMs", () => {
  it("doubles each attempt", () => {
    expect(backoffDelayMs(1, 100, 10_000, () => 1)).toBe(100);
    expect(backoffDelayMs(2, 100, 10_000, () => 1)).toBe(200);
    expect(backoffDelayMs(3, 100, 10_000, () => 1)).toBe(400);
  });

  it("clamps at the ceiling", () => {
    expect(backoffDelayMs(10, 100, 5_000, () => 1)).toBe(5_000);
  });

  it("applies full jitter across the whole window", () => {
    expect(backoffDelayMs(3, 100, 10_000, () => 0)).toBe(0);
    expect(backoffDelayMs(3, 100, 10_000, () => 0.5)).toBe(200);
  });
});

describe("withRetry", () => {
  it("returns the first successful result without sleeping", async () => {
    const sleep = vi.fn(async () => {});
    const result = await withRetry(async () => "ok", options({ sleep }));

    expect(result).toBe("ok");
    expect(sleep).not.toHaveBeenCalled();
  });

  it("retries a retryable failure and succeeds", async () => {
    const operation = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce("ok");

    await expect(withRetry(operation, options())).resolves.toBe("ok");
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it("gives up immediately on a non-retryable failure", async () => {
    const operation = vi.fn().mockRejectedValue(new Error("bad request"));

    await expect(
      withRetry(operation, options({ isRetryable: () => false })),
    ).rejects.toThrow("bad request");
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("rethrows the last error once attempts are exhausted", async () => {
    const operation = vi
      .fn()
      .mockRejectedValueOnce(new Error("first"))
      .mockRejectedValueOnce(new Error("second"))
      .mockRejectedValueOnce(new Error("third"));

    await expect(withRetry(operation, options())).rejects.toThrow("third");
    expect(operation).toHaveBeenCalledTimes(3);
  });

  it("reports each retry to the observability hook", async () => {
    const onRetry = vi.fn();
    const operation = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce("ok");

    await withRetry(operation, options({ onRetry }));

    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0]?.[0]).toMatchObject({ attempt: 1, delayMs: 100 });
  });

  it("passes the 1-based attempt number to the operation", async () => {
    const seen: number[] = [];
    const operation = vi.fn(async (attempt: number) => {
      seen.push(attempt);
      if (attempt < 3) throw new Error("again");
      return "ok";
    });

    await withRetry(operation, options());
    expect(seen).toEqual([1, 2, 3]);
  });
});
