//! Bidirectional mapping between Pi `extension_ui_request` / `extension_ui_response` frames
//! and Pamu's unified `Interaction` / `InteractionReply` contracts.

use serde_json::{Value, json};

use pamu_adapter_support::{session, tools::extract_command_from_input};
use pamu_provider_api::{
    Interaction, InteractionOptionKind, InteractionReply, Question, QuestionAnswer,
};

/// Returns whether a Pi `extension_ui_request` event requires an interactive user reply.
pub(super) fn is_interactive(event: &Value) -> bool {
    event["id"].is_string()
        && matches!(
            event["method"].as_str(),
            Some("confirm" | "select" | "input" | "editor")
        )
}

/// Decodes an interactive Pi `extension_ui_request` into a Pamu `Approval` or `Question`.
pub(super) fn decode(event: &Value) -> Interaction {
    let title = event["title"].as_str().unwrap_or("Pi needs your input");
    let detail = event["message"].as_str().unwrap_or_default();
    if event["method"] == "confirm" {
        let command = event["command"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                serde_json::from_str::<Value>(detail)
                    .ok()
                    .and_then(|parsed| extract_command_from_input(&parsed))
            });
        return Interaction::Approval {
            title: title.into(),
            detail: detail.into(),
            options: vec![
                session::option_with_kind("allow", "Allow", None, InteractionOptionKind::AllowOnce),
                session::option_with_kind("deny", "Deny", None, InteractionOptionKind::DenyOnce),
            ],
            command,
            url: None,
            redacted_field_count: 0,
        };
    }
    let choices = event["options"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|label| session::option(label, label, None))
        .collect();
    let prompt = if !detail.trim().is_empty() && detail.trim() != title.trim() {
        format!("{title}\n{detail}")
    } else {
        title.into()
    };
    Interaction::Question {
        questions: vec![Question {
            id: "answer".into(),
            prompt,
            options: choices,
            multiple: false,
            allows_text: event["method"] != "select",
            sensitive: false,
            ..Question::default()
        }],
    }
}

/// Builds a cancelled Pi `extension_ui_response` frame for an unanswered request ID.
pub(super) fn cancel(id: &Value) -> Value {
    json!({ "type": "extension_ui_response", "id": id, "cancelled": true })
}

/// Encodes a Pamu `InteractionReply` into the corresponding Pi `extension_ui_response` frame.
pub(super) fn response(id: &Value, reply: InteractionReply) -> Value {
    let mut response = match reply {
        InteractionReply::Choose { option_id } => json!({ "confirmed": option_id == "allow" }),
        InteractionReply::Answer { mut answers } => {
            let value = match answers.remove("answer") {
                Some(QuestionAnswer::Choices { option_ids }) => option_ids.into_iter().next(),
                Some(QuestionAnswer::Text { text }) => Some(text),
                None => None,
            };
            value
                .map(|value| json!({ "value": value }))
                .unwrap_or(json!({ "cancelled": true }))
        }
        InteractionReply::Dismiss => json!({ "cancelled": true }),
    };
    response["type"] = "extension_ui_response".into();
    response["id"] = id.clone();
    response
}
