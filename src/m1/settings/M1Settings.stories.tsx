import { useEffect, useState, type ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { useOptionalTheme } from "@/contexts/ThemeContext";
import type { AuthPort } from "@/ports/auth";
import type { FileSaveOutcome } from "@/ports/file";
import type { SessionsPort } from "@/adapters/better-auth/sessions";
import type { ConversationRecord } from "@/m1/conversationStore";
import { Sessions, type DeviceTablePort } from "@/m1/Sessions";
import type { DeviceRegistryPort } from "@/m1/deviceRegistry";
import type { DeviceEnforcementPort } from "@/m1/deviceEnforcement";
import type { MemoryRepository } from "@/m1/evoluMemory";
import type { MemoryEnabledStorage } from "@/m1/memory/memoryEnabled";
import { MEMORY_ENABLED_STORAGE_KEY } from "@/m1/memory/memoryEnabled";
import type { MemoryRecord } from "@/m1/memory/types";
import { M1ExportSourceContext, type ExportFile } from "@/m1/export";
import {
  M1_PREFERENCES_SCHEMA,
  M1_PREFERENCES_STORAGE_KEY,
  type M1PreferenceStorage
} from "@/m1/preferences";
import {
  M1SettingsPage,
  type AccountDataPort,
  type DeviceGrantsPort,
  type M1SettingsTheme
} from "@/m1/settings/M1SettingsPage";
import type { SettingsTab } from "@/m1/settings/settingsTabs";
import { registerSyncRegistrationOpener } from "@/m1/syncRegistrationEntry";
import { TrustReport } from "@/m1/TrustReport";
import { initialTrustState, type TrustState } from "@/m1/trustStatus";
import { useIsCompactLayout } from "@/m1/useIsCompactLayout";
import { createReadAloud, type ReadAloudEngine } from "@/m1/voice";
import type { SpeechOutput } from "@/ports/speech";

/**
 * A stored non-default step. The page applies it through its own Text size
 * control on mount, so the frame exercises the real path instead of a hand-set
 * root font-size that could drift from what the code does.
 */
const LARGER_PREFERENCE_STORAGE: M1PreferenceStorage = {
  getItem: (key) =>
    key === M1_PREFERENCES_STORAGE_KEY
      ? JSON.stringify({ schema: M1_PREFERENCES_SCHEMA, textSize: "larger" })
      : null,
  setItem: () => {}
};

/**
 * The trust tab reads a real report; the frame supplies a verified state so the
 * card renders its three facts and the allowed-tools section keeps its place.
 */
const TRUST_VERIFIED: TrustState = {
  ...initialTrustState,
  status: "verified",
  digestTrust: "match",
  previousDigest: "b".repeat(64),
  summary: {
    verified: true,
    host: "router.example.test",
    verifiedAt: "2026-12-01T10:00:00.000Z",
    verifier: "tinfoil 2.0.0-rc.6",
    steps: [],
    codeDigest: "a".repeat(64),
    freshness: { state: "fresh", label: "Fresh" },
    cryptoMaterial: []
  }
};

const TRUST_FAILED: TrustState = {
  ...initialTrustState,
  status: "failed",
  digestTrust: "unchecked",
  error: {
    category: "attestation",
    reason: "rejected",
    message: "The router report did not verify."
  }
};

function trustCard(trust: TrustState): ReactNode {
  return <TrustReport trust={trust} onRetry={() => {}} onAcceptDigest={() => {}} />;
}

function message(conversationId: string, id: string, text: string, createdAt: string) {
  return {
    id,
    conversationId,
    role: "user" as const,
    text,
    createdAt,
    deviceId: "device-1",
    status: "complete" as const
  };
}

const RECORDS: ConversationRecord[] = [
  {
    id: "chat-renewal",
    title: "Pilot renewal terms",
    model: "gpt-oss-120b",
    createdAt: "2026-11-30T09:12:00.000Z",
    messages: [
      message(
        "chat-renewal",
        "message-renewal",
        "Draft a short summary of the renewal terms for the pilot, including the notice period.",
        "2026-11-30T09:13:00.000Z"
      )
    ]
  },
  {
    id: "chat-router",
    title: "Router attestation notes",
    model: "gpt-oss-120b",
    createdAt: "2026-11-29T16:40:00.000Z",
    messages: [
      message(
        "chat-router",
        "message-router",
        "The router attestation is fresh and the prompt is only sent after verification. " +
          "The transcript stays on this device and the details record the verification time.",
        "2026-11-29T16:41:00.000Z"
      )
    ]
  },
  {
    id: "chat-draft",
    title: "Draft a note to the team",
    model: "gpt-oss-120b",
    createdAt: "2026-11-29T11:05:00.000Z",
    messages: [
      message(
        "chat-draft",
        "message-draft",
        "Keep it to three short paragraphs and leave the decision to Friday's review.",
        "2026-11-29T11:06:00.000Z"
      )
    ]
  },
  {
    id: "chat-compare",
    title: "Compare two onboarding options",
    model: "gpt-oss-120b",
    createdAt: "2026-11-28T18:22:00.000Z",
    messages: []
  },
  {
    id: "chat-quiet",
    title: "A quiet place to think",
    model: "gpt-oss-120b",
    createdAt: "2026-11-27T14:00:00.000Z",
    messages: []
  },
  {
    id: "chat-earlier",
    title: "Earlier notes",
    model: "gpt-oss-120b",
    createdAt: "2026-11-20T10:30:00.000Z",
    messages: []
  }
];

// The account is signed in and its records are readable; that is what the page
// shows when the synced workspace is open.
const EXPORT_SOURCE = { signedIn: true, authMode: "web", conversations: RECORDS } as const;

/**
 * The Devices tab renders the same manager as `/sessions`; these are its
 * fixtures, so the frame captures real rows instead of a mocked panel.
 */
function encodeStorySegment(value: unknown): string {
  return btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function storyEntitlementToken(): string {
  const payload = encodeStorySegment({
    exp: Math.floor(Date.now() / 1000) + 900,
    sub: "story-user",
    scope: "chat"
  });
  return `${payload}.${encodeStorySegment("storybook-signature")}`;
}

const DEVICE_STORY_AUTH: AuthPort = {
  getSession: async () => ({
    userId: "story-user",
    entitled: true,
    email: "person@example.test"
  }),
  mintToken: async () => storyEntitlementToken(),
  signIn: async () => {},
  signUp: async () => ({ sessionCreated: true }),
  sendVerificationEmail: async () => {},
  signOut: async () => {}
};

const DEVICE_STORY_SESSIONS: SessionsPort = {
  list: async () => ({
    kind: "ok",
    sessions: [
      {
        id: "story-current",
        createdAt: "2026-11-29T09:12:00.000Z",
        updatedAt: "2026-11-29T09:12:00.000Z",
        expiresAt: "2026-12-29T09:12:00.000Z",
        ipAddress: "203.0.113.24",
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        current: true
      },
      {
        id: "story-phone",
        createdAt: "2026-11-27T18:04:00.000Z",
        updatedAt: "2026-11-28T08:30:00.000Z",
        expiresAt: "2026-12-27T18:04:00.000Z",
        ipAddress: null,
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1",
        current: false
      }
    ]
  }),
  revoke: async () => ({ kind: "revoked" })
};

const DEVICE_STORY_REGISTRY: DeviceRegistryPort = {
  list: async () => ({
    kind: "ok",
    devices: [
      {
        deviceId: "hT7kR2mQ9xL4pN8vB3cF6wZ1sJ5dG0yA2eU7iO4rK9",
        ownerId: "AQEBAQEBAQEBAQEBAQEBAQ",
        createdAt: "2026-11-02T09:14:00.000Z",
        revokedAt: null
      },
      {
        deviceId: "mR3vQ2sT7bY1nK8pL5wX0cZ4aH6jF9dG2eS1uV8k",
        ownerId: "AQEBAQEBAQEBAQEBAQEBAQ",
        createdAt: "2026-10-20T08:00:00.000Z",
        revokedAt: "2026-11-28T18:24:00.000Z"
      }
    ]
  })
};

const DEVICE_STORY_CACHE: DeviceTablePort = {
  list: async () => ({
    kind: "ok",
    localDeviceId: "hT7kR2mQ9xL4pN8vB3cF6wZ1sJ5dG0yA2eU7iO4rK9",
    entries: [
      {
        deviceId: "hT7kR2mQ9xL4pN8vB3cF6wZ1sJ5dG0yA2eU7iO4rK9",
        state: "active",
        signedAt: "2026-11-02T09:14:00.000Z",
        revokedAt: null,
        label: "Chrome on macOS",
        local: true
      },
      {
        deviceId: "mR3vQ2sT7bY1nK8pL5wX0cZ4aH6jF9dG2eS1uV8k",
        state: "revoked",
        signedAt: "2026-10-20T08:00:00.000Z",
        revokedAt: "2026-11-28T18:24:00.000Z",
        label: "Safari on iPhone",
        local: false
      }
    ]
  })
};

/**
 * Fixture memories for the Memory tab. Plain invented facts only; the real
 * store holds rows encrypted in Evolu and this frame never touches it.
 */
const STORY_MEMORIES: readonly MemoryRecord[] = [
  {
    id: "story-memory-profile",
    text:
      "You prefer concise, decision-first replies and live in Lisbon with meetings kept before noon. " +
      "You are building a small sailing dinghy over the winter.",
    createdAt: "2026-11-30T09:12:00.000Z",
    updatedAt: null,
    lastUsedAt: null,
    sourceConversationId: null,
    sourceMessageId: null
  }
];

/** A local-only repository fixture the Memory story can add, edit, and clear. */
function storyMemoryRepository(initial: readonly MemoryRecord[]): MemoryRepository {
  let snapshot = [...initial];
  const listeners = new Set<() => void>();
  let created = 0;
  let stamp = 0;
  const emit = () => {
    for (const listener of listeners) listener();
  };
  const nextStamp = () => new Date(Date.UTC(2026, 11, 1, 12, 0, (stamp += 1))).toISOString();

  return {
    load: async () => snapshot,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async create(text) {
      const id = `story-memory-new-${(created += 1)}`;
      const record: MemoryRecord = {
        id,
        text,
        createdAt: nextStamp(),
        updatedAt: null,
        lastUsedAt: null,
        sourceConversationId: null,
        sourceMessageId: null
      };
      snapshot = [record, ...snapshot];
      emit();
      return id;
    },
    async update(id, text) {
      snapshot = snapshot.map((memory) =>
        memory.id === id ? { ...memory, text, updatedAt: nextStamp() } : memory
      );
      emit();
    },
    async remove(id) {
      snapshot = snapshot.filter((memory) => memory.id !== id);
      emit();
    },
    async clear() {
      snapshot = [];
      emit();
    },
    async replaceProfile(text) {
      const primary = snapshot[0];
      if (primary === undefined) {
        const id = `story-memory-new-${(created += 1)}`;
        snapshot = [
          {
            id,
            text,
            createdAt: nextStamp(),
            updatedAt: null,
            lastUsedAt: null,
            sourceConversationId: null,
            sourceMessageId: null
          }
        ];
      } else {
        snapshot = [{ ...primary, text, updatedAt: nextStamp() }];
      }
      emit();
    },
    async markUsed() {},
    dispose() {
      listeners.clear();
    }
  };
}

/** A fake local store carrying only the enabled flag, as the module does. */
function storyMemoryStorage(enabled: boolean): MemoryEnabledStorage {
  const values = new Map([[MEMORY_ENABLED_STORAGE_KEY, JSON.stringify({ schema: 1, enabled })]]);
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    }
  };
}

