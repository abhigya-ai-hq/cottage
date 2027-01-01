import type { ReactElement } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import type { ProjectRecord } from "../conversationStore";
import { ProjectPicker, type ProjectPickerRunTarget } from "./ProjectPicker";

const PILOT: ProjectRecord = {
  id: "pilot-renewal",
  name: "Pilot renewal",
  createdAt: "2026-12-01T09:00:00.000Z",
  instructions: null
};

const ATLAS: ProjectRecord = {
  id: "atlas",
  name: "Atlas migration",
  createdAt: "2026-12-02T09:00:00.000Z",
  instructions: null
};

const LOCAL: ProjectPickerRunTarget = {
  kind: "local",
  key: "local",
  alias: null,
  path: null,
  label: "This device"
};

const STUDIO: ProjectPickerRunTarget = {
  kind: "ssh",
  key: "ssh:desktop-1:studio",
  alias: "studio",
  path: "/home/reader/pilot-renewal",
  label: "studio"
};

const HOST: ProjectPickerRunTarget = {
  kind: "host",
  key: "host:device-2",
  alias: null,
  path: null,
  label: "Studio Mac"
};

function frame(children: ReactElement): ReactElement {
  return (
    <div className="flex min-h-[28rem] w-full items-end justify-center bg-m1-canvas p-8">
      <div className="flex w-full max-w-[768px] flex-col gap-3">
        {children}
        <div className="rounded-m1-lg border border-m1-line bg-m1-surface p-4 text-m1-sm text-m1-ink-3">
          Do anything
        </div>
      </div>
    </div>
  );
}

const meta = {
  title: "M1/Project picker",
  parameters: { layout: "fullscreen" }
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  name: "Project on this device",
  render: () =>
    frame(
      <ProjectPicker
        projects={[ATLAS, PILOT]}
        currentProjectId={null}
        draftTarget={LOCAL}
        projectRoots={{ atlas: "/Projects/atlas" }}
        canChooseFolder
        canCreateProject
        onSelectProject={() => {}}
        onChooseFolder={() => {}}
        onCreateProject={async () => null}
      />
    )
};

export const SshHostProjects: Story = {
  name: "SSH host projects",
  render: () =>
    frame(
      <ProjectPicker
        projects={[PILOT, ATLAS]}
        currentProjectId={null}
        draftTarget={STUDIO}
        projectTargets={{ "pilot-renewal": STUDIO }}
        canChooseFolder
        canCreateProject
        initialOpen
        onSelectProject={() => {}}
        onChooseFolder={() => {}}
        onCreateProject={async () => null}
      />
    )
};

export const LinkedHostProjects: Story = {
  name: "Linked host with no projects",
  render: () =>
    frame(
      <ProjectPicker
        projects={[PILOT]}
        currentProjectId={null}
        draftTarget={HOST}
        projectTargets={{ "pilot-renewal": STUDIO }}
        canChooseFolder
        canCreateProject
        initialOpen
        onSelectProject={() => {}}
        onChooseFolder={() => {}}
        onCreateProject={async () => null}
      />
    )
};

export const Notice: Story = {
  name: "Refused folder notice",
  render: () =>
    frame(
      <ProjectPicker
        projects={[ATLAS]}
        currentProjectId={null}
        draftTarget={LOCAL}
        canChooseFolder
        notice="That folder was not saved."
        onSelectProject={() => {}}
        onChooseFolder={() => {}}
      />
    )
};

function compactFrame(children: ReactElement): ReactElement {
  return (
    <div className="flex min-h-[28rem] w-full items-end justify-center bg-m1-canvas p-8">
      <div className="flex w-full max-w-[768px] flex-col gap-3">
        <div className="m1-start-console" data-testid="m1-start-console">
          <div className="flex items-center justify-between gap-2 px-4 pb-3 pt-2">
            <div className="flex min-w-0 flex-1 items-center gap-1 pl-1 md:gap-2">
              <span className="text-m1-sm font-medium text-m1-ink-3">GPT-OSS 120B</span>
              {children}
            </div>
            <span className="shrink-0 text-m1-sm font-medium text-m1-ink-3">Send</span>
          </div>
        </div>
        <div className="rounded-m1-lg border border-m1-line bg-m1-surface p-4 text-m1-sm text-m1-ink-3">
          Do anything
        </div>
      </div>
    </div>
  );
}

export const CompactNoProject: Story = {
  name: "Compact · no project",
  render: () =>
    compactFrame(
      <ProjectPicker
        projects={[ATLAS, PILOT]}
        currentProjectId={null}
        draftTarget={LOCAL}
        projectRoots={{ atlas: "/Projects/atlas" }}
        canChooseFolder
        canCreateProject
        variant="compact"
        onSelectProject={() => {}}
        onChooseFolder={() => {}}
        onCreateProject={async () => null}
      />
    )
};

export const CompactSelected: Story = {
  name: "Compact · selected project",
  render: () =>
    compactFrame(
      <ProjectPicker
        projects={[ATLAS, PILOT]}
        currentProjectId="pilot-renewal"
        draftTarget={LOCAL}
        projectRoots={{ atlas: "/Projects/atlas" }}
        canChooseFolder
        canCreateProject
        variant="compact"
        onSelectProject={() => {}}
        onChooseFolder={() => {}}
        onCreateProject={async () => null}
      />
    )
};

export const CompactNeedsProject: Story = {
  name: "Compact · needs project",
  render: () =>
    compactFrame(
      <ProjectPicker
        projects={[ATLAS, PILOT]}
        currentProjectId={null}
        draftTarget={HOST}
        projectTargets={{ "pilot-renewal": STUDIO }}
        canChooseFolder
        canCreateProject
        variant="compact"
        needsProject
        onSelectProject={() => {}}
        onChooseFolder={() => {}}
        onCreateProject={async () => null}
      />
    )
};

export const CompactMenu: Story = {
  name: "Compact · menu open",
  render: () =>
    compactFrame(
      <ProjectPicker
        projects={[ATLAS, PILOT]}
        currentProjectId="pilot-renewal"
        draftTarget={LOCAL}
        projectRoots={{ atlas: "/Projects/atlas" }}
        canChooseFolder
        canCreateProject
        variant="compact"
        initialOpen
        onSelectProject={() => {}}
        onChooseFolder={() => {}}
        onCreateProject={async () => null}
      />
    )
};
