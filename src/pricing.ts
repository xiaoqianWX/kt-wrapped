import {
  __testing as modelsTesting,
  lookupModelsDevCost,
  type ModelsDevCost,
} from "./models";
import {
  LOCAL_MODEL_PRICING,
  type LocalModelPricing,
  type LocalModelPricingDetails,
} from "./pricing-data";

export interface ModelPricing {
  inputCostPerMToken: number;
  cachedInputCostPerMToken: number;
  cacheWriteCostPerMToken?: number;
  outputCostPerMToken: number;
}

export interface ModelPricingOptions {
  longContext?: boolean;
}

export interface TokenUsageTotals {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens?: number;
  outputTokens: number;
}

const LITELLM_PRICING_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const LITELLM_TIMEOUT_MS = 8000;
const MILLION = 1_000_000;
export const LONG_CONTEXT_INPUT_THRESHOLD = 272_000;

const PROVIDER_PREFIXES = [
  "openrouter/openai/",
  "openrouter/anthropic/",
  "openrouter/google/",
  "openrouter/",
  "openai/",
  "azure/",
  "anthropic/",
  "google/",
  "gemini/",
  "vertex_ai/",
];
const MODEL_ALIASES = new Map<string, string>([
  ["gpt-5-codex", "gpt-5"],
  ["gpt-5.6", "gpt-5.6-sol"],
  // The Daybreak Blue alias currently points to GPT-5.6 Sol.
  ["gpt-daybreak-blue-latest", "gpt-5.6-sol"],
  ["gemini-3.1-pro", "gemini-3.1-pro-preview"],
  ["gemini-3-flash", "gemini-3-flash-preview"],
]);

const LOCAL_PRICING_MAP = new Map<string, LocalModelPricing>(Object.entries(LOCAL_MODEL_PRICING));

let resolvedOnlinePricing = new Map<string, LocalModelPricing | null>();
let cachedLiteLLM: Map<string, any> | null = null;
let liteLLMFetchAttempted = false;
let liteLLMInFlight: Promise<Map<string, any>> | null = null;

export async function preloadModelPricing(models: Iterable<string>): Promise<void> {
  const unique = new Set<string>();
  for (const model of models) {
    if (!model || model === "unknown" || findLocalPricing(model) || resolvedOnlinePricing.has(model)) continue;
    unique.add(model);
  }
  await Promise.all(Array.from(unique, (model) => resolvePricingRecord(model)));
}

export async function getModelPricing(model: string, options: ModelPricingOptions = {}): Promise<ModelPricing | null> {
  const record = await resolvePricingRecord(model);
  return record ? normalizePricing(record, options) : null;
}

export function getLongContextBillingScope(model: string): "session" | "request" {
  const record = findLocalPricing(model) ?? resolvedOnlinePricing.get(model);
  return record?.longContextBillingScope ?? "request";
}

export function getLongContextInputThreshold(model: string): number {
  const record = findLocalPricing(model) ?? resolvedOnlinePricing.get(model);
  return record?.longContextInputThreshold ?? LONG_CONTEXT_INPUT_THRESHOLD;
}

export function calculateCostUSD(usage: TokenUsageTotals, pricing: ModelPricing): number {
  const cachedInput = Math.min(usage.cachedInputTokens, usage.inputTokens);
  const remainingInput = Math.max(usage.inputTokens - cachedInput, 0);
  // Cache writes are unbilled unless the model has a cache-write rate (Claude).
  const cacheWrite = Math.min(Math.max(usage.cacheWriteTokens ?? 0, 0), remainingInput);
  const nonCachedInput = remainingInput - cacheWrite;

  const inputCost = (nonCachedInput / MILLION) * pricing.inputCostPerMToken;
  const cachedCost = (cachedInput / MILLION) * pricing.cachedInputCostPerMToken;
  const cacheWriteCost = (cacheWrite / MILLION) * (pricing.cacheWriteCostPerMToken ?? 0);
  const outputCost = (usage.outputTokens / MILLION) * pricing.outputCostPerMToken;

  return inputCost + cachedCost + cacheWriteCost + outputCost;
}

