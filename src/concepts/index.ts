import { annotationOperations } from "./annotations.js";
import { conceptOperations } from "./concepts.js";
import type { AnnotationDependencies } from "./proposals.js";

export * from "./contracts.js";
export { conceptSchemaSql } from "./schema.js";
export { conceptTasks } from "./tasks.js";

export function createConcepts(dependencies: AnnotationDependencies) {
  return {
    concepts: conceptOperations(dependencies.database, dependencies.instanceId),
    annotations: annotationOperations(dependencies),
  };
}

export type ConceptServices = ReturnType<typeof createConcepts>;
