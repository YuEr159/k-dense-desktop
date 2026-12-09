import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { Message, MessageContent } from "./message";

/**
 * The bubble used to size itself with `w-fit`, i.e. shrink-to-fit against its
 * contents. That makes a collapsed disclosure exactly as wide as the longest
 * line it contains, and the reasoning text is `whitespace-pre-wrap` — so as the
 * model's thinking grew, the bubble (and every code block inside it) grew with
 * it, and the transcript column's widening never reached them.
 *
 * These assertions pin the layout contract rather than the rendering: the
 * container must fill the column, and must be allowed to shrink below its
 * content so `truncate`/`overflow` children can do their job.
 */
describe("MessageContent sizing", () => {
  it("fills its column instead of shrink-wrapping its contents", () => {
    const { container } = render(
      <Message from="assistant">
        <MessageContent data-testid="bubble">
          <p>short</p>
          <pre>{"x".repeat(4000)}</pre>
        </MessageContent>
      </Message>,
    );
    const bubble = container.querySelector('[data-testid="bubble"]')!;
    const classes = bubble.className.split(/\s+/);
    // The unqualified width utility is the one that applies here; `w-fit` may
    // only appear scoped to the user variant, where shrink-to-fit is right.
    expect(classes).toContain("w-full");
    expect(classes).not.toContain("w-fit");
  });

  it("can shrink below its content so long tokens do not set the width", () => {
    const { container } = render(
      <Message from="assistant">
        <MessageContent data-testid="bubble">content</MessageContent>
      </Message>,
    );
    const bubble = container.querySelector('[data-testid="bubble"]')!;
    expect(bubble.className.split(/\s+/)).toContain("min-w-0");
  });
});
