"""Only included by Rust tests. No provider or user files are accessed."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time

mode = sys.argv[1]
root = Path(os.environ["TMPDIR"])
assert len(sys.argv) == 2
assert Path.cwd() == root / "cwd" and not list(Path.cwd().iterdir())
assert Path.home() == root / "home"
assert os.environ["PATH"] == "/usr/bin:/bin"
assert not set(os.environ) & {"OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_HOME", "HTTP_PROXY"}
print("private diagnostics", file=sys.stderr, flush=True)


def receive(method):
    msg = json.loads(input())
    if msg["method"] in ("thread/start", "turn/start"):
        (root / ("sent" if msg["method"] == "turn/start" else "thread")).touch()
    if msg["method"] == "account/rateLimits/read":
        (root / "limits").touch()
    assert msg["method"] == method
    return msg


def respond(msg, **result):
    print(json.dumps({"id": msg["id"], "result": result}), flush=True)


def event(method, **params):
    print(json.dumps({"method": method, "params": {"threadId": "T", "turnId": "U", **params}}), flush=True)


def hang():
    child = subprocess.Popen(["/bin/sleep", "60"])
    (root / "pids").write_text(f"{os.getpid()} {child.pid}")
    time.sleep(60)


def identity(second=False):
    call = receive("account/read")
    assert call["params"] == {"refreshToken": False}
    if mode == "preflight":
        hang()
    user = "B" if second and mode in ("switch", "switch-max", "pick-switch", "limits-user") else "A"
    workspace = "Z" if second and mode in ("workspace", "limits-workspace") else "W"
    account = {"type": "chatgpt", "email": "private@example.test"}
    if mode == "signedOut" or (second and mode == "limits-logout"):
        account = None
    if mode == "apiKey":
        account = {"type": "apiKey"}
    respond(call, account=account, requiresOpenaiAuth=True, userId=user,
            workspaceRouting={"chatgptAccountId": workspace, "backendOrigin":
                              "https://other.invalid" if mode == "reroute" else "https://chatgpt.com"})


first = receive("initialize")
assert first["params"]["capabilities"]["experimentalApi"]
version = "0.178.0" if mode == "old" else "0.179.0"
respond(first, userAgent="lifedesk/" + version + " (Mac)")
receive("initialized")
event("account/updated", reason="workspaceRoutingReady")
identity()


if mode.startswith("limits-"):
    call = receive("account/rateLimits/read")
    assert call["params"] == {"excludeResetCreditDetails": True, "supportsLunaReserve": False}
    if mode == "limits-hang":
        hang()
    if mode == "limits-error":
        print(json.dumps({"id": call["id"], "error": {"message": "private"}}), flush=True)
        sys.exit(0)
    primary = {"usedPercent": 28, "windowDurationMins": 300, "resetsAt": 123456}
    secondary = {"usedPercent": 100, "windowDurationMins": 10080, "resetsAt": None}
    other = {"limitId": "unrelated", "primary": {"usedPercent": 99, "windowDurationMins": 300}}
    codex = {"limitId": "codex", "primary": primary, "secondary": secondary,
             "credits": {"balance": "private"}, "planType": "private"}
    event("account/rateLimits/updated", rateLimits=other)
    result = dict(rateLimits=other, rateLimitsByLimitId={"codex": codex, "unrelated": other},
                  accountId="W", rateLimitUpsell={"message": "private"}, rateLimitResetCredits={"count": 5})
    if mode == "limits-legacy":
        primary["usedPercent"] = 0
        codex.update(limitId=None, secondary=None)
        result.update(rateLimits=codex, rateLimitsByLimitId=None, accountId=None)
    if mode == "limits-account":
        result["accountId"] = "Z"
    if mode == "limits-alias":
        codex["limitId"] = "another"
    if mode == "limits-model":
        codex["normalModelSlug"] = "m4"
    if mode == "limits-missing":
        del primary["usedPercent"]
    if mode == "limits-duration":
        primary["windowDurationMins"] = None
    if mode == "limits-zero":
        primary["windowDurationMins"] = 0
    if mode == "limits-overflow":
        primary["windowDurationMins"] = 2**48
    if mode == "limits-duplicate":
        primary["windowDurationMins"] = secondary["windowDurationMins"]
    if mode == "limits-unrelated":
        del result["rateLimitsByLimitId"]["codex"]
    if mode == "limits-empty":
        codex.update(primary=None, secondary=None)
    if mode == "limits-range":
        secondary["usedPercent"] = 101
    if mode == "limits-negative":
        secondary["usedPercent"] = -1
    if mode == "limits-fraction":
        secondary["usedPercent"] = 2.7
    respond(call, **result)
    identity(second=True)
    if mode == "limits-exit":
        sys.exit(1)
    assert sys.stdin.read() == ""
    sys.exit(0)


def catalog():
    call = receive("model/list")
    assert call["params"] == {"modelProvider": "openai", "includeHidden": False, "limit": 100}
    if mode == "catalog-hang":
        hang()
    levels = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
    if mode == "stale":
        levels.remove("max")
    default = {"model": "m1", "isDefault": mode != "unmarked", "hidden": False, "inputModalities": ["text"],
               "supportedReasoningEfforts": [{"reasoningEffort": level, "description": "private"}
                                             for level in levels + ["low", "unknown", "bad\nvalue"]] + [{}],
               "defaultReasoningEffort": "medium"}
    other = {"model": "m4", "hidden": False, "inputModalities": ["text"],
             "supportedReasoningEfforts": [{"reasoningEffort": level} for level in ["none", "minimal", "low"]],
             "defaultReasoningEffort": "high"}
    entries = [{"model": "m2", "hidden": True, "inputModalities": ["text"]},
               {"model": "--bad", "hidden": False, "inputModalities": ["text"]},
               {"model": "m3", "hidden": False, "inputModalities": ["image"]},
               {"model": "m5", "hidden": False, "inputModalities": ["text"]}]
    if mode == "catalog":
        respond(call, data=entries, nextCursor="next")
        call = receive("model/list")
        assert call["params"] == {"modelProvider": "openai", "includeHidden": False, "limit": 100, "cursor": "next"}
        respond(call, data=[default, other], nextCursor=None)
        sys.exit(0)
    if mode == "duplicate-model":
        entries.append(default)
    if mode == "two-defaults":
        other["isDefault"] = True
    if mode == "pick-retired":
        entries.pop()
    if mode == "pick-drift":
        default["isDefault"] = False
        other["isDefault"] = True
    respond(call, data=entries + [default, other], nextCursor=None)
    if mode == "check":
        sys.exit(0)


overrides = {"default-max": "max", "ultra": "ultra", "persistent": "persistent", "none": "none"}
if mode.startswith("pick-") or mode in overrides or mode in ("check", "catalog", "catalog-hang", "duplicate-model", "two-defaults",
                                 "probe-max", "switch-max", "unlisted", "stale", "unmarked", "changed-default"):
    catalog()
if mode == "check-manual":
    sys.exit(0)

call = receive("thread/start")
p = call["params"]
assert p["isolatedDynamicTools"] and p["ephemeral"] and p["dynamicTools"] == p["environments"] == []
assert p["sandbox"] == "read-only" and p["approvalPolicy"] == "never"
assert not p["allowProviderModelFallback"] and p["modelProvider"] == "openai"
assert p["cwd"] == str(Path.cwd()) and "private-input" not in str(p)
assert "effort" not in p and "reasoningEffort" not in p
expected = {"none": "m4", "manual": "custom-id", "manual-mismatch": "custom-id",
            "pick-plain": "m5", "pick-wrong": "m5", "pick-switch": "m5"}
assert p["model"] == (None if mode in ("default", "default-max", "changed-default", "pick-default")
                      else expected.get(mode, "m1"))
thread = dict(id="T", ephemeral=True, modelProvider="openai", cwd=p["cwd"], turns=[], path=None)
resolved = "m4" if mode in ("wrong-model", "changed-default", "manual-mismatch", "pick-wrong") else p["model"] or "m1"
respond(call, thread=thread, model=resolved,
        modelProvider="openai", isolatedDynamicTools=mode != "tools", cwd=p["cwd"],
        sandbox={"type": "readOnly", "networkAccess": mode == "network"},
        instructionSources=[], runtimeWorkspaceRoots=[], approvalPolicy="never")
identity(second=True)
turn = receive("turn/start")
if mode in overrides:
    assert turn["params"]["effort"] == overrides[mode]
else:
    assert "effort" not in turn["params"]
assert "reasoningEffort" not in turn["params"] and "reasoning_effort" not in turn["params"]
assert turn["params"]["environments"] == []
text = turn["params"]["input"][0]["text"]
if mode in ("probe", "probe-max"):
    assert text == "Reply only OK."
else:
    assert json.loads(text)[-1] == {"role": "user", "content": "private-input\n--model evil"}
started = {"id": "U", "items": [], "status": "inProgress"}
if mode == "early":
    event("turn/started", turn=started)
respond(turn, turn=started)
if mode == "hang":
    hang()
if mode == "flood":
    print("x" * (2 * 1024 * 1024), flush=True)
if mode == "malformed":
    print("private invalid JSON", flush=True)
if mode == "request":
    print(json.dumps({"id": 6, "method": "item/commandExecution/requestApproval"}), flush=True)
if mode == "tool":
    event("item/started", item={"type": "commandExecution"})
if mode != "early":
    event("turn/started", turn=started)
event("item/agentMessage/delta", delta="private delta")
event("item/completed", item={"id": "progress", "type": "agentMessage", "phase": "commentary", "text": "private"})
summary = []
if mode != "missing":
    answer = "x" * (256 * 1024 + 1) if mode == "long" else '{"items":[]}'
    item = {"id": "answer", "type": "agentMessage", "phase": "final_answer", "text": answer}
    if mode in {"legacy", "unknown"}:
        item["phase"] = None
    if mode == "ansi":
        item["text"] = "\033[0m"
    event("item/completed", item=item, turnId="other" if mode == "wrong-turn" else "U")
    if mode != "unknown":
        summary.append(item)
    if mode == "mismatch":
        item["text"] = "different text"
    if mode == "duplicate":
        event("item/completed", item=item)
event("thread/tokenUsage/updated", tokenUsage={"total": {
    "inputTokens": -1 if mode == "bad-usage" else 80, "outputTokens": 21, "cachedInputTokens": 30}})
if mode == "truncated":
    sys.exit(0)
event("turn/completed", turn={"id": "U", "items": summary, "itemsView": "summary",
                              "status": "failed" if mode == "failed" else "completed"})
event("thread/status/changed", status={"type": "idle"})
if mode == "late":
    event("error", error={"message": "private details"})
if mode == "exit":
    sys.exit(1)
assert sys.stdin.read() == ""
