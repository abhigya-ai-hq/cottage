import type { ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { M1Seal, type M1SealState } from "./M1Seal";

const meta = {
  title: "M1/Seal",
  component: M1Seal,
  parameters: { layout: "fullscreen" },
  args: {
    state: "verified",
    size: 16
  },
  argTypes: {
    state: {
      control: "inline-radio",
      options: ["verified", "checking", "failed", "neutral"] satisfies M1SealState[]
    },
    size: { control: "inline-radio", options: [14, 16, 24, 40] }
  }
} satisfies Meta<typeof M1Seal>;

export default meta;
type Story = StoryObj<typeof meta>;

function Frame({ children, tone = "canvas" }: { children: ReactNode; tone?: "canvas" | "auth" }) {
  return (
    <div
      className={
        tone === "auth"
          ? "m1-auth-panel flex min-h-[200px] items-center justify-center gap-6 p-10"
          : "flex min-h-[200px] items-center justify-center gap-6 bg-m1-canvas p-10 text-m1-ink"
      }
    >
      {children}
    </div>
  );
}

const states: M1SealState[] = ["verified", "checking", "failed", "neutral"];

export const Default: Story = {
  render: (args) => (
    <Frame>
      <M1Seal {...args} />
    </Frame>
  )
};

export const States: Story = {
  render: () => (
    <Frame>
      <div className="flex flex-col items-start gap-4">
        {states.map((state) => (
          <div key={state} className="flex items-center gap-3 text-m1-ink-2">
            <M1Seal state={state} size={24} />
            <span className="text-m1-sm">{state}</span>
          </div>
        ))}
      </div>
    </Frame>
  )
};

export const Sizes: Story = {
  render: () => (
    <Frame>
      <div className="flex items-end gap-5 text-m1-ink">
        {([14, 16, 24, 40] as const).map((size) => (
          <div key={size} className="flex flex-col items-center gap-2">
            <M1Seal state="verified" size={size} />
            <span className="text-m1-2xs text-m1-ink-3">{size}</span>
          </div>
        ))}
      </div>
    </Frame>
  )
};

export const OnAuthPanel: Story = {
  render: () => (
    <Frame tone="auth">
      <div className="flex items-center gap-2">
        <M1Seal state="verified" size={16} />
        <span className="text-m1-xs">Attested inference</span>
      </div>
    </Frame>
  )
};

export const Labelled: Story = {
  render: () => (
    <Frame>
      <M1Seal state="verified" size={24} label="Verified" />
    </Frame>
  )
};
