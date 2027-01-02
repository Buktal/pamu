//! Fault-tolerant zero-DOM streaming deserializer for `models.dev/api.json`.
//! Skips individual malformed provider, model, or cost entries cleanly so one dirty upstream
//! record never aborts the entire remote pricing catalog sync.

use std::{collections::HashMap, fmt};

use serde::{
    Deserialize, Deserializer,
    de::{DeserializeSeed, IgnoredAny, MapAccess, SeqAccess, Visitor},
};

use super::pricing::{ModelPricingEntry, usd_per_million_to_nanodollars_per_million};

/// Implements no-op visitor methods returning `$default` for every non-map JSON token.
macro_rules! ignore_non_map_tokens {
    ($default:expr) => {
        fn visit_unit<E>(self) -> Result<Self::Value, E> {
            Ok($default)
        }
        fn visit_none<E>(self) -> Result<Self::Value, E> {
            Ok($default)
        }
        fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
            Ok($default)
        }
        fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
            Ok($default)
        }
        fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
            Ok($default)
        }
        fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
            Ok($default)
        }
        fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
            Ok($default)
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok($default)
        }
    };
}

/// Tolerant numeric field accepting JSON numbers while cleanly ignoring strings, nulls, or nested values.
#[derive(Default)]
struct TolerantOptionF64(Option<f64>);

impl<'de> Deserialize<'de> for TolerantOptionF64 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct NumOrIgnoreVisitor;
        impl<'de> Visitor<'de> for NumOrIgnoreVisitor {
            type Value = TolerantOptionF64;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a finite number or ignored placeholder")
            }

            fn visit_f64<E>(self, v: f64) -> Result<Self::Value, E> {
                Ok(TolerantOptionF64(Some(v)))
            }

            fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
                Ok(TolerantOptionF64(Some(v as f64)))
            }

            fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
                Ok(TolerantOptionF64(Some(v as f64)))
            }

            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(TolerantOptionF64(None))
            }

            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(TolerantOptionF64(None))
            }

            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(TolerantOptionF64(None))
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(TolerantOptionF64(None))
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(TolerantOptionF64(None))
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(TolerantOptionF64(None))
            }
        }
        deserializer.deserialize_any(NumOrIgnoreVisitor)
    }
}

/// Typed `context_over_200k` tier inside a `models.dev` model `cost` block (USD per 1M tokens).
#[derive(Default)]
struct ModelsDevOver200kCost {
    input: Option<f64>,
    output: Option<f64>,
}

impl<'de> Deserialize<'de> for ModelsDevOver200kCost {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct TierVisitor;
        impl<'de> Visitor<'de> for TierVisitor {
            type Value = ModelsDevOver200kCost;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a context_over_200k object or ignored value")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
                let mut tier = ModelsDevOver200kCost::default();
                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "input" => tier.input = map.next_value::<TolerantOptionF64>()?.0,
                        "output" => tier.output = map.next_value::<TolerantOptionF64>()?.0,
                        _ => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(tier)
            }

            ignore_non_map_tokens!(ModelsDevOver200kCost::default());
        }
        deserializer.deserialize_any(TierVisitor)
    }
}

/// Typed `cost` block inside a `models.dev` model definition (USD per 1M tokens).
#[derive(Default)]
struct ModelsDevCost {
    input: Option<f64>,
    output: Option<f64>,
    cache_read: Option<f64>,
    cache_write: Option<f64>,
    context_over_200k: Option<ModelsDevOver200kCost>,
}

impl<'de> Deserialize<'de> for ModelsDevCost {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct CostVisitor;
        impl<'de> Visitor<'de> for CostVisitor {
            type Value = ModelsDevCost;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a models.dev cost object or ignored value")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
                let mut cost = ModelsDevCost::default();
                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "input" => cost.input = map.next_value::<TolerantOptionF64>()?.0,
                        "output" => cost.output = map.next_value::<TolerantOptionF64>()?.0,
                        "cache_read" => cost.cache_read = map.next_value::<TolerantOptionF64>()?.0,
                        "cache_write" => {
                            cost.cache_write = map.next_value::<TolerantOptionF64>()?.0;
                        }
                        "context_over_200k" => {
                            cost.context_over_200k =
                                Some(map.next_value::<ModelsDevOver200kCost>()?);
                        }
                        _ => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(cost)
            }

            ignore_non_map_tokens!(ModelsDevCost::default());
        }
        deserializer.deserialize_any(CostVisitor)
    }
}

