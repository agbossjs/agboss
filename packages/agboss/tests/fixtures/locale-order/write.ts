/**
 * How `en.json` and `da.json` were written (#1757), in `packages/agboss/`, by the commit before names were sorted in one
 * order:
 *
 *     LC_ALL=C.UTF-8 npx tsx tests/fixtures/locale-order/write.ts > tests/fixtures/locale-order/en.json
 *     LC_ALL=da_DK.UTF-8 npx tsx tests/fixtures/locale-order/write.ts > tests/fixtures/locale-order/da.json
 *
 * Run by a later commit it writes the English order in both: the files are kept, not refreshed. When a hash gets new contents on
 * purpose, `en.json` is written again and `da.json` with every collator made Danish, as `resume-before-one-order.test.ts` does.
 */
import { recorded } from "./recorded.js";

process.stdout.write(`${JSON.stringify(await recorded(), undefined, 2)}\n`);
