//! Shared interactive prompt contracts for provider approval dialogs, structured multi-question
//! prompts, user replies, and reply validation.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::session_ops::SubagentOrigin;

// Semantic classification of an `InteractionOption` so policy checks never scrape localized labels.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum InteractionOptionKind {
    AllowOnce,
    AllowAlways,
    DenyOnce,
    DenyAlways,
    Other,
}

// Selectable option displayed inside an approval or multiple-choice question interaction.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct InteractionOption {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<InteractionOptionKind>,
}

// Expected textual input format for a free-text `Question` field.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum QuestionTextFormat {
    Text,
    Integer,
    Number,
}

/// Serde default helper marking `Question::required` as `true` when omitted by legacy payloads.
const fn default_question_required() -> bool {
    true
}

// One question prompt within a `Question` interaction request.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub id: String,
    pub prompt: String,
    pub options: Vec<InteractionOption>,
    pub multiple: bool,
    pub allows_text: bool,
    #[serde(default)]
    pub sensitive: bool,
    #[serde(default = "default_question_required")]
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_format: Option<QuestionTextFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_value: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_value: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_items: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_items: Option<u32>,
}

impl Default for Question {
    /// Constructs a required free-text-disabled default `Question` for ergonomic struct updates.
    fn default() -> Self {
        Self {
            id: String::new(),
            prompt: String::new(),
            options: Vec::new(),
            multiple: false,
            allows_text: false,
            sensitive: false,
            required: true,
            text_format: None,
            min_value: None,
            max_value: None,
            min_items: None,
            max_items: None,
        }
    }
}

impl Question {
    /// Validates one optional user answer against this question's schema constraints.
    pub fn accepts_answer(&self, answer: Option<&QuestionAnswer>) -> bool {
        match answer {
            None => !self.required,
            Some(QuestionAnswer::Text { text }) => {
                if !self.allows_text {
                    return false;
                }
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    return !self.required;
                }
                match self.text_format.unwrap_or(QuestionTextFormat::Text) {
                    QuestionTextFormat::Text => true,
                    QuestionTextFormat::Integer => trimmed.parse::<i64>().ok().is_some_and(|n| {
                        let as_f64 = n as f64;
                        self.min_value.is_none_or(|lo| as_f64 >= lo)
                            && self.max_value.is_none_or(|hi| as_f64 <= hi)
                    }),
                    QuestionTextFormat::Number => trimmed.parse::<f64>().ok().is_some_and(|n| {
                        n.is_finite()
                            && self.min_value.is_none_or(|lo| n >= lo)
                            && self.max_value.is_none_or(|hi| n <= hi)
                    }),
                }
            }
            Some(QuestionAnswer::Choices { option_ids }) => {
                if self.options.is_empty() {
                    return false;
                }
                if option_ids.is_empty() {
                    return !self.required && self.min_items.unwrap_or(0) == 0;
                }
                if !self.multiple && option_ids.len() != 1 {
                    return false;
                }
                if !option_ids
                    .iter()
                    .all(|id| self.options.iter().any(|option| &option.id == id))
                {
                    return false;
                }
                let unique_count = option_ids
                    .iter()
                    .collect::<std::collections::HashSet<_>>()
                    .len();
                if unique_count != option_ids.len() {
                    return false;
                }
                let count = unique_count as u32;
                self.min_items.is_none_or(|lo| count >= lo)
                    && self.max_items.is_none_or(|hi| count <= hi)
            }
        }
    }
}

/// Serde skip helper omitting `redacted_field_count` when zero.
const fn is_zero(value: &u32) -> bool {
    *value == 0
}

// Discriminated interaction payload representing either an approval prompt or a question form.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Interaction {
    Approval {
        title: String,
        detail: String,
        options: Vec<InteractionOption>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        command: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
        #[serde(default, skip_serializing_if = "is_zero")]
        redacted_field_count: u32,
    },
    Question {
        questions: Vec<Question>,
    },
}

// Provider-emitted interaction request bound to a specific turn, connection generation, and action ID.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct InteractionRequest {
    pub id: Uuid,
    pub turn_id: Uuid,
    #[serde(flatten)]
    pub interaction: Interaction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_origin: Option<SubagentOrigin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_id: Option<Uuid>,
}

// User response to one question inside an `Interaction::Question` prompt.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum QuestionAnswer {
    Choices { option_ids: Vec<String> },
    Text { text: String },
}

// User reply sent back to a provider in response to an open `InteractionRequest`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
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
    /// a listed option, and questions reject unknown keys while validating every question's schema.
    pub fn accepts(&self, reply: &InteractionReply) -> bool {
        match (self, reply) {
            (_, InteractionReply::Dismiss) => true,
            (Self::Approval { options, .. }, InteractionReply::Choose { option_id }) => {
                options.iter().any(|option| option.id == *option_id)
            }
            (Self::Question { questions }, InteractionReply::Answer { answers }) => {
                answers
                    .keys()
                    .all(|key| questions.iter().any(|question| &question.id == key))
                    && questions
                        .iter()
                        .all(|question| question.accepts_answer(answers.get(&question.id)))
            }
            _ => false,
        }
    }
}
