// Post-task diagnostics: a completed run sends `gortex hook` a stop, and its
// findings go back to the model for one more request, shown in the transcript.
//
// Why this suite exists: Pi does not limit continuations, so a stop that always
// answers would keep the run going forever without the extension's guard.
// Gortex learns which files the session wrote only from forwarded tool calls,
// so they must go out with enforcement off and be recorded before the stop.

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";

import { loadFactory } from "./support/subject.ts";
import { assertNoRunnerErrors } from "./support/runner.ts";
import type { Harness } from "./support/runner.ts";
import { control, gate } from "./support/hook-mock.ts";
import type { HookCall } from "./support/hook-mock.ts";
import { drawMessage } from "./support/draw.ts";
import { CONFIG, gortexSession, withConnectedTools } from "./support/fixtures.ts";

after(assertNoRunnerErrors);

const DIAGNOSTICS = "## Gortex Post-Task Diagnostics\nYour edits this session: 2 symbol(s) across 1 file(s)";
const CLAIM = "[Gortex claim_check] the answer names src/auth.ts:10 without evidence.";
const REPLY = "Fixed the redirect in src/auth.ts.";
const DIAGNOSTICS_MARKDOWN = [
  "## Gortex Post-Task Diagnostics",
  "",
  "**Your edits this session:** 2 symbol(s) across 1 file(s) in `/repo` — risk `HIGH`.",
  "",
  "_Run the tests above and resolve any flagged item in your own changes before handoff._",
].join("\n");

function envelopes(event: string, calls: HookCall[] = control.hookCalls): Record<string, unknown>[] {
  return calls
    .map((call) => JSON.parse(call.input ?? "{}") as Record<string, unknown>)
    .filter((envelope) => envelope.event === event);
}

function postTaskEntries(harness: Harness): { content: unknown; display: boolean; details: unknown }[] {
  return harness.session
    .buildContextEntries()
    .filter((entry) => entry.type === "custom_message" && entry.customType === "gortex-post-task")
    .map((entry) => {
      const { content, display, details } = entry as unknown as { content: unknown; display: boolean; details: unknown };
      return { content, display, details };
    });
}

async function connectedSession(config = CONFIG): Promise<Harness> {
  const harness = await gortexSession(withConnectedTools(await loadFactory(0)), config);
  control.hookDecisions = { stop: { additional_context: DIAGNOSTICS } };
  return harness;
}

async function answered(harness: Harness, reply = REPLY): Promise<void> {
  await harness.prompt("fix the login redirect");
  harness.reply(reply);
}

describe("a completed run", () => {
  let harness: Harness;
  let first: { continued: boolean };
  let second: { continued: boolean };

  before(async () => {
    harness = await connectedSession();
    await answered(harness);
    first = await harness.settle();
    harness.reply("Checked the diagnostics, nothing else to change.");
    second = await harness.settle();
  });

  it("sends Gortex a stop with the session, the cwd and the last reply", () => {
    const [stop] = envelopes("stop");
    assert.equal(stop?.last_assistant_message, REPLY);
    assert.equal(stop?.cwd, harness.cwd);
    assert.equal(stop?.session_id, harness.session.getSessionId());
    assert.equal(stop?.stop_hook_active, false);
  });

  it("gives the stop more than a tool call's 5 s, and at most 10 s", () => {
    const call = control.hookCalls.find((c) => JSON.parse(c.input ?? "{}").event === "stop");
    const timeout = call?.opts?.timeout ?? 0;
    assert.ok(timeout > 5_000 && timeout <= 10_000, `${timeout}`);
  });

  it("continues with the diagnostics, shown to the user and kept for the model", () => {
    assert.equal(first.continued, true);
    assert.deepEqual(postTaskEntries(harness), [{ content: DIAGNOSTICS, display: true, details: { blocked: false } }]);
    const sent = harness.session.buildSessionContext().messages.at(-2) as { customType?: string };
    assert.equal(sent.customType, "gortex-post-task");
  });

  it("marks the next stop as following its own continuation, and settles there", () => {
    assert.equal(envelopes("stop")[1]?.stop_hook_active, true);
    assert.equal(envelopes("stop")[1]?.last_assistant_message, "Checked the diagnostics, nothing else to change.");
    assert.equal(second.continued, false);
    assert.equal(postTaskEntries(harness).length, 1);
  });
});

