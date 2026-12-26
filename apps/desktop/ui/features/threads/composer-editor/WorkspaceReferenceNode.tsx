/**
 * Custom atomic inline Lexical DecoratorNode representing one structured `@` workspace reference.
 * Supports atomic cursor jump, whole-node backspace, clean Markdown relative-link serialization,
 * and destructive red error styling with reason hint and one-click `×` removal when invalid.
 */

import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import type {
  SkillReference,
  WorkspaceReference,
  WorkspaceReferenceIssue,
  WorkspaceReferenceKind,
  WorkspaceReferenceValidation,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  $applyNodeReplacement,
  $createParagraphNode,
  $createTextNode,
  $getNodeByKey,
  $getRoot,
  $isElementNode,
  $isLineBreakNode,
  DecoratorNode,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
  type Spread,
} from "lexical";
import { AlertCircle, X } from "lucide-react";
import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import {
  buildInvalidReferenceIssueMap,
  buildWorkspaceReferenceMarkdown,
  deduplicateWorkspaceReferences,
  normalizeWorkspaceRelativePath,
  PROGRAMMATIC_UPDATE_TAG,
  workspaceReferenceIssueMessageKey,
  workspaceReferenceLabelFromPath,
} from "./referenceMarkdown";
import {
  $collectSkillReferences,
  $createSkillMentionNode,
} from "./SkillMentionNode";

export interface ComposerRichDraftPayload {
  editorStateJson: string;
  references: WorkspaceReference[];
  skills?: SkillReference[];
}

export interface ComposerEditorChange {
  text: string;
  editorStateJson: string;
  references: WorkspaceReference[];
  skills: SkillReference[];
  hasInvalidReferences: boolean;
}

export interface ComposerEditorHandle {
  focus: () => void;
  clear: () => void;
  setText: (text: string) => void;
  loadDraft: (payload: ComposerLoadPayload) => ComposerLoadedSnapshot | null;
  insertMentionTrigger: () => void;
  insertSkillTrigger: () => void;
  insertSkillMention: (skill: SkillReference) => void;
  insertSlashTrigger: () => void;
  insertText: (text: string) => void;
  insertWorkspaceReference: (reference: WorkspaceReference) => void;
  applyReferenceValidations: (
    validations: readonly WorkspaceReferenceValidation[],
  ) => number;
  getSnapshot: () => ComposerEditorChange;
}

export interface WorkspaceReferencePayload {
  relativePath: string;
  label: string;
  kind: WorkspaceReferenceKind;
  invalidIssue?: WorkspaceReferenceIssue | null;
}

export type SerializedWorkspaceReferenceNode = Spread<
  {
    relativePath: string;
    label: string;
    kind: WorkspaceReferenceKind;
    invalidIssue: WorkspaceReferenceIssue | null;
  },
  SerializedLexicalNode
>;

interface WorkspaceReferenceChipProps {
  nodeKey: NodeKey;
  relativePath: string;
  label: string;
  kind: WorkspaceReferenceKind;
  invalidIssue: WorkspaceReferenceIssue | null;
}

