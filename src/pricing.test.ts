import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { LOCAL_MODEL_PRICING } from "./pricing-data";
import {
  __testing as pricingTesting,
  calculateCostUSD,
  getLongContextInputThreshold,
  getModelPricing,
} from "./pricing";

const MODELS_DEV_URL = "https://models.dev/api.json";
const LITELLM_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

const originalFetch = globalThis.fetch;

function mockFetch(handler: (url: string) => Response | Promise<Response>): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url);
  }) as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  pricingTesting.resetPricingCache();
  mockFetch(() => {
    throw new Error("unexpected network fetch in unit test");
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  pricingTesting.resetPricingCache();
});

function normalizeLocalPricing(modelId: string) {
  const record = LOCAL_MODEL_PRICING[modelId];
  if (!record) return null;

  const details = record;

  return {
    inputCostPerMToken: details.inputCostPerMToken,
    cachedInputCostPerMToken: details.cachedInputCostPerMToken ?? details.inputCostPerMToken,
    outputCostPerMToken: details.outputCostPerMToken,
  };
}

function normalizeLongContextPricing(modelId: string) {
  const record = LOCAL_MODEL_PRICING[modelId];
  if (!record?.longContextPricing) return null;

  const details = record.longContextPricing;

  return {
    inputCostPerMToken: details.inputCostPerMToken,
    cachedInputCostPerMToken:
      details.cachedInputCostPerMToken ??
      record.cachedInputCostPerMToken ??
      record.inputCostPerMToken,
    outputCostPerMToken: details.outputCostPerMToken,
  };
}

