//! Translation between ACP v1 `elicitation/create` form schemas and Pamu multi-question
//! interactions, preserving deterministic question ordering and typed response serialization.

use std::{
    collections::{BTreeMap, HashSet},
    fmt::Display,
};

use agent_client_protocol::v1::schema::{
    CreateElicitationRequest, CreateElicitationResponse, ElicitationAcceptAction,
    ElicitationAction, ElicitationContentValue, ElicitationMode, ElicitationPropertySchema,
    ElicitationSchema, EnumOption, MultiSelectItems,
};
use pamu_provider_api::{
    Interaction, InteractionOption, InteractionReply, Question, QuestionAnswer, QuestionTextFormat,
};

/// Upper bound on structured form questions accepted from a single ACP `elicitation/create` request.
pub(crate) const MAX_ELICITATION_QUESTIONS: usize = 32;

/// Typed backing metadata for one question inside an active ACP form elicitation request.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum ElicitationFieldKind {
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
/// an ACP `CreateElicitationResponse` payload matching the requested JSON Schema types.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ElicitationFormSpec {
    pub(crate) fields: Vec<(String, ElicitationFieldKind, bool)>,
}

/// Converts an ACP `elicitation/create` request into a Pamu `Interaction::Question` and field spec.
/// Returns `None` for non-form modes, empty/oversized schemas, or unsupported property schemas so
/// the caller immediately responds with `ElicitationAction::Decline`.
pub(crate) fn parse_elicitation_form(
    request: &CreateElicitationRequest,
) -> Option<(Interaction, ElicitationFormSpec)> {
    let ElicitationMode::Form(form) = &request.mode else {
        return None;
    };
    let schema = &form.requested_schema;
    if schema.properties.is_empty() || schema.properties.len() > MAX_ELICITATION_QUESTIONS {
        return None;
    }

    let ordered_keys = resolve_field_order(schema);
    let required_keys: HashSet<&str> = schema
        .required
        .as_ref()
        .map(|list| list.iter().map(String::as_str).collect())
        .unwrap_or_default();
    let total_fields = ordered_keys.len();
    let header_message = request.message.trim();
    let mut questions = Vec::with_capacity(total_fields);
    let mut fields = Vec::with_capacity(total_fields);

    for (idx, key) in ordered_keys.into_iter().enumerate() {
        let property = schema.properties.get(&key)?;
        let form_intro = if idx == 0 && !header_message.is_empty() {
            Some(header_message)
        } else {
            None
        };
        let required = required_keys.contains(key.as_str());
        let (question, kind) = convert_property_to_question(&key, property, form_intro, required)?;
        questions.push(question);
        fields.push((key, kind, required));
    }

    Some((
        Interaction::Question { questions },
        ElicitationFormSpec { fields },
    ))
}

/// Returns whether a supplied answer is empty and should be omitted for an optional schema field.
fn is_empty_answer(answer: &QuestionAnswer) -> bool {
    match answer {
        QuestionAnswer::Text { text } => text.trim().is_empty(),
        QuestionAnswer::Choices { option_ids } => option_ids.is_empty(),
    }
}

/// Converts a user's `InteractionReply` into an ACP `CreateElicitationResponse` matching `spec`.
pub(crate) fn build_elicitation_response(
    spec: &ElicitationFormSpec,
    reply: InteractionReply,
) -> CreateElicitationResponse {
    let InteractionReply::Answer { mut answers } = reply else {
        return CreateElicitationResponse::new(ElicitationAction::Decline);
    };

    let mut content = BTreeMap::new();
    for (field_id, kind, required) in &spec.fields {
        let Some(answer) = answers.remove(field_id) else {
            if !*required {
                continue;
            }
            return CreateElicitationResponse::new(ElicitationAction::Decline);
        };
        if !*required && is_empty_answer(&answer) {
            continue;
        }
        let Some(value) = convert_answer_value(kind, answer) else {
            return CreateElicitationResponse::new(ElicitationAction::Decline);
        };
        content.insert(field_id.clone(), value);
    }

    CreateElicitationResponse::new(ElicitationAction::Accept(
        ElicitationAcceptAction::new().content(content),
    ))
}

/// Builds an ACP cancelled elicitation response used on turn interruption or teardown.
pub(crate) fn cancelled_elicitation_response() -> CreateElicitationResponse {
    CreateElicitationResponse::new(ElicitationAction::Cancel)
}

/// Computes deterministic display ordering: `_meta.fieldOrder`/`order`, then `required`, then remainder.
fn resolve_field_order(schema: &ElicitationSchema) -> Vec<String> {
    let mut seen = HashSet::with_capacity(schema.properties.len());
    let mut ordered = Vec::with_capacity(schema.properties.len());

    let push_if_present = |key: &str, seen: &mut HashSet<String>, out: &mut Vec<String>| {
        if schema.properties.contains_key(key) && seen.insert(key.to_string()) {
            out.push(key.to_string());
        }
    };

    if let Some(meta) = schema.meta.as_ref()
        && let Some(items) = meta
            .get("fieldOrder")
            .or_else(|| meta.get("order"))
            .and_then(serde_json::Value::as_array)
    {
        for item in items {
            if let Some(key) = item.as_str() {
                push_if_present(key, &mut seen, &mut ordered);
            }
        }
    }

    if let Some(required) = schema.required.as_ref() {
        for key in required {
            push_if_present(key, &mut seen, &mut ordered);
        }
    }

    for key in schema.properties.keys() {
        push_if_present(key, &mut seen, &mut ordered);
    }

    ordered
}

