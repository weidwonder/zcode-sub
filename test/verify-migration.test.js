// patch/verify-migration-checksums.mjs：按结构扫描迁移清单并求值（模板串、import 常量、... 展开、
// checksumInput、previousIds），与 sqlite 账本比对。夹具是最小化的假 ZCode 源码树 + 假 ~/.zcode。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const tmpRoot = join(repoRoot, ".tmp", "test-verify-migration-" + process.pid);
after(() => rmSync(tmpRoot, { recursive: true, force: true }));
const sha = (s) => createHash("sha256").update(s).digest("hex");
const BT = "\x60"; // 反引号
const D = "$" + "{"; // 模板插值开头

function put(root, rel, content) {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), content);
}

let seq = 0;
function fixture(ledgers, tweak = () => {}) {
  const root = join(tmpRoot, "f" + ++seq), src = join(root, "src"), zroot = join(root, "zcode");
  put(src, "packages/shared/package.json", JSON.stringify({ name: "@zcode/shared", exports: { "./sqlite-migrations": "./src/sqlite-migrations/index.ts" } }));
  put(src, "packages/shared/src/sqlite-migrations/index.ts", 'export * from "./legacy.js";\n');
  put(src, "packages/shared/src/sqlite-migrations/legacy.ts",
    "export const IDENTITY_MIGRATION: SqliteSchemaMigration = {\n  id: \"0003_identity\",\n  appVersion: \"1.0.0\",\n  sql: " + BT + "\n    create table ident (id text);\n  " + BT + ",\n};\n");
  put(src, "apps/zcode-cli/packages/adapters/src/storage/session-store/parts.ts", "export const PART_SQL = " + BT + "create table part (id text);" + BT + ";\n");
  put(src, "apps/zcode-cli/packages/adapters/src/storage/session-store/migrations.ts", [
    'import { IDENTITY_MIGRATION } from "@zcode/shared/sqlite-migrations";',
    'import { PART_SQL } from "./parts.js";',
    "export const SQLITE_MIGRATIONS = [",
    "  { id: \"0001_base\", touchedTables: [\"a\"], sql: " + BT + "\n    create table a (x text); -- {brace} \"quote\"\n  " + BT + " },",
    "  { id: \"0002_part\", previousIds: [\"0001_part_old\"], sql: PART_SQL, apply(db) { db.exec(this.sql.replaceAll(/create (table) /g, \"x\")); } },",
    "  { ...IDENTITY_MIGRATION, touchedTables: [\"ident\"] },",
    "  { id: \"0004_dynamic\", sql: " + BT + D + "[\"a\", \"b\"].map((t) => " + BT + "drop " + D + "t};" + BT + ").join(\"\")}" + BT + " },",
    "];",
  ].join("\n"));
  put(src, "packages/services/package.json", JSON.stringify({ name: "@zcode/services", imports: { "#src/*": "./src/*" } }));
  put(src, "packages/services/src/session/tasksDatabase/schema.ts",
    "const terminal = \"'done'\";\nconst predicate = " + BT + "status NOT IN (" + D + "terminal})" + BT + ";\nexport const INDEX_SQL = " + BT + "CREATE INDEX i ON t WHERE " + D + "predicate}" + BT + ";\n");
  put(src, "packages/services/src/session/tasksDatabase/migrations.ts", [
    'import { INDEX_SQL } from "#src/session/tasksDatabase/schema.js";',
    "const columns = [\n  [\"tasks\", \"a\", \"TEXT\"],\n  [\"tasks\", \"b\", \"INTEGER NOT NULL DEFAULT 0\"],\n] as const;",
    "const definitions = [",
    "  { id: \"0001_adopt\", apply: adopt, checksumInput: [INDEX_SQL, columns, \"v1\"] },",
    "] as const;",
  ].join("\n"));
  put(src, "packages/services/src/project-storage/schema.ts", "export const COL_SQL =\n  \"ALTER TABLE p ADD COLUMN c INTEGER\";\n");
  put(src, "packages/services/src/project-storage/index.ts", [
    'import { COL_SQL } from "#src/project-storage/schema.js";',
    "export const projectStorage = { migrate: async (db) => sqliteMigrations.migrate(db, [",
    "  { id: \"0001_col\", appVersion: \"1\", touchedTables: [\"p\"], sql: COL_SQL },",
    "], {}) };",
  ].join("\n"));
  const db = (rel, table, rows) => {
    mkdirSync(join(zroot, rel, ".."), { recursive: true });
    const values = rows.map(([id, sum]) => "('" + id + "','" + sum + "')").join(",");
    execFileSync("sqlite3", [join(zroot, rel), "CREATE TABLE IF NOT EXISTS " + table + " (id text primary key, checksum text);" + (rows.length ? "INSERT INTO " + table + " VALUES " + values + ";" : "")]);
  };
  db("cli/db/db.sqlite", "schema_migration", ledgers.session);
  db("v2/tasks-index.sqlite", "tasks_schema_migration", ledgers.tasks);
  db("v2/tasks-index.sqlite", "schema_migration", ledgers.project);
  tweak(src);
  return spawnSync("node", [join(repoRoot, "patch", "verify-migration-checksums.mjs"), src, "--zcode-root", zroot], { encoding: "utf8" });
}

