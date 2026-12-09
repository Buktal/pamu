//! Shared interactive prompt contracts for provider approval dialogs, structured multi-question
//! prompts, user replies, and reply validation.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::{CONTRACTS_FILE, session_ops::SubagentOrigin};

// Selectable option displayed inside an approval or multiple-choice question interaction.
#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct InteractionOption {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
}

// One question prompt within a `Question` interaction request.
#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct Question {
    pub id: String,
    pub prompt: String,
    pub options: Vec<InteractionOption>,
    pub multiple: bool,
    pub allows_text: bool,
    #[serde(default)]
    pub sensitive: bool,
}

// Discriminated interaction payload representing either an approval prompt or a question form.
#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum Interaction {
    Approval {
        title: String,
        detail: String,
        options: Vec<InteractionOption>,
    },
    Question {
        questions: Vec<Question>,
    },
}

// Provider-emitted interaction request bound to a specific turn and correlation identifier.
#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct InteractionRequest {
    pub id: Uuid,
    pub turn_id: Uuid,
    #[serde(flatten)]
    pub interaction: Interaction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_origin: Option<SubagentOrigin>,
}

// User response to one question inside an `Interaction::Question` prompt.
#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum QuestionAnswer {
    Choices { option_ids: Vec<String> },
    Text { text: String },
}

// User reply sent back to a provider in response to an open `InteractionRequest`.
#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum InteractionReply {
    Choose {
        option_id: String,
    },
    Answer {
        answers: BTreeMap<String, QuestionAnswer>,
    },
    Dismiss,
}

impl Interaction {
    /// Validates that a reply matches the interaction: `Dismiss` always passes, approvals require
    /// a listed option, and questions require a valid answer for every question.
    pub fn accepts(&self, reply: &InteractionReply) -> bool {
        match (self, reply) {
            (_, InteractionReply::Dismiss) => true,
            (Self::Approval { options, .. }, InteractionReply::Choose { option_id }) => {
                options.iter().any(|option| option.id == *option_id)
            }
            (Self::Question { questions }, InteractionReply::Answer { answers }) => {
                answers.len() == questions.len()
                    && questions
                        .iter()
                        .all(|question| match answers.get(&question.id) {
                            Some(QuestionAnswer::Text { text }) => {
                                question.allows_text && !text.trim().is_empty()
                            }
                            Some(QuestionAnswer::Choices { option_ids }) => {
                                !option_ids.is_empty()
                                    && (question.multiple || option_ids.len() == 1)
                                    && option_ids.iter().all(|id| {
                                        question.options.iter().any(|option| &option.id == id)
                                    })
                            }
                            None => false,
                        })
            }
            _ => false,
        }
    }
}
