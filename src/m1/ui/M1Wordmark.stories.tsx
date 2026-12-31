import type { ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { M1Wordmark } from "./M1Wordmark";
import { cn } from "@/utils/utils";

const meta = {
  title: "M1/Wordmark",
  component: M1Wordmark,
  parameters: { layout: "fullscreen" },
  args: {
    size: "md",
    as: "div"
  },
  argTypes: {
    size: { control: "inline-radio", options: ["sm", "md", "lg"] },
    as: { control: "inline-radio", options: ["div", "span"] }
  }
} satisfies Meta<typeof M1Wordmark>;

export default meta;
type Story = StoryObj<typeof meta>;

function Paper({
  children,
  tone = "canvas"
}: {
  children: ReactNode;
  tone?: "canvas" | "rail" | "auth";
}) {
  return (
    <div
      className={cn(
        "flex min-h-[240px] items-center justify-center p-10",
        tone === "auth" ? "dark m1-auth-panel" : "text-m1-ink",
        tone === "rail" ? "bg-m1-rail" : tone === "canvas" ? "bg-m1-canvas" : null
      )}
    >
      {children}
    </div>
  );
}

export const Default: Story = {
  render: (args) => (
    <Paper>
      <M1Wordmark {...args} />
    </Paper>
  )
};

export const Small: Story = {
  args: { size: "sm" },
  render: (args) => (
    <Paper>
      <M1Wordmark {...args} />
    </Paper>
  )
};

export const Large: Story = {
  args: { size: "lg" },
  render: (args) => (
    <Paper>
      <M1Wordmark {...args} />
    </Paper>
  )
};

export const OnRail: Story = {
  args: { size: "sm" },
  render: (args) => (
    <Paper tone="rail">
      <M1Wordmark {...args} />
    </Paper>
  )
};

export const OnAuthPanel: Story = {
  args: { size: "md" },
  render: (args) => (
    <Paper tone="auth">
      <M1Wordmark {...args} className="text-m1-auth-ink" />
    </Paper>
  )
};

export const Lockups: Story = {
  render: () => (
    <Paper>
      <div className="flex flex-col items-start gap-8">
        <M1Wordmark size="lg" />
        <M1Wordmark size="md" />
        <M1Wordmark size="sm" />
      </div>
    </Paper>
  )
};
