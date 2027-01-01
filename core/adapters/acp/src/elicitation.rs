//! Thin ACP v1 adapter over `pamu_adapter_support::elicitation`, converting typed ACP
//! `elicitation/create` requests (both `form` and validated `http`/`https` `url` modes) and
//! `CreateElicitationResponse` payloads to and from Pamu's unified interaction model.

use std::collections::BTreeMap;

use agent_client_protocol::v1::schema::{
    CreateElicitationRequest, CreateElicitationResponse, ElicitationAcceptAction,
    ElicitationAction, ElicitationContentValue, ElicitationMode, ElicitationPropertySchema,
};
use pamu_adapter_support::elicitation::{
    build_json_elicitation_content, build_url_elicitation_interaction,
    parse_json_schema_elicitation_form,
};
use pamu_provider_api::{Interaction, InteractionReply};
use serde_json::Value;

pub(crate) use pamu_adapter_support::elicitation::ElicitationFormSpec;

/// Tracked elicitation mode awaiting a desktop user reply on an active ACP turn.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum ElicitationSpec {
    Form(ElicitationFormSpec),
    Url,
}

/// Converts an ACP `elicitation/create` request (`form` or validated `http`/`https` `url` mode)
/// into a Pamu `Interaction` and reply spec. Returns `None` for unsupported modes, invalid URLs,
/// or unsupported schemas so the caller immediately responds with `ElicitationAction::Decline`.
pub(crate) fn parse_elicitation(
    request: &CreateElicitationRequest,
) -> Option<(Interaction, ElicitationSpec)> {
    match &request.mode {
        ElicitationMode::Form(form) => {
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
            let (interaction, spec) =
                parse_json_schema_elicitation_form(&request.message, &schema_json)?;
            Some((interaction, ElicitationSpec::Form(spec)))
        }
        ElicitationMode::Url(url_mode) => {
            let interaction =
                build_url_elicitation_interaction(None, &request.message, &url_mode.url)?;
            Some((interaction, ElicitationSpec::Url))
        }
        _ => None,
    }
}

/// Converts a user's `InteractionReply` into an ACP `CreateElicitationResponse` matching `spec`.
pub(crate) fn build_elicitation_response(
    spec: &ElicitationSpec,
    reply: InteractionReply,
) -> CreateElicitationResponse {
    match spec {
        ElicitationSpec::Url => match reply {
            InteractionReply::Choose { option_id } if option_id == "accept" => {
                CreateElicitationResponse::new(ElicitationAction::Accept(
                    ElicitationAcceptAction::new(),
                ))
            }
            InteractionReply::Choose { .. } => {
                CreateElicitationResponse::new(ElicitationAction::Decline)
            }
            InteractionReply::Dismiss => CreateElicitationResponse::new(ElicitationAction::Cancel),
            InteractionReply::Answer { .. } => {
                CreateElicitationResponse::new(ElicitationAction::Decline)
            }
        },
        ElicitationSpec::Form(form_spec) => {
            if matches!(reply, InteractionReply::Dismiss) {
                return CreateElicitationResponse::new(ElicitationAction::Cancel);
            }
            let Some(json_content) = build_json_elicitation_content(form_spec, reply) else {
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
    }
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
