//! Codex app-server interactive approval and question mapping to Pamu `Interaction` replies.

use std::collections::BTreeMap;

use serde_json::{Value, json};

use pamu_adapter_support::session;
use pamu_provider_api::{Interaction, InteractionReply, Question, QuestionAnswer};

pub(super) struct PendingRequest {
    pub native_id: Value,
    kind: PendingKind,
}

enum PendingKind {
    Approval { dismiss: Option<String> },
    Question { questions: Vec<Question> },
}

pub(super) fn decode(
    native_id: Value,
    method: &str,
    params: &Value,
) -> Option<(Interaction, PendingRequest)> {
    let (interaction, kind) = match method {
        "item/commandExecution/requestApproval" => {
            approval("Command", params["command"].as_str(), params)?
        }
        "item/fileChange/requestApproval" => {
            approval("File change", params["grantRoot"].as_str(), params)?
        }
        "item/tool/requestUserInput" => question(params)?,
        _ => return None,
    };
    Some((interaction, PendingRequest { native_id, kind }))
}

fn approval(
    title: &str,
    action: Option<&str>,
    params: &Value,
) -> Option<(Interaction, PendingKind)> {
    let decisions = params["availableDecisions"]
        .as_array()
        .map(|values| values.iter().filter_map(Value::as_str).collect::<Vec<_>>())
        .unwrap_or_else(|| vec!["accept", "decline", "cancel"]);
    let options: Vec<_> = decisions
        .iter()
        .filter_map(|id| {
            let label = match *id {
                "accept" => "Allow once",
                "acceptForSession" => "Allow for session",
                "decline" => "Decline",
                "cancel" => "Cancel",
                _ => return None,
            };
            Some(session::option(id, label, None))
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
    let dismiss = ["decline", "cancel"]
        .into_iter()
        .find(|id| decisions.contains(id))
        .map(str::to_string);
    Some((
        Interaction::Approval {
            title: title.into(),
            detail,
            options,
        },
        PendingKind::Approval { dismiss },
    ))
}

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
    pub fn result(&self, reply: InteractionReply) -> Option<Value> {
        match (&self.kind, reply) {
            (PendingKind::Approval { .. }, InteractionReply::Choose { option_id }) => {
                Some(json!({ "decision": option_id }))
            }
            (PendingKind::Approval { dismiss }, InteractionReply::Dismiss) => dismiss
                .as_ref()
                .map(|decision| json!({ "decision": decision })),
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
