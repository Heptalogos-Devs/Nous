import { readCliInput, type CliWiring } from "@themelios/transports/cli";
import type { Command } from "commander";
import type { NousApi } from "../app.js";
import { conceptOperation as op } from "../concept-operations.js";
import { nonnegativeInt } from "@themelios/transports/cli";
import { scope, type Scope } from "./input.js";

export function mountConcepts({ program, invoke, cwd }: CliWiring<NousApi>) {
  const concept = program
    .command("concept")
    .description("Create and revise exact concept meanings.");
  concept
    .command("create <input>")
    .description("Create a concept from JSON.")
    .action((path: string) => invoke(op.create, (max) => readCliInput(path, cwd, max)));
  concept
    .command("revise <input>")
    .description("Revise a concept from JSON containing an exact base.")
    .action((path: string) => invoke(op.revise, (max) => readCliInput(path, cwd, max)));
  scope(concept.command("read <target>")).action((target: string, options: Scope) =>
    invoke(op.read, () => ({ target, ...options })),
  );
  scope(concept.command("find <text>")).action((text: string, options: Scope) =>
    invoke(op.find, () => ({ text, ...options })),
  );
  scope(concept.command("list"))
    .option("--limit <number>", "maximum number of concepts", nonnegativeInt)
    .action((options: Scope & { limit?: number }) => invoke(op.list, () => options));

  const annotation = program
    .command("annotation")
    .description("Propose and adopt concept paths on exact manuscripts.");
  mountJsonOperation(annotation, "propose", op.proposeAnnotation);
  mountJsonOperation(annotation, "adopt", op.adoptAnnotation);
  mountJsonOperation(annotation, "read", op.readAnnotation);
  mountJsonOperation(annotation, "read-proposal", op.readProposal);
  function mountJsonOperation(group: Command, command: string, id: string) {
    group
      .command(command + " <input>")
      .action((path: string) => invoke(id, (max) => readCliInput(path, cwd, max)));
  }
}
