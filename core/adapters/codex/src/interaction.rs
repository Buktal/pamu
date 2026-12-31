//! Codex app-server interactive approval, permissions approval, MCP elicitation, and question
//! mapping to Pamu `Interaction` replies.

use std::collections::BTreeMap;

use serde_json::{Value, json};

use pamu_adapter_support::{
    elicitation::{
        ElicitationFormSpec, build_json_elicitation_content, parse_json_schema_elicitation_form,
        validate_elicitation_url,
    },
    session,
};
use pamu_provider_api::{
    Interaction, InteractionOptionKind, InteractionReply, Question, QuestionAnswer,
};

pub(super) struct PendingRequest {
    pub native_id: Value,
    kind: PendingKind,
}

enum PendingKind {
    Approval { dismiss: Option<String> },
    PermissionsApproval { requested: Value },
    Question { questions: Vec<Question> },
    ElicitationForm { spec: ElicitationFormSpec },
    ElicitationUrl,
}

/// Decodes one Codex server reverse JSON-RPC request into a Pamu `Interaction` and reply tracker.
pub(super) fn decode(
    native_id: Value,
    method: &str,
    params: &Value,
) -> Option<(Interaction, PendingRequest)> {
    let (interaction, kind) = match method {
        "item/commandExecution/requestApproval" => {
            approval("Command", params["command"].as_str(), params, true)?
        }
        "item/fileChange/requestApproval" => {
            approval("File change", params["grantRoot"].as_str(), params, false)?
        }
        "item/permissions/requestApproval" => permissions_approval(params)?,
        "item/tool/requestUserInput" => question(params)?,
        "mcpServer/elicitation/request" => mcp_elicitation(params)?,
        _ => return None,
    };
    Some((interaction, PendingRequest { native_id, kind }))
}

