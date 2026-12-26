/**
 * Custom atomic inline Lexical DecoratorNode representing one provider-native `/` slash command.
 * Supports atomic cursor jump, whole-node backspace deletion, and verbatim `/<name>` serialization
 * at prompt start so downstream CLIs receive native slash commands without breaking prefix text.
 */

import type { SlashCommandSource } from "@pamu/contracts";
import {
  $applyNodeReplacement,
  $getRoot,
  $isElementNode,
  DecoratorNode,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
  type Spread,
} from "lexical";
import type { ReactElement } from "react";

export interface SlashCommandNodePayload {
  name: string;
  source: SlashCommandSource;
  argumentHint?: string | null;
}

export type SerializedSlashCommandNode = Spread<
  {
    name: string;
    source: SlashCommandSource;
    argumentHint: string | null;
  },
  SerializedLexicalNode
>;

// Normalizes a slash command name by trimming whitespace and stripping any redundant leading `/`.
function normalizeSlashCommandName(raw: string): string {
  return raw.trim().replace(/^\/+/, "");
}

// Inline React chip rendered inside Lexical for one atomic native `/<command>` token.
function SlashCommandChip({
  name,
  source,
  argumentHint,
}: {
  name: string;
  source: SlashCommandSource;
  argumentHint: string | null;
}) {
  const title = argumentHint ? `/${name} ${argumentHint}` : `/${name}`;
  return (
    <span
      contentEditable={false}
      title={title}
      data-testid="slash-command-chip"
      data-slash-command={name}
      data-slash-source={source}
      className="mr-0.5 inline-flex max-w-full select-none items-center rounded-md border border-transparent bg-ref-command px-1.5 py-0.5 align-baseline font-mono text-sm leading-snug font-medium text-ref-command-foreground hover:bg-ref-command-hover"
    >
      /{name}
    </span>
  );
}

/**
 * Atomic inline Lexical DecoratorNode carrying one provider-native `/` slash command.
 */
export class SlashCommandNode extends DecoratorNode<ReactElement> {
  __name: string;
  __source: SlashCommandSource;
  __argumentHint: string | null;

  // Returns the unique Lexical node type discriminator.
  static getType(): string {
    return "slash-command";
  }

  // Clones a SlashCommandNode preserving its payload and key.
  static clone(node: SlashCommandNode): SlashCommandNode {
    return new SlashCommandNode(
      {
        name: node.__name,
        source: node.__source,
        argumentHint: node.__argumentHint,
      },
      node.__key,
    );
  }

  // Reconstructs a SlashCommandNode from serialized Lexical editor state JSON.
  static importJSON(
    serializedNode: SerializedSlashCommandNode,
  ): SlashCommandNode {
    return $createSlashCommandNode({
      name: serializedNode.name,
      source: serializedNode.source,
      argumentHint: serializedNode.argumentHint ?? null,
    });
  }

  constructor(payload: SlashCommandNodePayload, key?: NodeKey) {
    super(key);
    this.__name = normalizeSlashCommandName(payload.name);
    this.__source = payload.source;
    this.__argumentHint = payload.argumentHint?.trim() || null;
  }

  // Exports this node to JSON for bounded in-memory draft retention.
  exportJSON(): SerializedSlashCommandNode {
    return {
      ...super.exportJSON(),
      type: "slash-command",
      version: 1,
      name: this.__name,
      source: this.__source,
      argumentHint: this.__argumentHint,
    };
  }

  // Creates the inline DOM wrapper hosting the React slash chip decorator.
  createDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "inline-block align-baseline";
    return span;
  }

  // Prevents unnecessary DOM replacement since React handles chip updates via `decorate`.
  updateDOM(): false {
    return false;
  }

  // Keeps the slash command chip flowing inline at prompt start.
  isInline(): true {
    return true;
  }

  // Allows arrow-key selection and atomic keyboard deletion.
  isKeyboardSelectable(): true {
    return true;
  }

  // Returns verbatim `/<name>` text so prompt serialization preserves native CLI syntax.
  getTextContent(): string {
    return `/${this.getLatest().__name}`;
  }

  // Returns the normalized command name without its leading slash.
  getCommandName(): string {
    return this.getLatest().__name;
  }

  // Returns the provider catalog source classification for this command.
  getCommandSource(): SlashCommandSource {
    return this.getLatest().__source;
  }

  // Renders the inline React chip inside the Lexical decorator container.
  decorate(): ReactElement {
    return (
      <SlashCommandChip
        name={this.__name}
        source={this.__source}
        argumentHint={this.__argumentHint}
      />
    );
  }
}

// Creates a new atomic SlashCommandNode registered with Lexical node replacement.
export function $createSlashCommandNode(
  payload: SlashCommandNodePayload,
): SlashCommandNode {
  return $applyNodeReplacement(new SlashCommandNode(payload));
}

// Type guard checking whether a Lexical node is a SlashCommandNode.
export function $isSlashCommandNode(
  node: LexicalNode | null | undefined,
): node is SlashCommandNode {
  return node instanceof SlashCommandNode;
}

// Collects all SlashCommandNode instances under the current editor root in document order.
export function $collectSlashCommandNodes(
  node: LexicalNode = $getRoot(),
): SlashCommandNode[] {
  const nodes: SlashCommandNode[] = [];
  const visit = (current: LexicalNode) => {
    if ($isSlashCommandNode(current)) {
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
