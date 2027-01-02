#!/usr/bin/env python3
"""Policy checks for the admin-gated CI workflow.

Verifies the static workflow contract and exercises the gate validation script
with fixture events and a fake GitHub API client. Exits non-zero on any policy
violation or failed gate case.
"""

from __future__ import annotations

import json
import os
import re
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

FAILURES: list[str] = []


def fail(message: str) -> None:
    FAILURES.append(message)


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def split_jobs(text: str) -> dict[str, str]:
    lines = text.splitlines()
    jobs: dict[str, list[str]] = {}
    in_jobs = False
    current: str | None = None
    for line in lines:
        if line == "jobs:":
            in_jobs = True
            continue
        if not in_jobs:
            continue
        match = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if match:
            current = match.group(1)
            jobs[current] = []
            continue
        if current is not None:
            jobs[current].append(line)
    return {name: "\n".join(body) for name, body in jobs.items()}


def extract_run_script(job_body: str) -> str | None:
    lines = job_body.splitlines()
    for index, line in enumerate(lines):
        match = re.match(r"^(\s*)run:\s*\|\s*$", line)
        if not match:
            continue
        base_indent = len(match.group(1))
        block: list[str] = []
        for following in lines[index + 1 :]:
            if following.strip() and len(following) - len(following.lstrip(" ")) <= base_indent:
                break
            block.append(following)
        non_empty = [row for row in block if row.strip()]
        if not non_empty:
            return ""
        indent = min(len(row) - len(row.lstrip(" ")) for row in non_empty)
        return "\n".join(row[indent:] if row.strip() else "" for row in block) + "\n"
    return None


def parse_needs(job_body: str) -> set[str] | None:
    """Parse a job's `needs:` into a set of job names.

    Supports scalar (`needs: gate`), inline list (`needs: [a, b]`), and block
    list (`needs:\\n  - a`) forms. Returns None when no needs are declared.
    """
    lines = job_body.splitlines()
    for index, line in enumerate(lines):
        match = re.match(r"^    needs:\s*(.*)$", line)
        if not match:
            continue
        value = match.group(1).strip()
        if value.startswith("["):
            cleaned = value.strip("[]").strip()
            if not cleaned:
                return set()
            return {item.strip().strip("'\"") for item in cleaned.split(",") if item.strip()}
        if value:
            return {value.strip("'\"")}
        # Block sequence form.
        items: set[str] = set()
        for following in lines[index + 1 :]:
            item = re.match(r"^      -\s*(.+?)\s*$", following)
            if not item:
                break
            items.add(item.group(1).strip("'\""))
        return items
    return None


# Exact fail-fast phase topology. Every non-gate job keeps a direct `gate`
# dependency so it can read the validated SHA, and later phases depend on every
# job in the earlier phases.
PHASE_NEEDS: dict[str, set[str]] = {
    "proxy-paths": {"gate"},
    "workflow-hygiene": {"gate"},
    "verify": {"gate", "workflow-hygiene", "proxy-paths"},
    "client-rust": {"gate", "workflow-hygiene", "proxy-paths"},
    "build-agent-linux": {"gate", "workflow-hygiene", "proxy-paths"},
    "rust-main": {
        "gate",
        "workflow-hygiene",
        "proxy-paths",
        "verify",
        "client-rust",
        "build-agent-linux",
    },
    "verify-proxy": {
        "gate",
        "workflow-hygiene",
        "proxy-paths",
        "verify",
        "client-rust",
        "build-agent-linux",
    },
    "build-proxy-images": {
        "gate",
        "workflow-hygiene",
        "proxy-paths",
        "verify",
        "client-rust",
        "build-agent-linux",
    },
    "parity-advisory": {
        "gate",
        "workflow-hygiene",
        "proxy-paths",
        "verify",
        "client-rust",
        "build-agent-linux",
    },
}


