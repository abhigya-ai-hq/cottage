import type { Meta, StoryObj } from "@storybook/react";
import { Markdown } from "./markdown";

const sample = `# Markdown rendering

This story exercises the chat markdown pipeline with **bold**, _emphasis_, and a [link](https://example.com).

## Lists

- First item
- Second item
  - Nested item

## Code

\`\`\`ts
const greeting = "hello";
console.log(greeting);
\`\`\`

## Table

| Name | Value |
| --- | --- |
| Alpha | 1 |
| Beta | 2 |

> A blockquote for longer supporting text.

Inline math: $E = mc^2$.
`;

const meta = {
  title: "Chat/Markdown",
  component: Markdown,
  args: {
    content: sample
  },
  decorators: [
    (Story) => (
      <div className="w-[720px] max-w-full">
        <Story />
      </div>
    )
  ]
} satisfies Meta<typeof Markdown>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Loading: Story = {
  args: {
    content: "Streaming response...",
    loading: true
  }
};