// Inline React chip rendered inside the Lexical editor for one structured workspace reference.
function WorkspaceReferenceChip({
  nodeKey,
  relativePath,
  label,
  kind,
  invalidIssue,
}: WorkspaceReferenceChipProps) {
  const [editor] = useLexicalComposerContext();
  const { t } = useTranslation();
  const isInvalid = invalidIssue !== null;
  const reasonText = invalidIssue
    ? t(workspaceReferenceIssueMessageKey(invalidIssue))
    : null;
  const tooltip = reasonText ? `${relativePath} · ${reasonText}` : relativePath;

  // Removes this invalid reference token directly from the Lexical editor on single click.
  const handleRemove = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    editor.update(() => {
      const node = $getNodeByKey(nodeKey);
      if (node) {
        node.remove();
      }
    });
  };

  return (
    <span
      contentEditable={false}
      title={tooltip}
      data-testid="workspace-reference-chip"
      data-workspace-ref={relativePath}
      data-workspace-ref-kind={kind}
      data-workspace-ref-invalid={invalidIssue ?? undefined}
      className={cn(
        "mx-0.5 inline-flex max-w-full select-none items-center gap-1 rounded-md border px-1.5 py-0.5 align-baseline text-sm leading-snug font-medium transition-colors",
        isInvalid
          ? "border-destructive/30 bg-destructive-surface text-destructive-surface-foreground"
          : "border-transparent bg-ref-file text-ref-file-foreground hover:bg-ref-file-hover",
      )}
    >
      {isInvalid ? (
        <AlertCircle className="size-3.5 shrink-0 text-destructive-surface-foreground" />
      ) : (
        <WorkspaceFileIcon
          name={label}
          kind={kind}
          className="size-3.5 shrink-0"
        />
      )}
      <span className="truncate">{label}</span>
      {isInvalid && reasonText && (
        <span className="shrink-0 text-xs font-normal text-destructive-surface-foreground">
          · {reasonText}
        </span>
      )}
      {isInvalid && (
        <Pressable
          type="button"
          data-testid="workspace-reference-remove"
          aria-label={t("composer.removeInvalidReference", { label })}
          onMouseDown={(event) => event.preventDefault()}
          onClick={handleRemove}
          className="relative ml-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-destructive-surface-foreground transition-colors after:absolute after:-inset-1 hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="size-3" />
        </Pressable>
      )}
    </span>
  );
}

/**
 * Atomic inline Lexical DecoratorNode carrying one structured workspace file or directory reference.
 */
export class WorkspaceReferenceNode extends DecoratorNode<ReactElement> {
  __relativePath: string;
  __label: string;
  __kind: WorkspaceReferenceKind;
  __invalidIssue: WorkspaceReferenceIssue | null;

  // Returns the unique Lexical node type discriminator.
  static getType(): string {
    return "workspace-reference";
  }

  // Clones a WorkspaceReferenceNode preserving its payload and key.
  static clone(node: WorkspaceReferenceNode): WorkspaceReferenceNode {
    return new WorkspaceReferenceNode(
      {
        relativePath: node.__relativePath,
        label: node.__label,
        kind: node.__kind,
        invalidIssue: node.__invalidIssue,
      },
      node.__key,
    );
  }

  // Reconstructs a WorkspaceReferenceNode from serialized Lexical editor state JSON.
  static importJSON(
    serializedNode: SerializedWorkspaceReferenceNode,
  ): WorkspaceReferenceNode {
    return $createWorkspaceReferenceNode({
      relativePath: serializedNode.relativePath,
      label: serializedNode.label,
      kind: serializedNode.kind === "directory" ? "directory" : "file",
      invalidIssue: serializedNode.invalidIssue ?? null,
    });
  }

  constructor(payload: WorkspaceReferencePayload, key?: NodeKey) {
    super(key);
    const cleaned = normalizeWorkspaceRelativePath(payload.relativePath);
    this.__relativePath = cleaned;
    this.__label =
      payload.label.trim() || workspaceReferenceLabelFromPath(cleaned);
    this.__kind = payload.kind;
    this.__invalidIssue = payload.invalidIssue ?? null;
  }

  // Exports this node to JSON for bounded in-memory draft retention.
  exportJSON(): SerializedWorkspaceReferenceNode {
    return {
      ...super.exportJSON(),
      type: "workspace-reference",
      version: 1,
      relativePath: this.__relativePath,
      label: this.__label,
      kind: this.__kind,
      invalidIssue: this.__invalidIssue,
    };
  }

