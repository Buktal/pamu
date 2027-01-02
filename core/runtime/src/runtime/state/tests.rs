//! Unit tests for runtime state helpers, including provider-facing `pamu-quote` projection.

use super::prompt_quotes::project_prompt_quotes_for_provider;

#[test]
fn plain_prompt_without_quote_block_is_unchanged() {
    let raw = "Explain how the runtime queues turns.";
    assert_eq!(project_prompt_quotes_for_provider(raw), raw);
}

#[test]
fn malformed_quote_json_is_left_untouched() {
    let raw = "Inspect this\n\n```pamu-quote\n{not-json}\n```";
    assert_eq!(project_prompt_quotes_for_provider(raw), raw);
}

#[test]
fn web_element_quote_projects_structured_context_and_strips_raw_json() {
    let raw = concat!(
        "Tighten the spacing on this button\n\n",
        "```pamu-quote\n",
        r#"[{"text":"Submit","sourceKind":"web","webElement":{"pageUrl":"http://localhost:5173/app","pageTitle":"Demo App","selector":"button#submit","tagName":"button","elementId":"submit","classes":["primary","lg"],"role":"button","ariaLabel":"Submit form","outerHtmlPreview":"<button id=\"submit\">Submit</button>","rect":{"x":12.4,"y":24.6,"width":120.2,"height":36.8},"computedStyle":{"color":"rgb(255, 255, 255)","backgroundColor":"rgb(0, 102, 255)","fontSize":"14px","fontFamily":"Inter"}}}]"#,
        "\n```"
    );
    let projected = project_prompt_quotes_for_provider(raw);
    assert!(projected.starts_with("Tighten the spacing on this button\n\n<attached_context>\n"));
    assert!(!projected.contains("```pamu-quote"));
    assert!(projected.contains("<web_element>"));
    assert!(projected.contains("Tag: <button>#submit.primary.lg"));
    assert!(projected.contains("Selector: button#submit"));
    assert!(projected.contains("Page: Demo App (http://localhost:5173/app)"));
    assert!(projected.contains("Role: button"));
    assert!(projected.contains("Aria-Label: Submit form"));
    assert!(projected.contains("Bounds: 120x37 at (12, 25)"));
    assert!(projected.contains(
        "Computed-Style: font=14px Inter; color=rgb(255, 255, 255); background=rgb(0, 102, 255)"
    ));
    assert!(projected.contains("Visible-Text: Submit"));
    assert!(projected.contains("HTML: <button id=\"submit\">Submit</button>"));
    assert!(projected.ends_with("</web_element>\n</attached_context>"));
}

#[test]
fn quote_only_turn_with_web_pptx_and_file_quotes_emits_no_leading_blank_lines() {
    let raw = concat!(
        "```pamu-quote\n",
        r##"[{"text":"button#go","sourceKind":"web","webElement":{"pageUrl":"http://127.0.0.1:3000","pageTitle":"","selector":"button#go","tagName":"button","classes":[],"outerHtmlPreview":"","rect":{"x":0,"y":0,"width":80,"height":32},"computedStyle":{"color":"#000","backgroundColor":"#fff","fontSize":"13px","fontFamily":"sans-serif"}}},{"text":"Quarterly revenue grew 12%","sourceKind":"pptx","path":"deck.pptx","pptxElement":{"slideNumber":3,"slidePart":"ppt/slides/slide3.xml","nodeId":"sp-4","nodeName":"Summary Box","nodeType":"table-cell","rowIndex":1,"cellIndex":2,"bounds":{"x":10,"y":20,"width":300,"height":90},"comment":"Highlight YoY delta"}},{"text":"const x = 1;","sourceKind":"file","path":"src/a\"b.ts"}]"##,
        "\n```"
    );
    let projected = project_prompt_quotes_for_provider(raw);
    assert!(projected.starts_with("<attached_context>\n<web_element>"));
    assert!(!projected.contains("Visible-Text:"));
    assert!(!projected.contains("HTML:"));
    assert!(projected.contains("<pptx_element>"));
    assert!(projected.contains("File: deck.pptx"));
    assert!(projected.contains("Slide: 3 (ppt/slides/slide3.xml)"));
    assert!(projected.contains("Node: table-cell #sp-4 \"Summary Box\" [row 2, col 3]"));
    assert!(projected.contains("Note: Highlight YoY delta"));
    assert!(projected.contains("Excerpt: Quarterly revenue grew 12%"));
    assert!(projected.contains(
        "<quoted_context source=\"file\" path=\"src/a&quot;b.ts\">\nconst x = 1;\n</quoted_context>"
    ));
    assert!(projected.ends_with("</attached_context>"));
}

