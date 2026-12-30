import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

/**
 * The call's two native promises, asserted statically.
 *
 * Android cannot be run from the machine that checks a pull request, and the
 * plugin has no JVM test source set, so the two behaviours that live only in
 * Kotlin are pinned here the way `safeArea.test.ts` pins the activity: by
 * reading the file and naming the line a regression would remove. Each
 * assertion fails with the sentence that describes the fix.
 *
 * Both defects these replace were reported against the first version of the
 * service and cost a call:
 *
 * - one `reading` flag shared by successive capture threads, so a read that
 *   returned after Unmute reported a dead microphone and stopped a live call;
 * - a call started without `POST_NOTIFICATIONS`, so a backgrounded call had no
 *   Mute and no Hang up anywhere.
 *
 *   bun test src/m1/phoneCall.test.ts
 */

const M1 = import.meta.dir;
const ROOT = resolve(M1, "..", "..");

const PLUGIN =
  "src-tauri/plugins/tauri-plugin-phone-call/android/src/main/java/ai/cottage/app/phonecall";
const SERVICE = `${PLUGIN}/CallService.kt`;
const PLUGIN_ENTRY = `${PLUGIN}/PhoneCallPlugin.kt`;
const BRIDGE = "src-tauri/src/phone_call.rs";
const RING = "src-tauri/src/call_audio.rs";
/** The Rust half of the bridge: the types its replies are deserialized into. */
const PLUGIN_MOBILE = "src-tauri/plugins/tauri-plugin-phone-call/src/mobile.rs";

function read(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), "utf8");
}

/** One function's body, from its signature to the next marker after it. */
function section(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  if (start === -1) return "";
  const end = source.indexOf(to, start + from.length);
  return source.slice(start, end === -1 ? undefined : end);
}

const SERVICE_SOURCE = read(SERVICE);
const ENTRY_SOURCE = read(PLUGIN_ENTRY);
const BRIDGE_SOURCE = read(BRIDGE);
const RING_SOURCE = read(RING);
const MOBILE_SOURCE = read(PLUGIN_MOBILE);

describe("the call's capture thread", () => {
  test("its liveness flag belongs to one session, not to the service", () => {
    // A field on the service is shared with the thread that replaces it. The
    // flag has to travel with the recorder it describes.
    const sharedFlag = /@Volatile\s+private\s+var\s+reading/.test(SERVICE_SOURCE);
    const session = /private class Session\(val recorder: AudioRecord\)/.test(SERVICE_SOURCE);
    const ownFlag = /@Volatile\s+var\s+alive\s*=\s*true/.test(SERVICE_SOURCE);

    expect(`${SERVICE}: the liveness flag is ${sharedFlag ? "shared" : "per session"}`).toBe(
      `${SERVICE}: the liveness flag is per session`
    );
    expect(
      `${SERVICE}: the ${session ? "session class" : "recorder"} ${session ? "exists" : "is missing"}`
    ).toBe(`${SERVICE}: the session class exists`);
    expect(`${SERVICE}: the session ${ownFlag ? "carries" : "does not carry"} its own flag`).toBe(
      `${SERVICE}: the session carries its own flag`
    );
  });

  test("a close clears the flag before it waits for the thread", () => {
    // The join can time out on a blocked `read`; the thread that returns late
    // must find its own session closed, not the next one open.
    const close = section(SERVICE_SOURCE, "private fun closeRecorder()", "\n    }");
    const cleared = close.indexOf("alive = false");
    const joined = close.indexOf("join(500)");
    const released = close.indexOf("it.release()");

    expect(
      `${SERVICE}: closeRecorder ${cleared !== -1 ? "clears" : "never clears"} the session flag`
    ).toBe(`${SERVICE}: closeRecorder clears the session flag`);
    expect(
      `${SERVICE}: the flag is cleared ${
        cleared === -1 || joined === -1 || cleared > joined ? "after" : "before"
      } the join`
    ).toBe(`${SERVICE}: the flag is cleared before the join`);
    expect(
      `${SERVICE}: the recorder is released ${
        released === -1 || cleared === -1 || cleared > released ? "before" : "after"
      } the flag is cleared`
    ).toBe(`${SERVICE}: the recorder is released after the flag is cleared`);
  });

  test("a failed read only ends the call that owns it", () => {
    // The old loop asked a flag the next session had already set back to true,
    // then reported a failure for a microphone that was fine.
    const worker = /cottage-call-capture[\s\S]*?\n {8}\}/.exec(SERVICE_SOURCE)?.[0] ?? "";
    const gated = /if \(read < 0 && session\.alive\)/.test(worker);
    const pushesOnlyAlive = /if \(session\.alive\) CallBridge\.pushSamples/.test(worker);

    expect(`${SERVICE}: the error path ${gated ? "checks" : "ignores"} the session's flag`).toBe(
      `${SERVICE}: the error path checks the session's flag`
    );
    expect(
      `${SERVICE}: audio is ${pushesOnlyAlive ? "dropped" : "pushed"} after the session closed`
    ).toBe(`${SERVICE}: audio is dropped after the session closed`);
  });
});