  // Creates the inline DOM wrapper hosting the React chip decorator.
  createDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "inline-block align-baseline";
    return span;
  }

  // Prevents unnecessary DOM replacement since React handles chip updates via `decorate`.
  updateDOM(): false {
    return false;
  }

  // Keeps the reference chip flowing inline inside text paragraphs.
  isInline(): true {
    return true;
  }

  // Allows arrow-key selection and atomic keyboard deletion.
  isKeyboardSelectable(): true {
    return true;
  }

  // Returns the canonical Markdown relative link for plain-text extraction and clipboard serialization.
  getTextContent(): string {
    return this.getMarkdown();
  }

  // Serializes this workspace reference as a canonical Markdown relative link `[label](./relativePath)`.
  getMarkdown(): string {
    const latest = this.getLatest();
    return buildWorkspaceReferenceMarkdown({
      relativePath: latest.__relativePath,
      label: latest.__label,
      kind: latest.__kind,
    });
  }

  // Returns the structured `WorkspaceReference` DTO transmitted to Rust Runtime.
  getReference(): WorkspaceReference {
    const latest = this.getLatest();
    return {
      relativePath: latest.__relativePath,
      label: latest.__label,
      kind: latest.__kind,
    };
  }

  // Returns the current pre-submit validation issue if this reference is marked invalid.
  getInvalidIssue(): WorkspaceReferenceIssue | null {
    return this.getLatest().__invalidIssue;
  }

  // Updates the node's validation issue in place without disturbing editor selection.
  setInvalidIssue(issue: WorkspaceReferenceIssue | null): void {
    const writable = this.getWritable();
    writable.__invalidIssue = issue;
  }

  // Renders the inline React chip inside the Lexical decorator container.
  decorate(): ReactElement {
    return (
      <WorkspaceReferenceChip
        nodeKey={this.__key}
        relativePath={this.__relativePath}
        label={this.__label}
        kind={this.__kind}
        invalidIssue={this.__invalidIssue}
      />
    );
  }
}

// Creates a new atomic WorkspaceReferenceNode registered with Lexical node replacement.
export function $createWorkspaceReferenceNode(
  payload: WorkspaceReferencePayload,
): WorkspaceReferenceNode {
  return $applyNodeReplacement(new WorkspaceReferenceNode(payload));
}

// Type guard checking whether a Lexical node is a WorkspaceReferenceNode.
export function $isWorkspaceReferenceNode(
  node: LexicalNode | null | undefined,
): node is WorkspaceReferenceNode {
  return node instanceof WorkspaceReferenceNode;
}

// Walks a Lexical node subtree and serializes all text and structured tokens to prompt Markdown.
export function $getComposerPromptMarkdown(
  node: LexicalNode = $getRoot(),
): string {
  if ($isWorkspaceReferenceNode(node)) {
    return node.getMarkdown();
  }
  if ($isLineBreakNode(node)) {
    return "\n";
  }
  if (!$isElementNode(node)) {
    return node.getTextContent();
  }
  const children = node.getChildren();
  return children
    .map((child, index) => {
      const content = $getComposerPromptMarkdown(child);
      const needsBlockBreak =
        $isElementNode(child) &&
        !child.isInline() &&
        index < children.length - 1;
      return needsBlockBreak ? `${content}\n` : content;
    })
    .join("");
}

