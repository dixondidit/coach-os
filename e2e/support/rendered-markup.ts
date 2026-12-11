/**
 * A minimal reader for server-rendered React markup, so Node tests can assert
 * the text a person would read in each cell rather than mirror component logic.
 * It understands exactly what `renderToStaticMarkup` emits: balanced tags,
 * quoted attributes, void elements and a handful of character references.
 */
export type MarkupNode = { tag: string; attrs: Record<string, string>; children: Array<MarkupNode | string> };

const VOID = new Set(['img', 'br', 'col', 'hr', 'input', 'meta', 'link']);

const decode = (text: string) => text
  .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
  .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
  .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

export function parseMarkup(html: string): MarkupNode {
  const root: MarkupNode = { tag: '#root', attrs: {}, children: [] };
  const stack: MarkupNode[] = [root];
  const token = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9]+)>|<([a-zA-Z0-9]+)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g;
  for (const match of html.matchAll(token)) {
    const [, closing, opening, rawAttrs, selfClosing, text] = match;
    const top = stack[stack.length - 1];
    if (text !== undefined) {
      top.children.push(decode(text));
    } else if (closing) {
      if (stack.length > 1) stack.pop();
    } else if (opening) {
      const attrs: Record<string, string> = {};
      for (const attr of (rawAttrs || '').matchAll(/([^\s=]+)(?:="([^"]*)")?/g)) attrs[attr[1]] = decode(attr[2] ?? '');
      const node: MarkupNode = { tag: opening.toLowerCase(), attrs, children: [] };
      top.children.push(node);
      if (!VOID.has(node.tag) && !selfClosing) stack.push(node);
    }
  }
  return root;
}

export const elements = (node: MarkupNode): MarkupNode[] =>
  node.children.flatMap((child) => (typeof child === 'string' ? [] : [child, ...elements(child)]));

export const findAll = (node: MarkupNode, predicate: (element: MarkupNode) => boolean) => elements(node).filter(predicate);

export const hasClass = (element: MarkupNode, name: string) => (element.attrs.class || '').split(/\s+/).includes(name);

/** Visible text: sibling elements are separated by a space, whitespace collapsed. */
export function textOf(node: MarkupNode | string): string {
  const raw = typeof node === 'string' ? node : node.children.map((child) => (typeof child === 'string' ? child : ` ${textOf(child)} `)).join('');
  return raw.replace(/\s+/g, ' ').trim();
}

export const countOf = (haystack: string, needle: RegExp) => (haystack.match(new RegExp(needle.source, needle.flags.includes('g') ? needle.flags : `${needle.flags}g`)) || []).length;