const expected = {
  base: sha("create table a (x text); -- {brace} \"quote\""),
  part: sha("create table part (id text);"),
  ident: sha("create table ident (id text);"),
  tasks: sha(JSON.stringify(["CREATE INDEX i ON t WHERE status NOT IN ('done')", [["tasks", "a", "TEXT"], ["tasks", "b", "INTEGER NOT NULL DEFAULT 0"]], "v1"])),
  col: sha("ALTER TABLE p ADD COLUMN c INTEGER"),
};

test("可求值条目逐条 OK，含 import 常量、... 展开、previousIds、checksumInput；动态 SQL 记 SKIP-DYN", () => {
  const r = fixture({
    session: [["0001_base", expected.base], ["0001_part_old", expected.part], ["0002_part", expected.part], ["0003_identity", expected.ident]],
    tasks: [["0001_adopt", expected.tasks]],
    project: [["0001_col", expected.col]],
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const line of ["OK     session 0001_base", "OK     session 0002_part", "OK     session 0001_part_old（0002_part 的旧 id）", "OK     session 0003_identity", "OK     tasks 0001_adopt", "OK     project 0001_col"]) {
    assert.ok(r.stdout.includes(line), line + "\n" + r.stdout);
  }
  assert.match(r.stdout, /SKIP-DYN session 0004_dynamic（模板插值不是常量/);
});

test("账本 checksum 漂移记 DIFF、账本多出清单外条目记 EXTRA，退出码 1", () => {
  const r = fixture({
    session: [["0001_base", sha("changed")], ["0099_newer", "x"]],
    tasks: [],
    project: [],
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /DIFF   session 0001_base/);
  assert.match(r.stdout, /EXTRA  session 0099_newer/);
  assert.match(r.stdout, /ABSENT tasks 0001_adopt/);
});

test("非「求不出」的异常不被吞：... 展开目标所在模块词法错误时按门检失败退出 1", () => {
  const r = fixture({ session: [], tasks: [], project: [] }, (src) => {
    const dir = "apps/zcode-cli/packages/adapters/src/storage/session-store/";
    put(src, dir + "broken.ts", "export const BROKEN = { id: \"0009_broken\", sql: " + BT + "unterminated");
    put(src, dir + "migrations.ts", [
      'import { BROKEN } from "./broken.js";',
      "export const SQLITE_MIGRATIONS = [",
      "  { id: \"0001_base\", sql: " + BT + "create table a (x text);" + BT + " },",
      "  { ...BROKEN, touchedTables: [\"b\"] },",
      "];",
    ].join("\n"));
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /错误：模板串未闭合/);
});
