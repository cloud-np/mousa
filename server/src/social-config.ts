/**
 * Where @cloud-np/social keeps its rows in mousa's database. Kept free of any import of db.ts so
 * the schema code in db.ts can use it.
 *
 * `friendships` is the table mousa has always had (same columns and index names), adopted as is.
 * Follows live in `resource_follows` (keyed by resource type); db.ts moves the rows of the old
 * `playlist_follows` table there once.
 */
import type { SchemaOptions } from "@cloud-np/social";

export const SOCIAL_SCHEMA: SchemaOptions = {
  tables: { friendships: "friendships", follows: "resource_follows" },
};

/** The resource type under which a followed playlist is stored. */
export const PLAYLIST_RESOURCE = "playlist";
