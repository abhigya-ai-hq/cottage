import { expect, test } from "bun:test";
import { useState } from "react";
import { act, create, type ReactTestInstance } from "react-test-renderer";
import { M1Field } from "./M1Field";

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

function hasAncestor(node: ReactTestInstance, type: string): boolean {
  let current: ReactTestInstance | null = node.parent;
  while (current) {
    if (current.type === type) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

test("the label is associated with the input", () => {
  const renderer = create(
    <M1Field id="m1-auth-email" label="Email" type="email" autoComplete="email" />
  );

  const input = renderer.root.findByType("input");
  const label = renderer.root.findByType("label");

  expect(input.props.id).toBe("m1-auth-email");
  expect(label.props.htmlFor).toBe("m1-auth-email");
  expect(textOf(label)).toBe("Email");
});

test("the hint is described by the input", () => {
  const renderer = create(
    <M1Field id="m1-auth-password" label="Password" hint="At least 12 characters." />
  );

  const input = renderer.root.findByType("input");
  const hint = renderer.root
    .findAllByType("p")
    .find((node) => textOf(node).includes("At least 12"));

  expect(hint).toBeDefined();
  expect(input.props["aria-describedby"]).toBe(hint?.props.id);
  expect(input.props["aria-invalid"]).toBeUndefined();
});

test("an error replaces the hint and marks the field invalid", () => {
  const renderer = create(
    <M1Field
      id="m1-auth-email"
      label="Email"
      hint="Use the address you signed up with."
      error="Enter a valid email address."
    />
  );

  const input = renderer.root.findByType("input");
  const paragraphs = renderer.root.findAllByType("p");
  const error = paragraphs.find((node) => textOf(node).includes("Enter a valid email"));
  const hint = paragraphs.find((node) => textOf(node).includes("Use the address"));

  expect(error).toBeDefined();
  expect(hint).toBeUndefined();
  expect(input.props["aria-invalid"]).toBe(true);
  expect(input.props["aria-describedby"]).toBe(error?.props.id);
});

test("trailing content renders beside the input, outside the label", () => {
  const renderer = create(
    <M1Field
      id="m1-auth-password"
      label="Password"
      type="password"
      hint="At least 12 characters."
      trailing={
        <button type="button" aria-label="Show password">
          Show
        </button>
      }
    />
  );

  const input = renderer.root.findByType("input");
  const reveal = renderer.root.findByProps({ "aria-label": "Show password" });

  expect(reveal).toBeDefined();
  expect(textOf(reveal)).toBe("Show");
  expect(hasAncestor(reveal, "label")).toBe(false);

  // The reveal and the input share the same relative field wrapper, so the
  // control sits inside the field without becoming part of its label.
  const wrapper = input.parent;
  expect(wrapper).not.toBeNull();
  expect(wrapper?.findAllByProps({ "aria-label": "Show password" })).toContain(reveal);
});

test("trailing content keeps the input typeable and described", () => {
  function Controlled() {
    const [value, setValue] = useState("");
    return (
      <M1Field
        id="m1-auth-password"
        label="Password"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        hint="At least 12 characters."
        trailing={
          <button type="button" aria-label="Show password">
            Show
          </button>
        }
      />
    );
  }

  const renderer = create(<Controlled />);
  const input = renderer.root.findByType("input");

  expect(input.props.value).toBe("");
  expect(input.props["aria-describedby"]).toBe("m1-auth-password-hint");

  act(() => {
    input.props.onChange({ target: { value: "correct horse battery" } });
  });

  expect(renderer.root.findByType("input").props.value).toBe("correct horse battery");
});

test("leading content renders inside the field before the input", () => {
  const renderer = create(
    <M1Field
      id="m1-search"
      label="Search"
      leading={<span data-testid="leading-glyph">Q</span>}
      trailing={
        <button type="button" aria-label="Clear search">
          Clear
        </button>
      }
    />
  );

  const input = renderer.root.findByType("input");
  const leading = renderer.root.findByProps({ "data-testid": "leading-glyph" });
  const wrapper = input.parent;

  expect(hasAncestor(leading, "label")).toBe(false);
  expect(wrapper?.findAllByProps({ "data-testid": "leading-glyph" })).toContain(leading);
  expect(input.props.className).toContain("m1-field-leading");
  expect(input.props.className).toContain("m1-field-trailing");
});
