import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

// 启动脚本把标准输入输出留给桌面端。只通过这两根管道向 Codex 转发消息和请求交接。
const codexOut = new Socket({ fd: 5, readable: true, writable: false });
const codexIn = new Socket({ fd: 6, readable: false, writable: true });
const disconnected = new Error("Codex disconnected");
const prefix = randomUUID() + "-";
const pending = new Map();
const closing = new Map();
const writes = new Map();
const revisions = new Map();
const dir = join(homedir(), ".paseo", "codex-handoff");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const socket = join(dir, process.ppid + ".sock");

function request(method, threadId) {
  return new Promise((resolve, reject) => {
    if (!codexIn.writable) {
      reject(disconnected);
      return;
    }
    const id = prefix + randomUUID();
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(new Error(method + " timed out"));
    }, 10000);
    pending.set(id, { resolve, reject, timeout });
    codexIn.write(JSON.stringify({ id, method, params: { threadId } }) + "\n");
  });
}

let desktopOptedOutOfClosed = false;
const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  const msg = JSON.parse(line);
  // 桌面端在初始化时屏蔽 thread/closed，转接程序却需要它确认写入权已释放。
  // 只为转接程序订阅这一项，输出时仍按桌面端原来的选择过滤。
  if (msg.method === "initialize") {
    const capabilities = msg.params?.capabilities;
    if (capabilities?.optOutNotificationMethods?.includes("thread/closed")) {
      desktopOptedOutOfClosed = true;
      capabilities.optOutNotificationMethods = capabilities.optOutNotificationMethods.filter(
        (method) => {
          return method !== "thread/closed";
        },
      );
      line = JSON.stringify(msg);
    }
  }
  const threadId = msg.params?.threadId;
  if (
    threadId &&
    msg.id != null &&
    [
      "turn/start",
      "thread/resume",
      "thread/queue/start",
      "thread/queue/add",
      "thread/compact/start",
    ].includes(msg.method)
  ) {
    if (closing.has(threadId)) {
      process.stdout.write(
        JSON.stringify({
          id: msg.id,
          error: { code: -32000, message: "Paseo is taking over this thread" },
        }) + "\n",
      );
      return;
    }
    writes.set(msg.id, threadId);
    revisions.set(threadId, randomUUID());
  }
  if (!codexIn.write(line + "\n")) {
    input.pause();
  }
});
codexIn.on("drain", () => {
  input.resume();
});
input.on("close", () => {
  server.close();
  codexIn.end();
});

const output = createInterface({ input: codexOut });
output.on("line", (line) => {
  const msg = JSON.parse(line);
  if (!msg.method) {
    writes.delete(msg.id);
    const task = pending.get(msg.id);
    // 超时后的迟到响应也不能转发给桌面端。
    if (typeof msg.id === "string" && msg.id.startsWith(prefix)) {
      if (!task) {
        return;
      }
      pending.delete(msg.id);
      clearTimeout(task.timeout);
      if (msg.error) {
        task.reject(new Error(msg.error.message));
      } else {
        task.resolve(msg.result);
      }
      return;
    }
  }
  if (msg.method === "thread/closed") {
    revisions.delete(msg.params.threadId);
    closing.get(msg.params.threadId)?.("released");
    if (desktopOptedOutOfClosed) {
      return;
    }
  }
  if (!process.stdout.write(line + "\n")) {
    output.pause();
  }
});
process.stdout.on("drain", () => {
  output.resume();
});

async function check(threadId, release) {
  if (closing.has(threadId)) {
    return "waiting";
  }
  const revision = revisions.get(threadId);
  const { thread } = await request("thread/read", threadId);
  if (thread.status.type === "notLoaded") {
    return "absent";
  }
  if (!release) {
    return "owned";
  }
  if (thread.status.type === "active") {
    return "waiting";
  }
  if (thread.status.type !== "idle") {
    throw new Error("Codex thread is not ready");
  }
  const queue = await request("thread/queue/list", threadId);
  // 查询空闲和真正释放之间，桌面端可能又发送了消息。此时保留原连接，下一次重新判断。
  if (
    queue.data.length ||
    revision !== revisions.get(threadId) ||
    [...writes.values()].includes(threadId) ||
    closing.has(threadId)
  ) {
    return "waiting";
  }
  let timer;
  const closed = new Promise((resolve) => {
    closing.set(threadId, resolve);
    timer = setTimeout(() => {
      resolve("timeout");
    }, 15000);
  });
  try {
    const result = await request("thread/unsubscribe", threadId);
    if (result.status !== "unsubscribed") {
      throw new Error("Codex did not release the thread");
    }
    const status = await closed;
    if (status === "timeout") {
      throw new Error("Timed out waiting for Codex to close the thread");
    }
    return status;
  } finally {
    clearTimeout(timer);
    closing.delete(threadId);
  }
}

const server = createServer(async (req, res) => {
  const threadId = req.url.slice(1);
  if (!/^[a-f0-9-]{36}$/i.test(threadId) || !["GET", "POST"].includes(req.method)) {
    res.writeHead(400).end();
    return;
  }
  const release = req.method === "POST";
  let result;
  try {
    result = await check(threadId, release);
  } catch (error) {
    if (error === disconnected && release) {
      result = "waiting";
    } else {
      res.statusCode = 500;
      result = error.message;
    }
  }
  // 停止监听时已经接收的请求仍会保活，桌面端要等连接超时才能收到退出通知。
  if (!server.listening) {
    res.shouldKeepAlive = false;
  }
  res.end(result);
});
server.listen(socket);

// 一端可能刚回完消息就退出。下一次写入会先于读取结束报错，仍需通知主机复查占用。
function handlePipeError(error) {
  if (error.code !== "EPIPE") {
    throw error;
  }
  output.close();
}
codexIn.on("error", handlePipeError);
process.stdout.on("error", handlePipeError);

// Codex 先退出时，桌面端可能还开着输入流。停止监听，避免留下失效的交接入口。
output.on("close", () => {
  input.close();
  process.stdin.destroy();
  // 断开后等不到响应或关闭通知。让主机下一次轮询重新确认占用，不能把断开当成交接成功。
  for (const task of pending.values()) {
    clearTimeout(task.timeout);
    task.reject(disconnected);
  }
  pending.clear();
  for (const finish of closing.values()) {
    finish("waiting");
  }
});
