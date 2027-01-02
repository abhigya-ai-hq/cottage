# Remove New-Chat Mark Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the standalone fingerprint mark from the new-chat empty state while keeping the headline and entrance motion.

**Architecture:** `M1EmptyState` renders one headline inside its entrance wrapper. Delete the decorative seal markup, update its tests to assert the mark is absent, and leave all other brand placement untouched.

**Tech Stack:** React, TypeScript, Bun test, react-test-renderer, Tailwind CSS.

**Spec:** `docs/superpowers/specs/2027-01-02-remove-new-chat-logo-design.md`

## Global Constraints

- Keep sidebar and compact-header wordmarks unchanged.
- Do not add or modify brand assets or dependencies.
- Keep the headline copy `What are we working on?` and its accessible heading.
- Keep reduced-motion behavior and the single entrance animation.

## Review Focus

- Narrow and landscape layouts must not gain vertical offsets after the seal is removed.
- Light and dark themes must both render without mark images.
- Reduced-motion rendering must still show the headline in its final frame.

---

### Task 1: Remove the new-chat mark

**Files:**
- Modify: `src/m1/chat/M1EmptyState.tsx`
- Test: `src/m1/chat/M1EmptyState.test.tsx`

**Interfaces:**
- Consumes: existing `M1EmptyState` component and `M1_START_COPY.hero`.
- Produces: unchanged `M1EmptyState` props and exports; no `m1-start-seal` node or mark images.

- [ ] **Step 1: Update the test first**

Replace the first test in `src/m1/chat/M1EmptyState.test.tsx` with:

```tsx
test("the start sheet centres the headline with no brand mark", () => {
  let root!: ReturnType<typeof create>;
  act(() => {
    root = create(<M1EmptyState reduceMotion />);
  });

  const sheet = root.root.findByProps({ "data-testid": "m1-start-sheet" });
  expect(sheet.props["aria-labelledby"]).toBe("m1-start-title");
  expect(classNames(sheet)).toContain("items-center");
  expect(classNames(sheet)).toContain("text-center");
  expect(classNames(sheet)).not.toContain("md:max-w");
  expect(classNames(sheet)).not.toContain("mt-");
  expect(classNames(sheet)).not.toContain("mb-");

  expect(root.root.findAllByProps({ "data-testid": "m1-start-seal" })).toHaveLength(0);
  expect(root.root.findAllByType("img")).toHaveLength(0);

  const heading = root.root.findByType("h1");
  expect(heading.props.id).toBe("m1-start-title");
  expect(textOf(heading)).toBe("What are we working on?");
  expect(textOf(heading)).toBe(M1_START_COPY.hero);
  expect(classNames(heading)).toContain("text-m1-display");
  expect(classNames(heading)).toContain("md:text-m1-hero");
  expect(classNames(heading)).toContain("text-m1-ink");
  expect(classNames(heading)).toContain("font-semibold");
  expect(heading.findAllByType("span")).toHaveLength(0);

  root.unmount();
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `bun test src/m1/chat/M1EmptyState.test.tsx`
Expected: FAIL because `m1-start-seal` and mark `<img>` elements still exist.

- [ ] **Step 3: Remove the seal markup in `src/m1/chat/M1EmptyState.tsx`**

Delete the `span` with `data-testid="m1-start-seal"` and both `<img>` children.
Update the JSDoc above `M1EmptyState` to say the start sheet is the quiet top
of the empty chat with only the question, and update the `M1_ENTRANCE` comment
to refer to the headline instead of the seal.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `bun test src/m1/chat/M1EmptyState.test.tsx`
Expected: all tests in the file pass.

- [ ] **Step 5: Commit**

```bash
git add src/m1/chat/M1EmptyState.tsx src/m1/chat/M1EmptyState.test.tsx docs/superpowers
git commit -m "fix(ui): remove mark from new-chat empty state"
```