#[test]
fn earlier_markdown_code_block_is_preserved_alongside_trailing_quote() {
    let raw = concat!(
        "Check this snippet:\n\n```ts\nconsole.log(1);\n```\n\n",
        "```pamu-quote\n",
        r#"[{"text":"Prior answer","sourceKind":"assistant"}]"#,
        "\n```"
    );
    let projected = project_prompt_quotes_for_provider(raw);
    assert!(projected.starts_with("Check this snippet:\n\n```ts\nconsole.log(1);\n```"));
    assert!(
        projected
            .contains("<quoted_context source=\"assistant\">\nPrior answer\n</quoted_context>")
    );
    assert!(!projected.contains("```pamu-quote"));
}

#[test]
fn quote_text_neutralizes_reserved_closing_tags_case_insensitively() {
    let raw = concat!(
        "Check this text\n\n",
        "```pamu-quote\n",
        r#"[{"text":"a </quoted_context> b </ATTACHED_CONTEXT > c <div>keep</div>","sourceKind":"file","path":"note.md"}]"#,
        "\n```"
    );
    let projected = project_prompt_quotes_for_provider(raw);
    assert!(projected.contains("&lt;/quoted_context>"));
    assert!(projected.contains("&lt;/ATTACHED_CONTEXT >"));
    assert!(projected.contains("<div>keep</div>"));
    assert_eq!(projected.matches("</quoted_context>").count(), 1);
    assert_eq!(projected.matches("</attached_context>").count(), 1);
}

#[test]
fn web_and_pptx_quote_bodies_neutralize_reserved_closing_tags() {
    let raw = concat!(
        "Inspect elements\n\n",
        "```pamu-quote\n",
        r##"[{"text":"ok","sourceKind":"web","webElement":{"pageUrl":"http://localhost","pageTitle":"</attached_context>","selector":"div","tagName":"div","classes":[],"outerHtmlPreview":"</div></web_element></attached_context>","rect":{"x":0,"y":0,"width":10,"height":10},"computedStyle":{"color":"#000","backgroundColor":"#fff","fontSize":"12px","fontFamily":"sans-serif"}}},{"text":"body </pptx_element>","sourceKind":"pptx","path":"deck.pptx","pptxElement":{"slideNumber":1,"slidePart":"ppt/slides/slide1.xml","nodeId":"n1","nodeName":"Box","nodeType":"shape","bounds":{"x":0,"y":0,"width":20,"height":20},"comment":"</ATTACHED_CONTEXT >"}}]"##,
        "\n```"
    );
    let projected = project_prompt_quotes_for_provider(raw);
    assert!(projected.contains("&lt;/web_element>"));
    assert!(projected.contains("&lt;/pptx_element>"));
    assert!(projected.contains("&lt;/attached_context>"));
    assert!(projected.contains("&lt;/ATTACHED_CONTEXT >"));
    assert_eq!(projected.matches("</web_element>").count(), 1);
    assert_eq!(projected.matches("</pptx_element>").count(), 1);
    assert_eq!(projected.matches("</attached_context>").count(), 1);
}

#[test]
fn discovered_skill_enabled_predicate_enforces_user_global_workspace_and_invocable_flags() {
    use std::collections::BTreeSet;

    use crate::{
        extensions::{SkillEntry, SkillScope},
        runtime::commands::turn_skills::is_discovered_skill_enabled,
    };

    let make =
        |name: &str, scope: SkillScope, user_invocable: bool, disabled_ws: bool| SkillEntry {
            id: name.into(),
            name: name.into(),
            description: String::new(),
            description_truncated: false,
            scope,
            source_label: String::new(),
            display_path: None,
            relative_path: None,
            workspace_id: None,
            shadowed_by_workspace: false,
            shadows_user_global: false,
            disabled_in_workspace: disabled_ws,
            user_invocable,
            user_invocation_only: false,
            recognized_by: vec!["claude".into()],
            canonical_slug: None,
            managed_by_pamu: false,
            sync_conflicts: Vec::new(),
        };
    let disabled_user = BTreeSet::from(["deploy".to_string()]);
    assert!(!is_discovered_skill_enabled(
        &make("Deploy", SkillScope::UserGlobal, true, false),
        &disabled_user
    ));
    assert!(is_discovered_skill_enabled(
        &make("Deploy", SkillScope::Workspace, true, false),
        &disabled_user
    ));
    assert!(!is_discovered_skill_enabled(
        &make("Deploy", SkillScope::Workspace, true, true),
        &disabled_user
    ));
    assert!(!is_discovered_skill_enabled(
        &make("Hidden", SkillScope::Workspace, false, false),
        &disabled_user
    ));
}
