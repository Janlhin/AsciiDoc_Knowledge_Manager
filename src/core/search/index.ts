/**
 * Search domain barrel: query parsing and evaluation, persistent search index
 * client, quick-switcher heading/block lookup, fuzzy matching and query embeds.
 *
 * `@core/search` resolves here; individual modules remain addressable as
 * `@core/search/<module>` for narrow imports.
 */
export * from "./fuzzy";
export * from "./linkInput";
export * from "./queryEmbed";
export * from "./search";
export * from "./searchIndex";
export * from "./switcherSearch";
