import { join } from "node:path";
import { createApplicationModule, type ApplicationApi } from "@themelios/application";
import { locales as contentLocales } from "@themelios/content/locales";
import { parseValue, type CallOptions } from "@themelios/core";
import { createMediaAdapters } from "@themelios/media";
import { createPdfAdapters } from "@themelios/pdf";
import { locales as pdfLocales } from "@themelios/pdf/locales";
import { Installation, type InstallationOptions, type OpenEnvironment } from "@themelios/runtime";
import { mergeLocales } from "@themelios/runtime/locales";
import { locales as storageLocales } from "@themelios/storage/locales";
import { locales as transportLocales } from "@themelios/transports/locales";
import {
  createCognitiveMaintenance,
  withCognitiveMaintenance,
  type CognitiveMaintenance,
} from "./cognitive-maintenance.js";
import { stewardOperation } from "./cognitive-operations.js";
import {
  conceptSchemaSql,
  conceptTasks,
  createConcepts,
  type ConceptServices,
} from "./concepts/index.js";
import { EditorRecovery } from "./editor/recovery.js";
import { createFeedback } from "./feedback/feedback.js";
import { createFeedbackStore, feedbackSchemaSql } from "./feedback/store.js";
import {
  LexicalSearch,
  type LexicalSearchInput,
  type LexicalSearchResult,
} from "./lexical/search.js";
import { createModelTools, type ModelTools } from "./model-tools/index.js";
import { createMediaTools, type MediaTools } from "./media-tools/index.js";
import { createEmbeddingTools, type EmbeddingTools } from "./model-tools/embeddings.js";
import { toolTasks } from "./model-tools/tasks.js";
import {
  createWaveCollections,
  collectionSchemaSql,
  type WaveCollections,
} from "./wave/collections/index.js";
import { createRuntimeTools } from "./runtime/check.js";
import { createTimeTools } from "./runtime/time.js";
import { nousLocales } from "./locales.js";
import { createManuscripts, manuscriptSchemaSql, type Manuscripts } from "./manuscripts/index.js";
import { nousSettings, type NousSettings } from "./settings.js";
import { createReadingDelivery } from "./steward/delivery.js";
import { createSteward } from "./steward/steward.js";
import { stewardTask } from "./steward/task.js";
import { createWave, waveLocales, waveSchemaSql, type Wave } from "./wave/index.js";
import { nousWaveQueryInput, type NousWave, type NousWaveQueryInput } from "./wave-input.js";
import { waveOperation } from "./wave-operations.js";
import { createWork } from "./work/work.js";
import { workSchemaSql } from "./work/schema.js";
import { createWriting, writingTasks, type Writing } from "./writing/index.js";
import { writingOperation } from "./writing-operations.js";

export const nousApplicationId = "nous";
export const nousFormatId = "nous.manuscripts";

export interface NousApi extends ApplicationApi<NousSettings>, ConceptServices {
  readonly manuscripts: Manuscripts;
  readonly collections: WaveCollections;
  readonly modelTools: ModelTools;
  readonly mediaTools: MediaTools;
  readonly embeddingTools: EmbeddingTools;
  readonly runtime: ReturnType<typeof createRuntimeTools>;
  readonly execution: OpenEnvironment<NousSettings>["execution"];
  readonly time: ReturnType<typeof createTimeTools>;
  readonly clockNow: OpenEnvironment<NousSettings>["clock"]["now"];
  readonly lexical: {
    search(input: LexicalSearchInput, call?: CallOptions): Promise<LexicalSearchResult>;
  };
  readonly wave: NousWave;
  readonly writing: Writing;
  readonly work: ReturnType<typeof createWork>;
  readonly feedback: ReturnType<typeof createFeedback>;
  readonly steward: ReturnType<typeof createSteward>;
  readonly retrieve: ReturnType<typeof createReadingDelivery>;
  readonly cognitiveMaintenance: CognitiveMaintenance;
  readonly editor: EditorRecovery;
  readonly localize: OpenEnvironment<NousSettings>["localize"];
}

