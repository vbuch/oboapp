import { resolve } from "node:path";
import { parseArgs } from "node:util";
import dotenv from "dotenv";

dotenv.config({ path: resolve(process.cwd(), ".env.local"), quiet: true });

async function main() {
  const { values } = parseArgs({
    options: { days: { type: "string" }, apply: { type: "boolean" } },
  });
  const { getLocality } = await import("../lib/target-locality");
  if (getLocality() !== "bg.sofia") {
    throw new Error("Heating outage links are configured only for Sofia");
  }
  const { getDb } = await import("../lib/db");
  const { reconcileHeatingLinks } = await import("../lib/heating-links/reconcile");
  const result = await reconcileHeatingLinks(await getDb(), {
    days: values.days === undefined ? undefined : Number(values.days),
    apply: values.apply,
  });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

main().catch((error: unknown) => {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
});
