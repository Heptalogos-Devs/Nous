import { applicationSettings, type ApplicationSettings } from "@themelios/application";
import { combineSettings, defineSettings } from "@themelios/runtime";
import { z } from "zod";

const nousSchema = z.strictObject({
  nous: z
    .strictObject({
      maintenance: z
        .strictObject({
          mode: z.enum(["none", "wait", "background"]).default("wait"),
        })
        .prefault({}),
      retrieval: z
        .strictObject({
          profile: z.enum(["lexical", "semantic"]).default("lexical"),
          interpretationGain: z.number().nonnegative().default(0),
        })
        .prefault({}),
      editing: z
        .strictObject({
          command: z.string().min(1).optional(),
        })
        .prefault({}),
    })
    .prefault({}),
});

export type NousSettings = ApplicationSettings & z.output<typeof nousSchema>;

const field = (
  title: string,
  description: string,
  effect: "next-call" | "reload" | "restart",
) => ({
  titleKey: title,
  descriptionKey: description,
  impactKey: description,
  scopes: ["installation", "instance"] as const,
  effect,
});

export const nousSettings = combineSettings(
  applicationSettings,
  defineSettings({
    schema: nousSchema,
    fields: {
      "/nous/maintenance/mode": field(
        "nous.settings.maintenance.title",
        "nous.settings.maintenance.description",
        "next-call",
      ),
      "/nous/retrieval/profile": field(
        "nous.settings.retrieval.profile.title",
        "nous.settings.retrieval.profile.description",
        "next-call",
      ),
      "/nous/retrieval/interpretationGain": field(
        "nous.settings.retrieval.interpretationGain.title",
        "nous.settings.retrieval.interpretationGain.description",
        "next-call",
      ),
      "/nous/editing/command": field(
        "nous.settings.editing.command.title",
        "nous.settings.editing.command.description",
        "next-call",
      ),
    },
  }),
);