/// Maps standard Codex command/file approvals into Pamu `Interaction::Approval`.
fn approval(
    title: &str,
    action: Option<&str>,
    params: &Value,
    is_command: bool,
) -> Option<(Interaction, PendingKind)> {
    let decisions = params["availableDecisions"]
        .as_array()
        .map(|values| values.iter().filter_map(Value::as_str).collect::<Vec<_>>())
        .unwrap_or_else(|| vec!["accept", "decline", "cancel"]);
    let options: Vec<_> = decisions
        .iter()
        .filter_map(|id| {
            let (label, kind) = match *id {
                "accept" => ("Allow once", InteractionOptionKind::AllowOnce),
                "acceptForSession" => ("Allow for session", InteractionOptionKind::AllowAlways),
                "decline" => ("Decline", InteractionOptionKind::DenyOnce),
                "cancel" => ("Cancel", InteractionOptionKind::DenyOnce),
                _ => return None,
            };
            Some(session::option_with_kind(id, label, None, kind))
        })
        .collect();
    if options.is_empty() {
        return None;
    }
    let detail = [params["reason"].as_str(), action]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join("\n");
    let command = is_command
        .then(|| {
            action
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
        .flatten();
    let dismiss = ["decline", "cancel"]
        .into_iter()
        .find(|id| decisions.contains(id))
        .map(str::to_string);
    Some((
        Interaction::Approval {
            title: title.into(),
            detail,
            options,
            command,
        },
        PendingKind::Approval { dismiss },
    ))
}

/// Maps `item/permissions/requestApproval` into Allow once / Allow for session / Decline choices.
fn permissions_approval(params: &Value) -> Option<(Interaction, PendingKind)> {
    let requested = params.get("permissions")?.clone();
    let detail = [
        params["reason"].as_str(),
        Some(&serde_json::to_string_pretty(&requested).unwrap_or_default()),
    ]
    .into_iter()
    .flatten()
    .filter(|s| !s.trim().is_empty())
    .collect::<Vec<_>>()
    .join("\n");
    let options = vec![
        session::option_with_kind("turn", "Allow once", None, InteractionOptionKind::AllowOnce),
        session::option_with_kind(
            "session",
            "Allow for session",
            None,
            InteractionOptionKind::AllowAlways,
        ),
        session::option_with_kind("decline", "Decline", None, InteractionOptionKind::DenyOnce),
    ];
    Some((
        Interaction::Approval {
            title: "Permissions request".into(),
            detail,
            options,
            command: None,
        },
        PendingKind::PermissionsApproval { requested },
    ))
}

/// Maps `mcpServer/elicitation/request` (form or validated `http`/`https` URL mode).
fn mcp_elicitation(params: &Value) -> Option<(Interaction, PendingKind)> {
    let mode = params["mode"].as_str().unwrap_or("form");
    let message = params["message"].as_str().unwrap_or("").trim();
    if mode.eq_ignore_ascii_case("url") {
        let raw_url = params["url"].as_str()?;
        let valid_url = validate_elicitation_url(raw_url)?;
        let detail = if message.is_empty() {
            valid_url
        } else {
            format!("{message}\n{valid_url}")
        };
        let options = vec![
            session::option_with_kind("accept", "Allow", None, InteractionOptionKind::AllowOnce),
            session::option_with_kind("decline", "Decline", None, InteractionOptionKind::DenyOnce),
        ];
        return Some((
            Interaction::Approval {
                title: "MCP confirmation".into(),
                detail,
                options,
                command: None,
            },
            PendingKind::ElicitationUrl,
        ));
    }
    let schema = params.get("requestedSchema")?;
    let (interaction, spec) = parse_json_schema_elicitation_form(message, schema)?;
    Some((interaction, PendingKind::ElicitationForm { spec }))
}

/// Maps Codex `item/tool/requestUserInput` prompts into a Pamu multi-question interaction.
fn question(params: &Value) -> Option<(Interaction, PendingKind)> {
    let questions = params["questions"]
        .as_array()?
        .iter()
        .map(|item| {
            let options: Vec<_> = item["options"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|option| {
                    let label = option["label"].as_str()?;
                    Some(session::option(
                        label,
                        label,
                        option["description"].as_str(),
                    ))
                })
                .collect();
            Some(Question {
                id: item["id"].as_str()?.into(),
                prompt: item["question"].as_str()?.into(),
                allows_text: item["isOther"].as_bool().unwrap_or_default() || options.is_empty(),
                sensitive: item["isSecret"].as_bool().unwrap_or_default(),
                options,
                multiple: false,
                ..Question::default()
            })
        })
        .collect::<Option<Vec<_>>>()?;
    if questions.is_empty() {
        return None;
    }
    Some((
        Interaction::Question {
            questions: questions.clone(),
        },
        PendingKind::Question { questions },
    ))
}

impl PendingRequest {
    /// Serializes a user's `InteractionReply` into the JSON-RPC result payload expected by Codex.
    pub fn result(&self, reply: InteractionReply) -> Option<Value> {
        match (&self.kind, reply) {
            (PendingKind::Approval { .. }, InteractionReply::Choose { option_id }) => {
                Some(json!({ "decision": option_id }))
            }
            (PendingKind::Approval { dismiss }, InteractionReply::Dismiss) => dismiss
                .as_ref()
                .map(|decision| json!({ "decision": decision })),
            (
                PendingKind::PermissionsApproval { requested },
                InteractionReply::Choose { option_id },
            ) => match option_id.as_str() {
                "turn" => Some(json!({ "permissions": requested, "scope": "turn" })),
                "session" => Some(json!({ "permissions": requested, "scope": "session" })),
                _ => Some(json!({ "permissions": {} })),
            },
            (PendingKind::PermissionsApproval { .. }, InteractionReply::Dismiss) => {
                Some(json!({ "permissions": {} }))
            }
            (PendingKind::ElicitationUrl, InteractionReply::Choose { option_id }) => {
                let action = if option_id == "accept" {
                    "accept"
                } else {
                    "decline"
                };
                Some(json!({ "action": action }))
            }
            (PendingKind::ElicitationUrl, InteractionReply::Dismiss) => {
                Some(json!({ "action": "cancel" }))
            }
            (PendingKind::ElicitationForm { spec }, reply) => match reply {
                InteractionReply::Dismiss => Some(json!({ "action": "cancel" })),
                other => match build_json_elicitation_content(spec, other) {
                    Some(content) => Some(json!({ "action": "accept", "content": content })),
                    None => Some(json!({ "action": "decline" })),
                },
            },
            (PendingKind::Question { .. }, InteractionReply::Dismiss) => {
                Some(json!({ "answers": {} }))
            }
            (PendingKind::Question { questions }, InteractionReply::Answer { mut answers }) => {
                let native = questions
                    .iter()
                    .map(|question| {
                        let value = match answers.remove(&question.id)? {
                            QuestionAnswer::Choices { option_ids } => option_ids,
                            QuestionAnswer::Text { text } => vec![text],
                        };
                        Some((question.id.clone(), json!({ "answers": value })))
                    })
                    .collect::<Option<BTreeMap<_, _>>>()?;
                Some(json!({ "answers": native }))
            }
            _ => None,
        }
    }
}
