import { expect, test } from "bun:test";
import {
  buildConversationDeepLink,
  parseConversationDeepLink,
  parsePushNotificationData,
  parsePushTarget
} from "./deepLink";
import { resolvePushTokenUrl } from "./config";

test("parses canonical chat deep links and rejects everything else", () => {
  expect(parseConversationDeepLink("ai.cottage.app://chat/conv-1")).toEqual({
    route: "chat",
    conversationId: "conv-1"
  });
  expect(parseConversationDeepLink("ai.cottage.app://chat/AbC_1.2:3+-=")).toEqual({
    route: "chat",
    conversationId: "AbC_1.2:3+-="
  });
  expect(buildConversationDeepLink("conv-9")).toBe("ai.cottage.app://chat/conv-9");
  for (const url of [
    "",
    "ai.cottage.app://chat/",
    "ai.cottage.app://chat/conv?x=1",
    "ai.cottage.app://chat/conv#frag",
    "ai.cottage.app://chat/a/b",
    "ai.cottage.app://chat/conv%20id",
    "ai.cottage.app://chat/con v",
    "ai.cottage.app://auth/callback?grant=opaque",
    "cottage://chat/conv-1",
    "https://app.cottage.abhigya.ai/chat/conv-1",
    `ai.cottage.app://chat/${"a".repeat(201)}`
  ]) {
    expect(parseConversationDeepLink(url)).toBeNull();
  }
});

test("parses generic notification data with fixed events only", () => {
  expect(
    parsePushNotificationData({
      route: "chat",
      conversationId: "conv-1",
      event: "approval_needed"
    })
  ).toEqual({ route: "chat", conversationId: "conv-1", event: "approval_needed" });
  expect(parsePushNotificationData({ route: "chat", conversationId: "conv-2" })).toEqual({
    route: "chat",
    conversationId: "conv-2"
  });
  for (const data of [
    null,
    "conv-1",
    [],
    { route: "settings", conversationId: "conv-1" },
    { route: "chat", conversationId: "" },
    { route: "chat", conversationId: "bad/id" },
    { route: "chat", conversationId: "conv-1", event: "chat_text" },
    { route: "chat", conversationId: "conv-1", event: 7 }
  ]) {
    expect(parsePushNotificationData(data)).toBeNull();
  }
});

test("parses either deep-link strings or notification data as a tap target", () => {
  expect(parsePushTarget("ai.cottage.app://chat/conv-3")).toEqual({
    route: "chat",
    conversationId: "conv-3"
  });
  expect(parsePushTarget({ route: "chat", conversationId: "conv-4", event: "run_failed" })).toEqual(
    {
      route: "chat",
      conversationId: "conv-4"
    }
  );
  expect(parsePushTarget('{"route":"chat","conversationId":"conv-5"}')).toEqual({
    route: "chat",
    conversationId: "conv-5"
  });
  expect(parsePushTarget("ai.cottage.app://auth/callback?grant=x")).toBeNull();
  expect(parsePushTarget({ route: "other" })).toBeNull();
});

test("resolves push token URL from env origin or same-origin path", () => {
  expect(
    resolvePushTokenUrl({
      configuredOrigin: "",
      appOrigin: "https://cottage.example",
      native: false
    })
  ).toBe("/push/token");
  expect(
    resolvePushTokenUrl({
      configuredOrigin: "",
      appOrigin: "https://cottage.example",
      native: true
    })
  ).toBe("https://cottage.example/push/token");
  expect(
    resolvePushTokenUrl({
      configuredOrigin: "https://push.example/",
      appOrigin: "https://cottage.example",
      native: true
    })
  ).toBe("https://push.example/push/token");
  expect(
    resolvePushTokenUrl({
      configuredOrigin: "/api",
      appOrigin: "https://cottage.example",
      native: false
    })
  ).toBe("/api/push/token");
});
