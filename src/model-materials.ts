import type { TaskRequirements } from "@themelios/models";

/** Material routes shared by language tools and writing; each task supplies its own video needs. */
export const languageMaterialInputs: TaskRequirements["inputs"] = [
  { mediaType: "text/*", accepts: [["text"]] },
  { mediaType: "application/json", accepts: [["text"]] },
  { mediaType: "image/*", accepts: [["visual"], ["text"]] },
  { mediaType: "application/pdf", accepts: [["text"], ["visual"]] },
  { mediaType: "audio/*", accepts: [["speech"], ["text"]] },
];
