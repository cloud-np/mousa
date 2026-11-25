/**
 * The @cloud-np/social instance for this server: friendships, visibility rules and follows over
 * mousa's bun:sqlite database. A leaf module (imports only db.ts) so playlists.ts and social.ts
 * can both use it. Synchronous, because playlist listings and the sync manifest are.
 */
import { createSocialSync } from "@cloud-np/social";
import { bunSqliteExecutor } from "@cloud-np/social/bun-sqlite";
import { db } from "./db.ts";
import { PLAYLIST_RESOURCE, SOCIAL_SCHEMA } from "./social-config.ts";

export const socialCore = createSocialSync(bunSqliteExecutor(db), {
  ...SOCIAL_SCHEMA,
  resources: {
    // who owns a playlist and who may see it: what pruning a follow needs to know
    [PLAYLIST_RESOURCE]: (id) => {
      const row = db.query("SELECT user_id, visibility FROM playlists WHERE id = ?").get(id as number) as
        | { user_id: string | null; visibility: string }
        | null;
      return row ? { ownerId: row.user_id, visibility: row.visibility } : null;
    },
  },
});