const DEVICE_STORY_ENFORCEMENT: DeviceEnforcementPort = {
  read: async () => ({ enforced: true, revoked: false })
};

/**
 * The Settings frame runs on the bundled engine: the names are the eight
 * curated presets the shell reports, with their indices in the shipped
 * `voices.bin`, because a story cannot load the model and stands in for its
 * answer. A phone has no model and no presets, so its row names the one voice it
 * has, the sealed service's, instead of offering a choice; this frame is the
 * desktop one.
 */
const STORY_BUNDLED: SpeechOutput = {
  availability: async () => ({
    available: true,
    reason: null,
    voices: [
      { index: 3, name: "af_heart" },
      { index: 2, name: "af_bella" },
      { index: 7, name: "af_nova" },
      { index: 9, name: "af_sarah" },
      { index: 16, name: "am_michael" },
      { index: 14, name: "am_fenrir" },
      { index: 26, name: "bm_george" },
      { index: 21, name: "bf_emma" }
    ],
    defaultSpeaker: 3
  }),
  speak: async () => {},
  stop: () => {},
  isSpeaking: () => false
};

const STORY_READ_ALOUD: ReadAloudEngine = createReadAloud(
  () => null,
  () => null,
  {
    speech: () => STORY_BUNDLED,
    language: () => "en-US"
  }
);

