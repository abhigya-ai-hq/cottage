/**
 * Push token HTTP client.
 *
 * Endpoints follow the push service contract:
 *   POST   {pushOrigin}/push/token  {deviceId, platform, token}
 *   DELETE {pushOrigin}/push/token  {deviceId, token, platform?}
 * Both require `Authorization: Bearer <token>`. Errors carry only the HTTP
 * status; tokens and response bodies are never included or logged.
 */

import type { PushFetch, PushRegistration } from "./types";

export class PushHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Push service request failed (${status})`);
    this.name = "PushHttpError";
    this.status = status;
  }
}

export interface PushTokenApi {
  postToken(registration: PushRegistration): Promise<void>;
  deleteToken(registration: PushRegistration): Promise<void>;
}

export function createPushTokenApi(options: {
  readonly url: string;
  readonly tokenProvider: (force?: boolean) => Promise<string>;
  readonly fetchImpl: PushFetch;
}): PushTokenApi {
  async function send(
    method: "POST" | "DELETE",
    body: Record<string, string>,
    forceRefresh: boolean
  ): Promise<void> {
    const token = await options.tokenProvider(forceRefresh);
    if (typeof token !== "string" || token === "") {
      throw new Error("Missing bearer token");
    }
    const response = await options.fetchImpl(options.url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });
    if (!response.ok || response.status !== 200) {
      throw new PushHttpError(response.status);
    }
  }

  return {
    async postToken(registration: PushRegistration): Promise<void> {
      await send(
        "POST",
        {
          deviceId: registration.deviceId,
          platform: registration.platform,
          token: registration.token
        },
        false
      );
    },
    async deleteToken(registration: PushRegistration): Promise<void> {
      const body: Record<string, string> = {
        deviceId: registration.deviceId,
        token: registration.token,
        platform: registration.platform
      };
      await send("DELETE", body, false);
    }
  };
}
