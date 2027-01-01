/**
 * The interim way into the device actions: a list a person can read, and the
 * few details an action needs before it can be confirmed.
 *
 * It is deliberately not a command console. Each row is the tool's own
 * imperative sentence, grouped by what the phone is for ("Reminders", "Calls
 * and messages"), and a group whose capability row is `absent` on this realm is
 * not listed at all — an iPhone is never shown a UPI payment it cannot open.
 *
 * Required parameters are on the first screen; the optional ones sit behind
 * "More options", because most actions do not need a subject or a note. A tool
 * with no parameters at all goes straight to the confirmation sheet: a form
 * with no fields would be a second tap for nothing.
 */

import { useEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { Realm } from "@/platform/capabilities";
import type { DeviceToolParameter, DeviceToolSpec } from "@/ports/deviceActionTools";
import { M1Button } from "@/m1/ui/M1Button";
import { M1Field } from "@/m1/ui/M1Field";
import { M1Sheet } from "@/m1/ui/M1Sheet";
import { deviceActionGroupsFor } from "./deviceActionHost";
import {
  buildDeviceArguments,
  deviceActionPromise,
  deviceParameterHint,
  deviceParameterIsMoment,
  deviceParameterLabel,
  deviceParameterValueLabel,
  MOMENT_EXAMPLE,
  type DeviceActionArguments
} from "./deviceActionPresentation";

export interface DeviceActionPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  realm: Realm;
  /** The details are gathered; the host opens the confirmation sheet. */
  onChoose: (tool: DeviceToolSpec, args: DeviceActionArguments) => void;
  /** Fixture seam: open on one tool's details, without a click. */
  defaultToolId?: DeviceToolSpec["id"];
  /** Fixture seam: show the optional fields on the first frame. */
  defaultOptionalOpen?: boolean;
}

/** A list row: the whole row is the target, and the label carries the name. */
const ROW =
  "relative flex min-h-11 w-full items-start gap-3 rounded-m1-xs py-2 text-left transition-colors duration-120 ease-m1-out hover:bg-m1-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:min-h-9";

/** A quiet text control, in the settings page's shape. */
const TEXT_ACTION =
  "relative inline-flex min-h-7 shrink-0 items-center rounded-m1-xs px-1 text-m1-sm font-medium leading-4 text-m1-signal-text transition-colors duration-120 ease-m1-out after:absolute after:-inset-x-1 after:-inset-y-2 after:content-[''] hover:underline hover:underline-offset-[3px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text";

const SECTION_LABEL = "text-m1-2xs font-medium uppercase leading-5 text-m1-ink-3";

const fieldId = (tool: DeviceToolSpec, parameter: DeviceToolParameter) =>
  `m1-device-action-${tool.id}-${parameter.name}`;

/** The optional marker, so a field never reads as required by omission. */
function FieldLabel({ tool, parameter }: { tool: DeviceToolSpec; parameter: DeviceToolParameter }) {
  return (
    <>
      {deviceParameterLabel(parameter, tool.id)}
      {parameter.required === true ? null : <span className="text-m1-ink-3"> (optional)</span>}
    </>
  );
}

/**
 * A closed set — a channel, a travel mode, an on/off switch — as the platform's
 * own select, the same control the export and read-aloud rows use.
 */
