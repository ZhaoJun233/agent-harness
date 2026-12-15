use super::{JsonSchema, Limits, Serialize, Usage};
use std::collections::BTreeMap;

#[derive(Default)]
pub(super) struct Aggregate {
    pub(super) groups: BTreeMap<(String, String), Totals>,
    pub(super) totals: Totals,
    pub(super) elapsed: Option<u128>,
}

#[derive(Default)]
pub(super) struct Totals {
    tokens: Option<i128>,
    costs: BTreeMap<String, i128>,
    requests: i64,
    missing_tokens: i64,
    missing_cost: i64,
}
impl Totals {
    pub(super) fn add(&mut self, u: &Usage) {
        if let Some(v) = u.tokens {
            *self.tokens.get_or_insert(0) += v;
        }
        for (currency, minor) in &u.costs {
            *self.costs.entry(currency.clone()).or_default() += minor;
        }
        self.requests += u.requests;
        self.missing_tokens += u.missing_tokens;
        self.missing_cost += u.missing_cost;
    }
    pub(super) fn exhausted(&self, limits: &Limits) -> bool {
        limits.tokens.is_some_and(|n| self.tokens >= Some(n.into()))
            || limits
                .cost
                .as_ref()
                .is_some_and(|v| self.costs.get(&v.currency).copied() >= Some(v.minor.into()))
    }
    pub(super) fn view(&self) -> Amount {
        Amount {
            tokens: self.tokens.map(|n| n.to_string()),
            costs: self
                .costs
                .iter()
                .map(|(k, v)| (k.clone(), v.to_string()))
                .collect(),
            requests: self.requests,
            missing_tokens: self.missing_tokens,
            missing_cost: self.missing_cost,
        }
    }
}
/// All token and minor-unit values are decimal strings, including zero.
#[derive(Default, Serialize, JsonSchema)]
pub(super) struct Amount {
    tokens: Option<String>,
    costs: BTreeMap<String, String>,
    requests: i64,
    missing_tokens: i64,
    missing_cost: i64,
}
impl From<&Usage> for Amount {
    fn from(u: &Usage) -> Self {
        let mut total = Totals::default();
        total.add(u);
        total.view()
    }
}
#[derive(Serialize, JsonSchema)]
pub(super) struct LimitsView {
    tokens: Option<String>,
    cost: Option<Cost>,
}
#[derive(Serialize, JsonSchema)]
struct Cost {
    currency: String,
    minor: String,
}
impl From<&Limits> for LimitsView {
    fn from(v: &Limits) -> Self {
        Self {
            tokens: v.tokens.map(|n| n.to_string()),
            cost: v.cost.as_ref().map(|c| Cost {
                currency: c.currency.clone(),
                minor: c.minor.to_string(),
            }),
        }
    }
}
