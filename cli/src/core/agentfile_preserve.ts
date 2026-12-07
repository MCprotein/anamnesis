import { isDeepStrictEqual } from "node:util";
import {
  type Document,
  isMap,
  isNode,
  isScalar,
  isSeq,
  type Node,
  type Pair,
  parseDocument,
  type YAMLMap,
  type YAMLSeq,
  visit,
} from "yaml";

const BOM = "﻿";

type PlainObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function definedKeys(value: PlainObject): string[] {
  return Object.keys(value).filter((key) => value[key] !== undefined);
}

function pairKey(pair: Pair): unknown {
  return isScalar(pair.key) ? pair.key.value : pair.key;
}

function findPair(map: YAMLMap, key: string): Pair | undefined {
  return map.items.find((pair) => pairKey(pair) === key);
}

function syncNode(
  doc: Document,
  node: unknown,
  previous: unknown,
  next: unknown,
): Node {
  if (isScalar(node) && !isPlainObject(next) && !Array.isArray(next)) {
    node.value = next;
    return node;
  }
  if (isMap(node) && isPlainObject(previous) && isPlainObject(next)) {
    syncMap(doc, node, previous, next);
    return node;
  }
  if (
    isSeq(node) &&
    Array.isArray(previous) &&
    Array.isArray(next) &&
    node.items.length === previous.length
  ) {
    syncSeq(doc, node, previous, next);
    return node;
  }
  return doc.createNode(next);
}

function syncMap(
  doc: Document,
  map: YAMLMap,
  previous: PlainObject,
  next: PlainObject,
): void {
  const nextKeys = new Set(definedKeys(next));
  map.items = map.items.filter((pair) => {
    const key = pairKey(pair);
    return typeof key !== "string" || nextKeys.has(key);
  });
  for (const key of nextKeys) {
    if (isDeepStrictEqual(previous[key], next[key])) continue;
    const pair = findPair(map, key);
    if (pair) {
      pair.value = syncNode(doc, pair.value, previous[key], next[key]);
    } else {
      map.set(doc.createNode(key), doc.createNode(next[key]));
    }
  }
}

function entryId(value: unknown): string | undefined {
  if (!isPlainObject(value)) return undefined;
  return typeof value.id === "string" ? value.id : undefined;
}

function syncSeq(
  doc: Document,
  seq: YAMLSeq,
  previous: unknown[],
  next: unknown[],
): void {
  const used = new Set<number>();
  const firstItem = seq.items[0];
  const items = next.map((value, index) => {
    const id = entryId(value);
    const match =
      id === undefined
        ? index < previous.length && entryId(previous[index]) === undefined
          ? index
          : -1
        : previous.findIndex(
            (old, oldIndex) => !used.has(oldIndex) && entryId(old) === id,
          );
    if (match < 0 || used.has(match)) return doc.createNode(value);
    used.add(match);
    if (isDeepStrictEqual(previous[match], value)) {
      return seq.items[match] as Node;
    }
    return syncNode(doc, seq.items[match], previous[match], value);
  });
  // comment: yaml stores the comment above the first item on the sequence, so it must follow that item when it moves.
  if (seq.commentBefore && isNode(firstItem) && items[0] !== firstItem) {
    firstItem.commentBefore = seq.commentBefore;
    seq.commentBefore = undefined;
  }
  seq.items = items;
}

function restoreTrailingCommentSpacing(source: string, output: string): string {
  const trailing = /([^\n]\n)((?:#[^\n]*\n?)+)$/.exec(source);
  const block = trailing?.[2];
  if (!block) return output;
  const normalizedBlock = block.endsWith("\n") ? block : `${block}\n`;
  const spaced = `\n\n${normalizedBlock}`;
  if (!output.endsWith(spaced)) return output;
  return `${output.slice(0, -spaced.length)}\n${normalizedBlock}`;
}

function detectIndent(text: string): number {
  const match = /^[^\s#-][^\n]*:\s*\n( +)\S/m.exec(text);
  return match?.[1]?.length ?? 2;
}

function detectIndentSeq(text: string): boolean {
  return !/^(\s*)[^\s#-][^\n]*:\s*\n\1- /m.test(text);
}

function detectFlowPadding(doc: Document, source: string): boolean {
  let padded = 0;
  let unpadded = 0;
  visit(doc, {
    Map: (_key, node) => {
      countFlowPadding(node);
    },
    Seq: (_key, node) => {
      countFlowPadding(node);
    },
  });
  return padded > unpadded;

  function countFlowPadding(node: YAMLMap | YAMLSeq): void {
    if (!node.flow || node.items.length === 0 || !node.range) return;
    if (source[node.range[0] + 1] === " ") padded += 1;
    else unpadded += 1;
  }
}

export function rewriteAgentfileText(opts: {
  text: string;
  previous: unknown;
  next: unknown;
  parse: (text: string) => unknown;
}): string | undefined {
  const hasBom = opts.text.startsWith(BOM);
  const withoutBom = hasBom ? opts.text.slice(BOM.length) : opts.text;
  const crlf = withoutBom.includes("\r\n");
  const source = crlf ? withoutBom.replace(/\r\n/g, "\n") : withoutBom;
  const doc = parseDocument(source);
  if (doc.errors.length > 0 || doc.warnings.length > 0) return undefined;
  const flowCollectionPadding = detectFlowPadding(doc, source);
  doc.contents = syncNode(
    doc,
    doc.contents,
    opts.previous,
    opts.next,
  ) as typeof doc.contents;
  let output = restoreTrailingCommentSpacing(
    source,
    doc.toString({
      indent: detectIndent(source),
      indentSeq: detectIndentSeq(source),
      flowCollectionPadding,
      lineWidth: 0,
    }),
  );
  if (!source.endsWith("\n") && output.endsWith("\n")) {
    output = output.slice(0, -1);
  }
  if (crlf) output = output.replace(/\n/g, "\r\n");
  if (hasBom) output = `${BOM}${output}`;
  try {
    if (!isDeepStrictEqual(opts.parse(output), opts.next)) return undefined;
  } catch {
    return undefined;
  }
  return output;
}