// Collects all WorkspaceReferenceNode instances under the current editor root in document order.
export function $collectWorkspaceReferenceNodes(
  node: LexicalNode = $getRoot(),
): WorkspaceReferenceNode[] {
  const nodes: WorkspaceReferenceNode[] = [];
  const visit = (current: LexicalNode) => {
    if ($isWorkspaceReferenceNode(current)) {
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

// Extracts deduplicated structured `WorkspaceReference[]` DTOs from the current Lexical state.
export function $collectWorkspaceReferences(): WorkspaceReference[] {
  const nodes = $collectWorkspaceReferenceNodes();
  return deduplicateWorkspaceReferences(
    nodes.map((node) => node.getReference()),
  );
}

// Applies pre-submit validation issues to every WorkspaceReferenceNode in the editor, returning the invalid count.
export function $applyWorkspaceReferenceIssues(
  issuesByPath: ReadonlyMap<string, WorkspaceReferenceIssue>,
): number {
  const nodes = $collectWorkspaceReferenceNodes();
  let invalidCount = 0;
  for (const node of nodes) {
    const ref = node.getReference();
    const issue =
      issuesByPath.get(ref.relativePath) ??
      issuesByPath.get(normalizeWorkspaceRelativePath(ref.relativePath)) ??
      null;
    if (node.getInvalidIssue() !== issue) {
      node.setInvalidIssue(issue);
    }
    if (issue !== null) {
      invalidCount += 1;
    }
  }
  return invalidCount;
}

export interface ComposerRichPayloadState {
  editorStateJson: string;
  references: WorkspaceReference[];
  skills?: SkillReference[];
}

export interface ComposerLoadPayload {
  text: string;
  richDraft?: ComposerRichPayloadState | null;
  references?: readonly WorkspaceReference[];
  skills?: readonly SkillReference[];
  validations?: readonly WorkspaceReferenceValidation[];
}

export interface ComposerLoadedSnapshot {
  text: string;
  editorStateJson: string;
  references: WorkspaceReference[];
  skills: SkillReference[];
  hasInvalidReferences: boolean;
}

// Replaces editor contents with plain text paragraphs synchronously without triggering user-edit loops.
export function setEditorPlainTextParagraphs(
  editor: LexicalEditor,
  text: string,
): void {
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      for (const line of text.split("\n")) {
        const paragraph = $createParagraphNode();
        if (line.length > 0) {
          paragraph.append($createTextNode(line));
        }
        root.append(paragraph);
      }
      root.selectEnd();
    },
    { discrete: true, tag: PROGRAMMATIC_UPDATE_TAG },
  );
}

// Reads the current prompt Markdown, serialized JSON, structured references, skills, and invalid-token flag.
export function readEditorLexicalSnapshot(
  editor: LexicalEditor,
): ComposerLoadedSnapshot {
  const editorState = editor.getEditorState();
  let text = "";
  let references: WorkspaceReference[] = [];
  let skills: SkillReference[] = [];
  let hasInvalidReferences = false;
  editorState.read(() => {
    text = $getComposerPromptMarkdown();
    references = $collectWorkspaceReferences();
    skills = $collectSkillReferences();
    hasInvalidReferences = $collectWorkspaceReferenceNodes().some(
      (node) => node.getInvalidIssue() !== null,
    );
  });
  return {
    text,
    editorStateJson: JSON.stringify(editorState.toJSON()),
    references,
    skills,
    hasInvalidReferences,
  };
}

type InlineMatchToken =
  | { kind: "ref"; value: WorkspaceReference }
  | { kind: "skill"; value: SkillReference };

// Finds the earliest valid inline token match on `line` at or after `cursor`.
function findNextInlineMatch(
  line: string,
  cursor: number,
  tokens: readonly string[],
  tokenMap: ReadonlyMap<string, InlineMatchToken>,
): { index: number; token: string } | null {
  let bestIdx = -1;
  let bestToken = "";
  for (const token of tokens) {
    const idx = line.indexOf(token, cursor);
    if (idx === -1 || (bestIdx !== -1 && idx >= bestIdx)) continue;
    if (tokenMap.get(token)?.kind === "skill") {
      const afterChar = line.charAt(idx + token.length);
      if (afterChar && /[A-Za-z0-9_-]/.test(afterChar)) continue;
    }
    bestIdx = idx;
    bestToken = token;
  }
  return bestIdx === -1 ? null : { index: bestIdx, token: bestToken };
}

// Appends one line split into plain text, WorkspaceReferenceNode, and SkillMentionNode chips.
function tokenizeLineIntoParagraph(
  line: string,
  tokens: readonly string[],
  tokenMap: ReadonlyMap<string, InlineMatchToken>,
  usedPaths: Set<string>,
  usedSkills: Set<string>,
) {
  const paragraph = $createParagraphNode();
  let cursor = 0;
  while (cursor < line.length) {
    const match = findNextInlineMatch(line, cursor, tokens, tokenMap);
    if (!match) {
      paragraph.append($createTextNode(line.slice(cursor)));
      break;
    }
    if (match.index > cursor) {
      paragraph.append($createTextNode(line.slice(cursor, match.index)));
    }
    const matched = tokenMap.get(match.token);
    if (matched?.kind === "ref") {
      paragraph.append($createWorkspaceReferenceNode(matched.value));
      usedPaths.add(normalizeWorkspaceRelativePath(matched.value.relativePath));
    } else if (matched?.kind === "skill") {
      paragraph.append(
        $createSkillMentionNode({
          name: matched.value.name,
          path: matched.value.path ?? null,
          userInvocationOnly: Boolean(matched.value.userInvocationOnly),
        }),
      );
      usedSkills.add(matched.value.name.toLowerCase());
    }
    cursor = match.index + match.token.length;
  }
  return paragraph;
}

// Appends structured references and skills whose inline tokens were absent from the serialized text.
function appendMissingInlineTokens(
  root: ReturnType<typeof $getRoot>,
  references: readonly WorkspaceReference[],
  skills: readonly SkillReference[],
  usedPaths: ReadonlySet<string>,
  usedSkills: ReadonlySet<string>,
): void {
  const missingRefs = references.filter(
    (ref) => !usedPaths.has(normalizeWorkspaceRelativePath(ref.relativePath)),
  );
  const missingSkills = skills.filter(
    (skill) => !usedSkills.has(skill.name.toLowerCase()),
  );
  if (missingRefs.length === 0 && missingSkills.length === 0) return;

  const last = root.getLastChild();
  const targetParagraph = $isElementNode(last)
    ? last
    : (() => {
        const p = $createParagraphNode();
        root.append(p);
        return p;
      })();
  for (const ref of missingRefs) {
    if (targetParagraph.getChildrenSize() > 0) {
      targetParagraph.append($createTextNode(" "));
    }
    targetParagraph.append($createWorkspaceReferenceNode(ref));
  }
  for (const skill of missingSkills) {
    if (targetParagraph.getChildrenSize() > 0) {
      targetParagraph.append($createTextNode(" "));
    }
    targetParagraph.append(
      $createSkillMentionNode({
        name: skill.name,
        path: skill.path ?? null,
        userInvocationOnly: Boolean(skill.userInvocationOnly),
      }),
    );
  }
}

// Reconstructs paragraphs containing inline WorkspaceReferenceNode and SkillMentionNode chips.
function setEditorParagraphsWithTokens(
  editor: LexicalEditor,
  text: string,
  references: readonly WorkspaceReference[],
  skills: readonly SkillReference[],
): void {
  const tokenMap = new Map<string, InlineMatchToken>();
  for (const ref of references) {
    tokenMap.set(buildWorkspaceReferenceMarkdown(ref), {
      kind: "ref",
      value: ref,
    });
  }
  for (const skill of skills) {
    tokenMap.set(`$${skill.name}`, { kind: "skill", value: skill });
  }
  const tokens = Array.from(tokenMap.keys()).sort(
    (a, b) => b.length - a.length,
  );
  const usedPaths = new Set<string>();
  const usedSkills = new Set<string>();

  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      for (const line of text.split("\n")) {
        root.append(
          tokenizeLineIntoParagraph(
            line,
            tokens,
            tokenMap,
            usedPaths,
            usedSkills,
          ),
        );
      }
      appendMissingInlineTokens(
        root,
        references,
        skills,
        usedPaths,
        usedSkills,
      );
      root.selectEnd();
    },
    { discrete: true, tag: PROGRAMMATIC_UPDATE_TAG },
  );
}

