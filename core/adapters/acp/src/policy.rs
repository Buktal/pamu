//! ACP v1 permission adapter delegating four-tier policy decisions and workspace containment
//! checks to `pamu_adapter_support::policy::PermissionGate`.

use std::path::{Path, PathBuf};

use agent_client_protocol::v1::schema::{
    self, PermissionOption, PermissionOptionKind, RequestPermissionOutcome,
    RequestPermissionRequest, RequestPermissionResponse, SelectedPermissionOutcome,
};
use pamu_adapter_support::policy::{
    PermissionDecision, PermissionGate, ToolAccessKind, WorkspaceScope, collect_input_paths,
};
use pamu_provider_api::{
    Interaction, InteractionOption, InteractionReply, PermissionMode, Question, QuestionAnswer,
};
use serde_json::Value;

/// Outcome of evaluating an ACP permission request on the client side.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum GateDecision {
    /// Respond immediately without opening a user interaction card.
    Respond(RequestPermissionResponse),
    /// Forward to the user as an interactive approval request.
    PromptUser,
}

/// Evaluates an incoming ACP `session/request_permission` request under `mode` and `workspace_root`.
pub(super) fn evaluate_permission_request(
    mode: PermissionMode,
    workspace_root: &Path,
    request: &RequestPermissionRequest,
) -> GateDecision {
    let fields = &request.tool_call.fields;
    let kind = fields.kind;
    let access_kind = map_acp_tool_access_kind(kind);

    // Pure read/search/think tool calls never mutate workspace files and are allowed in every mode.
    if access_kind == ToolAccessKind::ReadOnly {
        return auto_allow_or_prompt(&request.options);
    }

    // Check `ReadOnly` BEFORE user-choice prompts unless the request is strictly a non-mutating
    // question/choice prompt (no reject options, no file locations, no command/path payload).
    if is_user_choice_prompt(kind, &request.options, fields.raw_input.as_ref()) {
        if mode != PermissionMode::ReadOnly
            || is_safe_read_only_choice(fields.locations.as_deref(), fields.raw_input.as_ref())
        {
            return GateDecision::PromptUser;
        }
        return GateDecision::Respond(hard_reject_response(&request.options));
    }

    let targets = extract_target_paths(
        fields.locations.as_deref().unwrap_or(&[]),
        fields.raw_input.as_ref(),
    );
    let gate = PermissionGate::new(mode, WorkspaceScope::Local(workspace_root));
    match gate.evaluate(access_kind, &targets) {
        PermissionDecision::AutoAllow => auto_allow_or_prompt(&request.options),
        PermissionDecision::HardReject(_) => {
            GateDecision::Respond(hard_reject_response(&request.options))
        }
        PermissionDecision::PromptUser => GateDecision::PromptUser,
    }
}

/// Maps an ACP `ToolKind` onto the shared [`ToolAccessKind`] classification.
fn map_acp_tool_access_kind(kind: Option<schema::ToolKind>) -> ToolAccessKind {
    match kind {
        Some(schema::ToolKind::Read | schema::ToolKind::Search | schema::ToolKind::Think) => {
            ToolAccessKind::ReadOnly
        }
        Some(schema::ToolKind::Edit | schema::ToolKind::Delete | schema::ToolKind::Move) => {
            ToolAccessKind::FileMutation
        }
        _ => ToolAccessKind::Other,
    }
}

/// Collects all declared target file paths from ACP tool-call `locations` and `raw_input`.
fn extract_target_paths(
    locations: &[schema::ToolCallLocation],
    raw_input: Option<&Value>,
) -> Vec<PathBuf> {
    let mut targets: Vec<PathBuf> = locations.iter().map(|loc| loc.path.clone()).collect();
    if let Some(input) = raw_input {
        collect_input_paths(input, &mut targets);
    }
    targets
}

/// Returns whether a user-choice prompt carries no file locations or execution/mutation fields
/// so it is safe to show even in `PermissionMode::ReadOnly`.
fn is_safe_read_only_choice(
    locations: Option<&[schema::ToolCallLocation]>,
    raw_input: Option<&Value>,
) -> bool {
    if locations.is_some_and(|locs| !locs.is_empty()) {
        return false;
    }
    let Some(obj) = raw_input.and_then(Value::as_object) else {
        return true;
    };
    const MUTATING_KEYS: &[&str] = &[
        "command",
        "cmd",
        "path",
        "file_path",
        "filePath",
        "content",
        "patch",
        "diff",
        "script",
    ];
    !MUTATING_KEYS.iter().any(|key| obj.contains_key(*key))
}

/// Detects multi-option user choice prompts encoded as `Other` permission requests with no reject option.
pub(super) fn is_user_choice_prompt(
    kind: Option<schema::ToolKind>,
    options: &[PermissionOption],
    raw_input: Option<&Value>,
) -> bool {
    if !matches!(kind, Some(schema::ToolKind::Other) | None) {
        return false;
    }
    let has_reject = options.iter().any(|opt| {
        matches!(
            opt.kind,
            PermissionOptionKind::RejectOnce | PermissionOptionKind::RejectAlways
        )
    });
    if has_reject {
        return false;
    }
    if raw_input.is_some_and(|v| v.get("question").is_some() || v.get("questions").is_some()) {
        return true;
    }
    let allow_count = options
        .iter()
        .filter(|opt| {
            matches!(
                opt.kind,
                PermissionOptionKind::AllowOnce | PermissionOptionKind::AllowAlways
            )
        })
        .count();
    allow_count > 1
}