export function createNousApplication() {
  return createApplicationModule(
    {
      id: nousApplicationId,
      formatId: nousFormatId,
      settings: nousSettings,
      resourceRoot: join(import.meta.dir, "..", "resources", "prompts"),
      tasks: [...writingTasks, ...conceptTasks, ...toolTasks, stewardTask],
      adapters: (settings) => [
        ...createPdfAdapters({
          maxBytes: settings.maxMaterialBytes,
          maxPixels: settings.image.maxPixels,
        }),
        ...createMediaAdapters({
          ...settings.media,
          maxBytes: settings.maxMaterialBytes,
          maxPixels: settings.image.maxPixels,
        }),
      ],
      schemaSql: [
        manuscriptSchemaSql,
        conceptSchemaSql,
        waveSchemaSql,
        collectionSchemaSql,
        workSchemaSql,
        feedbackSchemaSql,
      ].join("\n"),
      locales: mergeLocales(
        contentLocales,
        pdfLocales,
        storageLocales,
        transportLocales,
        waveLocales,
        nousLocales,
      ),
    },
    ({ env, api, database, models }): NousApi => {
      const { materials, results, tasks } = api;
      const instanceId = env.instance.id;
      const writable = env.mode === "read-write";
      if (writable)
        for (const domain of env.settings.time.domains) database.defineTimeDomain(domain);
      const time = createTimeTools(
        () => database.listTimeDomains(),
        () => env.settings.time.timezone,
      );
      const modelTools = createModelTools({ api, models, execution: env.execution });
      const mediaTools = createMediaTools({
        modelTools,
        materials,
        results,
        models,
        execution: env.execution,
      });
      const embeddingTools = createEmbeddingTools({
        database,
        materials,
        results,
        models,
        execution: env.execution,
        mediaTools,
        writable,
      });
      const feedbackStore = createFeedbackStore({ database, instanceId });
      const rawManuscripts = createManuscripts({
        database,
        materials,
        results,
        instanceId,
        applyFeedbackIn: feedbackStore.applyIn,
      });
      const conceptServices = createConcepts({ database, instanceId, materials, results, tasks });
      const collections = createWaveCollections({
        database,
        materials,
        results,
        models,
        annotations: conceptServices.annotations,
        instanceId,
        writable,
        prepareText: mediaTools.prepareText,
        programs: () => env.settings.wave.programs,
        defaultProgram: () => env.settings.wave.defaultProgram,
        timeDomains: time.domains,
        nativeSettings: () => env.settings.wave.native,
        tokenizer: () => ({
          path: env.settings.wave.tokenizerPath,
          config: env.settings.wave.tokenizerConfigPath,
          root: env.paths.config,
        }),
      });
      const lexical = new LexicalSearch(
        rawManuscripts,
        materials,
        join(env.paths.cache, "lexical"),
      );
      const retrieval = createWave({
        database,
        materials,
        results,
        models,
        manuscripts: rawManuscripts,
        lexical,
        writable,
        annotations: conceptServices.annotations,
      });
      const tracked =
        <I, O>(name: string, invoke: (input: I, call?: CallOptions) => Promise<O>) =>
        (input: I, call?: CallOptions) =>
          env.execution.run(name, (signal) => invoke(input, { ...call, signal }), call);
      const refresh = tracked(waveOperation.refresh, retrieval.refresh);
      const cognitiveMaintenance = createCognitiveMaintenance({
        manuscripts: rawManuscripts,
        annotations: conceptServices.annotations,
        refresh,
        execution: env.execution,
      });
      const manuscripts = withCognitiveMaintenance(rawManuscripts, cognitiveMaintenance);
      const steward = createSteward({ tasks, materials, results, wave: retrieval });
      const work = createWork({
        database,
        materials,
        manuscripts,
        wave: retrieval,
        instanceId,
        verifyReading: (ref, call) => steward.read({ ref }, call),
      });
      const withContext =
        <R>(
          invoke: (
            input: Parameters<Wave["query"]>[0],
            call?: CallOptions,
            context?: Awaited<ReturnType<typeof work.queryContext>>,
          ) => Promise<R>,
        ) =>
        async (raw: NousWaveQueryInput, call?: CallOptions): Promise<R> => {
          const { work: target, ...query } = parseValue(nousWaveQueryInput, raw, "input.invalid");
          const context =
            target === undefined
              ? undefined
              : await work.queryContext({ target, namespace: query.namespace }, call);
          return invoke(query, call, context);
        };
      const wave: NousWave = {
        refresh,
        query: tracked(waveOperation.query, withContext(retrieval.query)),
        saveEvidence: tracked(waveOperation.save, withContext(retrieval.saveEvidence)),
        readEvidence: tracked(waveOperation.read, retrieval.readEvidence),
        followEvidence: tracked(waveOperation.follow, retrieval.followEvidence),
      };
      const feedback = createFeedback(feedbackStore, manuscripts, wave);
      const writing = createWriting({ manuscripts, tasks, results, feedback: feedback.read });
      return {
        ...api,
        ...conceptServices,
        retrieve: createReadingDelivery(wave, steward),
        clockNow: env.clock.now,
        execution: env.execution,
        time,
        runtime: createRuntimeTools({ env, database, models, manuscripts, api }),
        collections,
        modelTools,
        mediaTools,
        embeddingTools,
        cognitiveMaintenance,
        manuscripts,
        wave,
        lexical: {
          search: tracked("search.lexical", (input, call) => lexical.search(input, call)),
        },
        writing: {
          generate: tracked(writingOperation.generate, writing.generate),
          stream: (input, call) =>
            env.execution.flow(
              writingOperation.stream,
              (signal) => writing.stream(input, { ...call, signal }),
              call,
            ),
          draftFromResult: tracked(writingOperation.fromResult, writing.draftFromResult),
        },
        feedback,
        work,
        steward: {
          arrange: tracked(stewardOperation.arrange, steward.arrange),
          read: tracked(stewardOperation.read, steward.read),
        },
        editor: new EditorRecovery(
          manuscripts,
          join(env.paths.state, "recovery", "edits"),
          instanceId,
          writable,
        ),
        localize: env.localize,
      };
    },
  );
}

/** Binds the Nous SDK to a directory of independent named instances. */
export function openNousInstallation(root: string, options?: InstallationOptions) {
  return Installation.at(root, createNousApplication(), options);
}