def check_phase_topology(jobs: dict[str, str]) -> None:
    for name in jobs:
        if name != "gate" and name not in PHASE_NEEDS:
            fail(f"ci.yml: unknown job '{name}' is not assigned to a CI phase")
    for name, expected in PHASE_NEEDS.items():
        body = jobs.get(name)
        if body is None:
            fail(f"ci.yml: required job '{name}' is missing")
            continue
        actual = parse_needs(body)
        if actual is None:
            fail(f"ci.yml: job '{name}' has no needs; expected needs {sorted(expected)}")
            continue
        if actual != expected:
            missing = sorted(expected - actual)
            extra = sorted(actual - expected)
            fail(
                f"ci.yml: job '{name}' has wrong needs {sorted(actual)}; "
                f"expected needs {sorted(expected)} (missing {missing}, extra {extra})"
            )


def trigger_section(text: str) -> str:
    lines = text.splitlines()
    collected: list[str] = []
    inside = False
    for line in lines:
        if not inside:
            if re.match(r"""^["']?on["']?:\s*(.*)$""", line):
                inside = True
                collected.append(line)
            continue
        if line.strip() and not line.startswith((" ", "\t", "#")):
            break
        collected.append(line)
    return "\n".join(collected)


def check_static(root: Path) -> None:
    workflow_dir = root / ".github" / "workflows"
    workflows = sorted(list(workflow_dir.glob("*.yml")) + list(workflow_dir.glob("*.yaml")))
    if not workflows:
        fail("no workflow files found")
        return

    for workflow in workflows:
        text = read(workflow)
        rel = workflow.relative_to(root)
        on_section = trigger_section(text)
        if re.search(r"\bpull_request(_target)?\b", on_section) or "pull_request_target" in text:
            fail(f"{rel}: direct pull_request trigger is forbidden")
        if "ci-trusted" in text:
            fail(f"{rel}: ci-trusted runner label is forbidden")
        if "workflow_dispatch" in text and rel.name == "ci.yml":
            fail(f"{rel}: workflow_dispatch is not allowed on CI")

    if (workflow_dir / "parity.yml").exists():
        fail(".github/workflows/parity.yml must stay folded into the gated ci.yml workflow")

    ci_path = workflow_dir / "ci.yml"
    if not ci_path.exists():
        fail(".github/workflows/ci.yml is missing")
        return
    ci = read(ci_path)

    if not re.search(r"^  issue_comment:\s*$", ci, re.M):
        fail("ci.yml: missing issue_comment trigger")
    if not re.search(r"^  issue_comment:\s*\n\s+types:\s*\[created\]\s*$", ci, re.M):
        fail("ci.yml: issue_comment must trigger on types: [created]")
    if not re.search(r"^  push:\s*\n\s+branches:\s*\[main\]\s*$", ci, re.M):
        fail("ci.yml: push trigger must be main only")
    if re.search(r"\bcancel-in-progress:\s*true\b", ci):
        fail("ci.yml: cancel-in-progress is forbidden so comments cannot cancel approved runs")
    if re.search(r"\bsecrets\.", ci):
        fail("ci.yml: repository secrets are forbidden in the gated workflow")
    if re.search(r"\bid-token\b", ci):
        fail("ci.yml: id-token permission is forbidden in the gated workflow")
    if "vars.CI_ADMIN_USERS" not in ci:
        fail("ci.yml: admin allowlist variable CI_ADMIN_USERS is not wired into the gate")

    jobs = split_jobs(ci)
    gate = jobs.get("gate")
    if gate is None:
        fail("ci.yml: gate job is missing")
        return

    if not re.search(r"^    runs-on:\s*\[self-hosted, ci, x64\]\s*$", gate, re.M):
        fail("ci.yml: gate must use self-hosted ephemeral workers [self-hosted, ci, x64]")
    for name, body in jobs.items():
        if name == "gate":
            continue
        if not re.search(r"^    runs-on:\s*\[self-hosted, ci, x64\]\s*$", body, re.M):
            fail(f"ci.yml: job '{name}' must use self-hosted ephemeral workers [self-hosted, ci, x64]")
    if re.search(r"uses:", gate):
        fail("ci.yml: gate must not use actions or check out code")
    if re.search(r"\bwrite\b", gate):
        fail("ci.yml: gate permissions must be read-only")
    if "sha: ${{ steps.validate.outputs.sha }}" not in gate:
        fail("ci.yml: gate must output the validated sha")
    if "base: ${{ steps.validate.outputs.base }}" not in gate:
        fail("ci.yml: gate must output the validated base")

    gate_script = extract_run_script(gate)
    if not gate_script:
        fail("ci.yml: gate validation script is missing")
    else:
        for needle in (
            'r"/ci(?: ([0-9a-f]{40}))?"',
            "ADMIN_USERS",
            "REPO_OWNER",
            "/pulls/",
            "requested SHA does not match the current pull request head",
            "refs/heads/main",
        ):
            if needle not in gate_script:
                fail(f"ci.yml: gate script is missing required check: {needle}")

    check_phase_topology(jobs)

    checkout_jobs = 0
    for name, body in jobs.items():
        if name == "gate":
            continue
        checkouts = body.count("uses: actions/checkout@")
        if checkouts == 0:
            fail(f"ci.yml: job '{name}' has no checkout")
            continue
        checkout_jobs += 1
        if "ref: ${{ needs.gate.outputs.sha }}" not in body:
            fail(f"ci.yml: job '{name}' must check out the validated SHA")
        sections = body.split("      - name:")
        for section in sections:
            if "uses: actions/checkout@" not in section:
                continue
            if "persist-credentials: false" not in section:
                fail(f"ci.yml: job '{name}' checkout must set persist-credentials: false")
    if checkout_jobs == 0:
        fail("ci.yml: no downstream checkout job found")

    if "parity-advisory" not in jobs:
        fail("ci.yml: advisory parity job is missing")


