//! Shared MCP JSON-Schema form elicitation codec and URL validator reused across protocol
//! adapters (ACP `elicitation/create` and Codex `mcpServer/elicitation/request`).

use std::{collections::HashSet, fmt::Display};

use pamu_provider_api::{
    Interaction, InteractionOption, InteractionOptionKind, InteractionReply, Question,
    QuestionAnswer, QuestionTextFormat,
};
use serde_json::{Map, Value, json};

/// Upper bound on structured form questions accepted from a single MCP elicitation request.
pub const MAX_ELICITATION_QUESTIONS: usize = 32;

/// Typed backing metadata for one question inside an active MCP form elicitation request.
#[derive(Clone, Debug, PartialEq)]
pub enum ElicitationFieldKind {
    StringText,
    SingleChoice,
    MultiChoice {
        min_items: Option<u64>,
        max_items: Option<u64>,
    },
    Boolean,
    Integer {
        min: Option<i64>,
        max: Option<i64>,
    },
    Number {
        min: Option<f64>,
        max: Option<f64>,
    },
}

/// Ordered field mapping used to validate and serialize `InteractionReply::Answer` back into
/// typed JSON content matching the requested MCP elicitation JSON Schema.
#[derive(Clone, Debug, PartialEq)]
pub struct ElicitationFormSpec {
    pub fields: Vec<(String, ElicitationFieldKind, bool)>,
}

/// Validates a URL-mode MCP elicitation target, permitting only `http://` or `https://` with a host.
pub fn validate_elicitation_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    (matches!(parsed.scheme(), "http" | "https") && parsed.has_host()).then(|| parsed.to_string())
}

/// Builds a unified `Interaction::Approval` for a validated `http://`/`https://` URL-mode MCP
/// elicitation request reused across ACP, Codex, and Claude adapters.
pub fn build_url_elicitation_interaction(
    server_name: Option<&str>,
    message: &str,
    raw_url: &str,
) -> Option<Interaction> {
    let valid_url = validate_elicitation_url(raw_url)?;
    let trimmed_msg = message.trim();
    let title = server_name
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(|name| format!("MCP confirmation ({name})"))
        .unwrap_or_else(|| "MCP confirmation".to_string());
    let detail = if trimmed_msg.is_empty() {
        valid_url.clone()
    } else {
        format!("{trimmed_msg}\n{valid_url}")
    };
    let options = vec![
        InteractionOption {
            id: "accept".into(),
            label: "Allow".into(),
            description: None,
            kind: Some(InteractionOptionKind::AllowOnce),
        },
        InteractionOption {
            id: "decline".into(),
            label: "Decline".into(),
            description: None,
            kind: Some(InteractionOptionKind::DenyOnce),
        },
    ];
    Some(Interaction::Approval {
        title,
        detail,
        options,
        command: None,
        url: Some(valid_url),
        redacted_field_count: 0,
    })
}

/// Parses a JSON-Schema object (`properties`, `required`, optional `_meta.fieldOrder`) into a
/// Pamu `Interaction::Question` and typed `ElicitationFormSpec`.
pub fn parse_json_schema_elicitation_form(
    message: &str,
    schema: &Value,
) -> Option<(Interaction, ElicitationFormSpec)> {
    let props = schema.get("properties")?.as_object()?;
    if props.is_empty() || props.len() > MAX_ELICITATION_QUESTIONS {
        return None;
    }
    let required_keys: HashSet<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();

    let ordered_keys = resolve_json_field_order(schema, props);
    let header = message.trim();
    let mut questions = Vec::with_capacity(ordered_keys.len());
    let mut fields = Vec::with_capacity(ordered_keys.len());

    for (idx, key) in ordered_keys.into_iter().enumerate() {
        let property = props.get(&key)?.as_object()?;
        let intro = if idx == 0 && !header.is_empty() {
            Some(header)
        } else {
            None
        };
        let required = required_keys.contains(key.as_str());
        let (question, kind) = convert_json_property(&key, property, intro, required)?;
        let effective_required = question.required;
        questions.push(question);
        fields.push((key, kind, effective_required));
    }

    Some((
        Interaction::Question { questions },
        ElicitationFormSpec { fields },
    ))
}

/// Serializes an `InteractionReply` into a typed JSON object matching `spec`, returning `None`
/// on dismissal or validation failure.
pub fn build_json_elicitation_content(
    spec: &ElicitationFormSpec,
    reply: InteractionReply,
) -> Option<Map<String, Value>> {
    let InteractionReply::Answer { mut answers } = reply else {
        return None;
    };
    let mut content = Map::new();
    for (field_id, kind, required) in &spec.fields {
        let Some(answer) = answers.remove(field_id) else {
            if !*required {
                continue;
            }
            return None;
        };
        if !*required && is_empty_answer(&answer) {
            continue;
        }
        let value = convert_answer_value_json(kind, answer)?;
        content.insert(field_id.clone(), value);
    }
    Some(content)
}

