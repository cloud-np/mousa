/** The friends routes (/api/people, /api/friends/...) as @cloud-np/social's Web-standard handler. */
import { createFriendsHandler } from "@cloud-np/social";
import { socialCore } from "./social-core.ts";

export const friendsHandler = createFriendsHandler(socialCore, { basePath: "/api" });
