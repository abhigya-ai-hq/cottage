//! The command names the Android bridge dispatches on, and the reply each one
//! must be read into.
//!
//! `PluginHandle::run_mobile_plugin_async` deserializes what the native side
//! resolves into the Rust type the command declares. Unit and a payload are not
//! interchangeable: Kotlin's argument-less `invoke.resolve()` sends the literal
//! `null`, which is unit, while `invoke.resolve(payload)` sends an object, which
//! is not. Declaring a command as `()` and resolving an object is the bug that
//! made every call start fail with `invalid type: map, expected unit` — and it
//! would fail the same way for `stop`, `pause` or `resume` if either side moved.
//!
//! The names and the guard live outside the `#[cfg(target_os = "android")]`
//! bridge so a host test can read both halves as source and compare them.

pub const STATUS: &str = "status";
pub const START: &str = "start";
pub const STOP: &str = "stop";
pub const PAUSE: &str = "pause";
pub const RESUME: &str = "resume";

/// Every command the plugin dispatches on Android.
#[cfg(test)]
pub const ALL: [&str; 5] = [STATUS, START, STOP, PAUSE, RESUME];

#[cfg(test)]
mod tests {
    use super::*;

    const KOTLIN: &str = include_str!(
        "../android/src/main/java/ai/cottage/app/phonecall/PhoneCallPlugin.kt"
    );
    /// The Rust half of the bridge, read as text: it does not compile on a host,
    /// but the reply each command is read into is what this guard compares.
    const BRIDGE: &str = include_str!("mobile.rs");
    const ENTRY: &str = include_str!("lib.rs");

    /// The names the platform methods use, pinned so a rename on one side cannot
    /// silently stop the other side from resolving.
    #[test]
    fn native_names_are_the_platform_methods() {
        assert_eq!(ALL, ["status", "start", "stop", "pause", "resume"]);
    }

    /// Every dispatched command's two halves agree on its reply: unit stays
    /// unit, and a payload is read into a named type whose fields cover what
    /// Kotlin puts into it.
    #[test]
    fn every_command_s_reads_the_reply_kotlin_resolves() {
        let failures = reply_mismatches(KOTLIN, BRIDGE, ENTRY);
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }

    /// The guard must fail for the shape that broke `start`: a command whose
    /// Kotlin side resolves a payload while Rust still declares unit. This is
    /// proven on a copy of the real sources, so the checker is red for `stop`
    /// exactly where it would be red for the next regression.
    #[test]
    fn a_payload_resolved_into_unit_is_reported() {
        let kotlin = KOTLIN.replace(
            "send(CallService.ACTION_STOP)\n        invoke.resolve()",
            "send(CallService.ACTION_STOP)\n        invoke.resolve(JSObject())",
        );
        let failures = reply_mismatches(&kotlin, BRIDGE, ENTRY);

        assert!(
            failures
                .iter()
                .any(|failure| failure.contains("stop") && failure.contains("unit")),
            "a mismatched stop was not reported: {failures:?}"
        );
    }

    /// And the reverse: Rust reads a payload that Kotlin never resolves, which
    /// would fail on device as `invalid type: null, expected struct`.
    #[test]
    fn a_unit_resolved_into_a_payload_is_reported() {
        let bridge = BRIDGE
            .replace(
                "pub async fn stop<R: Runtime>(app: AppHandle<R>) -> Result<()>",
                "pub async fn stop<R: Runtime>(app: AppHandle<R>) -> Result<StartResponse>",
            )
            .replace(
                "pub async fn stop(&self) -> Result<()>",
                "pub async fn stop(&self) -> Result<StartResponse>",
            );
        let failures = reply_mismatches(KOTLIN, &bridge, ENTRY);

        assert!(
            failures
                .iter()
                .any(|failure| failure.contains("stop") && failure.contains("payload")),
            "a stop declared with a payload was not reported: {failures:?}"
        );
    }

    /// A Kotlin `put` name the Rust struct does not declare would be dropped by
    /// serde without a word, so the field names are compared too.
    #[test]
    fn a_field_the_reply_type_does_not_declare_is_reported() {
        let kotlin = KOTLIN.replace(
            "started.put(\"started\", true)",
            "started.put(\"started\", true)\n            started.put(\"listening\", true)",
        );
        let failures = reply_mismatches(&kotlin, BRIDGE, ENTRY);

        assert!(
            failures
                .iter()
                .any(|failure| failure.contains("listening")),
            "an undeclared reply field was not reported: {failures:?}"
        );
    }

    /// Every command the plugin registers is covered by the guard. A new
    /// command that skips this list would otherwise be dispatched and unchecked.
    #[test]
    fn the_guard_covers_every_registered_command() {
        assert_eq!(dispatched(ENTRY), ALL.to_vec());
    }

