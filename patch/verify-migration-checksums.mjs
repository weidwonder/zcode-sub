#!/usr/bin/env node
// 复算 ZCode 源码迁移清单的 checksum 并与用户库账本比对（降级兼容性门检）。
// 用法：node verify-migration-checksums.mjs <ZCode源码目录> [--zcode-root ~/.zcode]
// 退出码：0 全匹配（含列出的 SKIP-DYN 未验项）；1 有 DIFF、账本含清单外条目（降级有风险）或取数失败。
//
// 规则（上游 packages/shared/src/sqlite-migrations/runner.ts#checksum：sha256(migration.sql.trim())）：
//   迁移条目带 sql           → sha256(String(sql).trim())            会话库、项目存储
//   迁移条目带 checksumInput → sha256(JSON.stringify(checksumInput))  任务索引（prepareMigrations 把它序列化成 sql）
// 解析方式：只以下面 LISTS 的三个迁移清单文件为锚点，按结构扫描其中的迁移对象（含 id 字符串字面量，
// 或在数组里以 ... 展开的常量对象），对 sql / checksumInput / previousIds 做受限求值：字符串、
// 无插值或只插值标识符的模板串、数组、本文件或 import（相对路径 / #src / @zcode/<包>）进来的常量。
// 其余表达式（函数调用、.map 等）记 SKIP-DYN。求值偏差只会表现为 DIFF、SKIP-DYN 或 EXTRA，不会把不一致判成 OK。
// 已知盲区：条目的 id 或 ... 展开目标求不出时，该条目整条被跳过（不进源码清单），账本里有它就会误报 EXTRA；
// 只解析具名 import（含 as 改名）与 export { … } from / export * from 转出，命名空间 import（X.CONST）、
// 默认导入引用的常量扫不到，记 SKIP-DYN（作 id / 展开目标时按上一条处理）。
// 只吞「求不出」（Dynamic）；词法错、文件结构异常等其他错误上抛，按门检失败退出 1。
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const LISTS = [
  { label: "session", file: "apps/zcode-cli/packages/adapters/src/storage/session-store/migrations.ts", db: "cli/db/db.sqlite", table: "schema_migration" },
  { label: "tasks", file: "packages/services/src/session/tasksDatabase/migrations.ts", db: "v2/tasks-index.sqlite", table: "tasks_schema_migration" },
  { label: "project", file: "packages/services/src/project-storage/index.ts", db: "v2/tasks-index.sqlite", table: "schema_migration" },
];

const args = process.argv.slice(2);
const srcArg = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--zcode-root");
if (!srcArg) {
  console.error("用法：node verify-migration-checksums.mjs <ZCode源码目录> [--zcode-root ~/.zcode]");
  process.exit(1);
}
const src = resolve(srcArg);
const rootFlag = args.find((a) => a.startsWith("--zcode-root"));
// 座位/脚本环境 $HOME 可能被重定向；userInfo().homedir 取系统用户的真实家目录、不读 $HOME
const zcodeRoot = rootFlag ? (rootFlag.split("=")[1] ?? args[args.indexOf(rootFlag) + 1]) : join(userInfo().homedir, ".zcode");
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const BACKTICK = "\x60";

class Dynamic extends Error {}