/// Selects the first allow option (`AllowOnce` preferred over `AllowAlways`), or falls back to prompting.
fn auto_allow_or_prompt(options: &[PermissionOption]) -> GateDecision {
    let chosen = options
        .iter()
        .find(|opt| opt.kind == PermissionOptionKind::AllowOnce)
        .or_else(|| {
            options
                .iter()
                .find(|opt| opt.kind == PermissionOptionKind::AllowAlways)
        });
    match chosen {
        Some(option) => GateDecision::Respond(RequestPermissionResponse::new(
            RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(
                option.option_id.clone(),
            )),
        )),
        None => GateDecision::PromptUser,
    }
}

/// Builds a deterministic rejection response (`RejectOnce` preferred, otherwise `Cancelled`).
fn hard_reject_response(options: &[PermissionOption]) -> RequestPermissionResponse {
    let chosen = options
        .iter()
        .find(|opt| opt.kind == PermissionOptionKind::RejectOnce)
        .or_else(|| {
            options
                .iter()
                .find(|opt| opt.kind == PermissionOptionKind::RejectAlways)
        });
    match chosen {
        Some(option) => RequestPermissionResponse::new(RequestPermissionOutcome::Selected(
            SelectedPermissionOutcome::new(option.option_id.clone()),
        )),
        None => RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled),
    }
}

/// Picks a read-only/plan session mode identifier from agent-advertised ACP session modes, if any.
pub fn pick_read_only_mode_id(mode_ids: &[String]) -> Option<String> {
    for candidate in ["read_only", "readonly", "read-only", "plan", "ask"] {
        if let Some(found) = mode_ids
            .iter()
            .find(|id| id.eq_ignore_ascii_case(candidate))
        {
            return Some(found.clone());
        }
    }
    mode_ids
        .iter()
        .find(|id| {
            let lower = id.to_ascii_lowercase();
            lower.contains("read") || lower.contains("plan")
        })
        .cloned()
}

/// Converts an ACP `RequestPermissionRequest` into either a structured single-select
/// `Interaction::Question` (with free-text disabled) or a standard `Interaction::Approval`.
pub(crate) fn build_acp_interaction(request: &RequestPermissionRequest) -> Interaction {
    let fields = &request.tool_call.fields;
    let options: Vec<InteractionOption> = request
        .options
        .iter()
        .map(|option| {
            let kind = match option.kind {
                PermissionOptionKind::AllowOnce => {
                    Some(pamu_provider_api::InteractionOptionKind::AllowOnce)
                }
                PermissionOptionKind::AllowAlways => {
                    Some(pamu_provider_api::InteractionOptionKind::AllowAlways)
                }
                PermissionOptionKind::RejectOnce => {
                    Some(pamu_provider_api::InteractionOptionKind::DenyOnce)
                }
                PermissionOptionKind::RejectAlways => {
                    Some(pamu_provider_api::InteractionOptionKind::DenyAlways)
                }
                _ => Some(pamu_provider_api::InteractionOptionKind::Other),
            };
            InteractionOption {
                id: option.option_id.to_string(),
                label: option.name.clone(),
                description: None,
                kind,
            }
        })
        .collect();

    if !options.is_empty()
        && is_user_choice_prompt(fields.kind, &request.options, fields.raw_input.as_ref())
    {
        let prompt = extract_question_prompt(fields.raw_input.as_ref())
            .or_else(|| fields.title.clone())
            .or_else(|| fields.name.clone())
            .unwrap_or_else(|| "Please select an option".into());
        return Interaction::Question {
            questions: vec![Question {
                id: "choice".into(),
                prompt,
                options,
                multiple: false,
                allows_text: false,
                sensitive: false,
                ..Question::default()
            }],
        };
    }

    let title = fields
        .title
        .clone()
        .or_else(|| fields.name.clone())
        .unwrap_or_else(|| "ACP tool call".into());
    let detail = fields
        .raw_input
        .as_ref()
        .map(|input| serde_json::to_string_pretty(input).unwrap_or_default())
        .unwrap_or_default();
    let command = if matches!(fields.kind, Some(schema::ToolKind::Execute)) {
        fields
            .raw_input
            .as_ref()
            .and_then(pamu_adapter_support::tools::extract_command_from_input)
    } else {
        None
    };
    Interaction::Approval {
        title,
        detail,
        options,
        command,
        url: None,
        redacted_field_count: 0,
    }
}

/// Extracts a human-readable question prompt from an ACP user-choice `raw_input` JSON payload.
fn extract_question_prompt(raw_input: Option<&Value>) -> Option<String> {
    let value = raw_input?;
    if let Some(direct) = value["question"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(direct.to_string());
    }
    value["questions"]
        .as_array()
        .and_then(|arr| arr.first())
        .and_then(|item| {
            item["question"]
                .as_str()
                .or_else(|| item["prompt"].as_str())
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

/// Constructs a cancelled ACP permission response.
pub(crate) fn cancelled_permission_response() -> RequestPermissionResponse {
    RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
}

/// Translates a Pamu `InteractionReply` back into an ACP `RequestPermissionResponse`.
pub(crate) fn build_permission_response(reply: InteractionReply) -> RequestPermissionResponse {
    let outcome = match reply {
        InteractionReply::Choose { option_id } => {
            RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(option_id))
        }
        InteractionReply::Answer { answers } => answers
            .into_values()
            .find_map(|answer| match answer {
                QuestionAnswer::Choices { option_ids } => option_ids.into_iter().next(),
                QuestionAnswer::Text { .. } => None,
            })
            .map(|option_id| {
                RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(option_id))
            })
            .unwrap_or(RequestPermissionOutcome::Cancelled),
        InteractionReply::Dismiss => RequestPermissionOutcome::Cancelled,
    };
    RequestPermissionResponse::new(outcome)
}
