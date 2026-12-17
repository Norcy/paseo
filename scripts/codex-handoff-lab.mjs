import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once, EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { MessageChannel } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

// 只在隔离实验中代替桌面端和 Paseo 各自建立一条连接，不能接管已经启动的桌面进程。
function startServer(home, children) {
  const child = spawn("codex", ["app-server"], {
    cwd: home,
    env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH },
    stdio: ["pipe", "pipe", "inherit"],
  });
  children.push(child);
  return child;
}

// 桌面端和转接程序共用一条标准输入输出连接。只截取转接程序自己的响应，
// 桌面端的请求、审批和事件原样通过，避免把内部请求的响应交给桌面端。
function rpc(child, forward) {
  const events = new EventEmitter();
  const pending = new Map();

  function send(message) {
    child.stdin.write(JSON.stringify(message) + "\n");
  }
  createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.method) {
      events.emit(msg.method, msg);
    }
    if (msg.method || !pending.has(msg.id)) {
      if (forward) {
        forward.write(line + "\n");
      }
      return;
    }
    const handler = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) {
      handler.reject(new Error(msg.error.message));
    } else {
      handler.resolve(msg.result);
    }
  });
  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });
  }
  return { request, send, events };
}

async function connect(child) {
  const client = rpc(child);
  await client.request("initialize", {
    clientInfo: { name: "handoff_lab", version: "1" },
    capabilities: { experimentalApi: true },
  });
  client.send({ method: "initialized" });
  return client;
}

// 交接由主机持有，调用者离开后仍会继续。只有原连接能解除这一条对话的占用。
async function handoff(owner, receiver, threadId) {
  const params = { threadId };
  for (;;) {
    const { thread } = await owner.request("thread/read", params);
    if (thread.status.type === "idle") {
      break;
    }
    assert.equal(thread.status.type, "active");
    owner.events.emit("waiting", thread.status);
    await delay(100);
  }
  // 解除订阅的响应返回时写入权可能仍未释放，必须等同一条对话关闭。
  const closed = threadEvent(owner.events, "thread/closed", threadId);
  const result = await owner.request("thread/unsubscribe", params);
  assert.equal(result.status, "unsubscribed");
  await closed;
  return receiver.request("thread/resume", params);
}

async function threadEvent(events, method, threadId) {
  for (;;) {
    const [msg] = await once(events, method);
    if (msg.params.threadId === threadId) {
      return msg.params;
    }
  }
}

test("只在当前轮结束后交接指定对话", { timeout: 20000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "handoff-"));
  const children = [];
  let calls = 0;
  const gate = new EventEmitter();
  const server = createServer(async (req, res) => {
    if (!req.url.includes("responses")) {
      res.writeHead(404).end();
      return;
    }
    const id = String(++calls);
    if (id === "3") {
      gate.emit("running");
      await once(gate, "finish");
    }
    if (id === "4") {
      gate.emit("other-running");
      await once(gate, "finish-other");
    }
    let item = {
      type: "message",
      id: "m" + id,
      role: "assistant",
      content: [{ type: "output_text", text: "answer-" + id }],
    };
    if (id === "2") {
      item = {
        type: "function_call",
        name: "exec_command",
        call_id: "approval",
        arguments: JSON.stringify({
          cmd: "echo approved",
          sandbox_permissions: "require_escalated",
          justification: "Run isolated echo?",
        }),
      };
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { id } },
      { type: "response.output_item.done", item },
      { type: "response.completed", response: { id } },
    ]) {
      res.write("data: " + JSON.stringify(event) + "\n\n");
    }
    res.end();
  });
  t.after(async () => {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode === null && !child.signalCode) {
          const exited = once(child, "exit");
          child.kill();
          await exited;
        }
      }),
    );
    server.close();
    server.closeAllConnections();
    await rm(home, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await writeFile(
    join(home, "config.toml"),
    `model_provider="localtest"
thread_unload_delay_secs=0
[model_providers.localtest]
name="test"
base_url="http://127.0.0.1:${server.address().port}/v1"
wire_api="responses"
`,
  );
  const owner = startServer(home, children);
  const output = new PassThrough();
  const relay = rpc(owner, output);
  const a = await connect({ stdin: owner.stdin, stdout: output });
  const b = await connect(startServer(home, children));
  const start = async () => {
    const { thread } = await a.request("thread/start", {
      cwd: home,
      approvalPolicy: "on-request",
      sandbox: "read-only",
    });
    return thread.id;
  };
  const run = async (client, threadId) => {
    const completed = threadEvent(client.events, "turn/completed", threadId);
    await client.request("turn/start", { threadId, input: [{ type: "text", text: "test" }] });
    assert.equal((await completed).turn.status, "completed");
  };
  const other = await start();
  await run(a, other);
  const target = await start();
  const approval = once(a.events, "item/commandExecution/requestApproval");
  const turn = run(a, target);
  const [prompt] = await approval;
  assert.equal(prompt.params.threadId, target);
  // 模拟手机提交申请后立即断开，交接在主机端执行。
  const { port1, port2 } = new MessageChannel();
  const job = once(port1, "message").then(([threadId]) => {
    port1.close();
    return handoff(relay, b, threadId);
  });
  port2.postMessage(target);
  port2.close();
  const [waiting] = await once(relay.events, "waiting");
  assert.ok(waiting.activeFlags.includes("waitingOnApproval"));
  await assert.rejects(b.request("thread/resume", { threadId: target }), /active writer/);
  const running = once(gate, "running");
  a.send({ id: prompt.id, result: { decision: "decline" } });
  await running;
  await once(relay.events, "waiting");
  assert.equal((await a.request("thread/read", { threadId: target })).thread.status.type, "active");
  // 让另一条对话跨过整个交接过程，确认它无需恢复就能完成原来的任务。
  const runningOther = once(gate, "other-running");
  const otherTurn = run(a, other);
  await runningOther;
  gate.emit("finish");
  await turn;
  const { thread } = await job;
  assert.equal(thread.id, target);
  assert.equal(thread.turns.at(-1).status, "completed");
  assert.equal(thread.turns.at(-1).items.at(-1).text, "answer-3");
  await run(b, target);
  const history = await b.request("thread/read", { threadId: target, includeTurns: true });
  assert.equal(history.thread.turns.at(-1).items.at(-1).text, "answer-5");
  await assert.rejects(b.request("thread/resume", { threadId: other }), /active writer/);
  gate.emit("finish-other");
  await otherTurn;
  assert.equal((await handoff(relay, b, other)).thread.id, other);
});