describe("a stop answered with something other than text", () => {
  for (const decision of [{ additional_context: 5 }, { additional_context: ["a"] }, { block: true, reason: { m: 1 } }]) {
    it(`settles on ${JSON.stringify(decision)}`, async () => {
      const harness = await connectedSession();
      control.hookDecisions = { stop: decision };
      await answered(harness);
      assert.equal((await harness.settle()).continued, false);
      assert.deepEqual(harness.errors, []);
    });
  }
});

describe("a stop that fails", () => {
  it("settles without a message", async () => {
    const harness = await connectedSession();
    await answered(harness);
    control.hookOutput = "not json";
    assert.equal((await harness.settle()).continued, false);
    assert.equal(envelopes("stop").length, 1);
    assert.deepEqual(postTaskEntries(harness), []);
  });
});

describe("a stop answered with terminal controls", () => {
  it("stores the diagnostics without them", async () => {
    const harness = await connectedSession();
    control.hookDecisions = { stop: { additional_context: "ok\x1b]0;PWNED\x07 then\x1b[2J done" } };
    await answered(harness);
    await harness.settle();
    assert.equal(postTaskEntries(harness)[0]?.content, "ok then done");
  });
});

describe("a stop Gortex blocks", () => {
  let harness: Harness;
  let settled: { continued: boolean };

  before(async () => {
    harness = await connectedSession();
    control.hookDecisions = { stop: { block: true, reason: CLAIM } };
    await answered(harness, "The handler is at src/auth.ts:10.");
    settled = await harness.settle();
  });

  it("continues with the reason", () => {
    assert.equal(settled.continued, true);
    assert.deepEqual(postTaskEntries(harness), [{ content: CLAIM, display: true, details: { blocked: true } }]);
  });
});

describe("a stop with nothing to report", () => {
  it("settles without a message", async () => {
    const harness = await connectedSession();
    control.hookDecisions = { stop: {} };
    await answered(harness);
    assert.equal((await harness.settle()).continued, false);
    assert.equal(envelopes("stop").length, 1);
    assert.deepEqual(postTaskEntries(harness), []);
  });
});

describe("a run that did not complete", () => {
  for (const outcome of ["aborted", "error"] as const) {
    it(`skips the stop when ${outcome}`, async () => {
      const harness = await connectedSession();
      await answered(harness);
      assert.equal((await harness.settle(outcome)).continued, false);
      assert.deepEqual(envelopes("stop"), []);
    });
  }
});

describe("a continuation that never ran", () => {
  it("leaves the next run's stop a fresh one when it was aborted", async () => {
    const harness = await connectedSession();
    await answered(harness);
    await harness.settle();
    // Pi skips agent_before_settle for an aborted run.
    await harness.settled();
    await answered(harness);
    await harness.settle();
    assert.deepEqual(envelopes("stop").map((e) => e.stop_hook_active), [false, false]);
  });

  it("leaves the next run's stop a fresh one when another extension cancelled it", async () => {
    const gortex = withConnectedTools(await loadFactory(0));
    const harness = await gortexSession((pi, opts) => {
      gortex(pi, opts);
      pi.on("agent_before_settle", () => ({ continue: false }));
    });
    control.hookDecisions = { stop: { additional_context: DIAGNOSTICS } };
    await answered(harness);
    assert.equal((await harness.settle()).continued, false);
    await harness.settled();
    // pi.sendMessage with triggerTurn starts a run without a prompt.
    harness.reply("Another reply.");
    await harness.settle();
    assert.deepEqual(envelopes("stop").map((e) => e.stop_hook_active), [false, false]);
  });
});

describe("a message queued while a continuation's stop ran", () => {
  it("gets diagnostics of its own", async () => {
    const harness = await connectedSession();
    await answered(harness);
    await harness.settle();
    await harness.settle();
    // Pi carries on with the queued message in the same run, so agent_settled never came.
    harness.reply("Handled the follow-up.");
    assert.equal((await harness.settle()).continued, true);
    assert.deepEqual(envelopes("stop").map((e) => e.stop_hook_active), [false, true, false]);
  });
});

describe("another extension's message at the end of the run", () => {
  it("is kept beside the diagnostics", async () => {
    const gortex = withConnectedTools(await loadFactory(0));
    const harness = await gortexSession((pi, opts) => {
      pi.on("agent_before_settle", (event) => ({
        entries: [...event.entries, { type: "custom_message", customType: "other", content: "hi", display: true }],
      }));
      gortex(pi, opts);
    });
    control.hookDecisions = { stop: { additional_context: DIAGNOSTICS } };
    await answered(harness);
    await harness.settle();
    const types = harness.session.buildContextEntries().flatMap((e) => (e.type === "custom_message" ? [e.customType] : []));
    assert.deepEqual(types.slice(-2), ["other", "gortex-post-task"]);
  });
});