describe("pricing", () => {
  test("calculates known GPT-5.4 base pricing", async () => {
    const pricing = await getModelPricing("gpt-5.4");

    expect(pricing).not.toBeNull();
    expect(pricing).toEqual({
      inputCostPerMToken: 2.5,
      cachedInputCostPerMToken: 0.25,
      outputCostPerMToken: 15,
    });

    const cost = calculateCostUSD(
      {
        inputTokens: 1_000_000,
        cachedInputTokens: 200_000,
        outputTokens: 500_000,
      },
      pricing!
    );

    expect(cost).toBeCloseTo(9.55, 8);
  });

  test("applies GPT-5.4 long-context pricing to snapshot model ids", async () => {
    const expected = normalizeLongContextPricing("gpt-5.4");
    const pricing = await getModelPricing("openai/gpt-5.4-2026-03-01", { longContext: true });

    expect(expected).not.toBeNull();
    expect(pricing).toEqual(expected);
  });

  test("returns null for unsupported models when online fallbacks miss", async () => {
    mockFetch(() => jsonResponse({}));
    const pricing = await getModelPricing("totally-not-a-real-model");

    expect(pricing).toBeNull();
  });

  test("resolves GPT-5.4 mini pricing when the local table entry exists", async () => {
    const expected = normalizeLocalPricing("gpt-5.4-mini");
    if (!expected) return;

    const pricing = await getModelPricing("openai/gpt-5.4-mini-2026-03-01");

    expect(pricing).toEqual(expected);
  });

  test("resolves GPT-5.5 pricing when the local table entry exists", async () => {
    const expected = normalizeLocalPricing("gpt-5.5");
    if (!expected) return;

    const pricing = await getModelPricing("openai/gpt-5.5-2026-04-24");

    expect(pricing).toEqual(expected);
  });

  test.each([
    ["gpt-5.6-sol", [4, 0.4, 20], [8, 0.8, 30]],
    ["gpt-5.6-terra", [2, 0.2, 12], [4, 0.4, 18]],
    ["gpt-5.6-luna", [0.2, 0.02, 1.2], [0.4, 0.04, 1.8]],
    ["gpt-6-astra", [10, 1, 50], [20, 2, 75]],
    ["gpt-6-sol", [2, 0.2, 10], [4, 0.4, 15]],
    ["gpt-6.1-sol", [2, 0.1, 10], [4, 0.2, 15]],
    ["gpt-6.1-terra", [1, 0.05, 5], [2, 0.1, 7.5]],
    ["gpt-6.2-astra", [8, 0.4, 40], [16, 0.8, 60]],
    ["gpt-6.2-sol", [2, 0.1, 10], [4, 0.2, 15]],
    ["gpt-6.3-astra", [8, 0.4, 40], [16, 0.8, 60]],
    ["gpt-6-luna", [0.1, 0.01, 0.5], [0.2, 0.02, 0.75]],
  ])("resolves %s standard short- and long-context pricing", async (model, short, long) => {
    const modelId = `openai/${model}-2026-09-22`;
    const toPricing = (rates: number[]) => ({
      inputCostPerMToken: rates[0],
      cachedInputCostPerMToken: rates[1],
      outputCostPerMToken: rates[2],
    });

    expect(await getModelPricing(model)).toEqual(toPricing(short));
    expect(await getModelPricing(model, { longContext: true })).toEqual(toPricing(long));
    expect(await getModelPricing(modelId)).toEqual(toPricing(short));
    expect(await getModelPricing(modelId, { longContext: true })).toEqual(toPricing(long));
  });

  test("resolves the GPT-5.6 alias to Sol", async () => {
    expect(await getModelPricing("gpt-5.6")).toEqual(await getModelPricing("gpt-5.6-sol"));
    expect(await getModelPricing("gpt-daybreak-blue-latest")).toEqual(await getModelPricing("gpt-5.6-sol"));
  });

  test("excludes reported cache writes from GPT-6 input cost", async () => {
    const pricing = await getModelPricing("gpt-6-sol");

    expect(pricing).not.toBeNull();
    expect(calculateCostUSD({
      inputTokens: 1_000_000,
      cachedInputTokens: 200_000,
      cacheWriteTokens: 300_000,
      outputTokens: 100_000,
    }, pricing!)).toBeCloseTo(2.04, 8);

    expect(calculateCostUSD({
      inputTokens: 1_000_000,
      cachedInputTokens: 200_000,
      outputTokens: 100_000,
    }, pricing!)).toBeCloseTo(2.64, 8);
  });

  test.each([
    ["claude-fable-5-2", [8, 0.2, 10, 40]],
    ["claude-mythos-5-2", [8, 0.2, 10, 40]],
    ["claude-fable-5-1", [10, 0.25, 12.5, 50]],
    ["claude-opus-5-5", [4, 0.2, 5, 20]],
    ["anthropic/claude-opus-4.8", [5, 0.5, 6.25, 25]],
    ["claude-sonnet-5-5", [2, 0.1, 2.5, 10]],
    ["claude-haiku-4-5-20251001", [1, 0.1, 1.25, 5]],
  ])("resolves %s Claude pricing", async (model, rates) => {
    expect(await getModelPricing(model)).toEqual({
      inputCostPerMToken: rates[0],
      cachedInputCostPerMToken: rates[1],
      cacheWriteCostPerMToken: rates[2],
      outputCostPerMToken: rates[3],
    });
  });

  test("bills Claude cache writes at the cache-write rate", async () => {
    const pricing = await getModelPricing("claude-opus-5-5");

    expect(pricing).not.toBeNull();
    expect(calculateCostUSD({
      inputTokens: 1_000_000,
      cachedInputTokens: 300_000,
      cacheWriteTokens: 100_000,
      outputTokens: 100_000,
    }, pricing!)).toBeCloseTo(0.6 * 4 + 0.3 * 0.2 + 0.1 * 5 + 0.1 * 20, 8);
  });

  test("resolves local Gemini models without fetching", async () => {
    expect(await getModelPricing("google/gemini-4-neon")).toEqual({
      inputCostPerMToken: 3,
      cachedInputCostPerMToken: 0.15,
      cacheWriteCostPerMToken: undefined,
      outputCostPerMToken: 15,
    });
    expect(await getModelPricing("gemini-3.1-pro", { longContext: true })).toEqual({
      inputCostPerMToken: 4,
      cachedInputCostPerMToken: 0.4,
      cacheWriteCostPerMToken: undefined,
      outputCostPerMToken: 18,
    });
    expect(getLongContextInputThreshold("gemini-3.1-pro")).toBe(200_000);
  });

  test("rejects close-but-wrong model names", async () => {
    mockFetch(() => jsonResponse({}));
    const pricing = await getModelPricing("openai/gpt-5.4-min");

    expect(pricing).toBeNull();
    expect(await getModelPricing("gpt-6.1")).toBeNull();
    expect(await getModelPricing("gpt-6.1-sol-mini")).toBeNull();
  });

  test("falls back to models.dev, omits OpenAI cache writes, and bills Anthropic cache writes", async () => {
    const requested: string[] = [];
    mockFetch((url) => {
      requested.push(url);
      expect(url).toBe(MODELS_DEV_URL);
      return jsonResponse({
        openai: {
          name: "OpenAI",
          models: {
            "gpt-7-nova": {
              name: "GPT-7 Nova",
              cost: {
                input: 3,
                output: 15,
                cache_read: 0.15,
                cache_write: 3.75,
                tiers: [
                  {
                    input: 6,
                    output: 22.5,
                    cache_read: 0.3,
                    cache_write: 7.5,
                    tier: { type: "context", size: 272_000 },
                  },
                ],
              },
            },
          },
        },
        anthropic: {
          name: "Anthropic",
          models: {
            "claude-opus-6": {
              name: "Claude Opus 6",
              cost: {
                input: 6,
                output: 30,
                cache_read: 0.3,
                cache_write: 7.5,
              },
            },
          },
        },
        openrouter: {
          name: "OpenRouter",
          models: {
            "xiaomi/mimo-v2.6-pro": {
              name: "MiMo V2.6 Pro",
              cost: { input: 0.435, output: 0.87, cache_read: 0.0036 },
            },
          },
        },
      });
    });

    expect(await getModelPricing("gpt-7-nova")).toEqual({
      inputCostPerMToken: 3,
      cachedInputCostPerMToken: 0.15,
      cacheWriteCostPerMToken: undefined,
      outputCostPerMToken: 15,
    });
    expect(await getModelPricing("claude-opus-6")).toEqual({
      inputCostPerMToken: 6,
      cachedInputCostPerMToken: 0.3,
      cacheWriteCostPerMToken: 7.5,
      outputCostPerMToken: 30,
    });
    expect(await getModelPricing("mimo-v2.6-pro")).toEqual({
      inputCostPerMToken: 0.435,
      cachedInputCostPerMToken: 0.0036,
      cacheWriteCostPerMToken: undefined,
      outputCostPerMToken: 0.87,
    });
    expect(requested).toEqual([MODELS_DEV_URL]);
  });

  test("falls back to LiteLLM when models.dev misses or fails", async () => {
    mockFetch((url) => {
      if (url === MODELS_DEV_URL) return new Response("error", { status: 503 });
      expect(url).toBe(LITELLM_URL);
      return jsonResponse({
        "anthropic/claude-future-7": {
          litellm_provider: "anthropic",
          input_cost_per_token: 2e-6,
          cache_read_input_token_cost: 2e-7,
          cache_creation_input_token_cost: 2.5e-6,
          output_cost_per_token: 1e-5,
          input_cost_per_token_above_100k_tokens: 4e-6,
          cache_read_input_token_cost_above_100k_tokens: 4e-7,
          cache_creation_input_token_cost_above_100k_tokens: 5e-6,
          output_cost_per_token_above_100k_tokens: 2e-5,
        },
      });
    });

    expect(await getModelPricing("claude-future-7")).toEqual({
      inputCostPerMToken: 2,
      cachedInputCostPerMToken: 0.2,
      cacheWriteCostPerMToken: 2.5,
      outputCostPerMToken: 10,
    });
    expect(await getModelPricing("claude-future-7", { longContext: true })).toEqual({
      inputCostPerMToken: 4,
      cachedInputCostPerMToken: 0.4,
      cacheWriteCostPerMToken: 5,
      outputCostPerMToken: 20,
    });
    expect(getLongContextInputThreshold("claude-future-7")).toBe(100_000);
  });
});
