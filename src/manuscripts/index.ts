import { namespaceOperations } from "./identities.js";
import { draftOperations } from "./drafts.js";
import { recordOperations, type ManuscriptContext } from "./records.js";

export * from "./contracts.js";
export { markdownForSearch, normalizeGeneratedCitations } from "./markdown.js";
export { manuscriptSchemaSql } from "./schema.js";
export { composeTextChanges } from "./text.js";

/** Binds all manuscript operations to one Themelios instance and its Content owner. */
export function createManuscripts(context: ManuscriptContext) {
  return {
    ...namespaceOperations(context.database, context.instanceId),
    ...recordOperations(context),
    ...draftOperations(context),
  };
}

export type Manuscripts = ReturnType<typeof createManuscripts>;
