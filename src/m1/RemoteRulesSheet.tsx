/**
 * The command-prefix rules for one remote conversation: every rule the host
 * keeps, a form to add one, and a revoke per row.
 *
 * The sheet is a view over `rules.list` / `rules.add` / `rules.revoke`; every
 * answer replaces the list wholesale, so a removal that the daemon refuses
 * cannot leave a row on screen that no longer exists. It composes `M1Sheet`,
 * so the scrim, focus trap, exit, Escape and back dismissal stay in one place.
 *
 * The list is what the rules say, not what the daemon says: a failed read is
 * one fixed sentence, and the daemon's own text never reaches the reader.
 */

import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { cn } from "@/utils/utils";
import type { AgentRemoteCommands, RemoteRuleEffect, RemoteRuleView } from "./agentRemote";
import { useIsCompactLayout } from "./useIsCompactLayout";
import { M1Button } from "./ui/M1Button";
import { M1Field } from "./ui/M1Field";
import { M1Sheet } from "./ui/M1Sheet";

export interface RemoteRulesSheetProps {
  /** The shell's remote commands. */
  commands: AgentRemoteCommands;
  /** The conversation whose rules these are. */
  conversationId: string;
  open: boolean;
  onClose: () => void;
  /** The header control focus returns to when the sheet closes. */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

const QUIET = "text-m1-sm leading-5 text-m1-ink-3";

/** The explanation that keeps the sandbox boundary in view. */
const EXPLAIN =
  "Rules match the start of a command. Allowing python3 also allows python3 -c. The sandbox still applies.";

const LOADING = "Reading the rules…";
const EMPTY = "No rules yet. Commands outside the built-in floor ask first.";
const UNAVAILABLE = "The rules couldn't be read. Close this and try again.";
const ADD_FAILED = "The rule wasn't added. Try again.";
const REVOKE_FAILED = "The rule wasn't removed. Try again.";
const NOT_REMOVED = "That rule can't be removed.";

const EFFECTS: readonly { value: RemoteRuleEffect; label: string }[] = [
  { value: "allow", label: "Allow" },
  { value: "ask", label: "Ask" },
  { value: "deny", label: "Deny" }
];

const EFFECT_LABEL: Readonly<Record<RemoteRuleEffect, string>> = {
  allow: "Allow",
  ask: "Ask",
  deny: "Deny"
};

/** Allow reads as permission, ask as a prompt, deny as a refusal. */
const EFFECT_CLASS: Readonly<Record<RemoteRuleEffect, string>> = {
  allow: "bg-m1-success-soft text-m1-success",
  ask: "bg-m1-warning-soft text-m1-warning",
  deny: "bg-m1-danger-soft text-m1-danger"
};

const BADGE =
  "shrink-0 rounded-m1-xs px-1.5 py-0.5 text-m1-2xs font-semibold uppercase tracking-[0.08em]";

export function RemoteRulesSheet({
  commands,
  conversationId,
  open,
  onClose,
  returnFocusRef
}: RemoteRulesSheetProps) {
  const compact = useIsCompactLayout();
  const [rules, setRules] = useState<readonly RemoteRuleView[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "unavailable">("loading");
  const [command, setCommand] = useState("");
  const [effect, setEffect] = useState<RemoteRuleEffect>("allow");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** Only the newest read may land: a conversation switch races the last one. */
  const readRef = useRef(0);

  // Each opening starts clean, and a conversation change rereads in place. The
  // draft is cleared with it, so a command typed for one chat is never added to
  // another.
  useEffect(() => {
    if (!open) return;
    setCommand("");
    setEffect("allow");
    setError(null);
    setNotice(null);
    setBusy(false);

    const read = readRef.current + 1;
    readRef.current = read;
    setState("loading");
    commands.rulesList(conversationId).then(
      (list) => {
        if (readRef.current !== read) return;
        setRules(list);
        setState("ready");
      },
      () => {
        if (readRef.current !== read) return;
        setRules([]);
        setState("unavailable");
      }
    );

    return () => {
      readRef.current += 1;
    };
  }, [commands, conversationId, open]);

  const canAdd = command.trim() !== "" && !busy && state !== "loading";

  async function add(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const exact = command.trim();
    if (exact === "" || busy) return;

    // A read that started before this write must not land after it: the answer
    // below is newer than anything already in flight.
    readRef.current += 1;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const list = await commands.ruleAdd(conversationId, exact, effect);
      setRules(list);
      setState("ready");
      setCommand("");
      setEffect("allow");
    } catch {
      setError(ADD_FAILED);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string): Promise<void> {
    if (busy) return;

    // Same rule as add: the revocation's answer outranks a read already out.
    readRef.current += 1;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await commands.ruleRevoke(conversationId, id);
      setRules(result.rules);
      setState("ready");
      // An unknown or built-in id changes nothing; the row stays and the sheet
      // says why instead of appearing to have removed it.
      if (!result.removed) setNotice(NOT_REMOVED);
    } catch {
      setError(REVOKE_FAILED);
    } finally {
      setBusy(false);
    }
  }

  return (
    <M1Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="Remote command rules"
      description="Command prefixes this host allows, asks about, or denies."
      side={compact ? "bottom" : "center"}
      returnFocusRef={returnFocusRef}
      testId="m1-remote-rules-sheet"
    >
      <div className="flex flex-col gap-6">
        <section aria-label="Rules" className="flex flex-col gap-3">
          {state === "loading" ? (
            <p role="status" className={QUIET} data-testid="m1-remote-rules-loading">
              {LOADING}
            </p>
          ) : null}

          {state === "unavailable" ? (
            <p role="status" className={QUIET} data-testid="m1-remote-rules-unavailable">
              {UNAVAILABLE}
            </p>
          ) : null}

          {state === "ready" && rules.length === 0 ? (
            <p role="status" className={QUIET} data-testid="m1-remote-rules-empty">
              {EMPTY}
            </p>
          ) : null}

          {rules.length === 0 ? null : (
            <ul className="flex flex-col gap-1" data-testid="m1-remote-rules-list">
              {rules.map((rule) => (
                <li
                  key={rule.id}
                  data-testid="m1-remote-rule"
                  className="flex min-h-11 min-w-0 items-center gap-2 rounded-m1-xs px-2 py-1.5"
                >
                  <code
                    data-testid="m1-remote-rule-pattern"
                    title={rule.pattern}
                    className="m1-mono min-w-0 flex-1 truncate text-m1-xs leading-4 text-m1-ink"
                  >
                    {rule.pattern}
                  </code>
                  <span
                    data-testid="m1-remote-rule-effect"
                    className={cn(BADGE, EFFECT_CLASS[rule.effect])}
                  >
                    {EFFECT_LABEL[rule.effect]}
                  </span>
                  <M1Button
                    variant="ghost"
                    size="sm"
                    data-testid="m1-remote-rule-revoke"
                    aria-label={`Revoke rule for ${rule.pattern}`}
                    disabled={busy}
                    onClick={() => void revoke(rule.id)}
                  >
                    Revoke
                  </M1Button>
                </li>
              ))}
            </ul>
          )}

          {notice === null ? null : (
            <p role="status" className={QUIET} data-testid="m1-remote-rules-notice">
              {notice}
            </p>
          )}

          <p className="text-m1-xs leading-4 text-m1-ink-3" data-testid="m1-remote-rules-explain">
            {EXPLAIN}
          </p>
        </section>

        <form className="flex flex-col gap-3" onSubmit={(event) => void add(event)}>
          <M1Field
            id="m1-remote-rule-command"
            label="Command"
            value={command}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="git status"
            onChange={(event) => {
              setCommand(event.target.value);
              // The refusal named the last attempt, not this text.
              setError(null);
            }}
          />

          <div className="flex flex-col gap-1">
            <label htmlFor="m1-remote-rule-effect" className="text-m1-xs font-medium text-m1-ink-2">
              Effect
            </label>
            <select
              id="m1-remote-rule-effect"
              data-testid="m1-remote-rule-effect-select"
              value={effect}
              onChange={(event) => setEffect(event.target.value as RemoteRuleEffect)}
              className="m1-field-input h-11 w-full cursor-pointer text-m1-ink sm:h-10"
            >
              {EFFECTS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>

          {error === null ? null : (
            <p role="alert" className={QUIET} data-testid="m1-remote-rules-error">
              {error}
            </p>
          )}

          <div className="flex justify-end">
            <M1Button type="submit" size="sm" disabled={!canAdd}>
              Add rule
            </M1Button>
          </div>
        </form>
      </div>
    </M1Sheet>
  );
}
