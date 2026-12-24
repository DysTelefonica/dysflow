import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vitest/config";
import base from "../vitest.config.ts";
import { MUTATIONS } from "./selective-mutations.mjs";

const id = process.env.DYSFLOW_MUTATION;
const mutation = MUTATIONS.find((entry) => entry.id === id);
if (id && !mutation) throw new Error(`Unknown mutation: ${id}`);

export default mergeConfig(
  base,
  defineConfig({
    root: fileURLToPath(new URL("..", import.meta.url)),
    plugins: mutation
      ? [
          {
            name: "selective-mutation",
            enforce: "pre",
            transform(code, path) {
              const file = path.replaceAll("\\", "/").split("?", 1)[0];
              if (!file.endsWith(`/${mutation.file}`)) return;
              if (code.split(mutation.find).length !== 2)
                throw new Error(`${mutation.id}: the target text must occur exactly once`);
              writeFileSync(process.env.DYSFLOW_MUTATION_APPLIED, mutation.id);
              return code.replace(mutation.find, () => mutation.replace);
            },
          },
        ]
      : [],
  }),
);
