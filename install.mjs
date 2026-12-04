/**
 * 一键接到本机 DSH：建链接 + 改 profile 的 package.json（带备份），不联网、不跑 pnpm。
 *
 *   node install.mjs                     # 装进默认 profile: desktop
 *   node install.mjs --profile work
 *   node install.mjs --dry-run
 *   node install.mjs --uninstall
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).name;
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const option = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] && !argv[index + 1].startsWith("--") ? argv[index + 1] : fallback;
};

const dryRun = flag("dry-run");
const uninstall = flag("uninstall");
const profile = option("profile", process.env.DSH_PROFILE || "desktop");
const dshHome = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), ".dsh");
const profileDir = join(dshHome, "profiles", profile);

const say = (message) => console.log(`${dryRun ? "[dry] " : ""}${message}`);

if (!existsSync(profileDir)) {
  console.error(`找不到 profile 目录：${profileDir}\n用 --profile <名字> 指定，或确认 DSH_HOME 正确。`);
  process.exit(1);
}

function ensureLink(linkPath, target) {
  mkdirSync(dirname(linkPath), { recursive: true });
  let current = null;
  try {
    current = lstatSync(linkPath).isSymbolicLink() ? readlinkSync(linkPath) : "DIR-NOT-LINK";
  } catch {
    current = null;
  }
  if (current === target) {
    say(`链接已就绪：${linkPath}`);
    return;
  }
  if (dryRun) {
    say(`将创建链接：${linkPath} → ${target}`);
    return;
  }
  if (current) rmSync(linkPath, { recursive: true, force: true });
  symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
  say(`已创建链接：${linkPath} → ${target}`);
}

function dropLink(linkPath) {
  try {
    if (!lstatSync(linkPath).isSymbolicLink()) return;
  } catch {
    return;
  }
  if (dryRun) {
    say(`将删除链接：${linkPath}`);
    return;
  }
  rmSync(linkPath, { recursive: true, force: true });
  say(`已删除链接：${linkPath}`);
}

const pkgFile = join(profileDir, "package.json");
const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
pkg.dependencies = pkg.dependencies || {};
pkg.dsh = pkg.dsh || {};
pkg.dsh.profile = pkg.dsh.profile || {};
pkg.dsh.profile.bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];

const depSpec = `link:${ROOT.replace(/\\/g, "/")}`;
const hasDep = pkg.dependencies[PKG] === depSpec;
const hasBundle = pkg.dsh.profile.bundles.includes(PKG);

if (uninstall) {
  dropLink(join(profileDir, "node_modules", PKG));
  dropLink(join(dshHome, "plugins", PKG));
  if (!dryRun && (hasDep || hasBundle)) {
    copyFileSync(pkgFile, `${pkgFile}.bak-${Date.now()}`);
    delete pkg.dependencies[PKG];
    pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((name) => name !== PKG);
    writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
    say(`已从 ${pkgFile} 移除依赖与 bundles 条目（原文件已备份）`);
  }
  say("重启 DSH 后生效。");
  process.exit(0);
}

ensureLink(join(dshHome, "plugins", PKG), ROOT);
ensureLink(join(profileDir, "node_modules", PKG), ROOT);

if (hasDep && hasBundle) {
  say(`${PKG} 已在 package.json 的依赖与 bundles 里`);
} else if (dryRun) {
  say(`将在 ${pkgFile} 加依赖 ${PKG}:"${depSpec}" 与 bundles 条目`);
} else {
  copyFileSync(pkgFile, `${pkgFile}.bak-${Date.now()}`);
  pkg.dependencies[PKG] = depSpec;
  if (!hasBundle) pkg.dsh.profile.bundles.push(PKG);
  writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
  say(`已更新 ${pkgFile}（原文件 .bak-*）`);
}

say("");
say("下一步：重启 DeepSeek Harness，然后在会话里调 cache_audit 确认工具在线。");
say("查当前会话命中率：cache_audit（不传参数 = 最近改动的会话）");
say("查死路由：cache_routes —— 命中率最大的杠杆通常是换掉 cacheRead 恒为 0 的 provider。");