impl ModelsDevCost {
    /// Converts valid non-zero USD-per-1M rates into an integer `ModelPricingEntry` (ignoring `$0` sentinels per ADR 0016).
    fn into_pricing_entry(self) -> Option<ModelPricingEntry> {
        let input_rate = self
            .input
            .and_then(usd_per_million_to_nanodollars_per_million)?;
        let output_rate = self
            .output
            .and_then(usd_per_million_to_nanodollars_per_million)?;
        if input_rate == 0 && output_rate == 0 {
            return None;
        }
        let over_200k = self.context_over_200k.as_ref();
        Some(ModelPricingEntry {
            input_nanodollars_per_million: input_rate,
            output_nanodollars_per_million: output_rate,
            cache_read_nanodollars_per_million: self
                .cache_read
                .and_then(usd_per_million_to_nanodollars_per_million),
            cache_write_nanodollars_per_million: self
                .cache_write
                .and_then(usd_per_million_to_nanodollars_per_million),
            input_above_200k_nanodollars_per_million: over_200k
                .and_then(|tier| tier.input)
                .and_then(usd_per_million_to_nanodollars_per_million),
            output_above_200k_nanodollars_per_million: over_200k
                .and_then(|tier| tier.output)
                .and_then(usd_per_million_to_nanodollars_per_million),
        })
    }
}

/// Typed projection of a `models.dev` model object that tolerates malformed or non-object records.
#[derive(Default)]
struct ModelsDevModelRecord {
    cost: Option<ModelsDevCost>,
}

impl<'de> Deserialize<'de> for ModelsDevModelRecord {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ModelVisitor;
        impl<'de> Visitor<'de> for ModelVisitor {
            type Value = ModelsDevModelRecord;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a models.dev model object or ignored value")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
                let mut record = ModelsDevModelRecord::default();
                while let Some(key) = map.next_key::<String>()? {
                    if key == "cost" {
                        record.cost = Some(map.next_value::<ModelsDevCost>()?);
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(record)
            }

            ignore_non_map_tokens!(ModelsDevModelRecord::default());
        }
        deserializer.deserialize_any(ModelVisitor)
    }
}

/// Precedence tier for resolving bare `<model>` pricing keys across overlapping catalog providers.
/// Canonical first-party model vendors beat regional/plan first-party variants, which in turn beat
/// multi-vendor aggregators, resellers, and cloud proxies.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum BareVendorPriority {
    Aggregator = 1,
    RegionalFirstParty = 2,
    PrimaryFirstParty = 3,
}

/// Canonical first-party model vendor IDs shared between `models.dev` bare-key priority
/// classification and provider-agnostic pricing catalog prefix lookups.
pub(super) const PRIMARY_VENDOR_IDS: &[&str] = &[
    "anthropic",
    "openai",
    "google",
    "deepseek",
    "xai",
    "mistral",
    "cohere",
    "perplexity",
    "zhipuai",
    "zai",
    "moonshotai",
    "minimax",
    "alibaba",
    "qwen",
    "meta",
    "llama",
    "stepfun",
    "xiaomi",
    "ai21",
    "01-ai",
    "baichuan",
    "inception",
    "reka",
    "upstage",
    "voyage",
    "voyageai",
    "nvidia",
    "amazon",
    "bytedance",
    "baidu",
    "tencent",
];

/// Classifies the bare-key precedence of `(provider_lower, model_lower)` so resold foreign-prefixed
/// models never shadow the canonical first-party vendor rate.
fn classify_bare_vendor_priority(provider_lower: &str, model_lower: &str) -> BareVendorPriority {
    if let Some((prefix, _)) = model_lower.split_once('/')
        && prefix != provider_lower
    {
        return BareVendorPriority::Aggregator;
    }
    if PRIMARY_VENDOR_IDS.contains(&provider_lower) {
        return BareVendorPriority::PrimaryFirstParty;
    }
    match provider_lower {
        "alibaba-cn"
        | "moonshotai-cn"
        | "minimax-cn"
        | "zhipuai-coding-plan"
        | "zai-coding-plan"
        | "kimi-for-coding" => BareVendorPriority::RegionalFirstParty,
        _ => BareVendorPriority::Aggregator,
    }
}

/// Accumulator populated in a single streaming `serde` pass over `models.dev/api.json`.
struct CatalogBuilder {
    models: HashMap<String, ModelPricingEntry>,
    bare_priorities: HashMap<String, BareVendorPriority>,
}

