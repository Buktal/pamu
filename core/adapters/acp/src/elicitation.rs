//! Thin ACP v1 adapter over `pamu_adapter_support::elicitation`, converting typed ACP
//! `elicitation/create` requests and `CreateElicitationResponse` payloads to and from JSON Schema.

use std::collections::BTreeMap;

use agent_client_protocol::v1::schema::{
    CreateElicitationRequest, CreateElicitationResponse, ElicitationAcceptAction,
    ElicitationAction, ElicitationContentValue, ElicitationMode, ElicitationPropertySchema,
};
use pamu_adapter_support::elicitation::{
    build_json_elicitation_content, parse_json_schema_elicitation_form,
};
use pamu_provider_api::{Interaction, InteractionReply};
use serde_json::Value;

pub(crate) use pamu_adapter_support::elicitation::ElicitationFormSpec;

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
    if schema.properties.values().any(|prop| {
        !matches!(
            prop,
            ElicitationPropertySchema::String(_)
                | ElicitationPropertySchema::Array(_)
                | ElicitationPropertySchema::Boolean(_)
                | ElicitationPropertySchema::Integer(_)
                | ElicitationPropertySchema::Number(_)
        )
    }) {
        return None;
    }
    let schema_json = serde_json::to_value(schema).ok()?;
    parse_json_schema_elicitation_form(&request.message, &schema_json)
}

/// Converts a user's `InteractionReply` into an ACP `CreateElicitationResponse` matching `spec`.
pub(crate) fn build_elicitation_response(
    spec: &ElicitationFormSpec,
    reply: InteractionReply,
) -> CreateElicitationResponse {
    let Some(json_content) = build_json_elicitation_content(spec, reply) else {
        return CreateElicitationResponse::new(ElicitationAction::Decline);
    };
    let mut content = BTreeMap::new();
    for (key, value) in json_content {
        let Some(typed) = json_value_to_elicitation_value(value) else {
            return CreateElicitationResponse::new(ElicitationAction::Decline);
        };
        content.insert(key, typed);
    }
    CreateElicitationResponse::new(ElicitationAction::Accept(
        ElicitationAcceptAction::new().content(content),
    ))
}

/// Builds an ACP cancelled elicitation response used on turn interruption or teardown.
pub(crate) fn cancelled_elicitation_response() -> CreateElicitationResponse {
    CreateElicitationResponse::new(ElicitationAction::Cancel)
}

/// Translates a typed JSON elicitation value produced by `pamu_adapter_support` into ACP schema form.
fn json_value_to_elicitation_value(value: Value) -> Option<ElicitationContentValue> {
    match value {
        Value::String(s) => Some(ElicitationContentValue::String(s)),
        Value::Bool(b) => Some(ElicitationContentValue::Boolean(b)),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Some(ElicitationContentValue::Integer(i))
            } else {
                n.as_f64().map(ElicitationContentValue::Number)
            }
        }
        Value::Array(items) => items
            .into_iter()
            .map(|item| match item {
                Value::String(s) => Some(s),
                _ => None,
            })
            .collect::<Option<Vec<_>>>()
            .map(ElicitationContentValue::StringArray),
        _ => None,
    }
}
