/**
 * Custom atomic inline Lexical DecoratorNode representing one `$` workspace skill mention.
 * Renders a semantic `--ref-skill` pill chip (switching to semantic `warning` tokens when the
 * currently selected agent does not support the skill) while serializing verbatim `$<skillName>`
 * text alongside structured `SkillReference` metadata.
 */

import type { SkillEntry, SkillReference } from "@pamu/contracts";
import { cn } from "cn";
import {
  $applyNodeReplacement,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $isTextNode,
  DecoratorNode,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
  type Spread,
  type TextNode,
} from "lexical";
import { AlertTriangle, WandSparkles } from "lucide-react";
import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import {
  deduplicateSkillReferences,
  formatInsertedSkillToken,
  reconcileDraftSkillCompatibility,
  toSkillReference,
} from "@/lib/skillUtils";

export interface SkillMentionNodePayload {
  name: string;
  path?: string | null;
  userInvocationOnly?: boolean;
  incompatible?: boolean;
}

export type SerializedSkillMentionNode = Spread<
  {
    name: string;
    path?: string | null;
    userInvocationOnly?: boolean;
    incompatible?: boolean;
  },
  SerializedLexicalNode
>;

const ASCII_EMAIL_LOCAL_CHAR = /[A-Za-z0-9._%+-]/;

// Normalizes a skill name by trimming whitespace and stripping any redundant leading `$`.
function normalizeSkillMentionName(raw: string): string {
  return raw.trim().replace(/^\$+/, "");
}

// Inline React chip rendered inside Lexical for one atomic `$<skillName>` token.
function SkillMentionChip({
  name,
  incompatible,
}: {
  name: string;
  incompatible: boolean;
}) {
  const { t } = useTranslation();
  const token = formatInsertedSkillToken(name);
  const title = incompatible
    ? t("extensions.skillIncompatibleWithAgent", { token })
    : token;
  return (
    <span
      contentEditable={false}
      title={title}
      data-testid="skill-mention-chip"
      data-skill-name={name}
      data-skill-incompatible={incompatible ? "true" : undefined}
      className={cn(
        "mr-0.5 inline-flex max-w-full select-none items-center gap-1 rounded-md border px-1.5 py-0.5 align-baseline font-mono text-sm leading-snug font-medium transition-colors",
        incompatible
          ? "border-warning/30 bg-warning-surface text-warning-surface-foreground"
          : "border-transparent bg-ref-skill text-ref-skill-foreground hover:bg-ref-skill-hover",
      )}
    >
      {incompatible ? (
        <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
      ) : (
        <WandSparkles className="size-3 shrink-0" aria-hidden="true" />
      )}
      <span className="truncate">{token}</span>
    </span>
  );
}

/**
 * Atomic inline Lexical DecoratorNode carrying one `$<skillName>` workspace skill mention.
 */
export class SkillMentionNode extends DecoratorNode<ReactElement> {
  __name: string;
  __path: string | null;
  __userInvocationOnly: boolean;
  __incompatible: boolean;

  // Returns the unique Lexical node type discriminator.
  static getType(): string {
    return "skill-mention";
  }

  // Clones a SkillMentionNode preserving its payload and key.
  static clone(node: SkillMentionNode): SkillMentionNode {
    return new SkillMentionNode(
      {
        name: node.__name,
        path: node.__path,
        userInvocationOnly: node.__userInvocationOnly,
        incompatible: node.__incompatible,
      },
      node.__key,
    );
  }

  // Reconstructs a SkillMentionNode from serialized Lexical editor state JSON.
  static importJSON(
    serializedNode: SerializedSkillMentionNode,
  ): SkillMentionNode {
    return $createSkillMentionNode({
      name: serializedNode.name,
      path: serializedNode.path ?? null,
      userInvocationOnly: Boolean(serializedNode.userInvocationOnly),
      incompatible: Boolean(serializedNode.incompatible),
    });
  }

  constructor(payload: SkillMentionNodePayload, key?: NodeKey) {
    super(key);
    this.__name = normalizeSkillMentionName(payload.name);
    this.__path = payload.path?.trim() || null;
    this.__userInvocationOnly = Boolean(payload.userInvocationOnly);
    this.__incompatible = Boolean(payload.incompatible);
  }