async function resolvePricingRecord(model: string): Promise<LocalModelPricing | null> {
  const local = findLocalPricing(model);
  if (local) return local;

  if (resolvedOnlinePricing.has(model)) {
    return resolvedOnlinePricing.get(model) ?? null;
  }

  const candidates = createCandidates(model);

  const fromModelsDev = await lookupModelsDevCost(candidates);
  if (fromModelsDev) {
    const parsed = fromModelsDevCost(model, fromModelsDev);
    resolvedOnlinePricing.set(model, parsed);
    return parsed;
  }

  const liteLLM = await loadLiteLLMPricing();
  for (const candidate of candidates) {
    const record = liteLLM.get(candidate) ?? liteLLM.get(candidate.toLowerCase());
    if (record) {
      const parsed = fromLiteLLMRecord(model, record);
      if (parsed) {
        resolvedOnlinePricing.set(model, parsed);
        return parsed;
      }
    }
  }

  resolvedOnlinePricing.set(model, null);
  return null;
}

function findLocalPricing(model: string): LocalModelPricing | undefined {
  for (const candidate of createCandidates(model)) {
    const record = LOCAL_PRICING_MAP.get(candidate);
    if (record) return record;
  }
  return undefined;
}

async function loadLiteLLMPricing(): Promise<Map<string, any>> {
  if (liteLLMFetchAttempted && cachedLiteLLM) return cachedLiteLLM;
  if (liteLLMInFlight) return liteLLMInFlight;

  liteLLMInFlight = (async () => {
    try {
      const response = await fetch(LITELLM_PRICING_URL, {
        signal: AbortSignal.timeout(LITELLM_TIMEOUT_MS),
      });
      if (!response.ok) {
        cachedLiteLLM = new Map();
        return cachedLiteLLM;
      }
      const data = (await response.json()) as Record<string, any>;
      cachedLiteLLM = new Map(Object.entries(data));
      return cachedLiteLLM;
    } catch {
      cachedLiteLLM = new Map();
      return cachedLiteLLM;
    } finally {
      liteLLMFetchAttempted = true;
      liteLLMInFlight = null;
    }
  })();

  return liteLLMInFlight;
}

function isUnbilledCacheWriteModel(model: string, provider?: string): boolean {
  const p = provider?.toLowerCase() ?? "";
  if (p === "openai" || p === "azure") return true;
  const base = stripProviderPrefix(model).toLowerCase();
  return /^(gpt-|o1(?:$|[-.])|o3(?:$|[-.])|o4(?:$|[-.])|codex-)/.test(base);
}

function fromModelsDevCost(model: string, cost: ModelsDevCost): LocalModelPricing {
  const omitCacheWrite = isUnbilledCacheWriteModel(model, cost.provider);
  const record: LocalModelPricing = {
    inputCostPerMToken: cost.input,
    cachedInputCostPerMToken: cost.cacheRead,
    ...(!omitCacheWrite && cost.cacheWrite !== undefined ? { cacheWriteCostPerMToken: cost.cacheWrite } : {}),
    outputCostPerMToken: cost.output,
  };
  if (cost.longContext) {
    record.longContextBillingScope = "request";
    record.longContextInputThreshold = cost.longContext.promptTokenThreshold;
    record.longContextPricing = {
      inputCostPerMToken: cost.longContext.input,
      cachedInputCostPerMToken: cost.longContext.cacheRead,
      ...(!omitCacheWrite && cost.longContext.cacheWrite !== undefined
        ? { cacheWriteCostPerMToken: cost.longContext.cacheWrite }
        : {}),
      outputCostPerMToken: cost.longContext.output,
    };
  }
  return record;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function toPerMToken(perToken: number): number {
  return Math.round(perToken * MILLION * 1e9) / 1e9;
}

function fromLiteLLMRecord(model: string, record: any): LocalModelPricing | null {
  const input = finiteNumber(record?.input_cost_per_token);
  const output = finiteNumber(record?.output_cost_per_token);
  if (input === undefined || output === undefined) return null;

  const omitCacheWrite = isUnbilledCacheWriteModel(model, record?.litellm_provider);
  const cached = finiteNumber(record?.cache_read_input_token_cost);
  const cacheWrite = omitCacheWrite ? undefined : finiteNumber(record?.cache_creation_input_token_cost);

  const parsed: LocalModelPricing = {
    inputCostPerMToken: toPerMToken(input),
    ...(cached !== undefined ? { cachedInputCostPerMToken: toPerMToken(cached) } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteCostPerMToken: toPerMToken(cacheWrite) } : {}),
    outputCostPerMToken: toPerMToken(output),
  };

  const tiers: Array<[number, string]> = [
    [100_000, "100k"],
    [200_000, "200k"],
    [272_000, "272k"],
  ];
  for (const [threshold, suffix] of tiers) {
    const tierInput = finiteNumber(record?.[`input_cost_per_token_above_${suffix}_tokens`]);
    const tierOutput = finiteNumber(record?.[`output_cost_per_token_above_${suffix}_tokens`]);
    if (tierInput !== undefined && tierOutput !== undefined) {
      const tierCached = finiteNumber(record?.[`cache_read_input_token_cost_above_${suffix}_tokens`]);
      const tierCacheWrite = omitCacheWrite
        ? undefined
        : finiteNumber(record?.[`cache_creation_input_token_cost_above_${suffix}_tokens`]);
      parsed.longContextBillingScope = "request";
      parsed.longContextInputThreshold = threshold;
      parsed.longContextPricing = {
        inputCostPerMToken: toPerMToken(tierInput),
        ...(tierCached !== undefined ? { cachedInputCostPerMToken: toPerMToken(tierCached) } : {}),
        ...(tierCacheWrite !== undefined ? { cacheWriteCostPerMToken: toPerMToken(tierCacheWrite) } : {}),
        outputCostPerMToken: toPerMToken(tierOutput),
      };
      break;
    }
  }

  return parsed;
}