const ACCOUNT_STORY_FILE: ExportFile = {
  fileName: "cottage-account-data-2026-12-01.json",
  mime: "application/json;charset=utf-8",
  parts: ['{"kind":"cottage.account.export","plaintext":true}']
};

const STORY_ACCOUNT_DATA: AccountDataPort = {
  exportAccountData: async () => ({ kind: "ok", file: ACCOUNT_STORY_FILE }),
  deleteAccount: async () => ({ kind: "deleted" })
};

async function storySaveAccountData(): Promise<FileSaveOutcome> {
  return { status: "requested" };
}

/**
 * A quiet, empty desk: the page is the subject. The wrapper supplies the same
 * token scope the app shell does (`data-m1-app`) and the positioned parent the
 * page's `absolute inset-0` fills.
 */
function PageStage({
  historyMode,
  storageLabel,
  email = "person@example.test",
  textSize,
  exportOpen = false,
  deleteOpen = false,
  devicesPanel,
  deviceGrants,
  trustDetails,
  readAloud,
  memoryRepository,
  memoryStorage,
  memoryEventTarget,
  tab = "appearance",
  onOpenConnectors,
  accountData,
  onOpenPlan,
  save
}: {
  historyMode: "local" | "synced";
  storageLabel: string;
  /** Native sign-in never learns the address, so those frames pass null. */
  email?: string | null;
  textSize?: "larger";
  exportOpen?: boolean;
  deleteOpen?: boolean;
  devicesPanel?: ReactNode;
  deviceGrants?: DeviceGrantsPort;
  trustDetails?: ReactNode;
  /** The bundled engine whose voice row the frame is showing. */
  readAloud?: ReadAloudEngine;
  /** The repository, storage, and event target the Memory tab reads. */
  memoryRepository?: MemoryRepository | null;
  memoryStorage?: MemoryEnabledStorage | null;
  memoryEventTarget?: EventTarget | null;
  tab?: SettingsTab;
  /** The Connectors row exists only where the connector runtime does. */
  onOpenConnectors?: () => void;
  accountData?: AccountDataPort;
  onOpenPlan?: () => void;
  save?: (file: ExportFile) => Promise<FileSaveOutcome>;
}) {
  const themeContext = useOptionalTheme();
  const compact = useIsCompactLayout();
  const [theme, setTheme] = useState<M1SettingsTheme>(themeContext?.theme ?? "system");

  function handleThemeChange(nextTheme: M1SettingsTheme): void {
    setTheme(nextTheme);
    themeContext?.setTheme(nextTheme);
  }

  // The chat owns this row; a story cannot mount M1Chat, so the frame mirrors
  // the row's markup and copy for the history mode it is showing.
  const clearAllCopy =
    historyMode === "synced"
      ? {
          label: "Clear all threads",
          hint: "Removes every thread from every device you're signed in on. An encrypted copy stays on our servers."
        }
      : {
          label: "Clear local data",
          hint: "Removes this browser's stored copy for this account, including an unreadable copy set aside."
        };

  return (
    <div data-m1-app className="relative min-h-dvh w-full overflow-hidden bg-m1-canvas text-m1-ink">
      <M1ExportSourceContext.Provider value={EXPORT_SOURCE}>
        <M1SettingsPage
          onBack={() => {}}
          email={email}
          historyMode={historyMode}
          theme={theme}
          onThemeChange={handleThemeChange}
          deviceGrants={deviceGrants}
          devicesPanel={devicesPanel}
          trustDetails={trustDetails}
          onOpenConnectors={onOpenConnectors}
          conversationCount={RECORDS.length}
          storageLabel={storageLabel}
          accountData={accountData}
          onOpenPlan={onOpenPlan}
          save={save}
          dataActions={
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
              <p className="text-m1-sm leading-5 text-m1-ink-3">{clearAllCopy.hint}</p>
              {/* Mirrors the chat's resting row: a destructive text action, not a bar. */}
              <button
                type="button"
                className="relative inline-flex min-h-7 shrink-0 items-center rounded-m1-xs px-1 text-m1-sm font-medium leading-4 text-m1-danger transition-colors duration-120 ease-m1-out after:absolute after:-inset-x-1 after:-inset-y-2 after:content-[''] hover:bg-m1-danger-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text"
              >
                {clearAllCopy.label}
              </button>
            </div>
          }
          preferenceStorage={textSize === "larger" ? LARGER_PREFERENCE_STORAGE : undefined}
          readAloudEngine={readAloud}
          memoryRepository={memoryRepository}
          memoryStorage={memoryStorage}
          memoryEventTarget={memoryEventTarget}
          initialExportOpen={exportOpen}
          initialDeleteOpen={deleteOpen}
          tab={tab}
          compact={compact}
          onOpenSections={compact ? () => {} : undefined}
        />
      </M1ExportSourceContext.Provider>
    </div>
  );
}