// ---------- 词法：字符串 / 模板串（含插值嵌套）/ 注释 / 正则 / 标识符 / 标点 ----------
const REGEX_PREV = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^", "=>"]);
function cook(raw) {
  return raw.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r\n|[\s\S])/g, (_, e) => {
    if (e[0] === "u" && e[1] === "{") return String.fromCodePoint(parseInt(e.slice(2, -1), 16));
    if (e[0] === "u" && e.length === 5) return String.fromCharCode(parseInt(e.slice(1), 16));
    if (e[0] === "x" && e.length === 3) return String.fromCharCode(parseInt(e.slice(1), 16));
    const map = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", 0: "\0", "\n": "", "\r\n": "", "\u2028": "", "\u2029": "" };
    return e in map ? map[e] : e;
  });
}
function lex(text, pos = 0, inExpr = false) {
  const toks = [];
  let depth = 0;
  const prev = () => toks[toks.length - 1];
  while (pos < text.length) {
    const c = text[pos];
    if (/\s/.test(c)) { pos++; continue; }
    if (c === "/" && text[pos + 1] === "/") { const e = text.indexOf("\n", pos); pos = e === -1 ? text.length : e; continue; }
    if (c === "/" && text[pos + 1] === "*") { const e = text.indexOf("*/", pos + 2); pos = e === -1 ? text.length : e + 2; continue; }
    if (c === '"' || c === "'") {
      let i = pos + 1;
      while (i < text.length && text[i] !== c) i += text[i] === "\\" ? 2 : 1;
      toks.push({ t: "str", v: cook(text.slice(pos + 1, i)) });
      pos = i + 1;
      continue;
    }
    if (c === BACKTICK) {
      const quasis = [], exprs = [];
      let i = pos + 1, start = i;
      for (;;) {
        if (i >= text.length) throw new Error("模板串未闭合");
        if (text[i] === "\\") { i += 2; continue; }
        if (text[i] === BACKTICK) { quasis.push(text.slice(start, i)); i++; break; }
        if (text[i] === "$" && text[i + 1] === "{") {
          quasis.push(text.slice(start, i));
          const inner = lex(text, i + 2, true);
          exprs.push(inner.toks);
          i = inner.pos;
          start = i;
          continue;
        }
        i++;
      }
      toks.push({ t: "tpl", quasis, exprs });
      pos = i;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const m = /^[A-Za-z0-9_$]+/.exec(text.slice(pos, pos + 200));
      toks.push({ t: "id", v: m[0] });
      pos += m[0].length;
      continue;
    }
    if (/[0-9]/.test(c)) {
      const m = /^[0-9][0-9_.a-zA-Z]*/.exec(text.slice(pos, pos + 100));
      toks.push({ t: "num", v: m[0] });
      pos += m[0].length;
      continue;
    }
    if (c === "/" && (!prev() || (prev().t === "p" && REGEX_PREV.has(prev().v)) || (prev().t === "id" && ["return", "typeof", "case", "in", "of"].includes(prev().v)))) {
      let i = pos + 1, cls = false;
      while (i < text.length && (cls || text[i] !== "/")) {
        if (text[i] === "\\") i++;
        else if (text[i] === "[") cls = true;
        else if (text[i] === "]") cls = false;
        i++;
      }
      i++;
      while (/[a-z]/.test(text[i] ?? "")) i++;
      toks.push({ t: "re", v: text.slice(pos, i) });
      pos = i;
      continue;
    }
    if (inExpr && c === "}" && depth === 0) return { toks, pos: pos + 1 };
    if (c === "{") depth++;
    if (c === "}") depth--;
    const multi = ["...", "=>"].find((p) => text.startsWith(p, pos));
    toks.push({ t: "p", v: multi ?? c });
    pos += multi ? multi.length : 1;
  }
  if (inExpr) throw new Error("模板串插值未闭合");
  return { toks, pos };
}

// 括号配对与每个 token 的直接外层括号
function structure(toks) {
  const match = new Map(), parent = new Array(toks.length);
  const stack = [];
  const opens = new Set(["(", "[", "{"]), closes = new Set([")", "]", "}"]);
  toks.forEach((tk, i) => {
    parent[i] = stack.length ? stack[stack.length - 1] : -1;
    if (tk.t !== "p") return;
    if (opens.has(tk.v)) stack.push(i);
    else if (closes.has(tk.v)) {
      const open = stack.pop();
      if (open !== undefined) { match.set(open, i); match.set(i, open); }
    }
  });
  return { match, parent };
}
const isP = (tk, v) => tk?.t === "p" && tk.v === v;
const isOpen = (tk) => tk?.t === "p" && (tk.v === "(" || tk.v === "[" || tk.v === "{");
const exprText = (toks) => toks.map((t) => (t.t === "str" ? JSON.stringify(t.v) : t.t === "tpl" ? BACKTICK + "…" + BACKTICK : t.v)).join(" ");

// [from, to) 之间按顶层逗号切分（跳过嵌套括号）
function splitTop(toks, match, from, to) {
  const parts = [];
  let start = from;
  for (let i = from; i < to; i++) {
    if (isOpen(toks[i]) && match.has(i)) { i = match.get(i); continue; }
    if (isP(toks[i], ",")) { parts.push([start, i]); start = i + 1; }
  }
  if (start < to) parts.push([start, to]);
  return parts;
}