describe("starting a call", () => {
  test("the notification permission is reported, not assumed", () => {
    const reports = /payload\.put\("canNotify", canNotify\(\)\)/.test(ENTRY_SOURCE);
    const asks = /Manifest\.permission\.POST_NOTIFICATIONS/.test(
      section(ENTRY_SOURCE, "private fun canNotify()", "\n}")
    );

    expect(`${PLUGIN_ENTRY}: status ${reports ? "reports" : "omits"} canNotify`).toBe(
      `${PLUGIN_ENTRY}: status reports canNotify`
    );
    expect(`${PLUGIN_ENTRY}: canNotify ${asks ? "asks" : "does not ask"} for the permission`).toBe(
      `${PLUGIN_ENTRY}: canNotify asks for the permission`
    );
  });

  test("a call without its notification is refused before a recorder opens", () => {
    // A call whose notification cannot be shown has no Mute and no Hang up in
    // the background. It asks for the permission and refuses this press; it
    // does not start a service nobody can stop.
    const start = section(ENTRY_SOURCE, "fun start(invoke: Invoke)", "\n    @Command");
    const gate = start.indexOf("if (!canNotify())");
    // Everything after the gate: the microphone request earlier in `start` is
    // not the notification one, so only this region can answer the question.
    const gated = gate === -1 ? "" : start.slice(gate);
    const request = gated.indexOf("POST_NOTIFICATIONS");
    const refusal = gated.indexOf('refusal.put("code", CODE_NOTIFICATION_DENIED)');
    const resolved = gated.indexOf("invoke.resolve(refusal)");
    const service = gate === -1 ? start.indexOf("startForegroundService(intent)") : -1;

    expect(
      `${PLUGIN_ENTRY}: start ${gate !== -1 ? "gates" : "does not gate"} on the notification`
    ).toBe(`${PLUGIN_ENTRY}: start gates on the notification`);
    expect(
      `${PLUGIN_ENTRY}: it ${request !== -1 ? "asks" : "does not ask"} for the permission`
    ).toBe(`${PLUGIN_ENTRY}: it asks for the permission`);
    expect(
      `${PLUGIN_ENTRY}: refusal ${refusal !== -1 && resolved !== -1 ? "answered" : "not answered"}`
    ).toBe(`${PLUGIN_ENTRY}: refusal answered`);
    expect(
      `${PLUGIN_ENTRY}: the service is ${service === -1 ? "not started" : "started anyway"}`
    ).toBe(`${PLUGIN_ENTRY}: the service is not started`);
  });

  test("the start reply has a type the bridge can read", () => {
    // Kotlin answers `{ "started": true }`. A Rust command declared as unit
    // deserializes that reply into `()` and fails with "invalid type: map,
    // expected unit" — before the native code could be read — so the call
    // started its service and then reported a refusal that had no cause.
    const reply = section(MOBILE_SOURCE, "pub struct StartResponse", "\n}");
    const started = /pub started: bool/.test(reply);
    const code = /pub code: Option<String>/.test(reply);
    const command = section(MOBILE_SOURCE, "pub async fn start<R: Runtime>", "{");
    const typed = /-> Result<StartResponse>/.test(command);
    const unit = /-> Result<\(\)>/.test(command);
    const kotlinTrue = /started\.put\("started", true\)/.test(ENTRY_SOURCE);
    const kotlinFalse = /refusal\.put\("started", false\)/.test(ENTRY_SOURCE);

    expect(`${PLUGIN_MOBILE}: StartResponse ${started ? "carries" : "omits"} started`).toBe(
      `${PLUGIN_MOBILE}: StartResponse carries started`
    );
    expect(`${PLUGIN_MOBILE}: StartResponse ${code ? "carries" : "omits"} the refusal code`).toBe(
      `${PLUGIN_MOBILE}: StartResponse carries the refusal code`
    );
    expect(`${PLUGIN_MOBILE}: start is ${unit ? "declared as unit" : "typed with its reply"}`).toBe(
      `${PLUGIN_MOBILE}: start is typed with its reply`
    );
    expect(`${PLUGIN_MOBILE}: start ${typed ? "returns" : "does not return"} StartResponse`).toBe(
      `${PLUGIN_MOBILE}: start returns StartResponse`
    );
    expect(`${PLUGIN_ENTRY}: the success reply ${kotlinTrue ? "answers" : "omits"} started`).toBe(
      `${PLUGIN_ENTRY}: the success reply answers started`
    );
    expect(`${PLUGIN_ENTRY}: the refusal ${kotlinFalse ? "answers" : "omits"} started`).toBe(
      `${PLUGIN_ENTRY}: the refusal answers started`
    );
  });
});

describe("the recording thread", () => {
  test("pushes into a reserved ring instead of allocating a block per frame", () => {
    // The service hands over a block every 20 ms. A `Vec` per block is two
    // allocations fifty times a second on the thread that must never stall, so
    // the converted samples land in a buffer this thread reserved and the ring
    // copies them into space reserved when the call opened.
    const push = section(BRIDGE_SOURCE, "fn push(samples: &[i16])", "\n}\n");
    const collects = /collect::<Vec<f32>>/.test(push);
    const scratch = /static SAMPLES: RefCell<Vec<f32>>/.test(push);
    const copies = /ring\.push\(&samples_f32\[\.\.samples\.len\(\)\]\)/.test(push);
    const reserved = /buffer: vec!\[0\.0; samples\.max\(1\)\]/.test(RING_SOURCE);

    expect(
      `${BRIDGE}: push ${collects ? "allocates" : "does not allocate"} a block per frame`
    ).toBe(`${BRIDGE}: push does not allocate a block per frame`);
    expect(`${BRIDGE}: push ${scratch ? "reuses" : "does not reuse"} one scratch buffer`).toBe(
      `${BRIDGE}: push reuses one scratch buffer`
    );
    expect(`${BRIDGE}: push ${copies ? "copies" : "does not copy"} into the ring`).toBe(
      `${BRIDGE}: push copies into the ring`
    );
    expect(`${RING}: the ring's buffer is ${reserved ? "reserved" : "grown per push"}`).toBe(
      `${RING}: the ring's buffer is reserved`
    );
  });
});
