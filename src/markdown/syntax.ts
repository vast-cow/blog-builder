import type { Literal, Parent, Root, RootContent } from "mdast";
import type { Extension } from "mdast-util-from-markdown";
import type { Code, Construct, State, Tokenizer } from "micromark-util-types";
import type { Plugin } from "unified";

export interface MathNode extends Literal {
  type: "blogMath";
  display: boolean;
  delimiter: "\\(" | "\\[" | "$$";
}

interface NoteMarker extends Literal {
  type: "blogNoteMarker";
}

export interface Callout extends Parent {
  type: "blogCallout";
  kind: "note" | "tip" | "important" | "warning" | "caution";
  children: RootContent[];
}

declare module "mdast" {
  interface PhrasingContentMap {
    blogMath: MathNode;
  }
  interface RootContentMap {
    blogMath: MathNode;
    blogNoteMarker: NoteMarker;
    blogCallout: Callout;
  }
}

declare module "micromark-util-types" {
  interface TokenTypeMap {
    blogMath: "blogMath";
    blogMathLineEnding: "blogMathLineEnding";
    blogMathMarker: "blogMathMarker";
    blogNoteMarker: "blogNoteMarker";
  }
}

const backslash = 92;
const dollar = 36;
const lineEnding = (code: Code) => code === -5 || code === -4 || code === -3;

function mathTokenizer(flow: boolean): Tokenizer {
  return function (effects, ok, nok) {
    let opening: number;
    let ending: number;
    let source = "";

    return start;

    function start(code: Code) {
      if (code !== backslash && code !== dollar) return nok(code);
      opening = code;
      effects.enter("blogMath");
      effects.consume(code);
      return openSecond;
    }

    function openSecond(code: Code) {
      if (opening === backslash && (code === 91 || code === 40 && !flow)) ending = code + (code === 40 ? 1 : 2);
      else if (opening === dollar && code === dollar) ending = dollar;
      else return nok(code);
      effects.consume(code);
      return mathContent;
    }

    function mathContent(code: Code): State | undefined {
      if (code === null || (ending === 41 && lineEnding(code))) return nok(code);
      if (lineEnding(code)) {
        // Micromark uses line-ending tokens to split multiline inline events.
        effects.enter("blogMathLineEnding");
        effects.consume(code);
        effects.exit("blogMathLineEnding");
        source += "\n";
        return mathContent;
      }
      if (code === opening) {
        effects.consume(code);
        return maybeClose;
      }
      append(code);
      effects.consume(code);
      return mathContent;
    }

    function maybeClose(code: Code): State | undefined {
      if (code === ending) {
        if (!source.trim() || /^\s*https?:\/\//i.test(source) ||
            (opening === dollar && source.startsWith("()"))) return nok(code);
        effects.enter("blogMathMarker");
        effects.consume(code);
        effects.exit("blogMathMarker");
        effects.exit("blogMath");
        return flow ? finishLine : ok;
      }
      append(opening);
      if (opening === backslash && code === backslash) {
        append(code);
        effects.consume(code);
        return mathContent;
      }
      return mathContent(code);
    }

    function finishLine(code: Code): State | undefined {
      if (code === null || lineEnding(code)) return ok(code);
      if (code !== 32 && code !== -2 && code !== -1) return nok(code);
      effects.enter("blogMathMarker");
      effects.consume(code);
      effects.exit("blogMathMarker");
      return finishLine;
    }

    function append(code: number) {
      source += code < 0 ? lineEnding(code) ? "\n" : "\t" : String.fromCharCode(code);
    }
  };
}

const noteMarker = /^:::(?:note(?:[ \t]+(info|warn|alert))?)?[ \t]*$/;

const tokenizeNoteMarker: Tokenizer = function (effects, ok, nok) {
  let line = "";
  return start;

  function start(code: Code) {
    effects.enter("blogNoteMarker");
    return next(code);
  }

  function next(code: Code): State | undefined {
    if (code === null || lineEnding(code)) {
      if (!noteMarker.test(line)) return nok(code);
      effects.exit("blogNoteMarker");
      return ok(code);
    }
    line += code < 0 ? "\t" : String.fromCharCode(code);
    if (line.length > 80) return nok(code);
    effects.consume(code);
    return next;
  }
};

const math: Construct = { name: "blogMath", tokenize: mathTokenizer(false) };
const displayMath: Construct = { name: "blogDisplayMath", tokenize: mathTokenizer(true) };
const notes: Construct = { name: "blogNoteMarker", tokenize: tokenizeNoteMarker };

const fromMarkdown: Extension = {
  enter: {
    blogMath(token) {
      const raw = this.sliceSerialize(token);
      const delimiter = raw.slice(0, 2) as MathNode["delimiter"];
      this.enter({ type: "blogMath", display: delimiter !== "\\(", delimiter, value: raw.slice(2, -2) }, token);
    },
    blogNoteMarker(token) {
      this.enter({ type: "blogNoteMarker", value: this.sliceSerialize(token).trimEnd() }, token);
    },
  },
  exit: {
    blogMath(token) { this.exit(token); },
    blogNoteMarker(token) { this.exit(token); },
  },
};

export const blogSyntax: Plugin<[], Root> = function () {
  const data = this.data();
  (data.micromarkExtensions ??= []).push({
    text: { 36: math, 92: math }, flow: { 36: displayMath, 58: notes, 92: displayMath },
  });
  (data.fromMarkdownExtensions ??= []).push(fromMarkdown);
};

function groupNotes(children: RootContent[]): RootContent[] {
  const stack: { marker: NoteMarker; children: RootContent[] }[] = [];
  const result: RootContent[] = [];
  const append = (node: RootContent) => (stack.at(-1)?.children ?? result).push(node);

  for (const node of children) {
    if (node.type !== "blogNoteMarker") {
      append(node);
    } else if (node.value.startsWith(":::note")) {
      stack.push({ marker: node, children: [] });
    } else {
      const open = stack.pop();
      if (!open) {
        append(noteParagraph(node));
        continue;
      }
      const style = noteMarker.exec(open.marker.value)?.[1];
      append({
        type: "blogCallout",
        kind: style === "warn" ? "warning" : style === "alert" ? "caution" : "note",
        children: open.children,
      });
    }
  }
  while (stack.length) {
    const { marker, children: contents } = stack.pop()!;
    append(noteParagraph(marker));
    contents.forEach(append);
  }
  return result;
}

function noteParagraph(marker: NoteMarker): RootContent {
  return { type: "paragraph", children: [{ type: "text", value: marker.value }] };
}

export function normalizeTree(parent: Parent, insideLink = false): void {
  parent.children = groupNotes(parent.children).map((node): RootContent => {
    if (node.type === "blogMath" && insideLink) {
      const [before, after] = node.delimiter === "$$" ? ["$$", "$$"] :
        node.display ? ["[", "]"] : ["(", ")"];
      return { type: "text", value: before + node.value + after };
    }
    if ("children" in node) {
      normalizeTree(node, insideLink || node.type === "link" || node.type === "linkReference");
    }
    if (node.type !== "blockquote") return node;
    const paragraph = node.children[0];
    if (paragraph?.type !== "paragraph") return node;
    const first = paragraph.children[0];
    if (first?.type !== "text") return node;
    const marker = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n|$)/i.exec(first.value);
    if (!marker) return node;
    first.value = first.value.slice(marker[0].length);
    if (!first.value) paragraph.children.shift();
    if (!paragraph.children.length) node.children.shift();
    return {
      type: "blogCallout",
      kind: marker[1].toLowerCase() as Callout["kind"],
      children: node.children,
      position: node.position,
    };
  });
}
