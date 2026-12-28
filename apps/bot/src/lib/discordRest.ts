import { DefaultRestOptions, type RESTOptions } from "discord.js";
import { log } from "../logger";

/** Con los 15 s por defecto, los anuncios lentos se cortaban y se reenviaban duplicados. */
const REQUEST_TIMEOUT_MS = 60 * 1000;

/** Las rutas de interacciones y webhooks llevan un token: no se registra. */
function redactPath(url: string): string {
  return new URL(url).pathname.replace(/\/(interactions|webhooks)\/(\d+)\/[^/]+/, "/$1/$2/***");
}

export const discordRestOptions: Partial<RESTOptions> = {
  timeout: REQUEST_TIMEOUT_MS,
  makeRequest: async (url, init) => {
    const startedAt = Date.now();
    try {
      return await DefaultRestOptions.makeRequest(url, init);
    } catch (err) {
      log.events.warn(
        {
          err,
          event: "discord_request_failed",
          method: init.method,
          path: redactPath(url),
          durationMs: Date.now() - startedAt,
        },
        "discord request failed or timed out, it may be retried"
      );
      throw err;
    }
  },
};
