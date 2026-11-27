import { join } from "node:path";
import {
  createApplicationModule,
  type ApplicationApi,
  type ApplicationContext,
} from "@themelios/application";
import { locales as contentLocales } from "@themelios/content/locales";
import { locales as runtimeLocales } from "@themelios/runtime/locales";
import { locales as storageLocales } from "@themelios/storage/locales";
import { Records, type RecordsOptions } from "../cognition/records.ts";
import { Concepts } from "../cognition/concepts.ts";
import { Feedback } from "../cognition/feedback.ts";
import { Drafts } from "../writing/drafts.ts";
import { Editor } from "../writing/editor.ts";
import { LexicalIndex } from "../retrieval/lexical.ts";
import { SemanticIndex } from "../retrieval/semantic.ts";
import { nousSchemaSql } from "../cognition/schema.ts";
import { en } from "../locales/en.ts";
import { zhCN } from "../locales/zh-CN.ts";
import { nousSettings, type NousSettings } from "./settings.ts";

export const nousApplicationId = "nous";
export const nousFormatId = "nous.manuscript";

export interface NousApi extends ApplicationApi<NousSettings> {
  readonly records: Records;
  readonly concepts: Concepts;
  readonly feedback: Feedback;
  readonly lexical: LexicalIndex;
  readonly semantic: SemanticIndex;
  readonly drafts: Drafts;
  readonly editor: Editor;
  enableBackground(): void;
  backgroundAccepted(): boolean;
}

export function createNousApplication() {
  return createApplicationModule<NousSettings, NousApi>(
    {
      id: nousApplicationId,
      formatId: nousFormatId,
      settings: nousSettings,
      schemaSql: nousSchemaSql,
      resourceRoot: join(import.meta.dir, "../../resources"),
      tasks: [],
      locales: {
        en: {
          ...runtimeLocales.en,
          ...storageLocales.en,
          ...contentLocales.en,
          ...en,
        },
        "zh-CN": {
          ...runtimeLocales["zh-CN"],
          ...storageLocales["zh-CN"],
          ...contentLocales["zh-CN"],
          ...zhCN,
        },
      },
    },
    async (context) => {
      const api = openNous(context);
      if (context.env.mode !== "read-only") await api.records.ensureDefault();
      return api;
    },
  );
}

function openNous(context: ApplicationContext<NousSettings>): NousApi {
  const gate = { background: false };
  const lexical = new LexicalIndex({
    database: context.database,
    materials: context.api.materials,
  });
  const semantic = new SemanticIndex({
    database: context.database,
    materials: context.api.materials,
  });
  const records = new Records({
    database: context.database,
    materials: context.api.materials,
    execution: context.env.execution,
    clock: context.env.clock,
    instanceId: context.env.instance.id,
    backgroundAccepted: () => gate.background,
    maintenanceMode: () => context.env.configuration.snapshot().nous.maintenance.mode,
    indexRevision: (revision) => lexical.index(revision),
  } satisfies RecordsOptions);
  const concepts = new Concepts({
    database: context.database,
    materials: context.api.materials,
    execution: context.env.execution,
    instanceId: context.env.instance.id,
  });
  const feedback = new Feedback({
    database: context.database,
    execution: context.env.execution,
    instanceId: context.env.instance.id,
  });
  const drafts = new Drafts({
    database: context.database,
    materials: context.api.materials,
    records,
    execution: context.env.execution,
    clock: context.env.clock,
  });
  const editor = new Editor({
    records,
    instanceId: context.env.instance.id,
    stateDir: context.env.paths.state,
    configuration: context.env.configuration,
  });
  return {
    ...context.api,
    records,
    concepts,
    feedback,
    lexical,
    semantic,
    drafts,
    editor,
    enableBackground() {
      gate.background = true;
    },
    backgroundAccepted: () => gate.background,
  };
}
