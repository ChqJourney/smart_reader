import { describe, expect, it } from "vitest";
import { normalizeMathDelimiters } from "./markdownContent";

describe("normalizeMathDelimiters", () => {
  it("normalizes inline and display LaTeX delimiters", () => {
    const source = [
      String.raw`行内 \(E=mc^2\)`,
      "",
      String.raw`\[x=\frac{1}{2}\]`,
    ].join("\n");
    const normalized = normalizeMathDelimiters(source);

    expect(normalized).toContain("$E=mc^2$");
    expect(normalized).toContain("$$\nx=\\frac{1}{2}\n$$");
  });

  it("preserves fenced code, inline code, and SVG content", () => {
    const source = [
      "```latex",
      String.raw`\(E=mc^2\)`,
      "```",
      "",
      String.raw`代码：\(x\) 与 ` + "`" + String.raw`\(y\)` + "`",
      "",
      String.raw`<svg><text>\(z=1\)</text></svg>`,
    ].join("\n");

    expect(normalizeMathDelimiters(source)).toBe(
      source.replace(String.raw`代码：\(x\)`, "代码：$x$")
    );
  });

  it("leaves incomplete streaming delimiters untouched", () => {
    const source = String.raw`前文 \(E=mc^2 与 \[x=1`;
    expect(normalizeMathDelimiters(source)).toBe(source);
  });

  it("does not convert escaped delimiters", () => {
    const source = String.raw`普通括号 \\(x\\)`;
    expect(normalizeMathDelimiters(source)).toBe(source);
  });
});
