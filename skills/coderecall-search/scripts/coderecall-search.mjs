#!/usr/bin/env node
/**
 * CodeRecall 搜索超时与自动降级守护脚本（零外部依赖，跨 macOS / Linux / Windows）。
 *
 * 核心职责：
 * 1. 为 `coderecall search` 包裹外层硬超时（默认 30 秒），防止首次全量索引、
 *    大批量增量索引或锁等待导致 Agent 会话长时间卡死。
 * 2. 超时（退出码 124）时终止本次 search 进程，以完全脱钩方式在后台拉起
 *    `coderecall index <repoPath>`（并基于临时锁文件防同仓库重复拉起），
 *    随后输出明确降级信号，引导 Agent 立即回退内置/原生搜索工具。
 * 3. 当 `coderecall` 未安装（退出码 127）或运行失败/未生效（其余非 0）时，
 *    输出明确降级提示且不误拉后台索引，避免阻塞主任务。
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_TIMEOUT_SEC = 30;
export const EXIT_USAGE = 2;
export const EXIT_TIMEOUT = 124;
export const EXIT_UNAVAILABLE = 127;
const BG_LOCK_MAX_AGE_MS = 30 * 60 * 1000;
const KILL_GRACE_MS = 300;
const MAX_BUFFER_BYTES = 5 * 1024 * 1024;

function printUsage(stream = process.stderr) {
  stream.write(
    [
      "用法: node coderecall-search.mjs [--timeout <秒>] [--no-bg-index] <coderecall search 参数...>",
      "",
      "包装参数:",
      `  --timeout <秒>   外层超时时间，默认 ${DEFAULT_TIMEOUT_SEC}（可用环境变量 CODERECALL_SEARCH_TIMEOUT_SEC 覆盖）`,
      "  --no-bg-index    超时后不自动拉起后台 coderecall index",
      "  -h, --help       显示本帮助",
      "",
      "退出码约定:",
      "  0     检索成功",
      "  124   超时（已转后台建索引），立即降级原生工具且本会话不再重试",
      "  127   未安装 coderecall，自动退化到内置/原生工具",
      "  其他  coderecall 执行报错/未生效（不拉后台索引），自动退化到内置/原生工具",
      "",
    ].join("\n")
  );
}

/**
 * 解析包装器专属参数，其余参数原样透传给 `coderecall search`。
 */
export function parseArgs(argv, env = process.env) {
  let timeoutSec = DEFAULT_TIMEOUT_SEC;
  if (env.CODERECALL_SEARCH_TIMEOUT_SEC !== undefined && env.CODERECALL_SEARCH_TIMEOUT_SEC !== "") {
    const parsedEnv = Number(env.CODERECALL_SEARCH_TIMEOUT_SEC);
    if (Number.isFinite(parsedEnv) && parsedEnv > 0) {
      timeoutSec = parsedEnv;
    }
  }

  let spawnBgIndex = true;
  let showHelp = false;
  let repoPathArg = null;
  const forwardArgs = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    // 兼容调用方顺手写了 `search` 子命令的情况
    if (i === 0 && arg === "search") {
      continue;
    }

    if (arg === "--timeout") {
      const next = argv[i + 1];
      if (next === undefined) {
        return { error: "缺少 --timeout 数值参数" };
      }
      const val = Number(next);
      if (!Number.isFinite(val) || val <= 0) {
        return { error: `无效的 --timeout 参数: ${next}` };
      }
      timeoutSec = val;
      i++;
      continue;
    }

    if (arg.startsWith("--timeout=")) {
      const raw = arg.slice("--timeout=".length);
      const val = Number(raw);
      if (!Number.isFinite(val) || val <= 0) {
        return { error: `无效的 --timeout 参数: ${raw}` };
      }
      timeoutSec = val;
      continue;
    }

    if (arg === "--no-bg-index") {
      spawnBgIndex = false;
      continue;
    }

    if (arg === "--repo-path") {
      const next = argv[i + 1];
      if (next === undefined || next === "" || next.startsWith("-")) {
        return { error: "缺少 --repo-path 目录路径参数" };
      }
      repoPathArg = next;
      forwardArgs.push(arg, next);
      i++;
      continue;
    }

    if (arg.startsWith("--repo-path=")) {
      const val = arg.slice("--repo-path=".length);
      if (!val) {
        return { error: "缺少 --repo-path 目录路径参数" };
      }
      repoPathArg = val;
      forwardArgs.push(arg);
      continue;
    }

    if (arg === "-h" || arg === "--help") {
      showHelp = true;
    }

    forwardArgs.push(arg);
  }

  const repoPath = path.resolve(repoPathArg || process.cwd());
  return {
    timeoutSec,
    spawnBgIndex,
    showHelp,
    repoPath,
    forwardArgs,
  };
}

