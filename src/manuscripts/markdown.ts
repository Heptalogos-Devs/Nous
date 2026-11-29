import { appError } from "@themelios/core";
import { parse, postprocess, preprocess } from "micromark";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { SourceBinding } from "./contracts.js";

const parser = unified().use(remarkParse).use(remarkGfm);
type MarkdownNode = ReturnType<typeof parser.parse>["children"][number];
const citationScheme = "source:";

/** Normalize only destinations in actual Markdown links from generated material. */
export function normalizeGeneratedCitations(markdown: string, keys: ReadonlySet<string>): string {
  if (!keys.size) return markdown;
  const offsets = linkDestinations(markdown).filter(({ start, end }) =>
    keys.has(markdown.slice(start, end)),
  );
  for (const { start } of offsets.reverse())
    markdown = markdown.slice(0, start) + citationScheme + markdown.slice(start);
  return markdown;
}

function linkDestinations(markdown: string): { start: number; end: number }[] {
  const events = postprocess(
    parse()
      .document()
      .write(preprocess()(markdown, "utf8", true)),
  );
  const offsets: { start: number; end: number }[] = [];
  const adjustment = { enter: 1, exit: -1 };
  let links = 0;
  let images = 0;
  for (const [phase, token] of events) {
    switch (token.type) {
      case "link":
        links += adjustment[phase];
        break;
      case "image":
        images += adjustment[phase];
        break;
      case "resourceDestinationString":
        if (phase === "enter" && links > 0 && images === 0)
          offsets.push({ start: token.start.offset!, end: token.end.offset! });
        break;
    }
  }
  return offsets;
}

export function manuscriptMarkdown(markdown: string) {
  const tree = parser.parse(markdown);
  const definitions = new Map<string, string>();
  const references: { key: string; line: number | undefined }[] = [];

  function walk(node: MarkdownNode, visit: (item: MarkdownNode) => void) {
    visit(node);
    if ("children" in node) for (const child of node.children) walk(child as MarkdownNode, visit);
  }

  for (const node of tree.children)
    walk(node, (item) => {
      if (item.type === "definition" && !definitions.has(item.identifier))
        definitions.set(item.identifier, item.url);
    });
  for (const node of tree.children)
    walk(node, (item) => {
      const url =
        item.type === "link"
          ? item.url
          : item.type === "linkReference"
            ? definitions.get(item.identifier)
            : undefined;
      if (url?.startsWith(citationScheme))
        references.push({ key: url.slice(citationScheme.length), line: item.position?.start.line });
    });

  const heading = tree.children.find((node) => node.type === "heading" && node.depth === 1);
  return { heading: heading ? visibleText(heading).trim() || null : null, references };
}

function visibleText(node: MarkdownNode): string {
  if (node.type === "html" || node.type === "definition") return "";
  if ("value" in node) return node.value;
  if ("alt" in node) return node.alt ?? "";
  if ("children" in node)
    return node.children.map((child) => visibleText(child as MarkdownNode)).join("");
  return "";
}

/** Projects Markdown through its visible text for retrieval. Original offsets belong to the body. */
export function markdownForSearch(markdown: string): string {
  return parser.parse(markdown).children.map(visibleText).filter(Boolean).join("\n\n");
}

export function validateCitations(
  markdown: ReturnType<typeof manuscriptMarkdown>,
  bindings: readonly SourceBinding[],
): void {
  const known = new Set(bindings.map(({ key }) => key));
  const missing = markdown.references.filter(({ key }) => !known.has(key));
  if (missing.length)
    throw appError("cognition.source_unknown", {
      details: { citations: missing.map(({ key, line }) => ({ key, line: line ?? null })) },
    });
}