const meta = {
  title: "M1/Settings",
  parameters: {
    layout: "fullscreen"
  }
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  name: "Settings",
  render: () => (
    <PageStage
      historyMode="synced"
      storageLabel="Saved to your account"
      readAloud={STORY_READ_ALOUD}
    />
  )
};

/**
 * The same page one text step up. The text-size mechanism scales every rem
 * spacing as well as type, so this is the state where a row can outgrow the
 * page. It gets its own reference frame instead of being trusted to the
 * Standard captures.
 */
export const LargerText: Story = {
  name: "Settings — larger text",
  render: () => (
    <PageStage
      historyMode="synced"
      storageLabel="Saved to your account"
      textSize="larger"
      readAloud={STORY_READ_ALOUD}
    />
  )
};

export const LocalFailure: Story = {
  name: "Settings — local, security failed",
  render: () => (
    <PageStage
      historyMode="local"
      storageLabel="Saved on this device"
      email={null}
      tab="trust"
      trustDetails={trustCard(TRUST_FAILED)}
    />
  )
};

/** One frame per tab, so no section is reviewed only in code. */
export const Instructions: Story = {
  name: "Settings — instructions",
  render: () => (
    <PageStage historyMode="synced" storageLabel="Saved to your account" tab="instructions" />
  )
};

