import type { LimitsDto } from "../types/agentOs";

export interface GoalLimitFields {
  readonly tokens: string;
  readonly currency: string;
  readonly minor: string;
}

function positiveInteger(value: string) {
  const number = Number(value);
  return /^\d+$/.test(value) && number > 0 && Number.isSafeInteger(number);
}

export function parseGoalLimits(fields: GoalLimitFields): { value?: LimitsDto; error?: string } {
  const tokens = fields.tokens.trim();
  const minor = fields.minor.trim();
  const currency = fields.currency.trim();
  if (!tokens && !minor && !currency) return {};
  if (tokens && !positiveInteger(tokens))
    return { error: "Token 上限须为不超过 9007199254740991 的正整数。" };
  if ((minor || currency) && !/^[A-Z]{3}$/.test(currency))
    return { error: "费用上限须填写三位大写字母币种，如 CNY。" };
  if (currency && !positiveInteger(minor))
    return { error: "费用上限须为不超过 9007199254740991 的正整数（最小货币单位）。" };
  return {
    value: {
      tokens: tokens ? Number(tokens) : null,
      cost: minor ? { currency, minor: Number(minor) } : null,
    },
  };
}