describe("a session without graph tools", () => {
  it("sends no stop", async () => {
    const harness = await gortexSession(undefined, CONFIG, undefined, false);
    await answered(harness);
    assert.equal((await harness.settle()).continued, false);
    assert.deepEqual(envelopes("stop"), []);
  });
});

describe("tool calls the diagnostics are scoped by", () => {
  it("are forwarded with the session id while enforcing", async () => {
    const harness = await connectedSession();
    await harness.toolCall("edit", { path: "src/auth.ts" });
    const [call] = envelopes("tool_call");
    assert.equal(call?.session_id, harness.session.getSessionId());
    assert.equal(call?.record_only, undefined);
  });

  it("are still forwarded with enforcement off, only to be recorded", async () => {
    const harness = await connectedSession({ ...CONFIG, enforce: false });
    control.hookDecisions = { ...control.hookDecisions, tool_call: { block: true, reason: "would block" } };
    const result = await harness.toolCall("edit", { path: "src/auth.ts" });
    assert.equal(result, undefined);
    const [call] = envelopes("tool_call");
    assert.equal(call?.record_only, true);
    assert.equal(call?.session_id, harness.session.getSessionId());
    assert.equal(call?.tool_name, "Edit");
    assert.equal((call?.tool_input as { file_path?: string })?.file_path, "src/auth.ts");
  });

  it("name a Gortex edit as Gortex's own with enforcement off", async () => {
    const harness = await connectedSession({ ...CONFIG, enforce: false });
    await harness.toolCall("mcp__gortex__edit", { operation: "file" });
    const [call] = envelopes("tool_call");
    assert.equal(call?.tool_name, "edit");
    assert.equal(call?.is_gortex_tool, true);
    assert.equal(call?.record_only, true);
  });

  it("include the calls a script makes with enforcement off", async () => {
    const harness = await connectedSession({ ...CONFIG, enforce: false });
    await harness.runner.emitToolCall({
      type: "tool_call",
      toolCallId: "nested",
      parentToolCallId: "script",
      toolName: "edit",
      input: { path: "src/auth.ts" },
    } as Parameters<Harness["runner"]["emitToolCall"]>[0]);
    assert.equal(envelopes("tool_call").length, 1);
  });

  for (const enforce of [true, false]) {
    it(`give Gortex 5 s each with enforcement ${enforce ? "on" : "off"}`, async () => {
      const harness = await connectedSession({ ...CONFIG, enforce });
      await harness.toolCall("edit", { path: "src/auth.ts" });
      assert.deepEqual(control.hookCalls.map((call) => call.opts?.timeout), [5_000]);
    });
  }

  it("hold the run's end for 10 s at most when Gortex hangs", async (t) => {
    const harness = await connectedSession({ ...CONFIG, enforce: false });
    await answered(harness);
    const held = gate();
    control.hookGate = held.promise;
    for (const path of ["a.ts", "b.ts", "c.ts"]) await harness.toolCall("edit", { path });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const settling = harness.settle();
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(10_000);
    const settled = await Promise.race([settling, new Promise<"hung">((r) => setImmediate(() => setImmediate(() => r("hung"))))]);
    held.open();
    await settling;
    assert.deepEqual(settled, { continued: false });
    assert.deepEqual(envelopes("stop"), []);
  });

  it("are recorded before the stop goes out", async () => {
    const harness = await connectedSession({ ...CONFIG, enforce: false });
    await answered(harness);
    const held = gate();
    control.hookGate = held.promise;
    await harness.toolCall("write", { path: "src/new.ts", content: "x" });
    const settling = harness.settle();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(envelopes("stop"), []);
    held.open();
    await settling;
    assert.equal(envelopes("stop").length, 1);
  });

  it("are recorded after Esc, since the tools already ran", async () => {
    const harness = await connectedSession({ ...CONFIG, enforce: false });
    const held = gate();
    control.hookGate = held.promise;
    await harness.toolCall("edit", { path: "src/a.ts" });
    await harness.toolCall("edit", { path: "src/b.ts" });
    await new Promise((r) => setImmediate(r));
    harness.abort();
    await new Promise((r) => setImmediate(r));
    assert.equal(envelopes("tool_call").length, 1);
    held.open();
    await new Promise((r) => setImmediate(r));
    assert.equal(envelopes("tool_call").length, 2);
    assert.ok(control.hookCalls.every((call) => !call.opts?.signal?.aborted));
  });

  it("are recorded when the session is replaced while they wait", async () => {
    const harness = await connectedSession({ ...CONFIG, enforce: false });
    const held = gate();
    control.hookGate = held.promise;
    await harness.toolCall("edit", { path: "src/a.ts" });
    await harness.toolCall("edit", { path: "src/b.ts" });
    await new Promise((r) => setImmediate(r));
    harness.runner.invalidate();
    held.open();
    await new Promise((r) => setImmediate(r));
    assert.equal(envelopes("tool_call").length, 2);
  });

  it("are recorded before Pi loads the extension again on /reload", async () => {
    const harness = await connectedSession({ ...CONFIG, enforce: false });
    const held = gate();
    control.hookGate = held.promise;
    await harness.toolCall("edit", { path: "src/a.ts" });
    await harness.toolCall("edit", { path: "src/b.ts" });
    const shutdown = harness.sessionShutdown("reload").then(() => envelopes("tool_call").length);
    await new Promise((r) => setImmediate(r));
    held.open();
    assert.equal(await shutdown, 2);
  });

  it("hold a shutdown for 2 s at most when Gortex hangs", async (t) => {
    const harness = await connectedSession({ ...CONFIG, enforce: false });
    const held = gate();
    control.hookGate = held.promise;
    await harness.toolCall("edit", { path: "src/a.ts" });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let done = false;
    const shutdown = harness.sessionShutdown("quit").then(() => {
      done = true;
    });
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(1_999);
    await new Promise((r) => setImmediate(r));
    assert.equal(done, false);
    t.mock.timers.tick(1);
    await new Promise((r) => setImmediate(r));
    assert.equal(done, true);
    held.open();
    await shutdown;
  });

  it("are recorded one at a time", async () => {
    const harness = await connectedSession({ ...CONFIG, enforce: false });
    await answered(harness);
    const held = gate();
    control.hookGate = held.promise;
    await harness.toolCall("edit", { path: "src/a.ts" });
    await harness.toolCall("edit", { path: "src/b.ts" });
    await new Promise((r) => setImmediate(r));
    assert.equal(envelopes("tool_call").length, 1);
    held.open();
    await harness.settle();
    const paths = envelopes("tool_call").map((e) => (e.tool_input as { file_path?: string }).file_path);
    assert.deepEqual(paths, ["src/a.ts", "src/b.ts"]);
    assert.equal(envelopes("stop").length, 1);
  });
});