export const Data: Story = {
  name: "Settings — data",
  render: () => <PageStage historyMode="synced" storageLabel="Saved to your account" tab="data" />
};

export const Devices: Story = {
  name: "Settings — devices",
  render: () => (
    <PageStage
      historyMode="synced"
      storageLabel="Saved to your account"
      tab="devices"
      devicesPanel={
        <Sessions
          embedded
          showSessions={false}
          auth={DEVICE_STORY_AUTH}
          sessions={DEVICE_STORY_SESSIONS}
          devices={DEVICE_STORY_REGISTRY}
          deviceCache={DEVICE_STORY_CACHE}
          enforcement={DEVICE_STORY_ENFORCEMENT}
        />
      }
    />
  )
};

/** Registers the sync-registration opener the way the composition root does. */
function WithSyncRegistration({
  needsAction,
  children
}: {
  needsAction: boolean;
  children: ReactNode;
}) {
  useEffect(() => registerSyncRegistrationOpener(() => {}, needsAction), [needsAction]);
  return <>{children}</>;
}

export const DevicesSyncRegistration: Story = {
  name: "Settings — devices, save to account",
  render: () => (
    <WithSyncRegistration needsAction>
      <PageStage
        historyMode="synced"
        storageLabel="Saved to your account"
        tab="devices"
        devicesPanel={
          <Sessions
            embedded
            showSessions={false}
            auth={DEVICE_STORY_AUTH}
            sessions={DEVICE_STORY_SESSIONS}
            devices={DEVICE_STORY_REGISTRY}
            deviceCache={DEVICE_STORY_CACHE}
            enforcement={DEVICE_STORY_ENFORCEMENT}
          />
        }
      />
    </WithSyncRegistration>
  )
};