impl CatalogBuilder {
    /// Inserts one parsed model under `<provider>/<model>` and (with vendor priority) bare `<model>`.
    fn insert(&mut self, provider_id: &str, model_id: &str, entry: ModelPricingEntry) {
        let provider_lower = provider_id.trim().to_ascii_lowercase();
        let model_lower = model_id.trim().to_ascii_lowercase();
        if model_lower.is_empty() {
            return;
        }
        if !provider_lower.is_empty() {
            let qualified = if model_lower.starts_with(&format!("{provider_lower}/")) {
                model_lower.clone()
            } else {
                format!("{provider_lower}/{model_lower}")
            };
            self.models.insert(qualified, entry);
        }
        let bare = model_lower
            .rsplit('/')
            .next()
            .unwrap_or(&model_lower)
            .to_string();
        let priority = classify_bare_vendor_priority(&provider_lower, &model_lower);
        match self.bare_priorities.get(&bare).copied() {
            Some(existing) if priority <= existing => {}
            _ => {
                self.models.insert(bare.clone(), entry);
                self.bare_priorities.insert(bare, priority);
            }
        }
    }
}

/// Streaming seed reading one provider's `"models"` map while tolerating non-object providers.
struct ModelsDevProviderSeed<'a> {
    provider_id: &'a str,
    builder: &'a mut CatalogBuilder,
}

impl<'de> DeserializeSeed<'de> for ModelsDevProviderSeed<'_> {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        struct ProviderVisitor<'a> {
            provider_id: &'a str,
            builder: &'a mut CatalogBuilder,
        }
        impl<'de> Visitor<'de> for ProviderVisitor<'_> {
            type Value = ();

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a models.dev provider object")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<(), M::Error> {
                while let Some(key) = map.next_key::<String>()? {
                    if key == "models" {
                        map.next_value_seed(ModelsDevModelsSeed {
                            provider_id: self.provider_id,
                            builder: self.builder,
                        })?;
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(())
            }

            ignore_non_map_tokens!(());
        }
        deserializer.deserialize_any(ProviderVisitor {
            provider_id: self.provider_id,
            builder: self.builder,
        })
    }
}

/// Streaming seed visiting one provider's `"models": { "<id>": { "cost": ... } }` object.
struct ModelsDevModelsSeed<'a> {
    provider_id: &'a str,
    builder: &'a mut CatalogBuilder,
}

impl<'de> DeserializeSeed<'de> for ModelsDevModelsSeed<'_> {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        struct ModelsVisitor<'a> {
            provider_id: &'a str,
            builder: &'a mut CatalogBuilder,
        }
        impl<'de> Visitor<'de> for ModelsVisitor<'_> {
            type Value = ();

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a models.dev models map")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<(), M::Error> {
                while let Some(model_id) = map.next_key::<String>()? {
                    let record: ModelsDevModelRecord = map.next_value()?;
                    if let Some(entry) = record.cost.and_then(ModelsDevCost::into_pricing_entry) {
                        self.builder.insert(self.provider_id, &model_id, entry);
                    }
                }
                Ok(())
            }

            ignore_non_map_tokens!(());
        }
        deserializer.deserialize_any(ModelsVisitor {
            provider_id: self.provider_id,
            builder: self.builder,
        })
    }
}

/// Streaming top-level `models.dev/api.json` deserializer with zero intermediate `serde_json::Value`.
struct ModelsDevCatalogVisitor;

impl<'de> Visitor<'de> for ModelsDevCatalogVisitor {
    type Value = HashMap<String, ModelPricingEntry>;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a models.dev/api.json root object keyed by provider ID")
    }

    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
        let mut builder = CatalogBuilder {
            models: HashMap::new(),
            bare_priorities: HashMap::new(),
        };
        while let Some(provider_id) = map.next_key::<String>()? {
            map.next_value_seed(ModelsDevProviderSeed {
                provider_id: &provider_id,
                builder: &mut builder,
            })?;
        }
        Ok(builder.models)
    }
}

/// Streams and deserializes a `models.dev/api.json` payload directly into integer nanodollar/1M
/// pricing entries without building an intermediate `serde_json::Value` DOM tree.
pub fn parse_models_dev_pricing_json(
    bytes: &[u8],
) -> Result<HashMap<String, ModelPricingEntry>, String> {
    let mut de = serde_json::Deserializer::from_slice(bytes);
    let models = de
        .deserialize_map(ModelsDevCatalogVisitor)
        .map_err(|e| format!("Invalid pricing catalog JSON: {e}"))?;
    de.end()
        .map_err(|e| format!("Invalid trailing bytes in pricing catalog JSON: {e}"))?;
    if models.is_empty() {
        return Err("Pricing catalog contained no valid priced models".into());
    }
    Ok(models)
}
