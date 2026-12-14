use super::{Charge, Deserialize, Limits};
use serde::{
    Deserializer,
    de::{MapAccess, Visitor, value::MapAccessDeserializer},
};
use std::fmt;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Money {
    currency: String,
    minor: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Budget {
    tokens: Option<i64>,
    cost: Option<Charge>,
}

impl<'de> Deserialize<'de> for Charge {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        input.deserialize_map(MoneyFields)
    }
}

struct MoneyFields;
impl<'de> Visitor<'de> for MoneyFields {
    type Value = Charge;
    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a charge object")
    }
    fn visit_map<M: MapAccess<'de>>(self, map: M) -> Result<Charge, M::Error> {
        let Money { currency, minor } = Money::deserialize(MapAccessDeserializer::new(map))?;
        Ok(Charge { currency, minor })
    }
}

impl<'de> Deserialize<'de> for Limits {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        input.deserialize_map(BudgetFields)
    }
}

struct BudgetFields;
impl<'de> Visitor<'de> for BudgetFields {
    type Value = Limits;
    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a usage limits object")
    }
    fn visit_map<M: MapAccess<'de>>(self, map: M) -> Result<Limits, M::Error> {
        let Budget { tokens, cost } = Budget::deserialize(MapAccessDeserializer::new(map))?;
        Ok(Limits { tokens, cost })
    }
}