export const Trust: Story = {
  name: "Settings — trust",
  render: () => (
    <PageStage
      historyMode="synced"
      storageLabel="Saved to your account"
      tab="trust"
      trustDetails={trustCard(TRUST_VERIFIED)}
    />
  )
};

const STORY_GRANTS: DeviceGrantsPort = {
  grants: async () => ["message_compose", "payment_upi"],
  grantRemove: async () => {},
  grantsClear: async () => {}
};

export const AllowedTools: Story = {
  name: "Settings — allowed tools",
  render: () => (
    <PageStage
      historyMode="synced"
      storageLabel="Saved to your account"
      tab="permissions"
      deviceGrants={STORY_GRANTS}
    />
  )
};

export const Memory: Story = {
  name: "Settings — memory",
  render: () => (
    <PageStage
      historyMode="synced"
      storageLabel="Saved to your account"
      tab="memory"
      memoryRepository={storyMemoryRepository(STORY_MEMORIES)}
      memoryStorage={storyMemoryStorage(true)}
      memoryEventTarget={new EventTarget()}
    />
  )
};

export const MemoryEmpty: Story = {
  name: "Settings — memory empty",
  render: () => (
    <PageStage
      historyMode="synced"
      storageLabel="Saved to your account"
      tab="memory"
      memoryRepository={storyMemoryRepository([])}
      memoryStorage={storyMemoryStorage(true)}
      memoryEventTarget={new EventTarget()}
    />
  )
};

export const MemoryOff: Story = {
  name: "Settings — memory off",
  render: () => (
    <PageStage
      historyMode="synced"
      storageLabel="Saved to your account"
      tab="memory"
      memoryRepository={storyMemoryRepository(STORY_MEMORIES)}
      memoryStorage={storyMemoryStorage(false)}
      memoryEventTarget={new EventTarget()}
    />
  )
};

export const Permissions: Story = {
  name: "Settings — permissions",
  render: () => (
    <PageStage
      historyMode="synced"
      storageLabel="Saved to your account"
      tab="permissions"
      deviceGrants={STORY_GRANTS}
      onOpenConnectors={() => {}}
    />
  )
};

export const Export: Story = {
  name: "Settings — export",
  render: () => (
    <PageStage historyMode="synced" storageLabel="Saved to your account" tab="data" exportOpen />
  )
};

export const DataAccount: Story = {
  name: "Settings — data and account",
  render: () => (
    <PageStage
      historyMode="synced"
      storageLabel="Synced"
      tab="data"
      accountData={STORY_ACCOUNT_DATA}
      onOpenPlan={() => {}}
      save={storySaveAccountData}
    />
  )
};

export const DeleteAccount: Story = {
  name: "Settings — delete account",
  render: () => (
    <PageStage
      historyMode="synced"
      storageLabel="Synced"
      tab="data"
      accountData={STORY_ACCOUNT_DATA}
      onOpenPlan={() => {}}
      save={storySaveAccountData}
      deleteOpen
    />
  )
};
