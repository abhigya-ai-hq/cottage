import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode
} from "react";
import { ChevronRight, PanelLeft } from "lucide-react";
import { cn } from "@/utils/utils";
import {
  EXPORT_MAX_BYTES,
  M1ExportSourceContext,
  accountDataFile,
  conversationMarkdownFile,
  conversationsArchiveFile,
  exportByteLength,
  type ExportFile,
  type M1ExportTheme
} from "../export";
import type { FileSaveOutcome } from "@/ports/file";
import {
  M1_INSTRUCTIONS_MAX,
  clearInstructions,
  readInstructions,
  writeInstructions,
  type M1Instructions
} from "../instructions";
import {
  M1_TEXT_SIZES,
  applyTextSize,
  readPreferences,
  writePreferences,
  type M1PreferenceRoot,
  type M1PreferenceStorage,
  type M1TextSize
} from "../preferences";
import {
  getSyncRegistrationSnapshot,
  getUnavailableSyncRegistrationSnapshot,
  requestSyncRegistration,
  subscribeSyncRegistration
} from "../syncRegistrationEntry";
import { M1Button } from "../ui/M1Button";
import { M1Textarea } from "../ui/M1Field";
import { M1Sheet } from "../ui/M1Sheet";
import type { MemoryRepository } from "../evoluMemory";
import type { MemoryEnabledStorage } from "../memory/memoryEnabled";
import { ReadAloudVoiceControl } from "./ReadAloudVoiceControl";
import { M1MemorySection } from "./M1MemorySection";
import type { ReadAloudEngine } from "../voice";
import {
  Panel,
  PanelRow,
  Section,
  SettingRow,
  backAction,
  dangerAction,
  rowAction,
  rowHint,
  rowLabel,
  sectionNote,
  textAction
} from "./settingsChrome";
import { DEFAULT_SETTINGS_TAB, visibleSettingsTab, type SettingsTab } from "./settingsTabs";

export type M1SettingsTheme = "light" | "dark" | "system";

/**
 * The device-level tool allow list, as the Permissions tab reads and revokes
 * it.
 *
 * These are the same records the permission card writes: one exact tool name
 * per row. The commands are injected, so the page never asks which realm it is
 * on.
 */
export interface DeviceGrantsPort {
  /** Every tool this device allows, in name order. */
  grants(): Promise<readonly string[]>;
  grantRemove(tool: string): Promise<void>;
  grantsClear(): Promise<void>;
}

/** The server's answer to an account-deletion request. */
export type AccountDeleteResult =
  | { readonly kind: "deleted" }
  | { readonly kind: "action_required" }
  | { readonly kind: "failed" };

/** The server's answer to an account-data export request. */
export type AccountExportResult =
  | { readonly kind: "ok"; readonly file: ExportFile }
  | { readonly kind: "failed" };

/**
 * The account-data surface, injected by the composition root. When omitted,
 * the Data tab keeps the local plaintext export and shows no account controls
 * that cannot act yet.
 */
export interface AccountDataPort {
  exportAccountData(): Promise<AccountExportResult>;
  deleteAccount(): Promise<AccountDeleteResult>;
}

export interface M1SettingsPageProps {
  /** Returns to the chat. The page is a route, not a dialog; there is no X. */
  onBack: () => void;
  email: string | null;
  historyMode: "local" | "synced";
  /** null when no ThemeProvider is present; hides the theme row. */
  theme: M1SettingsTheme | null;
  onThemeChange?: (theme: M1SettingsTheme) => void;
  /** The full trust report, rendered inside the Trust tab. */
  trustDetails?: ReactNode;
  /**
   * The tools this device remembers allowing, read and revoked from the
   * Permissions tab. Omitted when the realm has no agent runtime, which is how
   * the browser build keeps Permissions hidden.
   */
  deviceGrants?: DeviceGrantsPort;
  /**
   * The live device/session manager, rendered inline on the Devices tab. The
   * chat supplies the realm's own body so this page never talks to a backend
   * directly. Omitted leaves the tab without a manager.
   */
  devicesPanel?: ReactNode;
  /**
   * Opens the Connectors page. Omitted when the realm has no connector
   * runtime, which is how the browser build keeps Permissions hidden.
   */
  onOpenConnectors?: () => void;
  /**
   * Opens the Hosts page, where linking another device and checking SSH hosts
   * live. Omitted only on surfaces that have no shell to route to it.
   */
  onOpenHosts?: () => void;
  conversationCount: number;
  storageLabel: string;
  /**
   * Rows the chat owns, placed at the end of Data. Clear all is the chat's
   * action — it holds the history, the quarantine flag, and the copy that
   * depends on both — so it arrives as a node instead of state this page
   * would have to duplicate.
   */
  dataActions?: ReactNode;
  /**
   * Account-level export and deletion. Omitted until a composition root can
   * supply the server-backed port, which keeps the local export alone on
   * surfaces that cannot delete an account.
   */
  accountData?: AccountDataPort;
  /** Opens the Plan page from the active-subscription deletion notice. */
  onOpenPlan?: () => void;
  /**
   * Test seam for saving an export. Production receives the realm's `FilePort`
   * from the composition root; the page never asks which realm it is on.
   */
  save?: (file: ExportFile) => Promise<FileSaveOutcome>;
  /**
   * Test seams for the device preferences. Production resolves `localStorage`
   * and the document root; passing `null` exercises a blocked store or a
   * renderer without a DOM.
   */
  preferenceStorage?: M1PreferenceStorage | null;
  preferenceRoot?: M1PreferenceRoot | null;
  /**
   * The live memory repository the Memory tab reads and edits. Omitted leaves
   * the tab with its unavailable state; the composition root supplies it.
   */
  memoryRepository?: MemoryRepository | null;
  /**
   * Test seams for the Memory tab's local flag. Production resolves
   * `localStorage` and `window`; passing them forwards unchanged to the section.
   */
  memoryStorage?: MemoryEnabledStorage | null;
  memoryEventTarget?: EventTarget | null;
  /**
   * The page-wide read-aloud engine, which owns the bundled voice list. Story
   * and test seam: production resolves the singleton inside the control.
   */
  readAloudEngine?: ReadAloudEngine;
  /** Plan/loading lock for voice and cloud TTS selection. */
  voiceLocked?: boolean;
  /** Pro plan hint shown while voice access is locked. */
  voiceLockedHint?: string | null;
  /** The tab the page is showing. The shell derives it from the route. */
  tab?: SettingsTab;
  /**
   * Compact layout: the rail is a drawer, so the page carries its own Back
   * control and the button that opens the sections.
   */
  compact?: boolean;
  /** Opens the sections drawer. Compact only; the rail is always visible above. */
  onOpenSections?: () => void;
  /** Story and test seam: opens the export dialog on mount. */
  initialExportOpen?: boolean;
  /** Story and test seam: opens the delete confirmation on mount. */
  initialDeleteOpen?: boolean;
  /**
   * Reports that a dialog or confirmation inside the page owns Escape and the
   * command shortcut. The shell uses it to stay out of the modal's way.
   */
  onModalOpenChange?: (open: boolean) => void;
}