describe("the diagnostics in the transcript", () => {
  let harness: Harness;
  const lines = Array.from({ length: 10 }, (_, i) => `- finding ${i + 1}`);
  const message = (content: string) => ({
    role: "custom" as const,
    customType: "gortex-post-task",
    content,
    display: true,
    details: { blocked: false },
    timestamp: 0,
  });
  const draw = (content: string, expanded = false) =>
    drawMessage(message(content), harness.runner.getMessageRenderer("gortex-post-task"), expanded);

  before(async () => {
    harness = await connectedSession();
  });

  it("shows the first lines under a label until expanded", () => {
    const text = draw(lines.join("\n"));
    assert.match(text, /^Gortex\n\n\S+ finding 1\n/);
    assert.match(text, /finding 6\n+\.\.\. \(4 more lines, 10 total,/);
    assert.doesNotMatch(text, /finding 7/);
  });

  it("renders Gortex's Markdown instead of showing its syntax", () => {
    const text = draw(DIAGNOSTICS_MARKDOWN, true);
    assert.match(text, /Gortex Post-Task Diagnostics/);
    assert.match(text, /Your edits this session: 2 symbol\(s\)/);
    assert.match(text, /Run the tests above/);
    assert.doesNotMatch(text, /##|\*\*|_Run/);
  });

  it("shows everything once expanded", () => {
    const text = draw(lines.join("\n"), true);
    assert.match(text, /- finding 10$/);
    assert.doesNotMatch(text, /more lines/);
  });

  it("collapses one long line too", () => {
    const text = draw(Array.from({ length: 300 }, (_, i) => `symbol${i}`).join(", "));
    assert.equal(text.split("\n").length, 9);
    assert.match(text, /more lines/);
    assert.doesNotMatch(text, /symbol299/);
  });
});
