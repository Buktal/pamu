//! OpenCode 2.x interactive approval (`permission.asked`) and structured form (`form.created`)
//! translation and reply delivery.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

use reqwest::Method;
use serde_json::{Value, json};

use super::http::Endpoint;
use pamu_adapter_support::{
    policy::{PermissionDecision, PermissionGate, ToolAccessKind, WorkspaceScope},
    session,
};
use pamu_provider_api::{
    Interaction, InteractionOption, InteractionOptionKind, InteractionReply, PermissionMode,
    Question, QuestionAnswer,
};

/// Pending native OpenCode 2.x permission or form request awaiting a user reply.
pub(crate) struct PendingRequest {
    pub(crate) id: String,
    pub(crate) target_session_id: String,
    kind: Kind,
}

enum Kind {
    Permission,
    Form(Vec<Question>),
}

/// Decodes an OpenCode 2.x `permission.asked` event into an approval interaction.
pub(crate) fn decode_permission(
    target_session_id: &str,
    data: &Value,
) -> Option<(Interaction, PendingRequest)> {
    let id = data["id"].as_str()?.trim();
    if id.is_empty() {
        return None;
    }
    let action = data["action"].as_str().unwrap_or("Tool call");
    let resources = extract_resources(data);
    let detail = resources.join("\n");
    let mut options = vec![session::option_with_kind(
        "once",
        "Allow once",
        None,
        InteractionOptionKind::AllowOnce,
    )];
    if data["save"]
        .as_array()
        .is_some_and(|items| !items.is_empty())
    {
        options.push(session::option_with_kind(
            "always",
            "Allow for session",
            None,
            InteractionOptionKind::AllowAlways,
        ));
    }
    options.push(session::option_with_kind(
        "reject",
        "Reject",
        None,
        InteractionOptionKind::DenyOnce,
    ));

    let command =
        if pamu_provider_api::classify_tool_kind(action) == pamu_provider_api::ToolKind::Command {
            pamu_adapter_support::tools::extract_command_from_input(data).or_else(|| {
                let mut non_empty = resources
                    .iter()
                    .map(|item| item.trim())
                    .filter(|item| !item.is_empty());
                let first = non_empty.next()?;
                if non_empty.next().is_some() || first.contains('\n') || first.contains('\r') {
                    return None;
                }
                Some(first.to_string())
            })
        } else {
            None
        };
    let interaction = Interaction::Approval {
        title: action.into(),
        detail,
        options,
        command,
        url: None,
        redacted_field_count: 0,
    };
    Some((
        interaction,
        PendingRequest {
            id: id.into(),
            target_session_id: target_session_id.into(),
            kind: Kind::Permission,
        },
    ))
}

