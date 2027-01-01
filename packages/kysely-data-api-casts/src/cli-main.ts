import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { RDSDataClient } from "@aws-sdk/client-rds-data";
import { readColumnTypes, renderColumnTypes } from "./generate.js";

export type CliDeps = {
  client?: RDSDataClient;
  readColumnTypes?: typeof readColumnTypes;
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
};

const USAGE = `Usage: kysely-data-api-casts generate --cluster-arn <arn> --secret-arn <arn> --database <name> [options]

Options:
  --cluster-arn <arn>   Aurora cluster ARN (required)
  --secret-arn <arn>    Secrets Manager ARN (required)
  --database <name>     Database name (required)
  --schema <name>       Schema to read (default: public)
  --exclude <t1,t2>     Comma-separated tables to skip
  --out <path>          Output file (default: ./column-types.ts)
  --region <region>     AWS region
  --profile <name>      AWS profile
  --check               Fail if the output file is out of date
  --help                Show this help
`;

export async function main(argv: string[], deps: CliDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? ((s: string) => void process.stdout.write(s));
  const stderr = deps.stderr ?? ((s: string) => void process.stderr.write(s));

  let values;
  try {
    ({ values } = parseArgs({
      args: argv[0] === "generate" ? argv.slice(1) : argv,
      options: {
        "cluster-arn": { type: "string" },
        "secret-arn": { type: "string" },
        database: { type: "string" },
        schema: { type: "string", default: "public" },
        exclude: { type: "string" },
        out: { type: "string", default: "./column-types.ts" },
        region: { type: "string" },
        profile: { type: "string" },
        check: { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
      allowPositionals: false,
    }));
  } catch (error) {
    stderr(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }

  if (values.help) {
    stdout(USAGE);
    return 0;
  }
  const resourceArn = values["cluster-arn"];
  const secretArn = values["secret-arn"];
  const database = values.database;
  if (!resourceArn || !secretArn || !database) {
    stderr(`Missing required option.\n${USAGE}`);
    return 2;
  }

  const out = values.out as string;
  const exclude = (values.exclude ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");

  try {
    const client =
      deps.client ??
      new RDSDataClient({
        ...(values.region ? { region: values.region } : {}),
        // `profile` makes the SDK read both credentials and region from that profile.
        ...(values.profile ? { profile: values.profile } : {}),
      });
    const read = deps.readColumnTypes ?? readColumnTypes;
    const text = renderColumnTypes(
      await read(
        client,
        { resourceArn, secretArn, database },
        { schema: values.schema as string, exclude },
      ),
    );

    if (values.check) {
      let current: string;
      try {
        current = await readFile(out, "utf8");
      } catch (error) {
        // Treat only a missing file as "stale". Report any other read failure as is.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        stderr(`${out} does not exist. Run generate to create it.\n`);
        return 1;
      }
      if (current !== text) {
        stderr(`${out} is out of date. Run generate to update it.\n`);
        return 1;
      }
      return 0;
    }
    await writeFile(out, text);
    return 0;
  } catch (error) {
    stderr(`${(error as Error).message}\n`);
    return 1;
  }
}
