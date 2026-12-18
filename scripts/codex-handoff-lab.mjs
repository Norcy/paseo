import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once, EventEmitter } from "node:events";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const launcher = fileURLToPath(new URL("./codex-handoff-bridge.zsh", import.meta.url));

// 只在隔离实验中代替桌面端和 Paseo 各自建立一条连接，不能接管已经启动的桌面进程。
function startServer(home, children, bridge) {
  const command = bridge ? launcher : "codex";
  const args = bridge ? [process.execPath, "codex", "app-server"] : ["app-server"];
  const child = spawn(command, args, {
    cwd: home,
    env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH },
    stdio: ["pipe", "pipe", "inherit"],
  });
  children.push(child);
  return child;
}

function rpc(child) {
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

async function connect(child, optOutNotificationMethods = []) {
  const client = rpc(child);
  await client.request("initialize", {
    clientInfo: { name: "handoff_lab", version: "1" },
    capabilities: { experimentalApi: true, optOutNotificationMethods },
  });
  client.send({ method: "initialized" });
  return client;
}

async function requestHandoff(socketPath, threadId) {
  const req = httpRequest({ socketPath, path: "/" + threadId, method: "POST" });
  req.end();
  const [res] = await once(req, "response");
  let body = "";
  for await (const chunk of res) {
    body += chunk;
  }
  assert.equal(res.statusCode, 200, body);
  return body;
}

async function handoff(socketPath, receiver, threadId, gate) {
  for (;;) {
    const body = await requestHandoff(socketPath, threadId);
    if (body === "released") {
      return receiver.request("thread/resume", { threadId });
    }
    assert.equal(body, "waiting");
    gate.emit("waiting");
    await delay(100);
  }
}

async function threadEvent(events, method, threadId) {
  for (;;) {
    const [msg] = await once(events, method);
    if (msg.params.threadId === threadId) {
      return msg.params;
    }
  }
}

test("Codex 回复空闲后立即退出，主机能复查占用", { timeout: 5000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "handoff-"));
  // 先回显一行确认启动完成。回复空闲前关闭读端，让转接程序查队列时必然遇到断开的管道。
  const cli = String.raw`
    const { closeSync, writeSync } = require("node:fs");
    const lines = require("node:readline").createInterface({ input: process.stdin });
    lines.on("line", (line) => {
      const { method, id } = JSON.parse(line);
      if (method === "thread/read") {
        closeSync(0);
        writeSync(1, JSON.stringify({ id, result: { thread: { status: { type: "idle" } } } }) + "\n");
        process.exit(0);
      }
      writeSync(1, line + "\n");
    });
  `;
  const owner = spawn(launcher, [process.execPath, process.execPath, "-e", cli], {
    env: { HOME: home },
  });
  t.after(async () => {
    owner.kill();
    await rm(home, { recursive: true, force: true });
  });
  owner.stdin.write("{}\n");
  await once(owner.stdout, "data");
  const socketPath = join(home, ".paseo", "codex-handoff", owner.pid + ".sock");
  const exited = once(owner, "close");
  assert.equal(await requestHandoff(socketPath, randomUUID()), "waiting");
  assert.deepEqual(await exited, [0, null]);
  await assert.rejects(stat(socketPath), { code: "ENOENT" });
});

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
  const owner = startServer(home, children, true);
  const socket = join(home, ".paseo", "codex-handoff", owner.pid + ".sock");
  const a = await connect(owner, ["thread/closed", "turn/diff/updated"]);
  const closed = [];
  a.events.on("thread/closed", (msg) => {
    closed.push(msg.params.threadId);
  });
  const receiver = startServer(home, children, false);
  const b = await connect(receiver);
  // 桌面端跟踪的进程必须和直接启动时一样，否则 Computer Use 会拒绝浏览器连接。
  const executable = (child) => {
    return execFileSync("ps", ["-p", String(child.pid), "-o", "comm="], {
      encoding: "utf8",
    }).trim();
  };
  assert.equal(executable(owner), executable(receiver));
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
    return handoff(socket, b, threadId, gate);
  });
  port2.postMessage(target);
  port2.close();
  await once(gate, "waiting");
  const waiting = (await a.request("thread/read", { threadId: target })).thread.status;
  assert.ok(waiting.activeFlags.includes("waitingOnApproval"));
  await assert.rejects(b.request("thread/resume", { threadId: target }), /active writer/);
  const running = once(gate, "running");
  a.send({ id: prompt.id, result: { decision: "decline" } });
  await running;
  await once(gate, "waiting");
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
  assert.equal((await handoff(socket, b, other, gate)).thread.id, other);
  assert.deepEqual(closed, []);
  const exited = once(owner, "close");
  owner.stdin.end();
  assert.deepEqual(await exited, [0, null]);
  await assert.rejects(stat(socket), { code: "ENOENT" });
});