/// Decodes an OpenCode 2.x `form.created` event into a structured question interaction.
pub(crate) fn decode_form(
    target_session_id: &str,
    data: &Value,
) -> Option<(Interaction, PendingRequest)> {
    let form = &data["form"];
    let id = form["id"].as_str()?.trim();
    if id.is_empty() {
        return None;
    }
    let questions = form["fields"]
        .as_array()?
        .iter()
        .map(|item| {
            let choices = decode_options(&item["options"]);
            let multiple = matches!(item["type"].as_str(), Some("array" | "multiselect"))
                || item["multiple"].as_bool().unwrap_or(false);
            Some(Question {
                id: item["key"].as_str()?.into(),
                prompt: item["description"]
                    .as_str()
                    .or_else(|| item["title"].as_str())?
                    .into(),
                allows_text: item["custom"].as_bool().unwrap_or(choices.is_empty()),
                options: choices,
                multiple,
                sensitive: false,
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
        PendingRequest {
            id: id.into(),
            target_session_id: target_session_id.into(),
            kind: Kind::Form(questions),
        },
    ))
}

/// Extracts string resource patterns/paths from a `permission.asked` payload.
pub(crate) fn extract_resources(data: &Value) -> Vec<String> {
    data["resources"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(ToOwned::to_owned)
        .collect()
}

/// Sends a direct OpenCode 2.x permission reply (`once`, `always`, or `reject` with optional message).
pub(crate) async fn reply_permission(
    api: &Endpoint,
    session_id: &str,
    request_id: &str,
    decision: &str,
    message: Option<&str>,
) -> Result<(), String> {
    let mut body = json!({ "decision": decision });
    if let Some(msg) = message.filter(|m| !m.is_empty()) {
        body["message"] = json!(msg);
    }
    api.call(
        Method::POST,
        &[
            "api",
            "session",
            session_id,
            "permission",
            request_id,
            "reply",
        ],
        Some(body),
    )
    .await?;
    Ok(())
}

/// Delivers a user's `InteractionReply` for a pending OpenCode 2.x permission or form request.
pub(crate) async fn reply(
    api: &Endpoint,
    session_id: &str,
    request: PendingRequest,
    reply: InteractionReply,
) -> Result<(), String> {
    let id = request.id.as_str();
    match request.kind {
        Kind::Permission => {
            let decision = match reply {
                InteractionReply::Choose { option_id } => match option_id.as_str() {
                    "once" | "always" | "reject" => option_id,
                    _ => "reject".into(),
                },
                _ => "reject".into(),
            };
            let message = (decision == "reject").then_some("The user declined this request.");
            reply_permission(api, session_id, id, &decision, message).await
        }
        Kind::Form(questions) => match reply {
            InteractionReply::Answer { mut answers } => {
                let answer = questions
                    .into_iter()
                    .filter_map(|question| {
                        let key = question.id;
                        let values = selected_values(answers.remove(&key));
                        let value = if question.multiple {
                            json!(values)
                        } else {
                            json!(values.into_iter().next()?)
                        };
                        Some((key, value))
                    })
                    .collect::<BTreeMap<_, _>>();
                api.call(
                    Method::POST,
                    &["api", "session", session_id, "form", id, "reply"],
                    Some(json!({ "answer": answer })),
                )
                .await?;
                Ok(())
            }
            _ => {
                api.call(
                    Method::DELETE,
                    &["api", "session", session_id, "form", id],
                    None,
                )
                .await?;
                Ok(())
            }
        },
    }
}

/// Decodes OpenCode 2.x form field choices into Pamu `InteractionOption` items.
fn decode_options(value: &Value) -> Vec<InteractionOption> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|choice| {
            let id = choice["value"].as_str()?;
            let label = choice["label"].as_str().unwrap_or(id);
            Some(session::option(id, label, choice["description"].as_str()))
        })
        .collect()
}

/// Normalizes a `QuestionAnswer` into a flat list of selected choice IDs or text strings.
fn selected_values(answer: Option<QuestionAnswer>) -> Vec<String> {
    match answer {
        Some(QuestionAnswer::Choices { option_ids }) => option_ids,
        Some(QuestionAnswer::Text { text }) => vec![text],
        None => Vec::new(),
    }
}

/// OpenCode 2.x read-only and user-question actions allowed in `PermissionMode::ReadOnly`.
const OPENCODE_READ_ONLY_RULE_ACTIONS: &[&str] = &[
    "read",
    "glob",
    "grep",
    "list",
    "lsp",
    "webfetch",
    "websearch",
    "codesearch",
    "question",
    "form",
    "todoread",
];

/// Builds OpenCode 2.x session `permissions` rule entries corresponding to `mode`.
/// Read-only uses a leading wildcard `ask` rule (never `deny`) so every tool stays visible in
/// the model schema while mutating built-in and external MCP tools emit `permission.asked` and
/// `evaluate_permission_asked` hard-rejects them; trailing `allow` rules permit read/question tools.
pub(crate) fn session_permission_rules(mode: PermissionMode) -> Value {
    match mode {
        PermissionMode::ReadOnly => {
            let mut rules = vec![json!({ "action": "*", "resource": "*", "effect": "ask" })];
            for action in OPENCODE_READ_ONLY_RULE_ACTIONS {
                rules.push(json!({ "action": action, "resource": "*", "effect": "allow" }));
            }
            Value::Array(rules)
        }
        PermissionMode::Ask => json!([
            { "action": "shell", "resource": "*", "effect": "ask" },
            { "action": "edit", "resource": "*", "effect": "ask" },
            { "action": "external_directory", "resource": "*", "effect": "ask" }
        ]),
        PermissionMode::AutoEdit => json!([
            { "action": "shell", "resource": "*", "effect": "ask" },
            { "action": "edit", "resource": "*", "effect": "allow" },
            { "action": "external_directory", "resource": "*", "effect": "ask" }
        ]),
        PermissionMode::FullAccess => json!([
            { "action": "*", "resource": "*", "effect": "allow" }
        ]),
    }
}

/// Evaluates an incoming `permission.asked` event against the active `PermissionMode` and workspace
/// via the shared `PermissionGate`.
pub(crate) fn evaluate_permission_asked(
    mode: PermissionMode,
    workspace: &Path,
    is_remote: bool,
    action: &str,
    resources: &[String],
) -> PermissionDecision {
    let lower = action.trim().to_ascii_lowercase();
    let access_kind = if OPENCODE_READ_ONLY_RULE_ACTIONS.contains(&lower.as_str())
        || matches!(
            lower.as_str(),
            "view" | "read_file" | "search" | "ls" | "find"
        ) {
        ToolAccessKind::ReadOnly
    } else if matches!(
        lower.as_str(),
        "edit" | "write" | "patch" | "apply_patch" | "edit_file" | "write_file" | "file_change"
    ) {
        ToolAccessKind::FileMutation
    } else {
        ToolAccessKind::Other
    };
    let scope = if is_remote {
        WorkspaceScope::Remote(workspace)
    } else {
        WorkspaceScope::Local(workspace)
    };
    let paths: Vec<PathBuf> = resources
        .iter()
        .map(|raw| PathBuf::from(raw.trim()))
        .collect();
    PermissionGate::new(mode, scope).evaluate(access_kind, &paths)
}
