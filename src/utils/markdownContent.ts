function isEscaped(source: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && source[i] === "\\"; i--) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}

function fencedBlockEnd(source: string, start: number): number | null {
  const firstLineEnd = source.indexOf("\n", start);
  const firstLine = source.slice(
    start,
    firstLineEnd === -1 ? source.length : firstLineEnd
  );
  const opening = firstLine.match(/^ {0,3}(`{3,}|~{3,})/);
  if (!opening) return null;

  const marker = opening[1][0];
  const markerLength = opening[1].length;
  let lineStart = firstLineEnd === -1 ? source.length : firstLineEnd + 1;
  while (lineStart < source.length) {
    const lineEnd = source.indexOf("\n", lineStart);
    const line = source.slice(
      lineStart,
      lineEnd === -1 ? source.length : lineEnd
    );
    const closing = line.match(/^ {0,3}(`+|~+)\s*$/);
    if (
      closing &&
      closing[1][0] === marker &&
      closing[1].length >= markerLength
    ) {
      return lineEnd === -1 ? source.length : lineEnd + 1;
    }
    if (lineEnd === -1) return source.length;
    lineStart = lineEnd + 1;
  }
  return source.length;
}

function inlineCodeEnd(source: string, start: number): number | null {
  let markerLength = 1;
  while (source[start + markerLength] === "`") markerLength++;
  const marker = "`".repeat(markerLength);
  let index = start + markerLength;
  while (index < source.length) {
    index = source.indexOf(marker, index);
    if (index === -1) return null;
    if (source[index - 1] !== "`" && source[index + markerLength] !== "`") {
      return index + markerLength;
    }
    index += markerLength;
  }
  return null;
}

function mathDelimiterEnd(
  source: string,
  start: number,
  closing: "\\)" | "\\]"
): number {
  let index = start;
  while (index < source.length) {
    index = source.indexOf(closing, index);
    if (index === -1 || !isEscaped(source, index)) return index;
    index += closing.length;
  }
  return -1;
}

/** 将模型常用的 LaTeX 定界符转为 remark-math 语法，代码区域保持原样。 */
export function normalizeMathDelimiters(
  source: string,
  svgDollarPlaceholder?: string
): string {
  let output = "";
  let cursor = 0;

  while (cursor < source.length) {
    const atLineStart = cursor === 0 || source[cursor - 1] === "\n";
    if (atLineStart) {
      const end = fencedBlockEnd(source, cursor);
      if (end !== null) {
        output += source.slice(cursor, end);
        cursor = end;
        continue;
      }
    }

    if (source[cursor] === "`") {
      const end = inlineCodeEnd(source, cursor);
      if (end !== null) {
        output += source.slice(cursor, end);
        cursor = end;
        continue;
      }
    }

    if (
      source.slice(cursor, cursor + 4).toLowerCase() === "<svg" &&
      /[\s>]/.test(source[cursor + 4] ?? "")
    ) {
      const closing = source.toLowerCase().indexOf("</svg>", cursor + 4);
      const end = closing === -1 ? source.length : closing + 6;
      const svg = source.slice(cursor, end);
      output += svgDollarPlaceholder
        ? svg.split("$").join(svgDollarPlaceholder)
        : svg;
      cursor = end;
      continue;
    }

    if (
      source[cursor] === "\\" &&
      !isEscaped(source, cursor) &&
      (source[cursor + 1] === "(" || source[cursor + 1] === "[")
    ) {
      const inline = source[cursor + 1] === "(";
      const closing = inline ? "\\)" : "\\]";
      const end = mathDelimiterEnd(source, cursor + 2, closing);
      if (end !== -1) {
        const formula = source.slice(cursor + 2, end);
        output += inline ? `$${formula}$` : `\n$$\n${formula.trim()}\n$$\n`;
        cursor = end + 2;
        continue;
      }
    }

    output += source[cursor];
    cursor++;
  }

  return output;
}
