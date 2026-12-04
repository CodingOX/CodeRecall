#!/usr/bin/env node
/**
 * coderecall-search.mjs 单元测试（使用 Node 内置 node:test，零外部依赖）。
 *
 * 覆盖：
 * 1. 参数解析（默认值、--timeout、兼容前导 search、--repo-path 提取、非法参数报错）
 * 2. 正常快速检索（透传 stdout、退出码 0）
 * 3. 超时自动终止 search + 后台脱钩拉起 coderecall index + 返回 124
 * 4. 后台索引防重锁（已有存活后台索引时不重复拉起）
 * 5. 工具未安装（退出码 127 + 降级提示）
 * 6. 工具未生效/运行报错（退出码非 0 + 降级提示，且不误拉后台索引）
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  EXIT_TIMEOUT,
  EXIT_UNAVAILABLE,
  EXIT_USAGE,
  buildSpawnInvocation,
  getBgLockPath,
  isExecutedDirectly,
  parseArgs,
  runGuardedSearch,
} from "./coderecall-search.mjs";

function makeCaptureStream() {
  let content = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      content += chunk.toString("utf-8");
      callback();
    },
  });
  return {
    stream,
    get text() {
      return content;
    },
  };
}

function createMockCoderecall(tmpDir, scriptBody) {
  const jsPath = path.join(tmpDir, "mock-coderecall.mjs");
  fs.writeFileSync(jsPath, scriptBody, "utf-8");
  if (process.platform === "win32") {
    const cmdPath = path.join(tmpDir, "mock-coderecall.cmd");
    fs.writeFileSync(cmdPath, `@echo off\r\nnode "${jsPath}" %*\r\n`, "utf-8");
    return cmdPath;
  }
  const binPath = path.join(tmpDir, "mock-coderecall");
  fs.writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, { mode: 0o755 });
  return binPath;
}

async function waitForFile(filePath, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

test("parseArgs: 支持默认值、--timeout、--repo-path 与兼容前导 search", () => {
  const parsed = parseArgs(
    ["search", "--timeout", "15", "--repo-path", "/tmp/demo", "--information-request", "auth flow", "--source-code-only"],
    {}
  );
  assert.equal(parsed.timeoutSec, 15);
  assert.equal(parsed.repoPath, path.resolve("/tmp/demo"));
  assert.deepEqual(parsed.forwardArgs, [
    "--repo-path",
    "/tmp/demo",
    "--information-request",
    "auth flow",
    "--source-code-only",
  ]);
});

test("parseArgs: 非法 --timeout 返回校验错误", () => {
  const parsed = parseArgs(["--timeout", "0", "--information-request", "x"], {});
  assert.ok(parsed.error);
});

test("正常检索：在超时内成功返回并原样透传 stdout", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-test-ok-"));
  try {
    const mockBin = createMockCoderecall(
      tmpDir,
      `
      if (process.argv[2] === "search") {
        process.stdout.write("Found 2 relevant code blocks\\n");
        process.exit(0);
      }
      `
    );
    const out = makeCaptureStream();
    const err = makeCaptureStream();
    const code = await runGuardedSearch(
      ["--timeout", "5", "--information-request", "login flow"],
      { binName: mockBin, stdout: out.stream, stderr: err.stream, lockDir: tmpDir }
    );
    assert.equal(code, 0);
    assert.match(out.text, /Found 2 relevant code blocks/);
    assert.equal(err.text, "");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("未安装 coderecall：返回 127 并提示自动退化内置/原生工具", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-test-missing-"));
  try {
    const out = makeCaptureStream();
    const err = makeCaptureStream();
    const code = await runGuardedSearch(
      ["--information-request", "login flow"],
      {
        binName: path.join(tmpDir, "definitely-not-installed-coderecall"),
        stdout: out.stream,
        stderr: err.stream,
        lockDir: tmpDir,
      }
    );
    assert.equal(code, EXIT_UNAVAILABLE);
    assert.match(err.text, /CODERECALL_UNAVAILABLE/);
    assert.match(err.text, /自动退化/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("未生效/运行报错（如缺 API Key）：返回原退出码、提示退化且不误拉后台索引", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-test-fail-"));
  const indexMarker = path.join(tmpDir, "index-was-called");
  try {
    const mockBin = createMockCoderecall(
      tmpDir,
      `
      import fs from "node:fs";
      if (process.argv[2] === "index") {
        fs.writeFileSync(${JSON.stringify(indexMarker)}, "called");
        process.exit(0);
      }
      process.stdout.write("## 配置缺失\\nEMBEDDINGS_API_KEYS missing\\n");
      process.exit(1);
      `
    );
    const out = makeCaptureStream();
    const err = makeCaptureStream();
    const code = await runGuardedSearch(
      ["--timeout", "5", "--repo-path", tmpDir, "--information-request", "login flow"],
      { binName: mockBin, stdout: out.stream, stderr: err.stream, lockDir: tmpDir }
    );
    assert.equal(code, 1);
    assert.match(out.text, /EMBEDDINGS_API_KEYS/);
    assert.match(err.text, /CODERECALL_FAILED/);
    assert.match(err.text, /自动退化/);
    assert.equal(fs.existsSync(indexMarker), false, "运行报错不应误拉后台索引");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("超时护栏：超过阈值终止 search、后台脱钩拉起 index、返回 124 并支持防重锁", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-test-timeout-"));
  const indexLog = path.join(tmpDir, "index-calls.log");
  try {
    const mockBin = createMockCoderecall(
      tmpDir,
      `
      import fs from "node:fs";
      if (process.argv[2] === "index") {
        fs.appendFileSync(${JSON.stringify(indexLog)}, process.argv[3] + "\\n");
        // 短暂存活 1.2 秒用于验证防重锁
        setTimeout(() => process.exit(0), 1200);
      } else {
        // 模拟 search 卡住建索引
        setTimeout(() => process.exit(0), 30000);
      }
      `
    );

    // 第一次调用：触发超时并启动后台索引
    const out1 = makeCaptureStream();
    const err1 = makeCaptureStream();
    const startedAt = Date.now();
    const code1 = await runGuardedSearch(
      ["--timeout", "0.4", "--repo-path", tmpDir, "--information-request", "slow query"],
      { binName: mockBin, stdout: out1.stream, stderr: err1.stream, lockDir: tmpDir }
    );
    const elapsedMs = Date.now() - startedAt;

    assert.equal(code1, EXIT_TIMEOUT);
    assert.ok(elapsedMs < 3000, `超时后应立即返回而非被后台进程阻塞，实际耗时 ${elapsedMs}ms`);
    assert.match(err1.text, /CODERECALL_TIMEOUT/);
    assert.match(err1.text, /已在后台脱钩启动 coderecall index/);

    const appeared = await waitForFile(indexLog, 2000);
    assert.equal(appeared, true, "后台 coderecall index 应当被拉起");

    // 紧接着第二次超时调用：应命中防重锁，不重复拉起第二个 index 进程
    const out2 = makeCaptureStream();
    const err2 = makeCaptureStream();
    const code2 = await runGuardedSearch(
      ["--timeout", "0.2", "--repo-path", tmpDir, "--information-request", "slow query 2"],
      { binName: mockBin, stdout: out2.stream, stderr: err2.stream, lockDir: tmpDir }
    );
    assert.equal(code2, EXIT_TIMEOUT);
    assert.match(err2.text, /已在运行（pid=\d+，未重复启动）/);

    const lines = fs.readFileSync(indexLog, "utf-8").trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 1, "同一仓库后台索引存活期间不应重复拉起");

    // 清理测试后台进程
    const lockPath = getBgLockPath(tmpDir, tmpDir);
    if (fs.existsSync(lockPath)) {
      const info = JSON.parse(fs.readFileSync(lockPath, "utf-8"));
      try {
        process.kill(info.pid, "SIGTERM");
      } catch {
        // 已退出忽略
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("非法参数：返回退出码 2", async () => {
  const out = makeCaptureStream();
  const err = makeCaptureStream();
  const code = await runGuardedSearch(["--timeout", "abc"], {
    stdout: out.stream,
    stderr: err.stream,
  });
  assert.equal(code, EXIT_USAGE);
  assert.match(err.text, /CODERECALL_USAGE_ERROR/);
});

test("parseArgs: 拦截缺失目录值的 --repo-path（含紧跟其他 flag 场景）", () => {
  const r1 = parseArgs(["--repo-path", "--source-code-only", "--information-request", "x"], {});
  assert.ok(r1.error);
  const r2 = parseArgs(["--repo-path"], {});
  assert.ok(r2.error);
});

test("buildSpawnInvocation: Windows .cmd 安全转义空格与 shell 元字符且关闭 shell:true", () => {
  const inv = buildSpawnInvocation(
    "C:\\Program Files\\npm\\coderecall.cmd",
    ["search", "--information-request", 'How is auth & login (OAuth2) "v2" %TEMP% handled'],
    "win32",
    { ComSpec: "C:\\Windows\\System32\\cmd.exe" }
  );
  assert.equal(inv.command, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(inv.shell, false);
  assert.equal(inv.windowsVerbatimArguments, true);
  assert.deepEqual(inv.args.slice(0, 3), ["/d", "/s", "/c"]);
  // 外层带双引号且内部自然语言参数完整引号包裹、双引号已转义、% 已拆断防环境变量展开
  assert.equal(
    inv.args[3],
    '""C:\\Program Files\\npm\\coderecall.cmd" "search" "--information-request" "How is auth & login (OAuth2) \\"v2\\" %"%"TEMP%"%" handled""'
  );

  const posixInv = buildSpawnInvocation("/usr/local/bin/coderecall", ["search", "--information-request", "a & b"], "darwin", {});
  assert.equal(posixInv.command, "/usr/local/bin/coderecall");
  assert.equal(posixInv.shell, false);
  assert.equal(posixInv.windowsVerbatimArguments, false);
});

test("isExecutedDirectly: 通过符号链接路径执行脚本时仍能正确识别入口", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-test-symlink-"));
  try {
    const scriptReal = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "coderecall-search.mjs");
    const linkPath = path.join(tmpDir, "linked-coderecall-search.mjs");
    try {
      fs.symlinkSync(scriptReal, linkPath);
    } catch (err) {
      if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES")) {
        t.skip("Windows 无创建符号链接权限（EPERM/EACCES），跳过此测试");
        return;
      }
      throw err;
    }
    assert.equal(isExecutedDirectly(linkPath, new URL("./coderecall-search.mjs", import.meta.url).href), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