def run_gate_script(gate_script: str) -> None:
    head = "a" * 40
    base = "b" * 40
    other = "c" * 40
    push_sha = "d" * 40

    def event(body: str, login: str = "owner", pull_request: bool = True) -> dict:
        issue: dict = {"number": 7}
        if pull_request:
            issue["pull_request"] = {"url": "https://api.example.test/pulls/7"}
        return {
            "action": "created",
            "issue": issue,
            "comment": {"body": body, "user": {"login": login}},
        }

    def api_body(head_sha: str = head, base_sha: str = base) -> str:
        return json.dumps({"head": {"sha": head_sha}, "base": {"sha": base_sha}})

    # (name, event_name, ref, sha, event_payload, api_body, api_code, expect_ok)
    cases = [
        ("owner plain /ci runs latest head", "issue_comment", "", other, event("/ci"), api_body(), "200", True),
        ("admin plain /ci runs latest head", "issue_comment", "", other, event("/ci", login="BoB"), api_body(), "200", True),
        ("owner explicit head sha matches", "issue_comment", "", other, event(f"/ci {head}"), api_body(), "200", True),
        ("admin list is trimmed and case-insensitive", "issue_comment", "", other, event(f"/ci {head}", login="BoB"), api_body(), "200", True),
        ("non-admin comment rejected", "issue_comment", "", other, event("/ci", login="mallory"), api_body(), "200", False),
        ("non-admin explicit sha rejected", "issue_comment", "", other, event(f"/ci {head}", login="mallory"), api_body(), "200", False),
        ("admin allowlist is exact not prefix", "issue_comment", "", other, event("/ci", login="bo"), api_body(), "200", False),
        ("malformed short sha rejected", "issue_comment", "", other, event("/ci abc"), api_body(), "200", False),
        ("malformed body with trailing space rejected", "issue_comment", "", other, event("/ci "), api_body(), "200", False),
        ("malformed body with extra text rejected", "issue_comment", "", other, event(f"/ci {head} please"), api_body(), "200", False),
        ("malformed body with trailing newline rejected", "issue_comment", "", other, event(f"/ci {head}\n"), api_body(), "200", False),
        ("plain body with trailing newline rejected", "issue_comment", "", other, event("/ci\n"), api_body(), "200", False),
        ("command substitution body rejected", "issue_comment", "", other, event(f"/ci $(echo {head})"), api_body(), "200", False),
        ("comment not on a pull request rejected", "issue_comment", "", other, event("/ci", pull_request=False), api_body(), "200", False),
        ("requested sha mismatch rejected", "issue_comment", "", other, event(f"/ci {base}"), api_body(), "200", False),
        ("api error rejected", "issue_comment", "", other, event("/ci"), "", "500", False),
        ("malformed api response rejected", "issue_comment", "", other, event("/ci"), "not-json", "200", False),
        ("push on main approved", "push", "refs/heads/main", push_sha, {}, "", "200", True),
        ("push off main rejected", "push", "refs/heads/feature", push_sha, {}, "", "200", False),
        ("push with invalid sha rejected", "push", "refs/heads/main", "xyz", {}, "", "200", False),
        ("unsupported event rejected", "workflow_dispatch", "refs/heads/main", push_sha, {}, "", "200", False),
    ]

    with tempfile.TemporaryDirectory(prefix="cottage-ci-gate-") as tmp:
        tmp_path = Path(tmp)
        script_path = tmp_path / "gate.sh"
        script_path.write_text(gate_script, encoding="utf-8")
        fakebin = tmp_path / "bin"
        fakebin.mkdir()
        curl_path = fakebin / "curl"
        curl_path.write_text(
            "#!/usr/bin/env bash\n"
            "out=\"\"\n"
            "while [ \"$#\" -gt 0 ]; do\n"
            "  case \"$1\" in\n"
            "    -o) out=\"$2\"; shift 2 ;;\n"
            "    *) shift ;;\n"
            "  esac\n"
            "done\n"
            "if [ -n \"$out\" ]; then printf '%s' \"${FAKE_API_BODY:-}\" > \"$out\"; fi\n"
            "printf '%s' \"${FAKE_API_CODE:-200}\"\n",
            encoding="utf-8",
        )
        curl_path.chmod(curl_path.stat().st_mode | stat.S_IXUSR)

        for name, event_name, ref, sha, payload, api, code, expect_ok in cases:
            event_path = tmp_path / "event.json"
            event_path.write_text(json.dumps(payload), encoding="utf-8")
            output_path = tmp_path / "github-output.txt"
            output_path.write_text("", encoding="utf-8")
            env = {
                "PATH": f"{fakebin}:{os.environ.get('PATH', '/usr/bin:/bin')}",
                "HOME": tmp,
                "GITHUB_EVENT_NAME": event_name,
                "GITHUB_REF": ref,
                "GITHUB_SHA": sha,
                "GITHUB_REPOSITORY": "owner/cottage",
                "GITHUB_EVENT_PATH": str(event_path),
                "GITHUB_OUTPUT": str(output_path),
                "REPO_OWNER": "Owner",
                "ADMIN_USERS": " alice , BoB ",
                "GH_TOKEN": "test-token",
                "FAKE_API_BODY": api,
                "FAKE_API_CODE": code,
            }
            result = subprocess.run(
                ["bash", str(script_path)],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            ok = result.returncode == 0
            if ok != expect_ok:
                detail = (result.stderr or result.stdout).strip().splitlines()
                suffix = f": {detail[-1]}" if detail else ""
                fail(f"gate case '{name}' expected {'pass' if expect_ok else 'fail'} but exited {result.returncode}{suffix}")
                continue
            outputs = output_path.read_text(encoding="utf-8")
            if expect_ok:
                expected_sha = push_sha if event_name == "push" else head
                if f"sha={expected_sha}" not in outputs:
                    fail(f"gate case '{name}' did not emit the validated sha")
                if event_name == "issue_comment" and f"base={base}" not in outputs:
                    fail(f"gate case '{name}' did not emit the pull request base")
            elif outputs.strip():
                fail(f"gate case '{name}' wrote outputs despite failing")


def main() -> int:
    root = Path(sys.argv[1] if len(sys.argv) > 1 else os.getcwd()).resolve()
    check_static(root)
    ci_path = root / ".github" / "workflows" / "ci.yml"
    if ci_path.exists():
        jobs = split_jobs(read(ci_path))
        gate = jobs.get("gate")
        gate_script = extract_run_script(gate) if gate else None
        if gate_script:
            run_gate_script(gate_script)
        else:
            fail("ci.yml: cannot exercise gate script")
    if FAILURES:
        for failure in FAILURES:
            print(f"check-ci-gate-policy FAILED: {failure}", file=sys.stderr)
        return 1
    print("ok: CI admin gate policy and validation cases passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