function createCandidates(model: string): string[] {
  const candidates = new Set<string>();
  const normalizedModel = stripProviderPrefix(model);
  const snapshotBaseModel = stripSnapshotSuffix(normalizedModel);
  // OpenRouter spells Claude versions with dots (claude-opus-4.8); Anthropic uses dashes.
  const dashedClaudeModel = snapshotBaseModel.startsWith("claude-")
    ? snapshotBaseModel.replace(/\./g, "-")
    : snapshotBaseModel;
  const modelVariants = new Set([model, normalizedModel, snapshotBaseModel, dashedClaudeModel]);

  for (const variant of modelVariants) {
    if (!variant) continue;
    candidates.add(variant);

    const alias = MODEL_ALIASES.get(variant);
    if (alias) {
      candidates.add(alias);
    }

    for (const prefix of PROVIDER_PREFIXES) {
      candidates.add(`${prefix}${variant}`);
      if (alias) {
        candidates.add(`${prefix}${alias}`);
      }
    }
  }

  return Array.from(candidates);
}

function stripProviderPrefix(model: string): string {
  for (const prefix of PROVIDER_PREFIXES) {
    if (model.startsWith(prefix)) {
      return model.slice(prefix.length);
    }
  }
  return model;
}

function stripSnapshotSuffix(model: string): string {
  return model.replace(/-\d{4}-\d{2}-\d{2}$/, "").replace(/-\d{8}$/, "");
}

function normalizePricing(
  record: LocalModelPricing,
  options: ModelPricingOptions
): ModelPricing {
  if (options.longContext && record.longContextPricing) {
    return toModelPricing(record.longContextPricing, record);
  }

  return toModelPricing(record);
}

function toModelPricing(
  details: LocalModelPricingDetails,
  fallback?: LocalModelPricingDetails
): ModelPricing {
  return {
    inputCostPerMToken: details.inputCostPerMToken,
    cachedInputCostPerMToken:
      details.cachedInputCostPerMToken ??
      fallback?.cachedInputCostPerMToken ??
      fallback?.inputCostPerMToken ??
      details.inputCostPerMToken,
    cacheWriteCostPerMToken: details.cacheWriteCostPerMToken ?? fallback?.cacheWriteCostPerMToken,
    outputCostPerMToken: details.outputCostPerMToken,
  };
}

export const __testing = {
  resetPricingCache(): void {
    resolvedOnlinePricing = new Map();
    cachedLiteLLM = null;
    liteLLMFetchAttempted = false;
    liteLLMInFlight = null;
    modelsTesting.resetModelsCache();
  },
};
