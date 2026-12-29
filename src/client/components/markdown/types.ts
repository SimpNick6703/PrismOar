export const MAX_INLINE_DEPTH = 8;

export type InlineNode =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "code"; readonly value: string }
  | { readonly kind: "math"; readonly tex: string; readonly display: boolean }
  | { readonly kind: "strong"; readonly children: readonly InlineNode[] }
  | { readonly kind: "em"; readonly children: readonly InlineNode[] };

export type MarkdownBlock =
  | { readonly kind: "code"; readonly code: string }
  | { readonly kind: "math"; readonly tex: string }
  | {
      readonly kind: "table";
      readonly headers: readonly (readonly InlineNode[])[];
      readonly rows: readonly (readonly (readonly InlineNode[])[])[];
    }
  | { readonly kind: "heading"; readonly level: 2 | 3 | 4 | 5; readonly children: readonly InlineNode[] }
  | { readonly kind: "ul"; readonly items: readonly (readonly InlineNode[])[] }
  | { readonly kind: "ol"; readonly items: readonly (readonly InlineNode[])[] }
  | { readonly kind: "paragraph"; readonly children: readonly InlineNode[] };

export interface ParsedMarkdown {
  readonly blocks: readonly MarkdownBlock[];
  readonly hasMath: boolean;
}
