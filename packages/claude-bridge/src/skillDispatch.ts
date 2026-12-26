/**
 * Compiles structured turn skill references into ordered Claude SDK user text blocks.
 * Claude Code expands `/<skillName> [args]` natively only when it opens the final text block,
 * so multi-skill turns rewrite earlier skills inline (or strip literal `$name` and emit explicit
 * path pointers for `userInvocationOnly` skills hidden from background auto-discovery) and split
 * before the last skill.
 *
 * Mirrored pointer wording source: `core/adapters/support/src/skills.rs`
 * (`format_invoked_skill_pointer`).
 */
import type { SkillReference } from "@pamu/contracts";

interface LocatedMention {
  skill: SkillReference;
  start: number;
  end: number;
}

const ASCII_WORD_CHAR = /[A-Za-z0-9_-]/;

// Checks whether a `$skillName` occurrence sits on safe token boundaries.
function isMentionBoundary(text: string, start: number, end: number): boolean {
  const prev = start > 0 ? text.charAt(start - 1) : "";
  const next = end < text.length ? text.charAt(end) : "";
  if (prev && ASCII_WORD_CHAR.test(prev)) return false;
  if (next && ASCII_WORD_CHAR.test(next)) return false;
  return true;
}

// Finds the last boundary-valid `$skillName` mention in `text` for one skill.
function findLastMention(
  text: string,
  skill: SkillReference,
): LocatedMention | null {
  const needle = `$${skill.name}`;
  let searchEnd = text.length;
  while (searchEnd >= needle.length) {
    const idx = text.lastIndexOf(needle, searchEnd - needle.length);
    if (idx < 0) return null;
    const end = idx + needle.length;
    if (isMentionBoundary(text, idx, end)) {
      return { skill, start: idx, end };
    }
    searchEnd = idx;
  }
  return null;
}

// Strips one matched `$skillName` span while collapsing adjacent horizontal spaces.
function stripMentionSpan(text: string, start: number, end: number): string {
  const before = text.slice(0, start);
  const after = text.slice(end);
  if (before.endsWith(" ") && after.startsWith(" ")) {
    return `${before}${after.slice(1)}`;
  }
  return `${before}${after}`;
}

// Formats a skill pointer matching `core/adapters/support/src/skills.rs`.
function formatInvokedSkillPointer(
  name: string,
  resolvedPath: string,
  explicit: boolean,
): string {
  return explicit
    ? `[User explicitly invoked skill "${name}": ${resolvedPath}]`
    : `[User invoked skill "${name}": ${resolvedPath}]`;
}

// Rewrites non-final `$skillName` mentions inline or strips them and emits path pointers.
function rewritePrecedingSkills(
  leadingText: string,
  preceding: readonly SkillReference[],
): string {
  let out = leadingText;
  const userOnlyNotes: string[] = [];
  for (const skill of preceding) {
    const mention = findLastMention(out, skill);
    if (skill.userInvocationOnly && skill.resolvedPath) {
      if (mention) {
        out = stripMentionSpan(out, mention.start, mention.end);
      }
      userOnlyNotes.push(
        formatInvokedSkillPointer(skill.name, skill.resolvedPath, true),
      );
      continue;
    }
    if (mention) {
      out = `${out.slice(0, mention.start)}/${skill.name}${out.slice(mention.end)}`;
    } else if (skill.resolvedPath) {
      userOnlyNotes.push(
        formatInvokedSkillPointer(skill.name, skill.resolvedPath, false),
      );
    }
  }
  const trimmed = out.trim();
  if (userOnlyNotes.length === 0) return trimmed;
  if (trimmed.length === 0) return userOnlyNotes.join("\n");
  return `${trimmed}\n\n${userOnlyNotes.join("\n")}`;
}

// Plans ordered text segments placing the final invoked skill at the start of the last block.
export function planClaudeSkillDispatch(
  promptText: string,
  skills: readonly SkillReference[],
): string[] {
  if (skills.length === 0) {
    return promptText.length > 0 ? [promptText] : [];
  }

  const located = skills
    .map((skill) => findLastMention(promptText, skill))
    .filter((item): item is LocatedMention => item !== null)
    .sort((a, b) => a.start - b.start);

  const primary = located.at(-1);
  if (!primary) {
    const fallbackSkill = skills.at(-1);
    if (!fallbackSkill) {
      return promptText.length > 0 ? [promptText] : [];
    }
    const preceding = skills.slice(0, -1);
    const leading = rewritePrecedingSkills(promptText, preceding);
    return leading.length > 0
      ? [leading, `/${fallbackSkill.name}`]
      : [`/${fallbackSkill.name}`];
  }

  const precedingSkills = skills.filter((skill) => skill !== primary.skill);
  const rawLeading = promptText.slice(0, primary.start);
  const trailing = promptText.slice(primary.end);
  const leading = rewritePrecedingSkills(rawLeading, precedingSkills);
  const finalBlock = `/${primary.skill.name}${trailing}`;
  return leading.length > 0 ? [leading, finalBlock] : [finalBlock];
}