const THEME_OPTIONS: ReadonlyArray<{ value: M1SettingsTheme; label: string }> = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" }
];

/** One label per stored step, in the order the record allows. */
const TEXT_SIZE_LABELS: Readonly<Record<M1TextSize, string>> = {
  standard: "Standard",
  large: "Large",
  larger: "Larger"
};

const TEXT_SIZE_OPTIONS: ReadonlyArray<{ readonly value: M1TextSize; readonly label: string }> =
  M1_TEXT_SIZES.map((value) => ({ value, label: TEXT_SIZE_LABELS[value] }));

/** The two states of a device switch, in the order the control shows them. */
type SwitchChoice = "off" | "on";

const SWITCH_OPTIONS: ReadonlyArray<{ readonly value: SwitchChoice; readonly label: string }> = [
  { value: "off", label: "Off" },
  { value: "on", label: "On" }
];

const INSTRUCTIONS_INPUT_ID = "m1-settings-instructions-input";
const INSTRUCTIONS_COUNT_ID = "m1-settings-instructions-count";
const EXPORT_SELECT_ID = "m1-settings-export-conversation";
const TEXT_SIZE_NOTE_ID = "m1-settings-text-size-note";
const VERBOSITY_NOTE_ID = "m1-settings-verbosity-note";
const TOOL_DETAIL_LABEL_ID = "m1-settings-tool-detail";

type InstructionNotice =
  | { readonly kind: "idle" }
  | { readonly kind: "saved" }
  | { readonly kind: "failed"; readonly action: "save" | "off" | "reset" };

const FAILURE_COPY: Record<"save" | "off" | "reset", string> = {
  save: "Couldn't save on this device. ",
  off: "Couldn't turn instructions off on this device. ",
  reset: "Couldn't reset to the default on this device. "
};

