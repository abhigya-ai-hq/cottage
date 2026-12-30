import { useState, type ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { DeviceActionError, type DeviceActionErrorCode } from "@/ports/deviceActions";
import type { DeviceToolSpec } from "@/ports/deviceActionTools";
import { unavailableDeviceActionsPort } from "@/platform/devicePorts";
import { M1Button } from "@/m1/ui/M1Button";
import { DeviceActionSheet } from "./DeviceActionSheet";
import { DeviceActionPicker } from "./DeviceActionPicker";
import { deviceToolById } from "./deviceActionHost";
import type { DeviceActionArguments } from "./deviceActionPresentation";

/**
 * The phone actions, rendered where they actually appear: the confirmation
 * sheet over the desk and the picker it is reached from.
 *
 * Every fixture below is a phone the browser is not. The port is the
 * fail-closed one, and each story supplies the run itself, so what is captured
 * is the state the flow produces after a real press of the confirm control:
 * idle, running, done, and one frame per failure code.
 *
 * No real number, address or account appears here. The alarm's label is a
 * fixture, and the numbers in the picker's own copy are the manifest's.
 */

const meta = {
  title: "M1/Device actions",
  parameters: { layout: "fullscreen" }
} satisfies Meta;

export default meta;
type Story = StoryObj;

const ALARM: DeviceActionArguments = {
  hour: 18,
  minute: 30,
  days: [1, 2, 3, 4, 5],
  label: "Gym"
};

/** The desk a sheet sits on. Never the subject; the sheet is. */
function Desk({ children }: { children?: ReactNode }) {
  return (
    <div data-m1-app className="relative min-h-dvh w-full overflow-hidden bg-m1-canvas text-m1-ink">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            "radial-gradient(120% 80% at 50% 0%, hsl(var(--m1-signal-soft)) 0%, hsl(var(--m1-user)) 58%, hsl(var(--m1-rail)) 100%)"
        }}
      />
      {children}
    </div>
  );
}

/** A closed sheet can be opened again, so the story stays reviewable. */
function Reopen({ onOpen }: { onOpen: () => void }) {
  return (
    <div className="relative flex min-h-dvh items-center justify-center">
      <M1Button type="button" variant="secondary" size="md" onClick={onOpen}>
        Open the sheet
      </M1Button>
    </div>
  );
}

function SheetStage({
  toolId,
  args = {},
  realm = "android",
  autoRun = false,
  pending = false,
  detail,
  code
}: {
  toolId: DeviceToolSpec["id"];
  args?: DeviceActionArguments;
  realm?: "ios" | "android";
  autoRun?: boolean;
  /** The phone has not answered yet; the run never settles. */
  pending?: boolean;
  /** What the phone reported, when the frame is about the reported value. */
  detail?: string;
  code?: DeviceActionErrorCode;
}) {
  const [open, setOpen] = useState(true);
  const tool = deviceToolById(toolId);

  if (tool === undefined) {
    return <Desk />;
  }

  const run = async () => {
    if (pending) return new Promise<never>(() => {});
    if (code !== undefined) throw new DeviceActionError(code, code);
    return detail === undefined ? {} : { detail };
  };

  return (
    <Desk>
      {open ? (
        <DeviceActionSheet
          open
          onOpenChange={setOpen}
          tool={tool}
          args={args}
          port={unavailableDeviceActionsPort}
          realm={realm}
          run={run}
          autoRun={autoRun}
        />
      ) : (
        <Reopen onOpen={() => setOpen(true)} />
      )}
    </Desk>
  );
}

function PickerStage({
  realm = "android",
  defaultToolId,
  defaultOptionalOpen = false
}: {
  realm?: "ios" | "android";
  defaultToolId?: DeviceToolSpec["id"];
  defaultOptionalOpen?: boolean;
}) {
  const [open, setOpen] = useState(true);

  return (
    <Desk>
      {open ? (
        <DeviceActionPicker
          open
          onOpenChange={setOpen}
          realm={realm}
          defaultToolId={defaultToolId}
          defaultOptionalOpen={defaultOptionalOpen}
          onChoose={() => {}}
        />
      ) : (
        <Reopen onOpen={() => setOpen(true)} />
      )}
    </Desk>
  );
}