// ---------- 模块：读文件、解析 import、受限求值 ----------
const modules = new Map();
function loadModule(path) {
  if (modules.has(path)) return modules.get(path);
  if (!existsSync(path)) throw new Dynamic("源码文件不存在：" + relative(src, path));
  const toks = lex(readFileSync(path, "utf8")).toks;
  const mod = { path, toks, ...structure(toks), consts: new Map() };
  modules.set(path, mod);
  return mod;
}
function tryFile(base) {
  const candidates = [base.replace(/\.js$/, ".ts"), base.replace(/\.mjs$/, ".mts"), base, base + ".ts", join(base, "index.ts")];
  return candidates.find((p) => existsSync(p) && /\.(ts|mts|js|mjs)$/.test(p)) ?? null;
}
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
function exportTarget(entry) {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object") return exportTarget(entry.import ?? entry.default ?? entry.types ?? Object.values(entry)[0]);
  return null;
}
function resolveSpec(spec, fromFile) {
  if (spec.startsWith("./") || spec.startsWith("../")) return tryFile(resolve(dirname(fromFile), spec));
  if (spec.startsWith("#")) {
    for (let dir = dirname(fromFile); dir.startsWith(src); dir = dirname(dir)) {
      const pj = join(dir, "package.json");
      if (!existsSync(pj)) continue;
      for (const [pattern, target] of Object.entries(readJson(pj).imports ?? {})) {
        const t = exportTarget(target);
        if (!t) continue;
        if (pattern.endsWith("*") && spec.startsWith(pattern.slice(0, -1))) return tryFile(join(dir, t.replace("*", spec.slice(pattern.length - 1))));
        if (pattern === spec) return tryFile(join(dir, t));
      }
      return null;
    }
    return null;
  }
  const m = /^(@zcode\/[^/]+)(?:\/(.+))?$/.exec(spec);
  if (!m) return null;
  for (const root of ["packages", "apps/zcode-cli/packages"]) {
    const dir = join(src, root, m[1].slice("@zcode/".length));
    const pj = join(dir, "package.json");
    if (!existsSync(pj) || readJson(pj).name !== m[1]) continue;
    const t = exportTarget((readJson(pj).exports ?? {})[m[2] ? "./" + m[2] : "."]);
    return t ? tryFile(join(dir, t)) : null;
  }
  return null;
}

// 在模块里找 [export] const NAME [: 类型] = <表达式>; 返回表达式 token 区间
function findConst(mod, name) {
  const { toks, match } = mod;
  for (let i = 0; i < toks.length - 1; i++) {
    if (!(toks[i].t === "id" && toks[i].v === "const" && toks[i + 1].t === "id" && toks[i + 1].v === name)) continue;
    let j = i + 2;
    while (j < toks.length && !isP(toks[j], "=")) j = isOpen(toks[j]) && match.has(j) ? match.get(j) + 1 : j + 1;
    let k = j + 1;
    while (k < toks.length && !isP(toks[k], ";")) {
      if (toks[k].t === "id" && ["export", "const", "function", "import"].includes(toks[k].v) && k > j + 1) break;
      k = isOpen(toks[k]) && match.has(k) ? match.get(k) + 1 : k + 1;
    }
    return { mod, from: j + 1, to: k };
  }
  return null;
}
function importSource(mod, name) {
  const { toks } = mod;
  for (let i = 0; i < toks.length; i++) {
    const kw = toks[i];
    if (!(kw.t === "id" && (kw.v === "import" || kw.v === "export"))) continue;
    let j = i + 1;
    if (toks[j]?.t === "id" && toks[j].v === "type") j++;
    if (kw.v === "export" && isP(toks[j], "*") && toks[j + 1]?.v === "from" && toks[j + 2]?.t === "str") {
      const target = resolveSpec(toks[j + 2].v, mod.path);
      if (target && findExport(loadModule(target), name, true)) return { path: target, name };
      continue;
    }
    if (!isP(toks[j], "{") || !mod.match.has(j)) continue;
    const close = mod.match.get(j);
    if (toks[close + 1]?.v !== "from" || toks[close + 2]?.t !== "str") continue;
    for (const [a, b] of splitTop(toks, mod.match, j + 1, close)) {
      const names = toks.slice(a, b).filter((t) => t.t === "id" && t.v !== "type");
      const local = names.length >= 3 && names[1].v === "as" ? names[2].v : names[0]?.v;
      if (local === name) return { path: resolveSpec(toks[close + 2].v, mod.path), name: names[0].v };
    }
  }
  return null;
}
function findExport(mod, name, probe = false) {
  const local = findConst(mod, name);
  if (local) return local;
  const imp = importSource(mod, name);
  if (imp?.path) return findExport(loadModule(imp.path), imp.name, probe);
  if (probe) return null;
  throw new Dynamic("找不到常量 " + name + "（" + relative(src, mod.path) + "）");
}
const RESOLVING = Symbol("resolving");
function constValue(mod, name) {
  if (mod.consts.has(name)) {
    const v = mod.consts.get(name);
    if (v === RESOLVING) throw new Dynamic("常量循环引用 " + name);
    return v;
  }
  mod.consts.set(name, RESOLVING);
  try {
    const decl = findExport(mod, name);
    const v = evalExpr(decl.mod, decl.from, decl.to);
    mod.consts.set(name, v);
    return v;
  } catch (e) {
    mod.consts.delete(name);
    throw e;
  }
}

