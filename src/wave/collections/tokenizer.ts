import { resolve } from "node:path";
import { appError } from "@themelios/core";
import type { TokenCount } from "./delivery.js";

export interface TokenizerSource {
  root: string;
  path?: string | undefined;
  config?: string | undefined;
}

/** Opens the configured tokenizer once per query and counts the actual delivered text. */
export async function loadTokenizer(source: TokenizerSource): Promise<TokenCount> {
  if (!source.path) throw appError("content.tokenizer_unavailable");
  try {
    const [{ Tokenizer }, tokenizer, configuration] = await Promise.all([
      import("@huggingface/tokenizers"),
      Bun.file(resolve(source.root, source.path)).json(),
      source.config ? Bun.file(resolve(source.root, source.config)).json() : {},
    ]);
    const processor = new Tokenizer(tokenizer, configuration);
    return (text) => processor.encode(text, { add_special_tokens: false }).ids.length;
  } catch (cause) {
    throw appError("content.tokenizer_invalid", { cause });
  }
}