export const Idle: Story = {
  name: "Waiting for a yes",
  render: () => <SheetStage toolId="alarm_set" args={ALARM} />
};

/** The alarm's summary is the whole statement: a time, the repeat, the label. */
export const IdleNoExtras: Story = {
  name: "Waiting for a yes, one line",
  render: () => <SheetStage toolId="clipboard_read" />
};

/** A message keeps the text it will fill in, under the summary line. */
export const IdleDetails: Story = {
  name: "Waiting for a yes, with the text",
  render: () => (
    <SheetStage
      toolId="message_compose"
      args={{
        channel: "whatsapp",
        recipient: "Sam",
        body: "See you at five. I'll bring the notes."
      }}
    />
  )
};

/**
 * The same confirmation on iOS, where the alarm is AlarmKit's own. The promise
 * line says so; the Android frame above says the Clock app confirms it.
 */
export const IdleIos: Story = {
  name: "Waiting for a yes, on iOS",
  render: () => <SheetStage toolId="alarm_set" args={ALARM} realm="ios" />
};

/** The done line follows the realm too: no Clock app on iOS. */
export const DoneIos: Story = {
  name: "Confirmed on iOS, AlarmKit",
  render: () => <SheetStage toolId="alarm_set" args={ALARM} realm="ios" autoRun />
};

/**
 * The percentage the phone reports, not the one requested. The frame asks for
 * 40% and the port answers 35%; the sheet says what the OS confirmed.
 */
export const DoneVolume: Story = {
  name: "Confirmed at the volume the phone set",
  render: () => (
    <SheetStage
      toolId="volume_set"
      args={{ percent: 40 }}
      autoRun
      detail="Media volume is at 35%."
    />
  )
};

export const Running: Story = {
  name: "Asking the phone",
  render: () => <SheetStage toolId="alarm_set" args={ALARM} autoRun pending />
};

export const Done: Story = {
  name: "Confirmed by the phone",
  render: () => <SheetStage toolId="alarm_set" args={ALARM} autoRun />
};

export const Unavailable: Story = {
  name: "Not available on this device",
  render: () => <SheetStage toolId="volume_set" args={{ percent: 40 }} autoRun code="unavailable" />
};

export const Permission: Story = {
  name: "Permission refused",
  render: () => <SheetStage toolId="alarm_set" args={ALARM} autoRun code="permission-denied" />
};

export const Invalid: Story = {
  name: "Details the phone refused",
  render: () => <SheetStage toolId="alarm_set" args={ALARM} autoRun code="invalid" />
};

export const Failed: Story = {
  name: "The phone reported a failure",
  render: () => <SheetStage toolId="alarm_set" args={ALARM} autoRun code="failed" />
};

export const Cancelled: Story = {
  name: "Dismissed on the phone",
  render: () => (
    <SheetStage
      toolId="navigate"
      args={{ destination: "Train station" }}
      autoRun
      code="cancelled"
    />
  )
};

export const Picker: Story = {
  name: "Every action this phone offers",
  render: () => <PickerStage />
};

/** A timestamp is typed, so the form states the shape and shows an example. */
export const PickerCalendar: Story = {
  name: "The calendar details, with the time format",
  render: () => <PickerStage defaultToolId="calendar_create" />
};

export const PickerDetails: Story = {
  name: "The details one action needs",
  render: () => <PickerStage defaultToolId="message_compose" />
};

export const PickerOptional: Story = {
  name: "Optional details, opened",
  render: () => <PickerStage defaultToolId="message_compose" defaultOptionalOpen />
};

/** The list is the real one on iOS: no payments, no row it cannot open. */
export const PickerIos: Story = {
  name: "iPhone: no payment rail",
  render: () => <PickerStage realm="ios" />
};