/// Returns whether a supplied answer is empty and may be omitted for an optional field.
pub fn is_empty_answer(answer: &QuestionAnswer) -> bool {
    match answer {
        QuestionAnswer::Text { text } => text.trim().is_empty(),
        QuestionAnswer::Choices { option_ids } => option_ids.is_empty(),
    }
}

/// Converts one `QuestionAnswer` into its validated `serde_json::Value` according to `kind`.
pub fn convert_answer_value_json(
    kind: &ElicitationFieldKind,
    answer: QuestionAnswer,
) -> Option<Value> {
    match (kind, answer) {
        (ElicitationFieldKind::StringText, QuestionAnswer::Text { text }) => Some(json!(text)),
        (ElicitationFieldKind::SingleChoice, QuestionAnswer::Choices { mut option_ids }) => {
            if option_ids.len() != 1 {
                return None;
            }
            Some(json!(option_ids.remove(0)))
        }
        (
            ElicitationFieldKind::MultiChoice {
                min_items,
                max_items,
            },
            QuestionAnswer::Choices { option_ids },
        ) => {
            let mut seen = HashSet::with_capacity(option_ids.len());
            let deduped: Vec<String> = option_ids
                .into_iter()
                .filter(|id| seen.insert(id.clone()))
                .collect();
            let count = deduped.len() as u64;
            if min_items.is_some_and(|min| count < min) || max_items.is_some_and(|max| count > max)
            {
                return None;
            }
            Some(json!(deduped))
        }
        (ElicitationFieldKind::Boolean, QuestionAnswer::Choices { option_ids }) => {
            if option_ids.len() != 1 {
                return None;
            }
            match option_ids[0].as_str() {
                "true" => Some(json!(true)),
                "false" => Some(json!(false)),
                _ => None,
            }
        }
        (ElicitationFieldKind::Integer { min, max }, QuestionAnswer::Text { text }) => {
            let parsed = text.trim().parse::<i64>().ok()?;
            if min.is_some_and(|lo| parsed < lo) || max.is_some_and(|hi| parsed > hi) {
                return None;
            }
            Some(json!(parsed))
        }
        (ElicitationFieldKind::Number { min, max }, QuestionAnswer::Text { text }) => {
            let parsed = text.trim().parse::<f64>().ok()?;
            if !parsed.is_finite()
                || min.is_some_and(|lo| parsed < lo)
                || max.is_some_and(|hi| parsed > hi)
            {
                return None;
            }
            Some(json!(parsed))
        }
        _ => None,
    }
}

/// Computes deterministic display ordering: `_meta.fieldOrder`/`order`, then `required`, then remainder.
fn resolve_json_field_order(schema: &Value, props: &Map<String, Value>) -> Vec<String> {
    let mut seen = HashSet::with_capacity(props.len());
    let mut ordered = Vec::with_capacity(props.len());
    let mut push = |key: &str| {
        if props.contains_key(key) && seen.insert(key.to_string()) {
            ordered.push(key.to_string());
        }
    };
    if let Some(items) = schema
        .get("_meta")
        .and_then(|meta| meta.get("fieldOrder").or_else(|| meta.get("order")))
        .and_then(Value::as_array)
    {
        for item in items.iter().filter_map(Value::as_str) {
            push(item);
        }
    }
    if let Some(required) = schema.get("required").and_then(Value::as_array) {
        for key in required.iter().filter_map(Value::as_str) {
            push(key);
        }
    }
    for key in props.keys() {
        push(key);
    }
    ordered
}

/// Maps a supported JSON-Schema scalar/array type literal onto its canonical static label.
fn supported_property_type(raw: &str) -> Option<&'static str> {
    match raw {
        "string" => Some("string"),
        "boolean" => Some("boolean"),
        "integer" => Some("integer"),
        "number" => Some("number"),
        "array" => Some("array"),
        _ => None,
    }
}

