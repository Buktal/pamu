/**
 * Custom atomic inline Lexical DecoratorNode representing one `$` workspace skill mention.
 * Renders a semantic `--ref-skill` pill chip while serializing verbatim `$<skillName>` text
 * so prompt submission and draft snapshots remain fully compatible with backend parsing.
 */

import {
  $applyNodeReplacement,
  DecoratorNode,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
  type Spread,
} from "lexical";
import { Sparkles } from "lucide-react";
import type { ReactElement } from "react";
import { formatInsertedSkillToken } from "@/lib/skillUtils";

export interface SkillMentionNodePayload {
  name: string;
}

export type SerializedSkillMentionNode = Spread<
  {
    name: string;
  },
  SerializedLexicalNode
>;

// Normalizes a skill name by trimming whitespace and stripping any redundant leading `$`.
function normalizeSkillMentionName(raw: string): string {
  return raw.trim().replace(/^\$+/, "");
}

// Inline React chip rendered inside Lexical for one atomic `$<skillName>` token.
function SkillMentionChip({ name }: { name: string }) {
  const token = formatInsertedSkillToken(name);
  return (
    <span
      contentEditable={false}
      title={token}
      data-testid="skill-mention-chip"
      data-skill-name={name}
      className="mr-0.5 inline-flex max-w-full select-none items-center gap-1 rounded-md border border-transparent bg-ref-skill px-1.5 py-0.5 align-baseline font-mono text-sm leading-snug font-medium text-ref-skill-foreground hover:bg-ref-skill-hover"
    >
      <Sparkles className="size-3 shrink-0" aria-hidden="true" />
      <span className="truncate">{token}</span>
    </span>
  );
}

/**
 * Atomic inline Lexical DecoratorNode carrying one `$<skillName>` workspace skill mention.
 */
export class SkillMentionNode extends DecoratorNode<ReactElement> {
  __name: string;

  // Returns the unique Lexical node type discriminator.
  static getType(): string {
    return "skill-mention";
  }

  // Clones a SkillMentionNode preserving its payload and key.
  static clone(node: SkillMentionNode): SkillMentionNode {
    return new SkillMentionNode({ name: node.__name }, node.__key);
  }

  // Reconstructs a SkillMentionNode from serialized Lexical editor state JSON.
  static importJSON(
    serializedNode: SerializedSkillMentionNode,
  ): SkillMentionNode {
    return $createSkillMentionNode({ name: serializedNode.name });
  }

  constructor(payload: SkillMentionNodePayload, key?: NodeKey) {
    super(key);
    this.__name = normalizeSkillMentionName(payload.name);
  }

  // Exports this node to JSON for bounded draft retention.
  exportJSON(): SerializedSkillMentionNode {
    return {
      ...super.exportJSON(),
      type: "skill-mention",
      version: 1,
      name: this.__name,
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

  // Renders the inline React chip inside the Lexical decorator container.
  decorate(): ReactElement {
    return <SkillMentionChip name={this.__name} />;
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