function evalExpr(mod, from, to) {
  const { toks, match } = mod;
  // 去掉 TS 尾缀：as const / as 类型 / satisfies 类型
  for (let i = from; i < to; i++) {
    if (isOpen(toks[i]) && match.has(i)) { i = match.get(i); continue; }
    if (i > from && toks[i].t === "id" && (toks[i].v === "as" || toks[i].v === "satisfies")) { to = i; break; }
  }
  if (to - from === 1) {
    const tk = toks[from];
    if (tk.t === "str") return tk.v;
    if (tk.t === "num") return Number(tk.v.replace(/_/g, ""));
    if (tk.t === "tpl") return evalTemplate(mod, tk);
    if (tk.t === "id") {
      if (tk.v === "true" || tk.v === "false") return tk.v === "true";
      if (tk.v === "null") return null;
      return constValue(mod, tk.v);
    }
  }
  if (isP(toks[from], "[") && match.get(from) === to - 1) {
    return splitTop(toks, match, from + 1, to - 1).map(([a, b]) => evalExpr(mod, a, b));
  }
  if (isP(toks[from], "{") && match.get(from) === to - 1) return { object: true, mod, from, to };
  throw new Dynamic("动态表达式：" + exprText(toks.slice(from, to)).slice(0, 80));
}
function evalTemplate(mod, tk) {
  let out = cook(tk.quasis[0]);
  tk.exprs.forEach((exprToks, i) => {
    if (!(exprToks.length === 1 && exprToks[0].t === "id")) throw new Dynamic("模板插值不是常量：" + exprText(exprToks).slice(0, 60));
    const v = constValue(mod, exprToks[0].v);
    if (typeof v !== "string" && typeof v !== "number") throw new Dynamic("模板插值不是字符串常量：" + exprToks[0].v);
    out += String(v) + cook(tk.quasis[i + 1]);
  });
  return out;
}

// 对象字面量的顶层属性（含 ... 展开的常量对象，后写覆盖先写）；值保持未求值
function objectProps(obj) {
  const { mod, from, to } = obj;
  const { toks, match } = mod;
  const props = new Map();
  for (const [a, b] of splitTop(toks, match, from + 1, to - 1)) {
    if (isP(toks[a], "...")) {
      let target;
      try { target = evalExpr(mod, a + 1, b); } catch (e) { if (!(e instanceof Dynamic)) throw e; continue; }
      if (target?.object) for (const [k, v] of objectProps(target)) props.set(k, v);
      continue;
    }
    if ((toks[a].t === "id" || toks[a].t === "str") && isP(toks[a + 1], ":")) props.set(toks[a].v, { mod, from: a + 2, to: b });
  }
  return props;
}
const evalProp = (p) => evalExpr(p.mod, p.from, p.to);

