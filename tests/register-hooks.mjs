/**
 * Registers the test resolve hooks (see `ts-resolve-hooks.mjs`) for
 * the importing process. Load it with node's `--import` flag:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/attachments.test.ts
 */
import { register } from "node:module";

register("./ts-resolve-hooks.mjs", import.meta.url);