  // Exports this node to JSON for bounded draft retention.
  exportJSON(): SerializedSkillMentionNode {
    return {
      ...super.exportJSON(),
      type: "skill-mention",
      version: 1,
      name: this.__name,
      ...(this.__path ? { path: this.__path } : {}),
      ...(this.__userInvocationOnly ? { userInvocationOnly: true } : {}),
    };
  }

  // Creates the inline DOM wrapper hosting the React skill chip decorator.
  createDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "inline-block align-baseline";
    return span;
  }

  // Prevents unnecessary DOM replacement since React handles chip updates via `decorate`.
  updateDOM(): false {
    return false;
  }

  // Keeps the skill mention chip flowing inline with surrounding prompt text.
  isInline(): true {
    return true;
  }

  // Allows arrow-key selection and atomic keyboard deletion.
  isKeyboardSelectable(): true {
    return true;
  }

  // Returns verbatim `$<skillName>` text so prompt serialization stays plain-text compatible.
  getTextContent(): string {
    return formatInsertedSkillToken(this.getLatest().__name);
  }

  // Returns the normalized skill name without its leading `$`.
  getSkillName(): string {
    return this.getLatest().__name;
  }

  // Returns the structured `SkillReference` DTO transmitted to Rust Runtime.
  getSkillReference(): SkillReference {
    const latest = this.getLatest();
    return {
      name: latest.__name,
      path: latest.__path,
      userInvocationOnly: latest.__userInvocationOnly,
    };
  }

  // Returns whether this pill is currently flagged incompatible with the selected agent.
  isIncompatible(): boolean {
    return this.getLatest().__incompatible;
  }

  // Updates compatibility and hydrated metadata in place without disturbing editor selection.
  setSkillMetadata(patch: {
    path?: string | null;
    userInvocationOnly?: boolean;
    incompatible: boolean;
  }): boolean {
    const latest = this.getLatest();
    const nextPath = patch.path !== undefined ? patch.path : latest.__path;
    const nextUserOnly =
      patch.userInvocationOnly !== undefined
        ? patch.userInvocationOnly
        : latest.__userInvocationOnly;
    if (
      latest.__incompatible === patch.incompatible &&
      latest.__path === nextPath &&
      latest.__userInvocationOnly === nextUserOnly
    ) {
      return false;
    }
    const writable = this.getWritable();
    writable.__incompatible = patch.incompatible;
    writable.__path = nextPath;
    writable.__userInvocationOnly = nextUserOnly;
    return true;
  }

  // Renders the inline React chip inside the Lexical decorator container.
  decorate(): ReactElement {
    return (
      <SkillMentionChip name={this.__name} incompatible={this.__incompatible} />
    );
  }
}

// Creates a new atomic SkillMentionNode registered with Lexical node replacement.
export function $createSkillMentionNode(
  payload: SkillMentionNodePayload,
): SkillMentionNode {
  return $applyNodeReplacement(new SkillMentionNode(payload));
}

// Type guard checking whether a Lexical node is a SkillMentionNode.
export function $isSkillMentionNode(
  node: LexicalNode | null | undefined,
): node is SkillMentionNode {
  return node instanceof SkillMentionNode;
}

// Collects all SkillMentionNode instances under the current editor root in document order.
export function $collectSkillMentionNodes(
  node: LexicalNode = $getRoot(),
): SkillMentionNode[] {
  const nodes: SkillMentionNode[] = [];
  const visit = (current: LexicalNode) => {
    if ($isSkillMentionNode(current)) {
      nodes.push(current);
      return;
    }
    if ($isElementNode(current)) {
      for (const child of current.getChildren()) {
        visit(child);
      }
    }
  };
  visit(node);
  return nodes;
}

// Extracts deduplicated structured `SkillReference[]` DTOs from the current Lexical state.
export function $collectSkillReferences(): SkillReference[] {
  return deduplicateSkillReferences(
    $collectSkillMentionNodes().map((node) => node.getSkillReference()),
  );
}

