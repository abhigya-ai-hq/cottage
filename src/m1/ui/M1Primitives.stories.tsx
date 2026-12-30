import type { ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { MonitorSmartphone, Plus, Search, X } from "lucide-react";
import { M1Button } from "./M1Button";
import { M1Field } from "./M1Field";
import { M1IconButton } from "./M1IconButton";

const meta = {
  title: "M1/Primitives",
  component: M1Button,
  parameters: { layout: "fullscreen" }
} satisfies Meta<typeof M1Button>;

export default meta;
type Story = StoryObj<typeof meta>;

function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-dvh bg-m1-canvas px-6 py-12 text-m1-ink sm:px-10">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-10">{children}</div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-4">
      <h2 className="text-m1-2xs font-semibold uppercase text-m1-ink-3">{title}</h2>
      {children}
    </section>
  );
}

export const Default: Story = {
  render: () => (
    <Frame>
      <Section title="Buttons">
        <div className="flex flex-wrap items-center gap-3">
          <M1Button>Send</M1Button>
          <M1Button size="lg">Continue</M1Button>
          <M1Button variant="secondary">Cancel</M1Button>
          <M1Button variant="secondary" size="default">
            Restore
          </M1Button>
          <M1Button variant="ghost">Discard</M1Button>
          <M1Button variant="ghost" size="default">
            Use recovery key
          </M1Button>
          <M1Button variant="danger">Revoke</M1Button>
        </div>
      </Section>

      <Section title="Disabled">
        <div className="flex flex-wrap items-center gap-3">
          <M1Button disabled>Send</M1Button>
          <M1Button variant="secondary" disabled>
            Cancel
          </M1Button>
          <M1Button variant="ghost" disabled>
            Discard
          </M1Button>
          <M1IconButton aria-label="New chat" disabled>
            <Plus />
          </M1IconButton>
        </div>
      </Section>

      <Section title="Links">
        <div className="flex flex-wrap items-center gap-3">
          <M1Button asChild variant="secondary">
            <a href="#story">Open documentation</a>
          </M1Button>
          <M1Button asChild variant="ghost">
            <a href="#story">Back to sign in</a>
          </M1Button>
        </div>
      </Section>

      <Section title="Icon buttons">
        <div className="flex flex-wrap items-center gap-3">
          <M1IconButton aria-label="New chat">
            <Plus />
          </M1IconButton>
          <M1IconButton aria-label="Search conversations">
            <Search />
          </M1IconButton>
          <M1IconButton aria-label="Close" variant="surface">
            <X />
          </M1IconButton>
          <M1IconButton aria-label="Devices" variant="surface">
            <MonitorSmartphone />
          </M1IconButton>
        </div>
      </Section>

      <Section title="Fields">
        <div className="grid w-full max-w-sm gap-6">
          <M1Field
            label="Email"
            type="email"
            autoComplete="email"
            placeholder="you@example.com"
            hint="Use the address you signed up with."
          />
          <M1Field label="Password" type="password" autoComplete="current-password" />
          <M1Field
            label="Email"
            type="email"
            defaultValue="not-an-email"
            error="Enter a valid email address."
          />
          <M1Field label="Search" size="sm" placeholder="Search conversations" />
          <M1Field label="Email" type="email" defaultValue="you@example.com" disabled />
        </div>
      </Section>
    </Frame>
  )
};