// 清单文件里的迁移对象：带 id 字符串字面量，或在数组里以 ... 展开（如会话库的身份迁移）
function migrationEntries(mod) {
  const { toks, parent, match } = mod;
  const starts = new Set();
  toks.forEach((tk, i) => {
    const open = parent[i];
    if (open < 0 || !isP(toks[open], "{")) return;
    if (tk.t === "id" && tk.v === "id" && isP(toks[i + 1], ":") && toks[i + 2]?.t === "str") starts.add(open);
    if (isP(tk, "...") && parent[open] >= 0 && isP(toks[parent[open]], "[")) starts.add(open);
  });
  const entries = [];
  for (const open of [...starts].sort((a, b) => a - b)) {
    if (!match.has(open)) continue;
    const props = objectProps({ mod, from: open, to: match.get(open) + 1 });
    if (!props.has("id") || !(props.has("sql") || props.has("checksumInput"))) continue;
    let id;
    try { id = evalProp(props.get("id")); } catch (e) { if (!(e instanceof Dynamic)) throw e; continue; }
    if (typeof id !== "string") continue;
    let previousIds = [];
    try {
      if (props.has("previousIds")) previousIds = evalProp(props.get("previousIds")).filter((x) => typeof x === "string");
    } catch (e) {
      if (!(e instanceof Dynamic)) throw e; // 求不出时只少校验旧 id；账本里出现会记 EXTRA
    }
    let checksum = null, skip = null;
    try {
      if (props.has("checksumInput")) checksum = sha256(JSON.stringify(evalProp(props.get("checksumInput"))));
      else {
        const sql = evalProp(props.get("sql"));
        if (typeof sql !== "string") throw new Dynamic("sql 不是字符串");
        checksum = sha256(sql.trim());
      }
    } catch (e) {
      if (!(e instanceof Dynamic)) throw e;
      skip = e.message;
    }
    entries.push({ id, previousIds, checksum, skip });
  }
  return entries;
}

function readLedger(db, table) {
  return new Map(
    execFileSync("sqlite3", ["-readonly", db, "SELECT id, checksum FROM " + table + ";"], { encoding: "utf8" })
      .trim().split("\n").filter(Boolean).map((l) => l.split("|")),
  );
}

let bad = 0;
try {
  for (const list of LISTS) {
    const entries = migrationEntries(loadModule(join(src, list.file)));
    if (entries.length === 0) throw new Error("在 " + list.file + " 没扫到迁移条目（上游改了清单结构？）");
    const ledger = readLedger(join(zcodeRoot, list.db), list.table);
    const known = new Set();
    for (const e of entries) {
      for (const id of [e.id, ...e.previousIds]) {
        known.add(id);
        const tag = id === e.id ? "" : "（" + e.id + " 的旧 id）";
        const inDb = ledger.get(id);
        if (e.skip) {
          if (id === e.id || inDb !== undefined) console.log("SKIP-DYN " + list.label + " " + id + tag + "（" + e.skip + "；账本" + (inDb === undefined ? "无记录" : "有记录") + "）");
        } else if (inDb === undefined) {
          if (id === e.id) console.log("ABSENT " + list.label + " " + id + "（账本无记录：未应用过）");
        } else if (inDb === e.checksum) {
          console.log("OK     " + list.label + " " + id + tag);
        } else {
          console.log("DIFF   " + list.label + " " + id + tag + "\n  账本: " + inDb + "\n  源码: " + e.checksum);
          bad++;
        }
      }
    }
    for (const id of ledger.keys()) {
      if (known.has(id)) continue;
      console.log("EXTRA  " + list.label + " " + id + "（账本有、源码清单无——降级后此项不被校验，须人工确认其建的结构无破坏）");
      bad++;
    }
  }
} catch (err) {
  // 源码文件缺失、清单结构变了、库打不开：门检失败退出，不抛未捕获栈
  console.error("错误：" + err.message);
  process.exit(1);
}
console.log(bad === 0 ? "\n结论：可精确验证项全部匹配（SKIP-DYN 条目的论证见报告 §1.3 或 §0「迁移机制」行）。" : "\n结论：" + bad + " 处不匹配/账本超集——降级有风险，先看报告 §1.5 处置。");
process.exit(bad === 0 ? 0 : 1);