// Reconciles draft SkillMentionNode pills against the active provider's enabled skill snapshot.
export function $reconcileEditorSkillCompatibility(
  skillsSnapshot: readonly SkillEntry[] | undefined,
  disabledUserSkills: readonly string[],
  activeProvider: string | null | undefined,
): number {
  let changed = 0;
  for (const node of $collectSkillMentionNodes()) {
    const result = reconcileDraftSkillCompatibility(
      node.getSkillName(),
      skillsSnapshot,
      disabledUserSkills,
      activeProvider,
    );
    const updated = node.setSkillMetadata({
      incompatible: !result.compatible,
      ...(result.entry
        ? {
            path: result.entry.relativePath ?? result.entry.displayPath ?? null,
            userInvocationOnly: Boolean(result.entry.userInvocationOnly),
          }
        : {}),
    });
    if (updated) {
      changed += 1;
    }
  }
  return changed;
}

// Returns whether inserting a token at the collapsed range selection needs a leading space.
function $selectionNeedsLeadingSpace(): boolean {
  const active = $getSelection();
  if (
    !$isRangeSelection(active) ||
    !active.isCollapsed() ||
    active.anchor.type !== "text"
  ) {
    return false;
  }
  const anchorNode = active.anchor.getNode();
  if (!$isTextNode(anchorNode) || active.anchor.offset <= 0) {
    return false;
  }
  const prevChar = anchorNode.getTextContent().charAt(active.anchor.offset - 1);
  return ASCII_EMAIL_LOCAL_CHAR.test(prevChar);
}

// Returns whether appending a token after `text` needs a leading space.
function tailNeedsLeadingSpace(text: string): boolean {
  const prevChar = text.length > 0 ? text[text.length - 1] : "";
  return Boolean(prevChar && ASCII_EMAIL_LOCAL_CHAR.test(prevChar));
}

// Replaces the `[tokenStart, tokenEnd)` slice of `textNode` with an atomic SkillMentionNode pill and trailing space.
export function replaceTextTokenWithSkillMention(
  textNode: TextNode,
  tokenStart: number,
  tokenEnd: number,
  skill: SkillEntry,
): void {
  const fullText = textNode.getTextContent();
  const before = fullText.slice(0, tokenStart);
  const after = fullText.slice(tokenEnd);
  const ref = toSkillReference(skill);
  const skillNode = $createSkillMentionNode({
    name: ref.name,
    path: ref.path,
    userInvocationOnly: ref.userInvocationOnly,
  });
  const trailingNode = $createTextNode(
    after.startsWith(" ") ? after : ` ${after}`,
  );
  if (before.length > 0) {
    textNode.setTextContent(before);
    textNode.insertAfter(skillNode);
  } else {
    textNode.replace(skillNode);
  }
  skillNode.insertAfter(trailingNode);
  trailingNode.select(1, 1);
}

// Inserts an atomic `$<skillName>` inline skill mention chip followed by a trailing space.
export function insertSkillMentionInEditor(
  editor: LexicalEditor,
  skillInput: SkillReference,
): void {
  const payload: SkillMentionNodePayload = {
    name: skillInput.name,
    path: skillInput.path ?? null,
    userInvocationOnly: Boolean(skillInput.userInvocationOnly),
  };
  editor.update(
    () => {
      const skillNode = $createSkillMentionNode(payload);
      const trailingSpace = $createTextNode(" ");
      const selection = $getSelection();
      if ($isRangeSelection(selection)) {
        const needsLeadingSpace = $selectionNeedsLeadingSpace();
        selection.insertNodes(
          needsLeadingSpace
            ? [$createTextNode(" "), skillNode, trailingSpace]
            : [skillNode, trailingSpace],
        );
        trailingSpace.selectEnd();
        return;
      }
      const root = $getRoot();
      const last = root.getLastChild();
      if ($isElementNode(last)) {
        const lastLeaf = last.getLastChild();
        const content = $isTextNode(lastLeaf) ? lastLeaf.getTextContent() : "";
        const needsLeadingSpace = tailNeedsLeadingSpace(content);
        last.append(
          ...(needsLeadingSpace
            ? [$createTextNode(" "), skillNode, trailingSpace]
            : [skillNode, trailingSpace]),
        );
      } else {
        const paragraph = $createParagraphNode();
        paragraph.append(skillNode, trailingSpace);
        root.append(paragraph);
      }
      trailingSpace.selectEnd();
    },
    { discrete: true },
  );
}