/**
 * 跨平台定位可执行文件；未安装时返回 null。
 */
export function resolveBinary(binName, env = process.env, platform = process.platform) {
  const isPathLike =
    path.isAbsolute(binName) || binName.includes("/") || (platform === "win32" && binName.includes("\\"));

  const isExecutableFile = (candidate) => {
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) return false;
      if (platform !== "win32") {
        fs.accessSync(candidate, fs.constants.X_OK);
      }
      return true;
    } catch {
      return false;
    }
  };

  if (isPathLike) {
    return isExecutableFile(binName) ? binName : null;
  }

  const pathEnv = env.PATH || env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    platform === "win32"
      ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .filter(Boolean)
      : [""];

  for (const dir of dirs) {
    // 若调用名本身已带扩展名，先直接检查
    if (platform === "win32" && path.extname(binName)) {
      const direct = path.join(dir, binName);
      if (isExecutableFile(direct)) return direct;
    }
    for (const ext of exts) {
      const candidate = path.join(dir, `${binName}${ext}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * 判断进程 PID 是否仍存活（用于检测后台索引防重锁是否有效）。
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

/**
 * 按仓库真实路径生成防重复拉起后台索引的临时锁路径（不耦合 CodeRecall 内部存储结构）。
 */
export function getBgLockPath(repoPath, lockDir = os.tmpdir()) {
  let canonical = path.resolve(repoPath);
  try {
    canonical = fs.realpathSync(canonical);
  } catch {
    // 路径不存在或无法 realpath 时回退到 resolve 结果
  }
  const hash = crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  return path.join(lockDir, `coderecall-bg-index-${hash}.json`);
}

function readActiveBgIndexLock(lockPath) {
  try {
    if (!fs.existsSync(lockPath)) return null;
    const raw = fs.readFileSync(lockPath, "utf-8");
    const info = JSON.parse(raw);
    const ageMs = Date.now() - Number(info.startedAt || 0);
    if (ageMs >= 0 && ageMs <= BG_LOCK_MAX_AGE_MS && isPidAlive(info.pid)) {
      return info;
    }
    // 进程已退出或锁过期，清理残留文件
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // 忽略并发清理冲突
    }
    return null;
  } catch {
    return null;
  }
}

function needsWindowsShell(binPath, platform = process.platform) {
  if (platform !== "win32") return false;
  const lower = binPath.toLowerCase();
  return lower.endsWith(".cmd") || lower.endsWith(".bat");
}

/**
 * 将单个参数按 Windows cmd.exe / CRT 规则安全转义，避免自然语言中的空格、引号、
 * `&`、`|`、`(`、`)`、`^`、`%` 等元字符在执行 `.cmd` 包装器时发生截断或命令注入。
 */
export function quoteForWindowsCmd(arg) {
  const str = String(arg).replace(/[\r\n]+/g, " ");
  // 1. 先按 Windows CRT 规则转义反斜杠与双引号
  let escaped = str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  // 2. 用双引号包裹后，cmd.exe 不再将 & | < > ( ) ^ 视作命令分隔符；
  //    仅需额外防御环境变量展开 %VAR%（在批处理上下文中拆断 %）
  escaped = `"${escaped}"`.replace(/%/g, '%"%"');
  return escaped;
}

/**
 * 构造跨平台子进程启动配置：
 * - POSIX 或 Windows 原生 .exe：直接执行，不经由 Shell；
 * - Windows .cmd/.bat：改用 `cmd.exe /d /s /c "<quoted>"` + `windowsVerbatimArguments: true`，
 *   避免 Node `shell: true` 裸拼参数导致的元字符截断与注入风险。
 */
export function buildSpawnInvocation(binPath, args, platform = process.platform, env = process.env) {
  if (!needsWindowsShell(binPath, platform)) {
    return {
      command: binPath,
      args,
      shell: false,
      windowsVerbatimArguments: false,
    };
  }
  const comspec = env.ComSpec || env.COMSPEC || "cmd.exe";
  const cmdLine = [binPath, ...args].map(quoteForWindowsCmd).join(" ");
  return {
    command: comspec,
    args: ["/d", "/s", "/c", `"${cmdLine}"`],
    shell: false,
    windowsVerbatimArguments: true,
  };
}

function spawnDetachedIndex(binPath, repoPath, lockPath, env = process.env) {
  const existing = readActiveBgIndexLock(lockPath);
  if (existing) {
    return { status: "already_running", pid: existing.pid };
  }

  try {
    const inv = buildSpawnInvocation(binPath, ["index", repoPath], process.platform, env);
    const child = spawn(inv.command, inv.args, {
      cwd: repoPath,
      env,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      shell: inv.shell,
      windowsVerbatimArguments: inv.windowsVerbatimArguments,
    });
    // 防止后台 spawn 异步报错变成未捕获异常
    child.on("error", () => {});
    child.unref();

    if (child.pid) {
      try {
        fs.writeFileSync(
          lockPath,
          JSON.stringify({ pid: child.pid, repoPath, startedAt: Date.now() }),
          "utf-8"
        );
      } catch {
        // 锁文件写入失败不影响主降级流程
      }
    }
    return { status: "started", pid: child.pid || null };
  } catch (err) {
    return { status: "failed", error: err.message };
  }
}

function terminateChildTree(child, platform = process.platform) {
  if (!child || !child.pid) return Promise.resolve();

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };

    child.once("exit", finish);
    child.once("close", finish);

    if (platform === "win32") {
      try {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.on("error", () => {
          try {
            child.kill("SIGKILL");
          } catch {
            // 忽略
          }
        });
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // 忽略
        }
      }
      setTimeout(finish, KILL_GRACE_MS).unref();
      return;
    }

    // POSIX：由于子进程以 detached 启动形成独立进程组，对 -pid 发信号可清理整个进程树
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
        return;
      }
    }

    setTimeout(() => {
      if (!settled) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // 忽略
          }
        }
        setTimeout(finish, 100).unref();
      }
    }, KILL_GRACE_MS).unref();
  });
}

function appendBounded(chunks, chunk, state) {
  if (state.bytes >= MAX_BUFFER_BYTES) return;
  const remaining = MAX_BUFFER_BYTES - state.bytes;
  if (chunk.length <= remaining) {
    chunks.push(chunk);
    state.bytes += chunk.length;
  } else {
    chunks.push(chunk.subarray(0, remaining));
    state.bytes += remaining;
  }
}

/**
 * 执行带超时保护和自动降级信号的 `coderecall search`。
 */
export async function runGuardedSearch(argv, options = {}) {
  const env = options.env || process.env;
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;
  const lockDir = options.lockDir || os.tmpdir();
  const binName = options.binName || env.CODERECALL_BIN || "coderecall";

  const parsed = parseArgs(argv, env);
  if (parsed.error) {
    stderr.write(`[CODERECALL_USAGE_ERROR] ${parsed.error}\n`);
    printUsage(stderr);
    return EXIT_USAGE;
  }

  if (parsed.showHelp && parsed.forwardArgs.every((a) => a === "-h" || a === "--help")) {
    printUsage(stdout);
    return 0;
  }

  const resolvedBin = resolveBinary(binName, env);
  if (!resolvedBin) {
    stderr.write(
      [
        `[CODERECALL_UNAVAILABLE] 未检测到已安装的 ${binName} 命令。`,
        "请立即自动退化到内置/原生搜索工具（rg / grep / find / Read 等）完成代码定位，无需中止任务。",
        "",
      ].join("\n")
    );
    return EXIT_UNAVAILABLE;
  }

  const inv = buildSpawnInvocation(resolvedBin, ["search", ...parsed.forwardArgs], process.platform, env);
  const child = spawn(inv.command, inv.args, {
    cwd: process.cwd(),
    env,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    shell: inv.shell,
    windowsVerbatimArguments: inv.windowsVerbatimArguments,
  });

  const outChunks = [];
  const errChunks = [];
  const outState = { bytes: 0 };
  const errState = { bytes: 0 };

  child.stdout?.on("data", (chunk) => appendBounded(outChunks, chunk, outState));
  child.stderr?.on("data", (chunk) => appendBounded(errChunks, chunk, errState));

  return new Promise((resolve) => {
    let timedOut = false;
    let finished = false;

    const timer = setTimeout(async () => {
      if (finished) return;
      timedOut = true;
      finished = true;

      // 先终止超时进程，确保 CodeRecall 的 index.lock 随原 PID 死亡而释放
      await terminateChildTree(child);

      let bgNote = "已跳过后台建索引（--no-bg-index）";
      if (parsed.spawnBgIndex) {
        const lockPath = getBgLockPath(parsed.repoPath, lockDir);
        const bg = spawnDetachedIndex(resolvedBin, parsed.repoPath, lockPath, env);
        if (bg.status === "started") {
          bgNote = `已在后台脱钩启动 coderecall index（pid=${bg.pid ?? "unknown"}，repo=${parsed.repoPath}）`;
        } else if (bg.status === "already_running") {
          bgNote = `后台 coderecall index 已在运行（pid=${bg.pid}，未重复启动）`;
        } else {
          bgNote = `后台拉起 coderecall index 失败（${bg.error}）`;
        }
      }

      stderr.write(
        [
          `[CODERECALL_TIMEOUT] coderecall search 超过 ${parsed.timeoutSec}s 未返回（大概率正在首次全量索引、大批量增量建索引或等待索引锁）。`,
          `${bgNote}。`,
          "请立即降级使用内置/原生搜索工具（rg / grep / find / Read 等）继续完成定位；本会话内该仓库无需再次调用 coderecall search。",
          "",
        ].join("\n")
      );
      resolve(EXIT_TIMEOUT);
    }, Math.round(parsed.timeoutSec * 1000));

    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);

      if (err && err.code === "ENOENT") {
        stderr.write(
          [
            `[CODERECALL_UNAVAILABLE] 无法启动 ${binName}（ENOENT）。`,
            "请立即自动退化到内置/原生搜索工具（rg / grep / find / Read 等）继续定位。",
            "",
          ].join("\n")
        );
        resolve(EXIT_UNAVAILABLE);
        return;
      }

      stderr.write(
        [
          `[CODERECALL_FAILED] 启动 coderecall 失败：${err.message}`,
          "请立即自动退化到内置/原生搜索工具（rg / grep / find / Read 等）继续定位。",
          "",
        ].join("\n")
      );
      resolve(1);
    });

    child.on("close", (code, signal) => {
      if (finished || timedOut) return;
      finished = true;
      clearTimeout(timer);

      const outBuf = Buffer.concat(outChunks);
      const errBuf = Buffer.concat(errChunks);

      if (code === 0) {
        if (outBuf.length > 0) stdout.write(outBuf);
        if (errBuf.length > 0) stderr.write(errBuf);
        if (outBuf.toString("utf-8").trim().length === 0) {
          stderr.write(
            "[CODERECALL_EMPTY] coderecall search 返回空输出；请直接退化到内置/原生搜索工具（rg / grep / find / Read 等）继续定位。\n"
          );
        }
        resolve(0);
        return;
      }

      if (outBuf.length > 0) stdout.write(outBuf);
      if (errBuf.length > 0) stderr.write(errBuf);

      const reason = code !== null ? `exit=${code}` : `signal=${signal}`;
      stderr.write(
        [
          `[CODERECALL_FAILED] coderecall search 未生效或执行失败（${reason}，未启动后台索引）。`,
          "请立即自动退化到内置/原生搜索工具（rg / grep / find / Read 等）继续完成主任务；仅当用户主动要求修复 CodeRecall 时再排查配置。",
          "",
        ].join("\n")
      );
      resolve(code ?? 1);
    });
  });
}

/**
 * 判断当前模块是否作为 CLI 入口直接运行（解析符号链接，兼容软链分发的 skills 目录）。
 */
export function isExecutedDirectly(argv1, metaUrl = import.meta.url) {
  if (!argv1) return false;
  const normalize = (p) => {
    const resolved = path.resolve(p);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  };
  return normalize(argv1) === normalize(fileURLToPath(metaUrl));
}

if (isExecutedDirectly(process.argv[1], import.meta.url)) {
  runGuardedSearch(process.argv.slice(2)).then((exitCode) => {
    process.exit(exitCode);
  });
}
