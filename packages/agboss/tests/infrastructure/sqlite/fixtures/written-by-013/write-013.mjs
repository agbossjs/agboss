/**
 * Writes `shop-013.sqlite.gz` and `sealed-013.sqlite.gz` with the published 0.1.3 (#1609). Not run by any gate: the files
 * are what 0.1.3 left, once. To write them again, in an empty folder outside the repository:
 *
 *   npm init -y && npm i @agboss/core@0.1.3 esbuild <each @langchain package at the "floor" of langchain-matrix.json>
 *
 * The floor: both bands must read the files, and LangGraph does not promise that an older release reads what a newer one
 * wrote.
 *   node <this folder>/write-013.mjs <that folder>
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const folder = resolve(process.argv[2] ?? "");
const phase = process.argv[3];
const bundle = join(folder, "shop-013.mjs");
const shopFile = join(folder, "shop-013.sqlite");
const sealedFile = join(folder, "sealed-013.sqlite");

const at = (threadId) => ({ threadId });
const idOf = (paused) => {
  const [pause] = paused.pending;
  if (pause?.pauseId === undefined) throw new Error(`no pause: ${JSON.stringify(paused.status)}`);
  return pause.pauseId;
};

/** This file's imports of the repository's sources, as the entry points 0.1.3 published. */
const published = {
  name: "published",
  setup(build) {
    // `keptHistory` is required since 0.1.4 and unknown to 0.1.3
    build.onLoad({ filter: /shop-013\.application\.ts$/ }, ({ path }) => ({
      contents: readFileSync(path, "utf8").replace(/^ *keptHistory: .*\n/m, ""),
      loader: "ts",
    }));
    const entries = [
      [/\/src\/index\.js$/, "@agboss/core"],
      [/\/src\/dto\/index\.js$/, "@agboss/core/dto"],
      [/\/src\/units\/index\.js$/, "@agboss/core/units"],
      [/\/src\/models\/index\.js$/, "@agboss/core/models"],
      [/\/src\/budgets\/budget\.js$/, "@agboss/core"],
      [/\/helpers\/flow\.js$/, "@agboss/core"],
    ];
    for (const [filter, path] of entries)
      build.onResolve({ filter }, () => ({ path, external: true }));
  },
};

async function bundled() {
  const { build } = createRequire(join(folder, "package.json"))("esbuild");
  await build({
    entryPoints: [join(here, "shop-013.application.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    tsconfigRaw: {},
    outfile: bundle,
    plugins: [published],
  });
}

/** The application on the published 0.1.3, as a project starts it. */
async function opened(application, processEnv) {
  const manifest = join(folder, "node_modules/@agboss/core/package.json");
  const { version } = JSON.parse(readFileSync(manifest, "utf8"));
  if (version !== "0.1.3") throw new Error(`@agboss/core is ${version}, not 0.1.3`);
  const { createApp } = await import(pathToFileURL(join(dirname(manifest), "dist/index.js")).href);
  return createApp(application, { processEnv });
}

async function writeShop() {
  const shop = await import(pathToFileURL(bundle).href);
  const { world, OrderStart, TreeStart, ParcelsStart, FarStart, FailingStart } = shop;
  const app = await opened(shop.ShopApplication, shop.environmentAt(shopFile));
  const ids = {};
  const order = async (name) => {
    const owner = name === "erased-order" ? { ownerId: "ann" } : {};
    const paused = await app.execute(OrderStart, { text: name }, { ...at(name), ...owner });
    ids[name] = { executionId: paused.executionId, pauseId: idOf(paused) };
    return paused;
  };
  for (const name of ["paused-order", "declined-order", "frozen-order", "erased-order"])
    await order(name);
  await app.pause("frozen-order");
  const finished = await order("finished-order");
  await app.resume({ pauseId: idOf(finished), decision: { approved: true } });
  await app.recordFeedback({
    executionId: finished.executionId,
    score: 1,
    kind: "thumbs",
    comment: "in time",
  });
  await order("cancelled-order");
  await app.cancel("cancelled-order");
  await order("late-cancelled-order");
  await order("stopped-order");
  await app.stop("stopped-order");
  const tree = await app.execute(TreeStart, { text: "paused-tree" }, at("paused-tree"));
  ids["paused-tree"] = { executionId: tree.executionId, pauseId: idOf(tree) };
  const items = [{ text: "one" }, { text: "two" }];
  const parcels = await app.execute(ParcelsStart, items, at("paused-parcels"));
  ids["paused-parcels"] = { executionId: parcels.executionId, pauseId: idOf(parcels) };
  const far = await app.execute(FarStart, { text: "paused-far" }, at("paused-far"));
  ids["paused-far"] = { executionId: far.executionId, pauseId: idOf(far) };
  await app.execute(FailingStart, { text: "failed-run" }, at("failed-run")).catch(() => undefined);
  world.isHanging = true;
  for (const name of ["lost-order", "killed-order"])
    void app.execute(OrderStart, { text: name }, at(name)).catch(() => undefined);
  void app.execute(FarStart, { text: "killed-far" }, at("killed-far")).catch(() => undefined);
  while (world.hanging.length < 3) await wait(20);
  await wait(500);
  writeFileSync(join(folder, "ids.json"), JSON.stringify({ ids, effects: world.effects }));
  process.kill(process.pid, "SIGKILL");
}

async function writeSealed() {
  const { SealedApplication, environmentAt, ShipStart } = await import(pathToFileURL(bundle).href);
  const app = await opened(SealedApplication, environmentAt(sealedFile));
  const ids = {};
  for (const name of ["sealed-paused", "sealed-finished"]) {
    const paused = await app.execute(ShipStart, { text: "to ann@example.com" }, at(name));
    ids[name] = { executionId: paused.executionId, pauseId: idOf(paused) };
  }
  await app.resume({ pauseId: ids["sealed-finished"].pauseId, decision: { approved: true } });
  writeFileSync(join(folder, "sealed-ids.json"), JSON.stringify({ ids }));
  await app.close();
}

/** One file, its log folded in, packed. */
function kept(file, name) {
  const database = new DatabaseSync(file);
  database.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE; VACUUM;");
  database.close();
  writeFileSync(join(here, `${name}.sqlite.gz`), gzipSync(readFileSync(file), { level: 9 }));
}

if (phase === "shop") await writeShop();
else if (phase === "sealed") await writeSealed();
else {
  if (process.argv[2] === undefined)
    throw new Error("usage: write-013.mjs <folder with @agboss/core@0.1.3>");
  mkdirSync(folder, { recursive: true });
  for (const file of [shopFile, sealedFile])
    for (const each of [file, `${file}-wal`, `${file}-shm`]) rmSync(each, { force: true });
  await bundled();
  for (const [each, ending] of [
    ["shop", "SIGKILL"],
    ["sealed", null],
  ]) {
    const self = fileURLToPath(import.meta.url);
    const ran = spawnSync(process.execPath, [self, folder, each], { stdio: "inherit" });
    if (ran.signal !== ending || (ending === null && ran.status !== 0))
      throw new Error(`${each}: not written`);
  }
  kept(shopFile, "shop-013");
  kept(sealedFile, "sealed-013");
  const read = (name) => JSON.parse(readFileSync(join(folder, name), "utf8"));
  const { ids, effects } = read("ids.json");
  const facts = {
    writtenAt: new Date().toISOString(),
    ids: { ...ids, ...read("sealed-ids.json").ids },
    effects,
  };
  writeFileSync(join(here, "written-013.json"), `${JSON.stringify(facts, null, 2)}\n`);
}