/** Thousands separators without a locale, so the count reads the same everywhere. */
function formatCount(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * A three-way choice, rendered as a real radiogroup: one tab stop, arrows move
 * both the selection and focus, and the checked state is the value a screen
 * reader announces. Every row on Appearance with a small set of options — theme,
 * text size, and the verbosity switch — uses the same control, so they
 * cannot drift apart in markup or in keyboard behaviour.
 */
function SegmentedChoice<T extends string>({
  labelId,
  descriptionId,
  options,
  value,
  onChange,
  disabled = false,
  testId,
  className
}: {
  labelId: string;
  descriptionId?: string;
  options: ReadonlyArray<{ readonly value: T; readonly label: string }>;
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  testId?: string;
  className?: string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const delta =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? -1
          : 0;

    if (delta === 0) return;
    event.preventDefault();

    const nextIndex = (index + delta + options.length) % options.length;
    const next = options[nextIndex];
    if (next === undefined) return;
    onChange(next.value);
    refs.current[nextIndex]?.focus();
  }

  return (
    <div
      role="radiogroup"
      aria-labelledby={labelId}
      aria-describedby={descriptionId}
      data-testid={testId}
      className={cn(
        // A 32 px track with a 2 px inset keeps the 28 px segment, the box the
        // geometry suite pins; the halo, not the box, carries the 44 px target.
        "grid h-8 gap-1 rounded-m1-md bg-m1-surface-2 p-0.5",
        options.length === 2 ? "grid-cols-2" : "grid-cols-3",
        className
      )}
    >
      {options.map((option, index) => {
        const active = value === option.value;
        return (
          <button
            key={option.value}
            ref={(node) => {
              refs.current[index] = node;
            }}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={active ? 0 : -1}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={cn(
              // The segment stays 28px; the pseudo-element raises the target
              // to 44px without moving the visible box. Its width is the
              // segment's own, so two neighbours meet at the 4px gap instead of
              // fighting over the same pixel.
              "relative h-7 rounded-m1-xs text-m1-sm leading-4 transition-[background-color,color] duration-120 ease-m1-out after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-full after:-translate-x-1/2 after:-translate-y-1/2 after:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-1 focus-visible:ring-offset-m1-surface-2 disabled:pointer-events-none",
              active
                ? "bg-m1-surface font-semibold text-m1-ink"
                : // A phone has no hover, so the press is the only cue this
                  // segment can give before the fill moves. The fill itself is
                  // the selected state, so the label darkens on press instead.
                  "font-medium text-m1-ink-3 active:text-m1-ink hover:text-m1-ink",
              disabled && "cursor-not-allowed text-m1-disabled-ink"
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

type TextSizeNotice =
  | { readonly kind: "idle" }
  | { readonly kind: "saved" }
  | { readonly kind: "failed" };

/**
 * The display preference that is not the theme. It belongs to this device, so
 * the page says that where the choice is made rather than in a footnote.
 *
 * A step is applied first and saved afterwards. When the store refuses the
 * write, the size still holds for this session and the line under the control
 * says so; claiming a save that did not happen would be the one thing this
 * page cannot afford to do.
 */
function TextSizeControl({
  storage,
  root
}: {
  storage?: M1PreferenceStorage | null;
  root?: M1PreferenceRoot | null;
}) {
  const [textSize, setTextSize] = useState<M1TextSize>(() => readPreferences(storage).textSize);
  const [notice, setNotice] = useState<TextSizeNotice>({ kind: "idle" });

  useEffect(() => {
    applyTextSize(textSize, root);
  }, [textSize, root]);

  const copy =
    notice.kind === "failed"
      ? "Couldn't save on this device, so this size lasts until you close the app."
      : notice.kind === "saved"
        ? "Saved."
        : "";

  function choose(next: M1TextSize): void {
    if (next === textSize) return;

    setTextSize(next);
    setNotice(
      // The record is whole, so a size change carries the voice choice with it.
      writePreferences({ ...readPreferences(storage), textSize: next }, storage)
        ? { kind: "saved" }
        : { kind: "failed" }
    );
  }

  return (
    <SettingRow
      label="Text size"
      labelId="m1-settings-text-size"
      hint={
        <span id={TEXT_SIZE_NOTE_ID} aria-live="polite" data-testid="m1-settings-text-size-status">
          {copy}
        </span>
      }
    >
      <SegmentedChoice
        testId="m1-settings-text-size-group"
        labelId="m1-settings-text-size"
        descriptionId={TEXT_SIZE_NOTE_ID}
        options={TEXT_SIZE_OPTIONS}
        value={textSize}
        onChange={choose}
        className="w-full"
      />
    </SettingRow>
  );
}

/**
 * The verbosity switch: whether a trace opens its unfinished rows. It is per
 * device, like the text size, and ships off — a quiet transcript is the
 * default, and the detail is there for the reader who asks for it.
 *
 * The record holds every preference, so turning it on carries the voice and
 * the size with it. A refused write is reported under the row instead of
 * being claimed as a save.
 */
function VerbosityControls({ storage }: { storage?: M1PreferenceStorage | null }) {
  const [showToolDetail, setShowToolDetail] = useState(
    () => readPreferences(storage).showToolDetail
  );
  const [notice, setNotice] = useState<TextSizeNotice>({ kind: "idle" });

  const copy = notice.kind === "failed" ? "Couldn't save on this device." : "";

  function choose(next: boolean): void {
    setShowToolDetail(next);
    setNotice(
      writePreferences({ ...readPreferences(storage), showToolDetail: next }, storage)
        ? { kind: "saved" }
        : { kind: "failed" }
    );
  }

  const status = (
    <span id={VERBOSITY_NOTE_ID} aria-live="polite" data-testid="m1-settings-verbosity-status">
      {copy}
    </span>
  );

  return (
    <SettingRow label="Show work details" labelId={TOOL_DETAIL_LABEL_ID} hint={status}>
      <SegmentedChoice
        testId="m1-settings-tool-detail-group"
        labelId={TOOL_DETAIL_LABEL_ID}
        descriptionId={VERBOSITY_NOTE_ID}
        options={SWITCH_OPTIONS}
        value={showToolDetail ? "on" : "off"}
        onChange={(next) => choose(next === "on")}
        className="w-full"
      />
    </SettingRow>
  );
}

/**
 * The instruction preference. The draft is local until Save, so abandoning an
 * edit leaves the page without changing what the next message sends. Storage
 * is read once per mount, and the page only mounts while it is open.
 *
 * "Send nothing" is its own control rather than an empty draft: the shipped
 * default is active with an empty field, so an empty Save would be ambiguous
 * about whether the default or nothing is meant.
 */
function InstructionsSection() {
  const [saved, setSaved] = useState<M1Instructions>(() => readInstructions());
  const [draft, setDraft] = useState(() => (saved.kind === "custom" ? saved.text : ""));
  const [notice, setNotice] = useState<InstructionNotice>({ kind: "idle" });

  const savedText = saved.kind === "custom" ? saved.text : "";
  const dirty = draft.trim() !== savedText;
  const canSave = dirty && draft.trim() !== "";
  const atLimit = draft.length >= M1_INSTRUCTIONS_MAX;

  const modeCopy =
    saved.kind === "default"
      ? "The default instructions are sent with every message."
      : saved.kind === "custom"
        ? "Your instructions replace the default."
        : "No instructions are sent.";
  const statusCopy =
    notice.kind === "saved"
      ? "Saved. "
      : notice.kind === "failed"
        ? FAILURE_COPY[notice.action]
        : "";

  function handleSave(): void {
    if (!canSave) return;

    if (!writeInstructions({ kind: "custom", text: draft })) {
      setNotice({ kind: "failed", action: "save" });
      return;
    }

    // Read back rather than trusting the draft: storage normalises the text.
    const stored = readInstructions();
    setSaved(stored);
    setDraft(stored.kind === "custom" ? stored.text : "");
    setNotice({ kind: "saved" });
  }

  function handleTurnOff(): void {
    if (!writeInstructions({ kind: "none" })) {
      setNotice({ kind: "failed", action: "off" });
      return;
    }
    setSaved({ kind: "none" });
    setDraft("");
    setNotice({ kind: "saved" });
  }

  function handleReset(): void {
    if (!clearInstructions()) {
      setNotice({ kind: "failed", action: "reset" });
      return;
    }
    setSaved({ kind: "default" });
    setDraft("");
    setNotice({ kind: "saved" });
  }

  return (
    <Section
      id="m1-settings-instructions"
      title="Instructions"
      description="Stays on this device. We don't keep a copy. Cleared when you sign out."
    >
      <div className="flex flex-col gap-3">
        <Panel>
          <M1Textarea
            id={INSTRUCTIONS_INPUT_ID}
            data-testid="m1-settings-instructions-input"
            label="Custom instructions"
            rows={3}
            labelTrailing={
              <span
                id={INSTRUCTIONS_COUNT_ID}
                className="shrink-0 text-m1-xs leading-5 tabular-nums text-m1-ink-3"
              >
                {formatCount(draft.length)} of {formatCount(M1_INSTRUCTIONS_MAX)} characters
                <span aria-live="polite">{atLimit ? " — limit reached" : ""}</span>
              </span>
            }
            hint={
              <span aria-live="polite">
                {statusCopy}
                {modeCopy}
              </span>
            }
            value={draft}
            maxLength={M1_INSTRUCTIONS_MAX}
            aria-describedby={INSTRUCTIONS_COUNT_ID}
            onChange={(event) => {
              setDraft(event.target.value);
              setNotice({ kind: "idle" });
            }}
          />
        </Panel>

        {/* Save is the last control a thumb reaches, so it sits on the right. */}
        <div className="flex flex-wrap items-center justify-end gap-3">
          <M1Button
            type="button"
            variant="secondary"
            size="md"
            data-testid="m1-settings-instructions-off"
            disabled={saved.kind === "none"}
            onClick={handleTurnOff}
          >
            Turn off
          </M1Button>
          <M1Button
            type="button"
            variant="secondary"
            size="md"
            data-testid="m1-settings-instructions-reset"
            disabled={saved.kind === "default" && draft === ""}
            onClick={handleReset}
          >
            Reset to default
          </M1Button>
          <M1Button
            type="button"
            variant="primary"
            size="md"
            data-testid="m1-settings-instructions-save"
            disabled={!canSave}
            onClick={handleSave}
          >
            Save
          </M1Button>
        </div>
      </div>
    </Section>
  );
}

type ExportNotice =
  | { readonly kind: "idle" }
  | { readonly kind: "saved"; readonly fileName: string }
  | { readonly kind: "shared"; readonly fileName: string }
  | { readonly kind: "requested"; readonly fileName: string }
  | { readonly kind: "cancelled" }
  | { readonly kind: "too-large" }
  | { readonly kind: "failed"; readonly reason: string };

function noticeCopy(notice: ExportNotice): string {
  switch (notice.kind) {
    case "saved":
      return `Saved ${notice.fileName}.`;
    case "shared":
      return `Shared ${notice.fileName}.`;
    case "requested":
      return `Downloading ${notice.fileName}. If nothing appears, check your browser's download settings.`;
    case "cancelled":
      return "Save cancelled. Nothing was written.";
    case "too-large":
      return `This export is over ${Math.round(EXPORT_MAX_BYTES / (1024 * 1024))} MB. Export one thread at a time.`;
    case "failed":
      return "Couldn't save the file. Try again.";
    default:
      return "";
  }
}

/**
 * The page's default when no port is injected (a story or a test that never
 * clicks). It refuses in user-facing language instead of exposing a wiring
 * detail; production always receives the composition root's port.
 */
async function saveUnavailable(): Promise<FileSaveOutcome> {
  return { status: "failed", reason: "Saving isn't available on this device." };
}

/**
 * The three plaintext files an account can become. The unencrypted warning
 * sits above the actions on purpose: an export is the one place a confidential
 * transcript leaves the encrypted boundary, so the copy is read before anything
 * is written, not confirmed after.
 *
 * Conversation rows appear only when the chat handed its records over. A
 * control that cannot act is worse than no control, and the alternative — an
 * empty archive — would claim an account has no history when it has some.
 * Every supported realm now has a save path, so the dialog never renders an
 * unavailable state.
 */
function ExportDialog({
  open,
  onOpenChange,
  email,
  signedIn,
  historyMode,
  theme,
  preferenceStorage,
  save
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  email: string | null;
  signedIn: boolean;
  historyMode: "local" | "synced";
  theme: M1ExportTheme | null;
  preferenceStorage?: M1PreferenceStorage | null;
  save: (file: ExportFile) => Promise<FileSaveOutcome>;
}) {
  const source = useContext(M1ExportSourceContext);
  const conversations = source?.conversations ?? null;
  // No provider means no signed-in session either (`signedIn` defaults false),
  // so "web" is the only mode such a page could have signed in with.
  const authMode = source?.authMode ?? "web";
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [notice, setNotice] = useState<ExportNotice>({ kind: "idle" });
  const [saving, setSaving] = useState(false);

  const records = conversations ?? [];
  const available = records.length > 0;
  const selected = records.find((record) => record.id === selectedId) ?? records[0] ?? null;
  const disabled = saving;

  async function write(file: ExportFile): Promise<void> {
    if (saving) return;
    if (exportByteLength(file) > EXPORT_MAX_BYTES) {
      setNotice({ kind: "too-large" });
      return;
    }

    setSaving(true);
    try {
      const result = await save(file);
      switch (result.status) {
        case "saved":
        case "shared":
        case "requested":
          setNotice({ kind: result.status, fileName: file.fileName });
          break;
        case "cancelled":
          setNotice({ kind: "cancelled" });
          break;
        default:
          setNotice({ kind: "failed", reason: result.reason });
          break;
      }
    } finally {
      setSaving(false);
    }
  }

  function exportConversation(): void {
    if (selected === null) return;
    void write(conversationMarkdownFile(selected));
  }

  function exportAll(): void {
    if (!available) return;
    void write(conversationsArchiveFile(records));
  }

  function exportAccount(): void {
    void write(
      accountDataFile({
        email,
        // The client knows whether it is signed in; the email does not, because
        // the native device flow never learns the address.
        signedIn,
        authMode,
        historyMode,
        theme,
        // Read at click time, like the instructions: the step this profile
        // stored, not one that exists only for this session.
        textSize: readPreferences(preferenceStorage).textSize,
        // The stored preference, read at click time: an unsaved draft in the
        // Instructions field is not what the next message would send.
        instructions: readInstructions(),
        conversations
      })
    );
  }

  const accountCopy =
    conversations === null
      ? "Your email, instructions, and preferences. We couldn't open your threads, so it has none."
      : available
        ? "Every thread, plus your email, instructions, and preferences."
        : "Your email, instructions, and preferences. No threads yet.";

  const unreadableCopy =
    conversations === null
      ? "We couldn't open your threads, so you can only export your account details."
      : "This account has no threads yet, so only the account file can be written.";

  return (
    <M1Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="Export data"
      description="Choose what to write. Nothing leaves this device until you pick a file."
      side="center"
      width={560}
      testId="m1-settings-export-dialog"
    >
      <div className="flex flex-col gap-6">
        <p className={sectionNote}>
          These files aren&apos;t protected. Anyone who opens one can read it, including your email
          address. Save it somewhere you trust.
        </p>

        <div className="flex flex-col gap-6">
          <Panel>
            {available ? (
              <div className="flex flex-col gap-2">
                <label htmlFor={EXPORT_SELECT_ID} className={rowLabel}>
                  This thread
                </label>
                <div className="flex items-center gap-2">
                  <select
                    id={EXPORT_SELECT_ID}
                    data-testid="m1-settings-export-conversation"
                    value={selected?.id ?? ""}
                    onChange={(event) => setSelectedId(event.target.value)}
                    // A native select paints itself, so it cannot carry the usual
                    // hit halo; on a touch device the box itself grows to 44px.
                    className="m1-field-input h-8 min-w-0 flex-1 cursor-pointer truncate [@media(hover:none)]:h-11"
                  >
                    {records.map((record) => (
                      <option key={record.id} value={record.id}>
                        {record.title.trim() === "" ? "Untitled thread" : record.title}
                      </option>
                    ))}
                  </select>
                  <M1Button
                    type="button"
                    variant="secondary"
                    size="md"
                    data-testid="m1-settings-export-conversation-button"
                    disabled={disabled || selected === null}
                    aria-busy={saving}
                    onClick={exportConversation}
                  >
                    Export
                  </M1Button>
                </div>
                <p className={sectionNote}>A text file with the time and text of every message.</p>
              </div>
            ) : null}

            {available ? (
              <SettingRow
                label="Every thread"
                hint="One file containing all your threads."
                controlWidth="auto"
              >
                <M1Button
                  type="button"
                  variant="secondary"
                  size="md"
                  data-testid="m1-settings-export-all"
                  disabled={disabled}
                  aria-busy={saving}
                  onClick={exportAll}
                >
                  Export all threads
                </M1Button>
              </SettingRow>
            ) : null}

            <SettingRow label="Account data" hint={accountCopy} controlWidth="auto">
              <M1Button
                type="button"
                variant="secondary"
                size="md"
                data-testid="m1-settings-export-account"
                disabled={disabled}
                aria-busy={saving}
                onClick={exportAccount}
              >
                Export account data
              </M1Button>
            </SettingRow>
          </Panel>

          {available ? null : <p className={sectionNote}>{unreadableCopy}</p>}
        </div>

        <p
          className={cn(rowHint, "break-all")}
          aria-live="polite"
          data-testid="m1-settings-export-notice"
        >
          {noticeCopy(notice)}
        </p>
      </div>
    </M1Sheet>
  );
}

type AccountNotice =
  | { readonly kind: "idle" }
  | { readonly kind: "export-saved"; readonly fileName: string }
  | { readonly kind: "export-shared"; readonly fileName: string }
  | { readonly kind: "export-requested"; readonly fileName: string }
  | { readonly kind: "export-cancelled" }
  | { readonly kind: "export-failed" }
  | { readonly kind: "export-save-failed" }
  | { readonly kind: "deleted" }
  | { readonly kind: "delete-failed" }
  | { readonly kind: "action-required" };

function accountNoticeCopy(notice: AccountNotice): string {
  switch (notice.kind) {
    case "export-saved":
      return `Saved ${notice.fileName}.`;
    case "export-shared":
      return `Shared ${notice.fileName}.`;
    case "export-requested":
      return `Downloading ${notice.fileName}. If nothing appears, check your browser's download settings.`;
    case "export-cancelled":
      return "Save cancelled. Nothing was written.";
    case "export-failed":
      return "Couldn't export your data. Try again.";
    case "export-save-failed":
      return "Couldn't save the file. Try again.";
    case "deleted":
      return "Your account has been deleted.";
    case "delete-failed":
      return "Couldn't delete your account. Try again.";
    case "action-required":
      return "Your paid plan is still active. Cancel it first, then delete your account";
    default:
      return "";
  }
}

/**
 * The server-backed account controls. They appear only when a composition
 * root injects the port: until then the local export above is the only export
 * this page can honestly offer.
 */
function AccountDataPanel({
  port,
  save,
  onOpenPlan,
  deleteOpen,
  onDeleteOpenChange
}: {
  port: AccountDataPort;
  save: (file: ExportFile) => Promise<FileSaveOutcome>;
  onOpenPlan?: () => void;
  deleteOpen: boolean;
  onDeleteOpenChange: (open: boolean) => void;
}) {
  const [notice, setNotice] = useState<AccountNotice>({ kind: "idle" });
  const [exporting, setExporting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const deleteTriggerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  async function exportAccountData(): Promise<void> {
    if (exporting) return;
    setExporting(true);
    setNotice({ kind: "idle" });
    try {
      let result: AccountExportResult;
      try {
        result = await port.exportAccountData();
      } catch {
        setNotice({ kind: "export-failed" });
        return;
      }
      if (result.kind !== "ok") {
        setNotice({ kind: "export-failed" });
        return;
      }

      let outcome: FileSaveOutcome;
      try {
        outcome = await save(result.file);
      } catch {
        setNotice({ kind: "export-save-failed" });
        return;
      }
      switch (outcome.status) {
        case "saved":
          setNotice({ kind: "export-saved", fileName: result.file.fileName });
          break;
        case "shared":
          setNotice({ kind: "export-shared", fileName: result.file.fileName });
          break;
        case "requested":
          setNotice({ kind: "export-requested", fileName: result.file.fileName });
          break;
        case "cancelled":
          setNotice({ kind: "export-cancelled" });
          break;
        default:
          setNotice({ kind: "export-save-failed" });
          break;
      }
    } finally {
      setExporting(false);
    }
  }

  async function confirmDelete(): Promise<void> {
    if (deleting) return;
    setDeleting(true);
    let result: AccountDeleteResult;
    try {
      result = await port.deleteAccount();
    } catch {
      result = { kind: "failed" };
    }
    setDeleting(false);
    onDeleteOpenChange(false);
    if (result.kind === "deleted") setNotice({ kind: "deleted" });
    else if (result.kind === "action_required") setNotice({ kind: "action-required" });
    else setNotice({ kind: "delete-failed" });
  }

  function handleDeleteOpenChange(next: boolean): void {
    if (!next && deleting) return;
    onDeleteOpenChange(next);
  }

  function openDelete(): void {
    setNotice({ kind: "idle" });
    onDeleteOpenChange(true);
  }

  return (
    <div className="flex flex-col gap-2">
      <Panel>
        <SettingRow
          label="Account export"
          hint="Save a copy of your account data."
          controlWidth="auto"
        >
          <M1Button
            type="button"
            variant="secondary"
            size="md"
            data-testid="m1-settings-account-export"
            disabled={exporting}
            aria-busy={exporting}
            onClick={() => void exportAccountData()}
          >
            Export your data
          </M1Button>
        </SettingRow>

        <SettingRow
          label="Account deletion"
          hint="Permanently delete your account and its data."
          controlWidth="auto"
        >
          <button
            ref={deleteTriggerRef}
            type="button"
            data-testid="m1-settings-account-delete"
            className={dangerAction}
            onClick={openDelete}
          >
            Delete account
          </button>
        </SettingRow>
      </Panel>

      <div
        className={cn(rowHint, "break-all")}
        aria-live="polite"
        data-testid="m1-settings-account-notice"
      >
        {notice.kind === "idle" ? null : (
          <div className="flex flex-col items-start gap-1">
            <p data-testid="m1-settings-account-notice-text" className={rowHint}>
              {accountNoticeCopy(notice)}
            </p>
            {notice.kind === "action-required" && onOpenPlan !== undefined ? (
              <button
                type="button"
                data-testid="m1-settings-account-plan-link"
                className={textAction}
                onClick={onOpenPlan}
              >
                Plan
              </button>
            ) : null}
          </div>
        )}
      </div>

      <M1Sheet
        open={deleteOpen}
        onOpenChange={handleDeleteOpenChange}
        title="Delete account"
        description="This permanently deletes your account and its data. It can't be undone."
        side="center"
        width={480}
        testId="m1-settings-delete-dialog"
        returnFocusRef={deleteTriggerRef}
        initialFocusRef={cancelRef}
        footer={
          <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
            <M1Button
              ref={cancelRef}
              type="button"
              variant="secondary"
              size="md"
              data-testid="m1-settings-delete-cancel"
              disabled={deleting}
              onClick={() => handleDeleteOpenChange(false)}
            >
              Cancel
            </M1Button>
            <M1Button
              type="button"
              variant="danger"
              size="md"
              data-testid="m1-settings-delete-confirm"
              disabled={deleting}
              aria-busy={deleting}
              onClick={() => void confirmDelete()}
            >
              Delete account
            </M1Button>
          </div>
        }
      >
        <p className={sectionNote}>
          If a paid plan is active, cancel it first. An account with an active paid plan can&apos;t
          be deleted.
        </p>
      </M1Sheet>
    </div>
  );
}

/**
 * What the account holds, and the one control that opens the three plaintext
 * files it can become. The export warning moved into that dialog, so the row
 * stays a row: a count, a consequence, and an action.
 */
function DataSection({
  conversationCount,
  storageLabel,
  historyMode,
  onOpenExport,
  accountDataPanel,
  dataActions
}: {
  conversationCount: number;
  storageLabel: string;
  historyMode: "local" | "synced";
  onOpenExport: () => void;
  accountDataPanel?: ReactNode;
  dataActions?: ReactNode;
}) {
  return (
    <Section
      id="m1-settings-data"
      title="Data"
      description={
        historyMode === "synced"
          ? "What this account keeps on our servers."
          : "What this device holds for this account."
      }
    >
      <div className="flex flex-col gap-6">
        <Panel>
          <PanelRow label="Threads" value={conversationCount} hint={storageLabel} />
        </Panel>

        <Panel>
          <SettingRow label="Export" hint="Plain text, not encrypted.">
            <M1Button
              type="button"
              variant="secondary"
              size="md"
              data-testid="m1-settings-export-open"
              onClick={onOpenExport}
            >
              Export data…
            </M1Button>
          </SettingRow>
        </Panel>

        {accountDataPanel}

        {/* The destructive row is the chat's, and it goes last on purpose. */}
        {dataActions ? <Panel>{dataActions}</Panel> : null}
      </div>
    </Section>
  );
}

/** Plain labels for the internal tool ids a grant list can contain. */
const TOOL_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  bash: "Run commands",
  read: "Open files",
  write: "Write files",
  edit: "Edit files",
  search: "Search",
  device_action: "Use device actions",
  alarm_set: "Set an alarm",
  timer_start: "Start a timer",
  note_save: "Save a note",
  note_list: "List notes",
  call_place: "Make a call",
  message_compose: "Send a message",
  email_compose: "Write an email",
  contact_find: "Find a contact",
  calendar_create: "Add a calendar event",
  calendar_agenda: "Read your calendar",
  navigate: "Start directions",
  share_text: "Share text",
  clipboard_read: "Read the clipboard",
  clipboard_write: "Copy to the clipboard",
  flashlight_set: "Turn the flashlight on or off",
  volume_set: "Change the volume",
  brightness_set: "Change the brightness",
  device_status: "Check device details",
  time_now: "Check the time",
  location_current: "Get your location",
  payment_upi: "Make a payment"
};

function toolDisplayName(name: string): string {
  const known = TOOL_DISPLAY_NAMES[name];
  if (known !== undefined) return known;
  const words = name.replace(/[_-]+/g, " ").trim();
  return words === "" ? "Other action" : `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/**
 * The tools this device allows, one exact name per row.
 *
 * The list is read once when the section opens, and every answer updates it in
 * place, so a revoke never needs a reload. A command that fails leaves the
 * rows as they were and says so; the section never guesses.
 */
function AllowedToolsSection({ port }: { readonly port: DeviceGrantsPort }) {
  const { grants, grantRemove, grantsClear } = port;
  const [names, setNames] = useState<readonly string[] | null>(null);
  const [failure, setFailure] = useState<"read" | "update" | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);

  useEffect(() => {
    let live = true;
    setFailure(null);
    grants()
      .then((list) => {
        if (live) setNames([...list].sort());
      })
      .catch(() => {
        if (live) setFailure("read");
      });
    return () => {
      live = false;
    };
  }, [grants]);

  const revoke = useCallback(
    async (tool: string) => {
      setBusy(true);
      setFailure(null);
      try {
        await grantRemove(tool);
        setNames((current) => {
          const left = current === null ? current : current.filter((name) => name !== tool);
          // The prompt asks about rows this panel shows. Revoking the last row
          // from its own button ends both, so the question goes with them.
          if (left !== null && left.length === 0) setConfirmingClear(false);
          return left;
        });
      } catch {
        setFailure("update");
      } finally {
        setBusy(false);
      }
    },
    [grantRemove]
  );

  const revokeAll = useCallback(async () => {
    setBusy(true);
    setFailure(null);
    setConfirmingClear(false);
    try {
      await grantsClear();
      setNames([]);
    } catch {
      setFailure("update");
    } finally {
      setBusy(false);
    }
  }, [grantsClear]);

  const listed = names !== null && names.length > 0;
  const empty = names !== null && names.length === 0;
  // The prompt and both of its buttons control the rows. A panel with no rows
  // has nothing to clear, so the question cannot outlive them or hide the
  // empty state and an update failure underneath it.
  const clearing = confirmingClear && listed;

  return (
    <div data-testid="m1-settings-allowed-tools" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className={rowLabel}>Actions this device has allowed</p>
        {clearing ? (
          <div
            role="group"
            aria-label="Turn off every allowed action"
            className="flex items-center gap-3"
          >
            <button
              type="button"
              className={textAction}
              disabled={busy}
              onClick={() => setConfirmingClear(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className={cn(dangerAction, "disabled:text-m1-disabled-ink")}
              disabled={busy}
              onClick={() => void revokeAll()}
            >
              Turn off all
            </button>
          </div>
        ) : listed ? (
          <button
            type="button"
            className={dangerAction}
            disabled={busy}
            onClick={() => setConfirmingClear(true)}
          >
            Turn off all
          </button>
        ) : null}
      </div>

      <p className={rowHint}>Turn one off and Cottage asks again before using it.</p>

      {clearing ? (
        <p className={rowHint}>Turn off every action this device has allowed?</p>
      ) : failure === "read" ? (
        <p className={rowHint}>Couldn&apos;t load the allowed actions.</p>
      ) : failure === "update" ? (
        <p className={rowHint}>Couldn&apos;t update the allowed actions.</p>
      ) : empty ? (
        <p className={rowHint}>No actions allowed yet.</p>
      ) : null}

      {listed ? (
        <ul className="flex flex-col">
          {names.map((name) => (
            <li
              key={name}
              className="flex min-h-11 items-center gap-3 md:min-h-9 [@media(hover:none)]:min-h-11"
            >
              <span className="min-w-0 flex-1 text-m1-sm text-m1-ink-2">
                <span className="block truncate">{toolDisplayName(name)}</span>
                <details className="group">
                  <summary className="relative cursor-pointer text-m1-2xs leading-4 text-m1-ink-3 after:absolute after:left-0 after:-bottom-1 after:h-11 after:w-full after:content-[''] md:after:bottom-0 md:after:h-9 [@media(hover:none)]:after:-bottom-1 [@media(hover:none)]:after:h-11 [@media(hover:none)]:group-open:after:-bottom-2 [@media(max-width:767px)]:group-open:after:-bottom-2">
                    Advanced
                  </summary>
                  <code className="m1-mono break-all text-m1-2xs leading-4 text-m1-ink-3">
                    {name}
                  </code>
                </details>
              </span>
              <button
                type="button"
                aria-label={`Turn off ${toolDisplayName(name)}`}
                className={cn(textAction, "disabled:text-m1-disabled-ink")}
                disabled={busy}
                onClick={() => void revoke(name)}
              >
                Turn off
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * One named group inside Permissions, so the rows read as a short answer to
 * "what may it do?" and "what may it use?" rather than one flat allow list.
 */
function PermissionsGroup({
  id,
  title,
  children
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <div role="group" aria-labelledby={id} className="flex flex-col gap-3">
      <h3 id={id} className="text-m1-sm font-semibold leading-5 text-m1-ink-3">
        {title}
      </h3>
      <div className="flex flex-col gap-4">{children}</div>
    </div>
  );
}

/**
 * The settings surface is an in-app page, not a sheet: `/settings` can be
 * opened directly, reloaded, and reached with Back. Sections are Appearance,
 * Instructions, Memory, Data, Devices, Permissions, and Trust, in the
 * order a person looks for them. Permissions is hidden where the build has no
 * permission surfaces, and its anchor falls back to Appearance. Theme and text
 * size apply instantly and never leave the page. Signing out stays in the
 * sidebar, where it names the account and the consequence for the current
 * history mode.
 */
export function M1SettingsPage({
  onBack,
  email,
  historyMode,
  theme,
  onThemeChange,
  trustDetails,
  deviceGrants,
  devicesPanel,
  onOpenConnectors,
  onOpenHosts,
  conversationCount,
  storageLabel,
  dataActions,
  accountData,
  onOpenPlan,
  save = saveUnavailable,
  preferenceStorage,
  preferenceRoot,
  readAloudEngine,
  voiceLocked = false,
  voiceLockedHint,
  memoryRepository,
  memoryStorage,
  memoryEventTarget,
  tab = DEFAULT_SETTINGS_TAB,
  compact = false,
  onOpenSections,
  initialExportOpen = false,
  initialDeleteOpen = false,
  onModalOpenChange
}: M1SettingsPageProps) {
  const permissionsAvailable = deviceGrants !== undefined || onOpenConnectors !== undefined;
  const shownTab = visibleSettingsTab(tab, permissionsAvailable);
  const [exportOpen, setExportOpen] = useState(initialExportOpen);
  const [deleteOpen, setDeleteOpen] = useState(initialDeleteOpen);
  const headingRef = useRef<HTMLHeadingElement>(null);
  /** The tab the last effect saw, so a tab change can move focus on compact. */
  const focusedTabRef = useRef(shownTab);

  // The page is the surface, so focus starts on its title rather than on a
  // close control the page does not have. A screen reader announces the page.
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  // On compact the sections live in the drawer, which closes when a tab is
  // chosen. Focus follows the choice to the new tab's heading instead of
  // staying on a trigger for a surface that is no longer on screen.
  useEffect(() => {
    if (focusedTabRef.current === shownTab) return;
    focusedTabRef.current = shownTab;
    if (!compact || typeof document === "undefined") return;
    const target = document.getElementById(`m1-settings-${shownTab}`);
    if (target !== null && typeof target.focus === "function")
      target.focus({ preventScroll: true });
  }, [compact, shownTab]);

  // The shell owns the global Escape and command shortcut. While the export or
  // delete dialog is open above the page, it must leave both alone.
  const modalOpen = exportOpen || (accountData !== undefined && deleteOpen);
  useEffect(() => {
    onModalOpenChange?.(modalOpen);
    return () => onModalOpenChange?.(false);
  }, [modalOpen, onModalOpenChange]);

  // Signed-in state comes from the composition root when it is present: the
  // native device flow never learns the email address, so `email !== null`
  // would report a signed-in account as signed out in its own export.
  const exportSource = useContext(M1ExportSourceContext);
  const signedIn = exportSource?.signedIn ?? (email?.trim() ?? "") !== "";
  // The sync registration row follows the same rule: it exists only while the
  // composition root can open the confirmation, and it reports whether this
  // device is the one that still needs the action.
  const syncRegistration = useSyncExternalStore(
    subscribeSyncRegistration,
    getSyncRegistrationSnapshot,
    getUnavailableSyncRegistrationSnapshot
  );
  // The contract decides whether the rows exist. A handler alone is not a
  // capability, the sign-in mode is not one either, and an omitted capability
  // fails closed.
  const nothingToManage =
    onOpenHosts === undefined && !syncRegistration.available && devicesPanel === undefined;

  // The page fills `main` rather than the padded chat column, so it reaches the
  // screen edges and takes both bars itself. The top inset lives on the
  // non-scrolling wrapper below, not on the scroll root: a sticky offset
  // resolves from the scrollport's padded origin, so padding on the root would
  // pin the header one bar height too low.
  return (
    <div
      id="m1-settings-page"
      data-testid="m1-settings-page"
      tabIndex={-1}
      className="m1-scroll absolute inset-0 z-10 overflow-y-auto overscroll-contain bg-m1-canvas pb-[var(--m1-safe-b)] focus:outline-none focus-visible:!outline-none"
    >
      <div className="pt-[var(--m1-safe-t)]">
        {compact ? (
          <div className="sticky top-0 z-20 border-b border-m1-line bg-m1-canvas">
            <div className="mx-auto flex min-h-14 w-full max-w-[720px] items-center gap-2 px-4 md:px-8">
              {onOpenSections === undefined ? null : (
                <button
                  type="button"
                  data-testid="m1-settings-sections"
                  onClick={onOpenSections}
                  className={cn(backAction, "self-center")}
                >
                  <PanelLeft className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
                  Sections
                </button>
              )}
              <div className="flex min-w-0 flex-1 justify-end">
                <button
                  type="button"
                  data-testid="m1-settings-back"
                  onClick={onBack}
                  className={textAction}
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        ) : null}

        <div className="mx-auto flex w-full max-w-[720px] flex-col gap-6 px-4 py-6 md:px-8 md:py-8">
          <header className="flex flex-col gap-1">
            <h1
              ref={headingRef}
              id="m1-settings-title"
              tabIndex={-1}
              className="font-sans text-m1-heading font-semibold tracking-[-0.015em] text-m1-ink focus:outline-none focus-visible:!outline-none"
            >
              Settings
            </h1>
            <p className="text-m1-xs leading-5 text-m1-ink-2">
              Preferences for this account and device.
            </p>
          </header>

          <div className="flex flex-col gap-6">
            {shownTab === "appearance" ? (
              <Section
                id="m1-settings-appearance"
                title="Appearance"
                description={theme === null ? undefined : "System follows your device."}
              >
                <div className="flex flex-col gap-6">
                  <Panel>
                    {theme === null ? null : (
                      <SettingRow label="Theme" labelId="m1-settings-theme">
                        <SegmentedChoice
                          labelId="m1-settings-theme"
                          descriptionId="m1-settings-appearance-description"
                          options={THEME_OPTIONS}
                          value={theme}
                          onChange={(next) => onThemeChange?.(next)}
                          disabled={!onThemeChange}
                          className="w-full"
                        />
                      </SettingRow>
                    )}
                    <TextSizeControl storage={preferenceStorage} root={preferenceRoot} />
                    <ReadAloudVoiceControl
                      engine={readAloudEngine}
                      storage={preferenceStorage}
                      voiceLocked={voiceLocked}
                      voiceLockedHint={voiceLockedHint}
                    />
                    <VerbosityControls storage={preferenceStorage} />
                  </Panel>
                </div>
              </Section>
            ) : null}

            {shownTab === "instructions" ? <InstructionsSection /> : null}

            {shownTab === "memory" ? (
              <Section
                id="m1-settings-memory"
                title="Memory"
                description="Facts the assistant can carry between threads."
              >
                <M1MemorySection
                  repository={memoryRepository ?? null}
                  storage={memoryStorage}
                  root={memoryEventTarget}
                />
              </Section>
            ) : null}

            {shownTab === "data" ? (
              <>
                <DataSection
                  conversationCount={conversationCount}
                  storageLabel={storageLabel}
                  historyMode={historyMode}
                  onOpenExport={() => setExportOpen(true)}
                  accountDataPanel={
                    accountData === undefined ? undefined : (
                      <AccountDataPanel
                        port={accountData}
                        save={save}
                        onOpenPlan={onOpenPlan}
                        deleteOpen={deleteOpen}
                        onDeleteOpenChange={setDeleteOpen}
                      />
                    )
                  }
                  dataActions={dataActions}
                />
              </>
            ) : null}

            {shownTab === "devices" ? (
              <Section id="m1-settings-devices" title="Devices">
                {onOpenHosts === undefined ? null : (
                  <button
                    type="button"
                    data-testid="m1-settings-hosts-row"
                    className={rowAction}
                    onClick={onOpenHosts}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block text-m1-body font-medium leading-6 text-m1-ink">
                        Manage devices
                      </span>
                      <span className={cn(rowHint, "block")}>Linked devices and SSH hosts</span>
                    </span>
                    <ChevronRight
                      className="h-3 w-3 shrink-0 text-m1-ink-3"
                      aria-hidden="true"
                      strokeWidth={1.5}
                    />
                  </button>
                )}

                {syncRegistration.available ? (
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    data-testid="m1-sync-registration-row"
                    onClick={(event) => requestSyncRegistration(event.currentTarget)}
                    className={rowAction}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block text-m1-body font-medium leading-6 text-m1-ink">
                        Save to your account
                      </span>
                      <span className={cn(rowHint, "block")}>
                        {syncRegistration.needsAction
                          ? "This device isn't saving to your account"
                          : "This device saves threads to your account"}
                      </span>
                    </span>
                    <ChevronRight
                      className="h-3 w-3 shrink-0 text-m1-ink-3"
                      aria-hidden="true"
                      strokeWidth={1.5}
                    />
                  </button>
                ) : null}

                {devicesPanel !== undefined ? (
                  <div className="flex min-w-0 flex-col gap-4">{devicesPanel}</div>
                ) : null}

                {nothingToManage ? (
                  <p className={rowHint}>You can&apos;t manage devices in this version.</p>
                ) : null}
              </Section>
            ) : null}

            {shownTab === "permissions" ? (
              <Section
                id="m1-settings-permissions"
                title="Permissions"
                description="Choose what Cottage can do or use for you."
              >
                <div className="flex flex-col gap-6">
                  {deviceGrants === undefined ? null : (
                    <PermissionsGroup
                      id="m1-settings-permissions-can-do"
                      title="What Cottage can do"
                    >
                      <AllowedToolsSection port={deviceGrants} />
                    </PermissionsGroup>
                  )}

                  {onOpenConnectors === undefined ? null : (
                    <PermissionsGroup
                      id="m1-settings-permissions-can-use"
                      title="What Cottage can use"
                    >
                      <Panel>
                        <button
                          type="button"
                          data-testid="m1-settings-connectors"
                          className={rowAction}
                          onClick={onOpenConnectors}
                        >
                          <span className="min-w-0 flex-1">
                            <span className={cn(rowLabel, "block")}>Apps</span>
                            <span className={cn(rowHint, "block")}>
                              Apps Cottage can use for you on this device
                            </span>
                          </span>
                          <ChevronRight
                            className="h-3 w-3 shrink-0 text-m1-ink-3"
                            aria-hidden="true"
                            strokeWidth={1.5}
                          />
                        </button>
                      </Panel>
                    </PermissionsGroup>
                  )}
                </div>
              </Section>
            ) : null}

            {shownTab === "trust" ? (
              <Section
                id="m1-settings-trust"
                title="Trust"
                description="Checked in this app before anything is sent."
              >
                {trustDetails === undefined ? null : (
                  <div className="flex min-w-0 flex-col">{trustDetails}</div>
                )}
              </Section>
            ) : null}
          </div>

          <div
            data-testid="m1-settings-support"
            className="flex flex-col gap-1 border-t border-m1-line pt-6"
          >
            <p className="text-m1-body font-medium leading-6 text-m1-ink">Need help?</p>
            <p className={rowHint}>Questions about billing, access, or your account.</p>
            <a href="mailto:support@cottage.ai" className={textAction}>
              Contact support
            </a>
          </div>
        </div>
      </div>

      <ExportDialog
        open={exportOpen}
        onOpenChange={setExportOpen}
        email={email}
        signedIn={signedIn}
        historyMode={historyMode}
        theme={theme}
        preferenceStorage={preferenceStorage}
        save={save}
      />
    </div>
  );
}