function ChoiceField({
  tool,
  parameter,
  value,
  error,
  onChange
}: {
  tool: DeviceToolSpec;
  parameter: DeviceToolParameter;
  value: string;
  error?: string;
  onChange: (value: string) => void;
}) {
  const id = fieldId(tool, parameter);
  const options =
    parameter.type === "boolean"
      ? [
          { value: "on", label: "On" },
          { value: "off", label: "Off" }
        ]
      : (parameter.values ?? []).map((entry) => ({
          value: entry,
          label: deviceParameterValueLabel(parameter, entry)
        }));

  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="text-m1-xs font-medium text-m1-ink-2">
        <FieldLabel tool={tool} parameter={parameter} />
      </label>
      {error === undefined ? null : (
        <p
          id={`${id}-error`}
          role="alert"
          className="text-m1-sm font-medium leading-5 text-m1-danger"
        >
          {error}
        </p>
      )}
      <select
        id={id}
        value={value}
        aria-invalid={error === undefined ? undefined : true}
        aria-describedby={error === undefined ? undefined : `${id}-error`}
        onChange={(event) => onChange(event.target.value)}
        className="m1-field-input h-11 w-full cursor-pointer truncate text-m1-ink sm:h-10"
      >
        <option value="" disabled>
          Choose
        </option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

/** A free-text or numeric field, drawn by the field primitive. */
function ValueField({
  tool,
  parameter,
  value,
  error,
  onChange
}: {
  tool: DeviceToolSpec;
  parameter: DeviceToolParameter;
  value: string;
  error?: string;
  onChange: (value: string) => void;
}) {
  const numeric = parameter.type === "number";
  return (
    <M1Field
      id={fieldId(tool, parameter)}
      label={<FieldLabel tool={tool} parameter={parameter} />}
      hint={deviceParameterHint(parameter)}
      error={error}
      value={value}
      type={numeric ? "number" : "text"}
      inputMode={numeric ? "decimal" : undefined}
      min={numeric ? parameter.minimum : undefined}
      max={numeric ? parameter.maximum : undefined}
      // A timestamp is typed, so the field shows one while the hint states the
      // shape; a guessed format is a refusal the reader cannot correct from.
      placeholder={deviceParameterIsMoment(parameter) ? MOMENT_EXAMPLE : undefined}
      autoComplete="off"
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

function ParameterField({
  tool,
  parameter,
  value,
  error,
  onChange
}: {
  tool: DeviceToolSpec;
  parameter: DeviceToolParameter;
  value: string;
  error?: string;
  onChange: (value: string) => void;
}) {
  const closed = parameter.type === "boolean" || parameter.values !== undefined;
  return closed ? (
    <ChoiceField
      tool={tool}
      parameter={parameter}
      value={value}
      error={error}
      onChange={onChange}
    />
  ) : (
    <ValueField tool={tool} parameter={parameter} value={value} error={error} onChange={onChange} />
  );
}

export function DeviceActionPicker({
  open,
  onOpenChange,
  realm,
  onChoose,
  defaultToolId,
  defaultOptionalOpen = false
}: DeviceActionPickerProps) {
  const groups = deviceActionGroupsFor(realm);
  const seeded =
    defaultToolId === undefined
      ? null
      : (groups.flatMap((group) => group.tools).find((tool) => tool.id === defaultToolId) ?? null);
  const [selected, setSelected] = useState<DeviceToolSpec | null>(seeded);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [showOptional, setShowOptional] = useState(defaultOptionalOpen);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  /** The details view's back control, and the focus home after a view swap. */
  const backRef = useRef<HTMLButtonElement>(null);
  const viewKey = selected?.id ?? "list";
  const lastViewKey = useRef(viewKey);

  /*
   * A view swap replaces the control that had focus. Focus moves to a real
   * control in the same dialog — the back control that opened the details, or
   * the header's close when the list returns — because Escape and the Tab trap
   * live on the sheet's overlay and stop firing once focus falls to the page
   * behind the modal.
   */
  useEffect(() => {
    if (lastViewKey.current === viewKey) return;
    lastViewKey.current = viewKey;
    if (selected === null) closeButtonRef.current?.focus();
    else backRef.current?.focus();
  }, [selected, viewKey]);

  function reset(): void {
    setSelected(null);
    setDraft({});
    setErrors({});
    setShowOptional(defaultOptionalOpen);
  }

  function choose(tool: DeviceToolSpec): void {
    setDraft({});
    setErrors({});
    setShowOptional(false);
    setSelected(tool);
    // Nothing to fill in: the confirmation sheet is the next screen, not a form
    // with one empty section.
    if (tool.parameters.length === 0) onChoose(tool, {});
  }

  function update(name: string, value: string): void {
    setDraft((current) => ({ ...current, [name]: value }));
    setErrors((current) => {
      if (current[name] === undefined) return current;
      const next = { ...current };
      delete next[name];
      return next;
    });
  }

  function submit(tool: DeviceToolSpec): void {
    const result = buildDeviceArguments(tool, draft);
    if (!result.ok) {
      setErrors(result.errors);
      const first = tool.parameters.find(
        (parameter) => result.errors[parameter.name] !== undefined
      );
      if (first !== undefined && typeof document !== "undefined") {
        const field = document.getElementById(fieldId(tool, first));
        if (field instanceof HTMLElement) field.focus();
      }
      return;
    }
    // The values stay in the form while the action is with the phone: a refusal
    // sends the person back here, and an empty form would ask them to retype
    // details the copy just told them to correct.
    onChoose(tool, result.arguments);
  }

  const list = (
    <div className="flex flex-col gap-8" data-testid="m1-device-action-list">
      {groups.map((group) => (
        <section key={group.title} className="flex flex-col gap-2">
          <h3 className={SECTION_LABEL}>{group.title}</h3>
          <div className="flex flex-col">
            {group.tools.map((tool) => (
              <button
                key={tool.id}
                type="button"
                className={ROW}
                data-testid={`m1-device-action-tool-${tool.id}`}
                onClick={() => choose(tool)}
              >
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="text-m1-body font-medium leading-6 text-m1-ink">
                    {tool.label}
                  </span>
                  <span className="text-m1-xs leading-5 text-m1-ink-3">
                    {deviceActionPromise(tool, realm)}
                  </span>
                </span>
                <ChevronRight
                  className="h-3 w-3 shrink-0 self-center text-m1-ink-3"
                  aria-hidden="true"
                  strokeWidth={1.5}
                />
              </button>
            ))}
          </div>
        </section>
      ))}
    </div>
  );

  const details = (tool: DeviceToolSpec) => {
    const required = tool.parameters.filter((parameter) => parameter.required === true);
    const optional = tool.parameters.filter((parameter) => parameter.required !== true);
    return (
      <div className="flex flex-col gap-8" data-testid="m1-device-action-details">
        <div>
          <button ref={backRef} type="button" className={TEXT_ACTION} onClick={reset}>
            All actions
          </button>
        </div>
        <div className="flex flex-col gap-4">
          {required.map((parameter) => (
            <ParameterField
              key={parameter.name}
              tool={tool}
              parameter={parameter}
              value={draft[parameter.name] ?? ""}
              error={errors[parameter.name]}
              onChange={(value) => update(parameter.name, value)}
            />
          ))}
          {required.length === 0 ? (
            <p className="text-m1-xs leading-5 text-m1-ink-3">
              Nothing to fill in. The phone does the rest.
            </p>
          ) : null}
        </div>

        {optional.length === 0 ? null : (
          <div className="flex flex-col gap-4">
            <div>
              <button
                type="button"
                className={TEXT_ACTION}
                aria-expanded={showOptional}
                aria-controls={showOptional ? "m1-device-action-optional" : undefined}
                onClick={() => setShowOptional((current) => !current)}
              >
                {showOptional ? "Fewer options" : "More options"}
              </button>
            </div>
            {showOptional ? (
              <div
                id="m1-device-action-optional"
                data-testid="m1-device-action-optional"
                className="flex flex-col gap-4"
              >
                {optional.map((parameter) => (
                  <ParameterField
                    key={parameter.name}
                    tool={tool}
                    parameter={parameter}
                    value={draft[parameter.name] ?? ""}
                    error={errors[parameter.name]}
                    onChange={(value) => update(parameter.name, value)}
                  />
                ))}
              </div>
            ) : null}
          </div>
        )}
      </div>
    );
  };

  return (
    <M1Sheet
      open={open}
      onOpenChange={onOpenChange}
      side="center"
      width={560}
      title={selected === null ? "Phone actions" : selected.label}
      description={
        selected === null
          ? "Ask the phone to do something. You confirm each one first."
          : deviceActionPromise(selected, realm)
      }
      testId="m1-device-action-picker"
      closeButtonRef={closeButtonRef}
      footer={
        selected === null ? undefined : (
          <div className="flex items-center justify-end gap-2">
            <M1Button type="button" variant="secondary" size="md" onClick={reset}>
              Back
            </M1Button>
            <M1Button type="button" size="md" onClick={() => submit(selected)}>
              Review
            </M1Button>
          </div>
        )
      }
    >
      {selected === null ? list : details(selected)}
    </M1Sheet>
  );
}
