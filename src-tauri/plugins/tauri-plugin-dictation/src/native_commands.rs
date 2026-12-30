//! The command names the mobile platforms dispatch on.
//!
//! `PluginHandle::run_mobile_plugin_async` passes the name through verbatim:
//! Android keys its command map by the Kotlin method name and iOS builds the
//! Objective-C selector from it. Both platforms name their methods in lower
//! camel case, so the bridge must use exactly those names. Nothing on this call
//! path converts case; Tauri's `AsLowerCamelCase` conversion only runs for a
//! JS invoke that has no Rust handler, which is not this path.
//!
//! The names live outside the `#[cfg(mobile)]` bridge so a desktop test can
//! check them against the platform sources.

/// A command the plugin exposes on both platforms.
#[cfg(test)]
pub const ALL: [&str; 7] = [
    STATUS,
    START,
    STOP,
    CANCEL,
    STREAM_START,
    STREAM_STOP,
    STREAM_CANCEL,
];

pub const STATUS: &str = "status";
pub const START: &str = "start";
pub const STOP: &str = "stop";
pub const CANCEL: &str = "cancel";

pub const STREAM_START: &str = "streamStart";
pub const STREAM_STOP: &str = "streamStop";
pub const STREAM_CANCEL: &str = "streamCancel";

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    const KOTLIN: &str =
        include_str!("../android/src/main/java/ai/cottage/app/dictation/DictationPlugin.kt");
    const SWIFT: &str = include_str!("../ios/Sources/DictationPlugin.swift");

    /// The exact strings the native dispatchers look up, pinned so a rename on
    /// one side cannot silently stop the other side from resolving.
    #[test]
    fn native_names_are_the_platform_methods() {
        assert_eq!(
            ALL,
            [
                "status",
                "start",
                "stop",
                "cancel",
                "streamStart",
                "streamStop",
                "streamCancel"
            ]
        );
    }

    /// Every bridged command must exist as a method on both platforms. This is
    /// the check that fails on a snake_case name — neither source has
    /// `fun stream_start(` or `func stream_start(` — and on a command that is
    /// merely commented out, because the sources are searched without comments.
    #[test]
    fn every_command_has_a_method_on_both_platforms() {
        let missing = missing_commands(KOTLIN, SWIFT);
        assert!(
            missing.is_empty(),
            "a platform has no method for: {missing:?}"
        );
    }

    /// The check above must see a commented-out declaration as absent. Without
    /// this, disabling a command by commenting it out leaves every test green
    /// and the bridge calling a method that no longer exists.
    #[test]
    fn a_commented_out_command_does_not_satisfy_the_check() {
        let swift: String = ALL
            .iter()
            .map(|command| format!("func {command}(_ invoke: Invoke) {{}}\n"))
            .collect();
        let line_commented: String = ALL
            .iter()
            .map(|command| {
                if *command == STREAM_CANCEL {
                    format!("// fun {command}(invoke: Invoke) {{}}\n")
                } else {
                    format!("fun {command}(invoke: Invoke) {{}}\n")
                }
            })
            .collect();
        let block_commented = line_commented.replace(
            &format!("// fun {STREAM_CANCEL}(invoke: Invoke)"),
            &format!("/* fun {STREAM_CANCEL}(invoke: Invoke) */"),
        );

        assert_eq!(
            missing_commands(&line_commented, &swift),
            vec![STREAM_CANCEL.to_string()],
            "a line-commented command satisfied the check"
        );
        assert_eq!(
            missing_commands(&block_commented, &swift),
            vec![STREAM_CANCEL.to_string()],
            "a block-commented command satisfied the check"
        );
        // And the same sources with the comment removed do satisfy it, so the
        // failure above is about the comment and not about the fixture.
        let uncommented = block_commented.replace(
            &format!("/* fun {STREAM_CANCEL}(invoke: Invoke) */"),
            &format!("fun {STREAM_CANCEL}(invoke: Invoke)"),
        );
        assert!(missing_commands(&uncommented, &swift).is_empty());
    }

    /// Bridged commands with no matching method on one of the platforms,
    /// searched in comment-stripped source.
    fn missing_commands(kotlin: &str, swift: &str) -> Vec<String> {
        let kotlin = strip_source(kotlin);
        let swift = strip_source(swift);
        ALL.iter()
            .filter(|command| {
                !kotlin.contains(&format!("fun {command}(invoke: Invoke)"))
                    || !swift.contains(&format!("func {command}(_ invoke: Invoke)"))
            })
            .map(|command| command.to_string())
            .collect()
    }

    /// Braces balance, no block closes early, and every unqualified call has a
    /// declaration. This is a consistency lint, not a compile.
    #[test]
    fn kotlin_braces_balance_and_bare_calls_resolve() {
        let stripped = strip_source(KOTLIN);

        let mut depth: i32 = 0;
        let mut lowest: i32 = 0;
        for ch in stripped.chars() {
            match ch {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    lowest = lowest.min(depth);
                }
                _ => {}
            }
        }
        assert_eq!(depth, 0, "Android source has unbalanced braces");
        assert_eq!(lowest, 0, "Android source closes a block before it opens");

        // `trigger` is inherited from `Plugin`; `put`/`putExtra` are called
        // unqualified inside `apply` lambdas with a receiver.
        let inherited = [
            "trigger",
            "put",
            "putExtra",
            "arrayOf",
            "runCatching",
            "require",
            "check",
            "error",
        ];
        let unresolved: Vec<String> = bare_calls(&stripped)
            .into_iter()
            .filter(|name| !inherited.contains(&name.as_str()))
            .filter(|name| !stripped.contains(&format!("fun {name}(")))
            .collect();
        assert!(
            unresolved.is_empty(),
            "Android calls functions it does not declare: {unresolved:?}"
        );
    }

    /// No function is declared twice with the same parameter list.
    #[test]
    fn kotlin_function_signatures_are_unique() {
        let stripped = strip_source(KOTLIN);
        let mut seen: Vec<(String, Vec<String>)> = Vec::new();
        // Only class members: an override inside a second `object :` block is
        // a different class and may legitimately share a signature.
        for (indent, name, params) in parse_signatures(&stripped) {
            if indent != 4 {
                continue;
            }
            if seen
                .iter()
                .any(|(other, other_params)| other == &name && other_params == &params)
            {
                panic!("Android declares `{name}({params:?})` more than once");
            }
            seen.push((name, params));
        }
    }

    /// Every `invoke.<member>(...)` call matches a signature read from the
    /// pinned Tauri Android `Invoke.kt`.
    ///
    /// The type of each argument is inferred from its literal or from the
    /// nearest declaration in the same function; an argument this checker
    /// cannot type is treated as compatible, so only a provable mismatch fails.
    /// That is what makes `invoke.resolve("text")` fail: `resolve` accepts only
    /// `JSObject?` in the pinned API.
    #[test]
    fn invoke_calls_match_the_pinned_android_api() {
        let invoke_source = pinned_invoke_kt();
        let signatures = parse_signatures(&strip_source(&invoke_source));
        assert!(
            signatures
                .iter()
                .any(|(_, name, _)| name == "resolveObject"),
            "parsed no `resolveObject` from the pinned Invoke.kt"
        );

        let lines: Vec<&str> = KOTLIN.lines().collect();
        let properties = property_types(&lines);
        let mut failures: Vec<String> = Vec::new();

        for (index, line) in lines.iter().enumerate() {
            let trimmed = line.trim_start();
            if trimmed.starts_with("//") || trimmed.starts_with('*') {
                continue;
            }
            for (label, member, args) in member_calls(line) {
                let accepted = signatures.iter().any(|(_, name, params)| {
                    name == &member
                        && params.len() == args.len()
                        && args.iter().zip(params).all(|(arg, param)| {
                            accepts(param, &argument_type(arg, index, &lines, &properties))
                        })
                });
                if !accepted {
                    let available: Vec<String> = signatures
                        .iter()
                        .filter(|(_, name, _)| name == &member)
                        .map(|(_, name, params)| format!("{name}({})", params.join(", ")))
                        .collect();
                    failures.push(format!(
                        "line {}: `{label}.{member}({})` matches none of {available:?}",
                        index + 1,
                        args.join(", ")
                    ));
                }
            }
        }

        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }

    /// Finds `invoke.<member>(...)`, `pending.<member>(...)` and
    /// `pending?.<member>(...)` calls on one line.
    fn member_calls(line: &str) -> Vec<(String, String, Vec<String>)> {
        let mut calls = Vec::new();
        for label in ["invoke.", "pending?.", "pending."] {
            let mut from = 0;
            while let Some(found) = line[from..].find(label) {
                let start = from + found;
                let after = &line[start + label.len()..];
                let name_len = after
                    .find(|c: char| !(c.is_alphanumeric() || c == '_'))
                    .unwrap_or(after.len());
                let member = &after[..name_len];
                let rest = after[name_len..].trim_start();
                if !member.is_empty() && rest.starts_with('(') {
                    if let Some(close) = matching_paren(rest) {
                        calls.push((
                            label.trim_end_matches(['.', '?']).to_string(),
                            member.to_string(),
                            split_args(&rest[1..close]),
                        ));
                    }
                }
                from = start + label.len();
            }
        }
        calls
    }

    /// Index of the `)` matching the `(` at byte 0.
    fn matching_paren(text: &str) -> Option<usize> {
        let mut depth = 0;
        for (index, ch) in text.char_indices() {
            match ch {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        return Some(index);
                    }
                }
                _ => {}
            }
        }
        None
    }

    /// Splits a parameter or argument list on top-level commas.
    fn split_args(text: &str) -> Vec<String> {
        if text.trim().is_empty() {
            return Vec::new();
        }
        let mut parts = Vec::new();
        let mut depth = 0;
        let mut quoted = false;
        let mut escaped = false;
        let mut start = 0;
        for (index, ch) in text.char_indices() {
            if quoted {
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == '"' {
                    quoted = false;
                }
                continue;
            }
            match ch {
                '"' => quoted = true,
                '(' | '[' | '<' => depth += 1,
                ')' | ']' | '>' => depth -= 1,
                ',' if depth == 0 => {
                    parts.push(text[start..index].trim().to_string());
                    start = index + 1;
                }
                _ => {}
            }
        }
        parts.push(text[start..].trim().to_string());
        parts
    }

    /// Signatures declared in a stripped Kotlin source: indent, name, parameter types.
    fn parse_signatures(source: &str) -> Vec<(usize, String, Vec<String>)> {
        let mut signatures = Vec::new();
        for line in source.lines() {
            let indent = line.len() - line.trim_start().len();
            let Some(found) = line.find("fun ") else {
                continue;
            };
            let mut after = line[found + 4..].trim_start();
            if after.starts_with('<') {
                let mut depth = 0;
                let mut cut = None;
                for (index, ch) in after.char_indices() {
                    if ch == '<' {
                        depth += 1;
                    } else if ch == '>' {
                        depth -= 1;
                        if depth == 0 {
                            cut = Some(index + 1);
                            break;
                        }
                    }
                }
                match cut {
                    Some(cut) => after = after[cut..].trim_start(),
                    None => continue,
                }
            }
            let name_len = after
                .find(|c: char| !(c.is_alphanumeric() || c == '_'))
                .unwrap_or(after.len());
            let name = after[..name_len].to_string();
            let rest = after[name_len..].trim_start();
            if name.is_empty() || !rest.starts_with('(') {
                continue;
            }
            let Some(close) = matching_paren(rest) else {
                continue;
            };
            let params = split_args(&rest[1..close])
                .into_iter()
                .map(|param| match param.split_once(':') {
                    Some((_, ty)) => ty.split('=').next().unwrap_or(ty).trim().to_string(),
                    None => "Unknown".to_string(),
                })
                .collect();
            signatures.push((indent, name, params));
        }
        signatures
    }

    /// Types of the class's properties, explicit or from a literal initializer.
    fn property_types(lines: &[&str]) -> HashMap<String, String> {
        let mut properties = HashMap::new();
        for _ in 0..2 {
            for line in lines {
                let indent = line.len() - line.trim_start().len();
                if indent != 4 {
                    continue;
                }
                let trimmed = line.trim_start();
                let trimmed = trimmed.strip_prefix("private ").unwrap_or(trimmed);
                let Some(rest) = trimmed
                    .strip_prefix("var ")
                    .or_else(|| trimmed.strip_prefix("val "))
                else {
                    continue;
                };
                let name_len = rest
                    .find(|c: char| !(c.is_alphanumeric() || c == '_'))
                    .unwrap_or(rest.len());
                let name = &rest[..name_len];
                if name.is_empty() {
                    continue;
                }
                let after = rest[name_len..].trim_start();
                if let Some(typed) = after.strip_prefix(':') {
                    let ty = typed.split('=').next().unwrap_or(typed).trim();
                    properties.insert(name.to_string(), ty.to_string());
                } else if let Some(init) = after.strip_prefix('=') {
                    if let Some(ty) = infer_initializer(init, &properties) {
                        properties.insert(name.to_string(), ty);
                    }
                }
            }
        }
        properties
    }

    /// The nearest `val`/`var` declaration of `name` in the function containing
    /// `call_line`, then the class properties.
    fn declare_type(
        name: &str,
        call_line: usize,
        lines: &[&str],
        properties: &HashMap<String, String>,
    ) -> Option<String> {
        let mut index = call_line;
        while index > 0 {
            index -= 1;
            let trimmed = lines[index].trim_start();
            if trimmed.starts_with("fun ")
                || trimmed.starts_with("private fun ")
                || trimmed.starts_with("override fun ")
            {
                break;
            }
        }
        let mut found = None;
        for line in &lines[index..call_line] {
            let indent = line.len() - line.trim_start().len();
            if indent <= 4 {
                continue;
            }
            let trimmed = line.trim_start();
            let Some(rest) = trimmed
                .strip_prefix("val ")
                .or_else(|| trimmed.strip_prefix("var "))
            else {
                continue;
            };
            let name_len = rest
                .find(|c: char| !(c.is_alphanumeric() || c == '_'))
                .unwrap_or(rest.len());
            if &rest[..name_len] != name {
                continue;
            }
            let after = rest[name_len..].trim_start();
            found = if let Some(typed) = after.strip_prefix(':') {
                Some(typed.split('=').next().unwrap_or(typed).trim().to_string())
            } else {
                after
                    .strip_prefix('=')
                    .and_then(|init| infer_initializer(init, properties))
            };
        }
        found.or_else(|| properties.get(name).cloned())
    }

    /// A best-effort type for an initializer expression.
    fn infer_initializer(init: &str, properties: &HashMap<String, String>) -> Option<String> {
        let init = init.trim().trim_end_matches(';');
        if init.starts_with('"') {
            return Some("String".to_string());
        }
        if init == "null" {
            return Some("Null".to_string());
        }
        if init == "true" || init == "false" {
            return Some("Boolean".to_string());
        }
        if init.starts_with("JSObject(") {
            return Some("JSObject".to_string());
        }
        if init.starts_with("arrayOf(") {
            return Some("Array".to_string());
        }
        if init.contains(".trim()")
            || init.contains(".orEmpty()")
            || init.contains(".joinToString(")
        {
            return Some("String".to_string());
        }
        if init.chars().all(|c| c.is_ascii_digit()) && !init.is_empty() {
            return Some("Int".to_string());
        }
        if init.ends_with('L') && init[..init.len() - 1].chars().all(|c| c.is_ascii_digit()) {
            return Some("Long".to_string());
        }
        if init.chars().all(|c| c.is_alphanumeric() || c == '_') {
            if let Some(ty) = properties.get(init) {
                return Some(ty.clone());
            }
        }
        None
    }

    /// The type of one call argument, or `None` when it cannot be proven.
    fn argument_type(
        argument: &str,
        call_line: usize,
        lines: &[&str],
        properties: &HashMap<String, String>,
    ) -> Option<String> {
        let argument = argument.trim();
        if argument.starts_with('"') {
            return Some("String".to_string());
        }
        if argument == "null" {
            return Some("Null".to_string());
        }
        if argument == "true" || argument == "false" {
            return Some("Boolean".to_string());
        }
        if argument.chars().all(|c| c.is_ascii_digit()) && !argument.is_empty() {
            return Some("Int".to_string());
        }
        if argument.chars().all(|c| c.is_alphanumeric() || c == '_') {
            return declare_type(argument, call_line, lines, properties);
        }
        None
    }

    /// Whether a parameter type accepts an argument type. `null` is known;
    /// anything else unknown is treated as compatible.
    fn accepts(param: &str, argument: &Option<String>) -> bool {
        let Some(argument) = argument else {
            return true;
        };
        let param = param.trim();
        let nullable = param.ends_with('?');
        let param = param.trim_end_matches('?');
        if argument == "Null" {
            return nullable;
        }
        let arg_nullable = argument.ends_with('?');
        let argument = argument.trim_end_matches('?');
        if arg_nullable && !nullable && param != "Any" {
            // Smart-cast branches (`text != null -> ...`) are not modelled.
            return true;
        }
        match param {
            "Any" => true,
            "String" => argument == "String" || argument == "CharSequence",
            "CharSequence" => argument == "String",
            "JSObject" => argument == "JSObject",
            "Int" => argument == "Int",
            "Long" => argument == "Long" || argument == "Int",
            "Boolean" => argument == "Boolean",
            "Exception" => argument == "Exception",
            other => argument == other,
        }
    }

    /// The pinned Tauri `Invoke.kt`, located through the app's lockfile.
    fn pinned_invoke_kt() -> String {
        let lock = include_str!("../../../Cargo.lock");
        let mut lines = lock.lines();
        let version = loop {
            let Some(line) = lines.next() else {
                break None;
            };
            if line.trim() != "name = \"tauri\"" {
                continue;
            }
            let mut found = None;
            for line in lines.by_ref() {
                if let Some(value) = line.trim().strip_prefix("version = \"") {
                    found = Some(value.trim_end_matches('"').to_string());
                    break;
                }
            }
            break found;
        }
        .expect("tauri is pinned in src-tauri/Cargo.lock");

        let cargo_home = std::env::var("CARGO_HOME")
            .unwrap_or_else(|_| format!("{}/.cargo", std::env::var("HOME").unwrap_or_default()));
        let registry = std::path::Path::new(&cargo_home)
            .join("registry")
            .join("src");
        let entries = std::fs::read_dir(&registry).unwrap_or_else(|error| {
            panic!("cannot read {}: {error}", registry.display());
        });
        for entry in entries.flatten() {
            let path = entry
                .path()
                .join(format!("tauri-{version}"))
                .join("mobile/android/src/main/java/app/tauri/plugin/Invoke.kt");
            if path.is_file() {
                return std::fs::read_to_string(path).expect("read the pinned Invoke.kt");
            }
        }
        panic!(
            "tauri {version} sources are not in {}; build the app once so cargo fetches them",
            registry.display()
        );
    }

    /// Removes the comment and literal forms Kotlin and Swift share, keeping
    /// braces, calls and declarations.
    fn strip_source(source: &str) -> String {
        let chars: Vec<char> = source.chars().collect();
        let mut out = String::with_capacity(source.len());
        let mut index = 0;
        while index < chars.len() {
            let ch = chars[index];
            if ch == '/' && chars.get(index + 1) == Some(&'/') {
                while index < chars.len() && chars[index] != '\n' {
                    index += 1;
                }
                continue;
            }
            if ch == '/' && chars.get(index + 1) == Some(&'*') {
                index += 2;
                while index + 1 < chars.len() && !(chars[index] == '*' && chars[index + 1] == '/') {
                    index += 1;
                }
                index = (index + 2).min(chars.len());
                continue;
            }
            if ch == '"' {
                if index + 2 < chars.len() && chars[index + 1] == '"' && chars[index + 2] == '"' {
                    index += 3;
                    while index + 2 < chars.len()
                        && !(chars[index] == '"'
                            && chars[index + 1] == '"'
                            && chars[index + 2] == '"')
                    {
                        index += 1;
                    }
                    index = (index + 3).min(chars.len());
                    continue;
                }
                index += 1;
                while index < chars.len() {
                    if chars[index] == '\\' {
                        index += 2;
                        continue;
                    }
                    if chars[index] == '"' {
                        index += 1;
                        break;
                    }
                    index += 1;
                }
                continue;
            }
            if ch == '\'' {
                index += 1;
                while index < chars.len() {
                    if chars[index] == '\\' {
                        index += 2;
                        continue;
                    }
                    if chars[index] == '\'' {
                        index += 1;
                        break;
                    }
                    index += 1;
                }
                continue;
            }
            out.push(ch);
            index += 1;
        }
        out
    }

    /// Unqualified lowercase calls in a stripped source, in first-seen order.
    fn bare_calls(stripped: &str) -> Vec<String> {
        let chars: Vec<char> = stripped.chars().collect();
        let mut calls: Vec<String> = Vec::new();
        for (at, ch) in chars.iter().enumerate() {
            if *ch != '(' {
                continue;
            }
            let mut start = at;
            while start > 0 && (chars[start - 1].is_alphanumeric() || chars[start - 1] == '_') {
                start -= 1;
            }
            if start == at {
                continue;
            }
            if start > 0 && chars[start - 1] == '.' {
                continue;
            }
            let name: String = chars[start..at].iter().collect();
            if !name.starts_with(|c: char| c.is_lowercase() || c == '_') {
                continue;
            }
            if !calls.contains(&name) {
                calls.push(name);
            }
        }
        calls
    }
}