/// Resolves a JSON-Schema `type` string or single-scalar/array + `"null"` union into
/// `(base_type, allows_null)`, rejecting multi-type, null-only, and non-nullable arrays.
fn resolve_property_type(raw_type: Option<&Value>) -> Option<(&'static str, bool)> {
    match raw_type? {
        Value::String(s) => supported_property_type(s).map(|t| (t, false)),
        Value::Array(items) => {
            let mut base_type: Option<&'static str> = None;
            let mut allows_null = false;
            for item in items {
                let s = item.as_str()?;
                if s == "null" {
                    allows_null = true;
                } else {
                    let supported = supported_property_type(s)?;
                    if base_type.is_some_and(|existing| existing != supported) {
                        return None;
                    }
                    base_type = Some(supported);
                }
            }
            if allows_null {
                base_type.map(|t| (t, true))
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Converts one JSON-Schema property entry into a Pamu `Question` and typed discriminator.
fn convert_json_property(
    key: &str,
    prop: &Map<String, Value>,
    intro: Option<&str>,
    required: bool,
) -> Option<(Question, ElicitationFieldKind)> {
    let title = prop.get("title").and_then(Value::as_str);
    let description = prop.get("description").and_then(Value::as_str);
    let sensitive = prop
        .get("_meta")
        .and_then(|m| m.get("sensitive"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let (prop_type, allows_null) = resolve_property_type(prop.get("type"))?;
    let effective_required = required && !allows_null;
    let prompt = format_field_prompt(key, title, description, intro, None);

    match prop_type {
        "string" => build_string_question(key, prompt, prop, sensitive, effective_required),
        "boolean" => Some(build_boolean_question(key, prompt, effective_required)),
        "integer" | "number" => {
            let hint = if prop_type == "integer" {
                format_bound_hint(
                    "",
                    prop.get("minimum").and_then(Value::as_i64),
                    prop.get("maximum").and_then(Value::as_i64),
                )
            } else {
                format_bound_hint(
                    "",
                    prop.get("minimum").and_then(Value::as_f64),
                    prop.get("maximum").and_then(Value::as_f64),
                )
            };
            let numeric_prompt =
                format_field_prompt(key, title, description, intro, hint.as_deref());
            Some(build_numeric_question(
                key,
                numeric_prompt,
                prop,
                prop_type,
                effective_required,
            ))
        }
        "array" => {
            let hint = format_bound_hint(
                "select ",
                prop.get("minItems").and_then(Value::as_u64),
                prop.get("maxItems").and_then(Value::as_u64),
            );
            let array_prompt = format_field_prompt(key, title, description, intro, hint.as_deref());
            build_array_question(key, array_prompt, prop, effective_required)
        }
        _ => None,
    }
}

/// Builds a free-text or single-choice string question from a JSON-Schema property,
/// declining properties that declare `enum`/`oneOf`/`anyOf` without any usable option.
fn build_string_question(
    key: &str,
    prompt: String,
    prop: &Map<String, Value>,
    sensitive: bool,
    required: bool,
) -> Option<(Question, ElicitationFieldKind)> {
    let declares_choices =
        prop.contains_key("enum") || prop.contains_key("oneOf") || prop.contains_key("anyOf");
    if let Some(options) = parse_choice_options(prop) {
        Some((
            Question {
                id: key.into(),
                prompt,
                options,
                multiple: false,
                allows_text: false,
                sensitive: false,
                required,
                ..Question::default()
            },
            ElicitationFieldKind::SingleChoice,
        ))
    } else if declares_choices {
        None
    } else {
        Some((
            Question {
                id: key.into(),
                prompt,
                options: Vec::new(),
                multiple: false,
                allows_text: true,
                sensitive,
                required,
                text_format: Some(QuestionTextFormat::Text),
                ..Question::default()
            },
            ElicitationFieldKind::StringText,
        ))
    }
}

/// Builds a Yes/No boolean choice question from a JSON-Schema property.
fn build_boolean_question(
    key: &str,
    prompt: String,
    required: bool,
) -> (Question, ElicitationFieldKind) {
    (
        Question {
            id: key.into(),
            prompt,
            options: vec![
                InteractionOption {
                    id: "true".into(),
                    label: "Yes".into(),
                    description: None,
                    kind: None,
                },
                InteractionOption {
                    id: "false".into(),
                    label: "No".into(),
                    description: None,
                    kind: None,
                },
            ],
            multiple: false,
            allows_text: false,
            sensitive: false,
            required,
            ..Question::default()
        },
        ElicitationFieldKind::Boolean,
    )
}

/// Builds an integer or floating-point text question with optional schema min/max constraints.
fn build_numeric_question(
    key: &str,
    prompt: String,
    prop: &Map<String, Value>,
    prop_type: &str,
    required: bool,
) -> (Question, ElicitationFieldKind) {
    if prop_type == "integer" {
        let min = prop.get("minimum").and_then(Value::as_i64);
        let max = prop.get("maximum").and_then(Value::as_i64);
        (
            Question {
                id: key.into(),
                prompt,
                options: Vec::new(),
                multiple: false,
                allows_text: true,
                sensitive: false,
                required,
                text_format: Some(QuestionTextFormat::Integer),
                min_value: min.map(|v| v as f64),
                max_value: max.map(|v| v as f64),
                ..Question::default()
            },
            ElicitationFieldKind::Integer { min, max },
        )
    } else {
        let min = prop.get("minimum").and_then(Value::as_f64);
        let max = prop.get("maximum").and_then(Value::as_f64);
        (
            Question {
                id: key.into(),
                prompt,
                options: Vec::new(),
                multiple: false,
                allows_text: true,
                sensitive: false,
                required,
                text_format: Some(QuestionTextFormat::Number),
                min_value: min,
                max_value: max,
                ..Question::default()
            },
            ElicitationFieldKind::Number { min, max },
        )
    }
}

/// Builds a multi-choice question from an array JSON-Schema property with enum/oneOf/anyOf items.
fn build_array_question(
    key: &str,
    prompt: String,
    prop: &Map<String, Value>,
    required: bool,
) -> Option<(Question, ElicitationFieldKind)> {
    let items = prop.get("items")?.as_object()?;
    let options = parse_choice_options(items)?;
    let min_items = prop.get("minItems").and_then(Value::as_u64);
    let max_items = prop.get("maxItems").and_then(Value::as_u64);
    Some((
        Question {
            id: key.into(),
            prompt,
            options,
            multiple: true,
            allows_text: false,
            sensitive: false,
            required,
            min_items: min_items.and_then(|v| u32::try_from(v).ok()),
            max_items: max_items.and_then(|v| u32::try_from(v).ok()),
            ..Question::default()
        },
        ElicitationFieldKind::MultiChoice {
            min_items,
            max_items,
        },
    ))
}

/// Extracts single- or multi-choice options from `oneOf`/`anyOf`/`enum` JSON-Schema keywords.
fn parse_choice_options(schema: &Map<String, Value>) -> Option<Vec<InteractionOption>> {
    if let Some(items) = schema
        .get("oneOf")
        .or_else(|| schema.get("anyOf"))
        .and_then(Value::as_array)
    {
        let options: Vec<InteractionOption> = items
            .iter()
            .filter_map(|item| {
                let obj = item.as_object()?;
                let id = obj.get("const").and_then(Value::as_str)?.to_string();
                let label = obj
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&id)
                    .to_string();
                let description = obj
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                Some(InteractionOption {
                    id,
                    label,
                    description,
                    kind: None,
                })
            })
            .collect();
        return (!options.is_empty()).then_some(options);
    }
    let enums = schema.get("enum").and_then(Value::as_array)?;
    let names = schema.get("enumNames").and_then(Value::as_array);
    let options: Vec<InteractionOption> = enums
        .iter()
        .enumerate()
        .filter_map(|(idx, val)| {
            let id = val.as_str()?.to_string();
            let label = names
                .and_then(|arr| arr.get(idx))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&id)
                .to_string();
            Some(InteractionOption {
                id,
                label,
                description: None,
                kind: None,
            })
        })
        .collect();
    (!options.is_empty()).then_some(options)
}

/// Composes a concise question prompt combining optional form intro, title/key, description, and range hint.
fn format_field_prompt(
    key: &str,
    title: Option<&str>,
    description: Option<&str>,
    intro: Option<&str>,
    range_hint: Option<&str>,
) -> String {
    let label = title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(key);
    let mut parts = Vec::with_capacity(4);
    if let Some(header) = intro.map(str::trim).filter(|s| !s.is_empty())
        && header != label
    {
        parts.push(header.to_string());
    }
    parts.push(label.to_string());
    if let Some(desc) = description.map(str::trim).filter(|s| !s.is_empty())
        && desc != label
    {
        parts.push(desc.to_string());
    }
    if let Some(hint) = range_hint.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(hint.to_string());
    }
    parts.join("\n")
}

/// Formats locale-neutral minimum/maximum constraints (`[min..max]`, `[>= min]`, `[<= max]`).
fn format_bound_hint<T: Display>(prefix: &str, min: Option<T>, max: Option<T>) -> Option<String> {
    match (min, max) {
        (Some(lo), Some(hi)) => Some(format!("[{prefix}{lo}..{hi}]")),
        (Some(lo), None) => Some(format!("[{prefix}>= {lo}]")),
        (None, Some(hi)) => Some(format!("[{prefix}<= {hi}]")),
        (None, None) => None,
    }
}
