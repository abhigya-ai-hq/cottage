import { describe, expect, test } from "bun:test";
import { create } from "react-test-renderer";
import { M1Button, type M1ButtonVariant } from "./M1Button";
import { M1IconButton } from "./M1IconButton";

describe("M1 control press feedback", () => {
  test.each<M1ButtonVariant>(["primary", "secondary", "ghost", "danger"])(
    "the %s button uses the shared press class instead of a local transition",
    (variant) => {
      const root = create(<M1Button variant={variant}>Send</M1Button>);
      const button = root.root.findByType("button");
      expect(button.props.className).toContain("m1-press");
      expect(button.props.className).not.toContain("active:scale-");
      expect(button.props.className).not.toContain("duration-120");
    }
  );

  test("the icon button uses the icon press class instead of a local transition", () => {
    const root = create(
      <M1IconButton aria-label="Close">
        <span />
      </M1IconButton>
    );
    const button = root.root.findByType("button");
    expect(button.props.className).toContain("m1-press-icon");
    expect(button.props.className).not.toContain("active:scale-");
    expect(button.props.className).not.toContain("duration-120");
  });

  test("a disabled control keeps the press class and stays natively disabled", () => {
    const button = create(<M1Button disabled>Send</M1Button>).root.findByType("button");
    const icon = create(
      <M1IconButton aria-label="Close" disabled>
        <span />
      </M1IconButton>
    ).root.findByType("button");
    expect(button.props.disabled).toBe(true);
    expect(button.props.className).toContain("m1-press");
    expect(icon.props.disabled).toBe(true);
    expect(icon.props.className).toContain("m1-press-icon");
  });
});