/// Maps one ACP elicitation property schema into a Pamu `Question` and typed response discriminator.
fn convert_property_to_question(
    key: &str,
    property: &ElicitationPropertySchema,
    form_intro: Option<&str>,
    required: bool,
) -> Option<(Question, ElicitationFieldKind)> {
    match property {
        ElicitationPropertySchema::String(schema) => {
            convert_string_property(key, schema, form_intro, required)
        }
        ElicitationPropertySchema::Array(schema) => {
            convert_array_property(key, schema, form_intro, required)
        }
        ElicitationPropertySchema::Boolean(schema) => {
            let prompt = format_field_prompt(
                key,
                schema.title.as_deref(),
                schema.description.as_deref(),
                form_intro,
                None,
            );
            Some((
                Question {
                    id: key.to_string(),
                    prompt,
                    options: vec![
                        InteractionOption {
                            id: "true".into(),
                            label: "Yes".into(),
                            description: None,
                        },
                        InteractionOption {
                            id: "false".into(),
                            label: "No".into(),
                            description: None,
                        },
                    ],
                    multiple: false,
                    allows_text: false,
                    sensitive: false,
                    required,
                    ..Question::default()
                },
                ElicitationFieldKind::Boolean,
            ))
        }
        ElicitationPropertySchema::Integer(schema) => numeric_question(
            key,
            schema.title.as_deref(),
            schema.description.as_deref(),
            form_intro,
            schema.minimum,
            schema.maximum,
            required,
            ElicitationFieldKind::Integer {
                min: schema.minimum,
                max: schema.maximum,
            },
        ),
        ElicitationPropertySchema::Number(schema) => numeric_question(
            key,
            schema.title.as_deref(),
            schema.description.as_deref(),
            form_intro,
            schema.minimum,
            schema.maximum,
            required,
            ElicitationFieldKind::Number {
                min: schema.minimum,
                max: schema.maximum,
            },
        ),
        _ => None,
    }
}

/// Builds one text-input numeric question paired with typed validation metadata and a neutral range hint.
#[expect(
    clippy::too_many_arguments,
    reason = "internal helper forwards explicit domain fields without an extra throwaway wrapper struct"
)]
fn numeric_question<T: Display>(
    key: &str,
    title: Option<&str>,
    description: Option<&str>,
    form_intro: Option<&str>,
    min: Option<T>,
    max: Option<T>,
    required: bool,
    kind: ElicitationFieldKind,
) -> Option<(Question, ElicitationFieldKind)> {
    let range_hint = format_bound_hint("", min, max);
    let prompt = format_field_prompt(key, title, description, form_intro, range_hint.as_deref());
    let (text_format, min_value, max_value) = match &kind {
        ElicitationFieldKind::Integer { min, max } => (
            Some(QuestionTextFormat::Integer),
            min.map(|v| v as f64),
            max.map(|v| v as f64),
        ),
        ElicitationFieldKind::Number { min, max } => (Some(QuestionTextFormat::Number), *min, *max),
        _ => (Some(QuestionTextFormat::Text), None, None),
    };
    Some((
        Question {
            id: key.to_string(),
            prompt,
            options: Vec::new(),
            multiple: false,
            allows_text: true,
            sensitive: false,
            required,
            text_format,
            min_value,
            max_value,
            ..Question::default()
        },
        kind,
    ))
}