    /// The replies the two halves disagree about, as sentences a reader can act
    /// on. Empty means every command agrees.
    fn reply_mismatches(kotlin: &str, bridge: &str, entry: &str) -> Vec<String> {
        let mut failures = Vec::new();
        for command in dispatched(entry) {
            let command_reply = rust_reply(bridge, &format!("pub async fn {command}<R: Runtime>"));
            let handle_reply = rust_reply(bridge, &format!("pub async fn {command}(&self)"));
            let (Some(command_reply), Some(handle_reply)) = (command_reply, handle_reply) else {
                failures.push(format!("{command}: the bridge has no command and handle pair"));
                continue;
            };
            if command_reply != handle_reply {
                failures.push(format!(
                    "{command}: the command returns {command_reply} but its handle returns {handle_reply}"
                ));
                continue;
            }

            let unit = command_reply.trim() == "()";
            let resolves = kotlin_resolves(kotlin, &command);
            if resolves.is_empty() {
                failures.push(format!("{command}: the Kotlin command never resolves"));
                continue;
            }
            for resolved in &resolves {
                match (unit, resolved.is_none()) {
                    (true, false) => failures.push(format!(
                        "{command}: Kotlin resolves a payload into unit; Rust must declare the reply type"
                    )),
                    (false, true) => failures.push(format!(
                        "{command}: Kotlin resolves unit into the payload {command_reply}"
                    )),
                    _ => {}
                }
            }
            if unit {
                continue;
            }

            let declared = rust_fields(bridge, command_reply.trim());
            if declared.is_empty() {
                failures.push(format!(
                    "{command}: {command_reply} is not a struct with readable fields"
                ));
                continue;
            }
            let mut declared = declared;
            declared.sort();
            let mut put = kotlin_fields(kotlin, &command);
            put.sort();
            put.dedup();
            if put != declared {
                failures.push(format!(
                    "{command}: Kotlin puts {put:?} into {command_reply}, which declares {declared:?}"
                ));
            }
        }
        failures
    }

    /// The command names registered in the plugin's `generate_handler!`.
    fn dispatched(entry: &str) -> Vec<String> {
        let Some(start) = entry.find("generate_handler![") else {
            return Vec::new();
        };
        let source = &entry[start + "generate_handler![".len()..];
        let Some(end) = source.find(']') else {
            return Vec::new();
        };
        source[..end]
            .split(',')
            .filter_map(|item| item.trim().strip_prefix("mobile::"))
            .map(str::to_string)
            .collect()
    }

    /// The type inside `-> Result<...>` for the function whose signature starts
    /// at `signature`, or `None` when that function is absent.
    fn rust_reply(source: &str, signature: &str) -> Option<String> {
        let start = source.find(signature)?;
        let after = &source[start + signature.len()..];
        let arrow = after.find("-> Result<")?;
        let inner = &after[arrow + "-> Result<".len()..];
        let mut depth = 1;
        for (index, ch) in inner.char_indices() {
            match ch {
                '<' => depth += 1,
                '>' => {
                    depth -= 1;
                    if depth == 0 {
                        return Some(inner[..index].trim().to_string());
                    }
                }
                _ => {}
            }
        }
        None
    }

    /// The field names a reply struct declares, in snake case as serde sees
    /// them, plus the camel case a Kotlin `put` would use.
    fn rust_fields(source: &str, name: &str) -> Vec<String> {
        let Some(start) = source.find(&format!("pub struct {name} {{")) else {
            return Vec::new();
        };
        let body = &source[start..];
        let Some(open) = body.find('{') else {
            return Vec::new();
        };
        let Some(close) = body[open..].find("\n}") else {
            return Vec::new();
        };
        let mut fields = Vec::new();
        for line in body[open + 1..open + close].lines() {
            let line = line.trim();
            if line.starts_with('#') || line.starts_with("//") {
                continue;
            }
            let Some(rest) = line.strip_prefix("pub ") else {
                continue;
            };
            let name = rest.split(':').next().unwrap_or_default().trim();
            if name.is_empty() {
                continue;
            }
            fields.push(camel_case(name));
        }
        fields
    }

    /// `can_notify` → `canNotify`, the name the Android `JSObject` uses.
    fn camel_case(field: &str) -> String {
        let mut out = String::with_capacity(field.len());
        let mut upper = false;
        for ch in field.chars() {
            if ch == '_' {
                upper = true;
            } else if upper {
                out.extend(ch.to_uppercase());
                upper = false;
            } else {
                out.push(ch);
            }
        }
        out
    }

    /// The body of one `@Command fun <name>(invoke: Invoke)`, or `None`.
    fn kotlin_body<'a>(source: &'a str, name: &str) -> Option<&'a str> {
        let signature = format!("fun {name}(invoke: Invoke)");
        let start = source.find(&signature)?;
        let after = &source[start + signature.len()..];
        let open = after.find('{')?;
        let mut depth = 1;
        for (index, ch) in after[open + 1..].char_indices() {
            match ch {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        return Some(&after[open + 1..open + 1 + index]);
                    }
                }
                _ => {}
            }
        }
        None
    }

    /// Every `invoke.resolve(...)` argument in one command's body: `None` for
    /// the unit form, the expression for the payload form.
    fn kotlin_resolves(source: &str, name: &str) -> Vec<Option<String>> {
        let Some(body) = kotlin_body(source, name) else {
            return Vec::new();
        };
        let mut resolves = Vec::new();
        let mut from = 0;
        while let Some(found) = body[from..].find("invoke.resolve(") {
            let at = from + found + "invoke.resolve(".len();
            let mut depth = 1;
            let mut end = None;
            for (index, ch) in body[at..].char_indices() {
                match ch {
                    '(' => depth += 1,
                    ')' => {
                        depth -= 1;
                        if depth == 0 {
                            end = Some(at + index);
                            break;
                        }
                    }
                    _ => {}
                }
            }
            let Some(end) = end else {
                break;
            };
            let argument = body[at..end].trim();
            resolves.push((!argument.is_empty()).then(|| argument.to_string()));
            from = end;
        }
        resolves
    }

    /// The `put("name", ...)` fields one command's body writes.
    fn kotlin_fields(source: &str, name: &str) -> Vec<String> {
        let Some(body) = kotlin_body(source, name) else {
            return Vec::new();
        };
        let mut fields = Vec::new();
        let mut from = 0;
        while let Some(found) = body[from..].find(".put(\"") {
            let at = from + found + ".put(\"".len();
            let Some(end) = body[at..].find('"') else {
                break;
            };
            fields.push(body[at..at + end].to_string());
            from = at + end;
        }
        fields
    }
}