// Loads a saved text/richDraft/reference/skill payload synchronously and marks any invalid `@` tokens red.
export function loadComposerPayloadIntoEditor(
  editor: LexicalEditor,
  payload: ComposerLoadPayload,
): { snapshot: ComposerLoadedSnapshot; invalidCount: number } {
  let loadedFromRich = false;
  if (payload.richDraft?.editorStateJson) {
    try {
      const parsed = editor.parseEditorState(payload.richDraft.editorStateJson);
      editor.setEditorState(parsed, { tag: PROGRAMMATIC_UPDATE_TAG });
      loadedFromRich = true;
    } catch {
      loadedFromRich = false;
    }
  }
  if (!loadedFromRich) {
    const refs = payload.references ?? payload.richDraft?.references ?? [];
    const skills = payload.skills ?? payload.richDraft?.skills ?? [];
    if (refs.length > 0 || skills.length > 0) {
      setEditorParagraphsWithTokens(editor, payload.text, refs, skills);
    } else {
      setEditorPlainTextParagraphs(editor, payload.text);
    }
  }

  let invalidCount = 0;
  if (payload.validations && payload.validations.length > 0) {
    const issues = buildInvalidReferenceIssueMap(payload.validations);
    editor.update(
      () => {
        invalidCount = $applyWorkspaceReferenceIssues(issues);
      },
      { discrete: true, tag: PROGRAMMATIC_UPDATE_TAG },
    );
  }

  return {
    snapshot: readEditorLexicalSnapshot(editor),
    invalidCount,
  };
}
