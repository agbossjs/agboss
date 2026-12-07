#!/usr/bin/env node
// #1253: `npm run check` runs on the Node of .nvmrc (the one CI uses), as a gate run in a fresh shell on another
// Node once missed a Node 24 bug. `AGBOSS_ALLOW_ANY_NODE=1` allows any.
import { readFileSync } from "node:fs";

const wanted = readFileSync(new URL("../.nvmrc", import.meta.url), "utf8")
  .trim()
  .replace(/^v/, "")
  .split(".")[0];
const have = process.versions.node.split(".")[0];
if (have !== wanted && process.env.AGBOSS_ALLOW_ANY_NODE !== "1") {
  console.error(
    `check: Node ${process.versions.node}, but .nvmrc says ${wanted} (CI's). Switch Node, or set AGBOSS_ALLOW_ANY_NODE=1.`,
  );
  process.exit(1);
}