/// Maps a string schema property into either a single-select choice or free-text `Question`.
fn convert_string_property(
    key: &str,
    schema: &agent_client_protocol::v1::schema::StringPropertySchema,
    form_intro: Option<&str>,
    required: bool,
) -> Option<(Question, ElicitationFieldKind)> {
    let prompt = format_field_prompt(
        key,
        schema.title.as_deref(),
        schema.description.as_deref(),
        form_intro,
        None,
    );
    let sensitive = schema
        .meta
        .as_ref()
        .and_then(|m| m.get("sensitive"))
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);

    if let Some(one_of) = schema.one_of.as_ref() {
        let options = map_titled_options(one_of)?;
        return Some((
            Question {
                id: key.to_string(),
                prompt,
                options,
                multiple: false,
                allows_text: false,
                sensitive: false,
                required,
                ..Question::default()
            },
            ElicitationFieldKind::SingleChoice,
        ));
    }

    if let Some(values) = schema.enum_values.as_ref() {
        if values.is_empty() {
            return None;
        }
        return Some((
            Question {
                id: key.to_string(),
                prompt,
                options: untitled_options(values),
                multiple: false,
                allows_text: false,
                sensitive: false,
                required,
                ..Question::default()
            },
            ElicitationFieldKind::SingleChoice,
        ));
    }

    Some((
        Question {
            id: key.to_string(),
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

/// Maps an array schema property into a multi-select `Question`, rejecting unknown item schemas.
fn convert_array_property(
    key: &str,
    schema: &agent_client_protocol::v1::schema::MultiSelectPropertySchema,
    form_intro: Option<&str>,
    required: bool,
) -> Option<(Question, ElicitationFieldKind)> {
    let options = match &schema.items {
        MultiSelectItems::Titled(titled) => map_titled_options(&titled.options)?,
        MultiSelectItems::String(items) => {
            if items.values.is_empty() {
                return None;
            }
            untitled_options(&items.values)
        }
        _ => return None,
    };
    let range_hint = format_bound_hint("select ", schema.min_items, schema.max_items);
    let prompt = format_field_prompt(
        key,
        schema.title.as_deref(),
        schema.description.as_deref(),
        form_intro,
        range_hint.as_deref(),
    );
    Some((
        Question {
            id: key.to_string(),
            prompt,
            options,
            multiple: true,
            allows_text: false,
            sensitive: false,
            required,
            min_items: schema.min_items.and_then(|v| u32::try_from(v).ok()),
            max_items: schema.max_items.and_then(|v| u32::try_from(v).ok()),
            ..Question::default()
        },
        ElicitationFieldKind::MultiChoice {
            min_items: schema.min_items,
            max_items: schema.max_items,
        },
    ))
}

/// Converts ACP titled enum options into `InteractionOption` items, returning `None` when empty.
fn map_titled_options(options: &[EnumOption]) -> Option<Vec<InteractionOption>> {
    if options.is_empty() {
        return None;
    }
    Some(
        options
            .iter()
            .map(|opt| InteractionOption {
                id: opt.value.clone(),
                label: if opt.title.trim().is_empty() {
                    opt.value.clone()
                } else {
                    opt.title.clone()
                },
                description: opt.description.clone(),
            })
            .collect(),
    )
}

/// Converts untitled string enum values into `InteractionOption` items preserving exact IDs.
fn untitled_options(values: &[String]) -> Vec<InteractionOption> {
    values
        .iter()
        .map(|val| InteractionOption {
            id: val.clone(),
            label: val.clone(),
            description: None,
        })
        .collect()
}

/// Builds a concise multi-line prompt string combining optional form intro, title, description, and range hint.
fn format_field_prompt(
    key: &str,
    title: Option<&str>,
    description: Option<&str>,
    form_intro: Option<&str>,
    range_hint: Option<&str>,
) -> String {
    let heading = title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(key);
    let mut parts: Vec<String> = Vec::new();
    if let Some(intro) = form_intro.map(str::trim).filter(|s| !s.is_empty())
        && intro != heading
    {
        parts.push(intro.to_string());
    }
    parts.push(heading.to_string());
    if let Some(desc) = description.map(str::trim).filter(|s| !s.is_empty())
        && desc != heading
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

/// Converts a single answered `QuestionAnswer` into a schema-typed `ElicitationContentValue`.
fn convert_answer_value(
    kind: &ElicitationFieldKind,
    answer: QuestionAnswer,
) -> Option<ElicitationContentValue> {
    match (kind, answer) {
        (ElicitationFieldKind::StringText, QuestionAnswer::Text { text }) => {
            Some(ElicitationContentValue::String(text))
        }
        (ElicitationFieldKind::SingleChoice, QuestionAnswer::Choices { mut option_ids }) => {
            if option_ids.len() != 1 {
                return None;
            }
            Some(ElicitationContentValue::String(option_ids.remove(0)))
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
            Some(ElicitationContentValue::StringArray(deduped))
        }
        (ElicitationFieldKind::Boolean, QuestionAnswer::Choices { option_ids }) => {
            if option_ids.len() != 1 {
                return None;
            }
            match option_ids[0].as_str() {
                "true" => Some(ElicitationContentValue::Boolean(true)),
                "false" => Some(ElicitationContentValue::Boolean(false)),
                _ => None,
            }
        }
        (ElicitationFieldKind::Integer { min, max }, QuestionAnswer::Text { text }) => {
            let parsed = text.trim().parse::<i64>().ok()?;
            if min.is_some_and(|lo| parsed < lo) || max.is_some_and(|hi| parsed > hi) {
                return None;
            }
            Some(ElicitationContentValue::Integer(parsed))
        }
        (ElicitationFieldKind::Number { min, max }, QuestionAnswer::Text { text }) => {
            let parsed = text.trim().parse::<f64>().ok()?;
            if !parsed.is_finite()
                || min.is_some_and(|lo| parsed < lo)
                || max.is_some_and(|hi| parsed > hi)
            {
                return None;
            }
            Some(ElicitationContentValue::Number(parsed))
        }
        _ => None,
    }
}
